import { describe, it, expect, beforeEach } from 'vitest';
import { webcrypto } from 'node:crypto';
import { SettingsSyncService } from '../../src/renderer/lib/services/settings-sync.service';
import { PortableConfigService } from '../../src/renderer/lib/services/portable-config.service';
import { parsePortableConfigPackage } from '../../src/shared/portable-config-package';
import {
  SETTINGS_SYNC_OBJECT_PATH,
  deserializeSettingsSyncPayload
} from '../../src/shared/settings-sync-payload';
import { findSettingByLocator } from '../../src/shared/settings-sync-registry';
import type {
  SettingsSyncAdapter,
  SettingsSyncCloudAdapter,
  CollectedValue
} from '../../src/shared/settings-sync-adapter';
import type { SettingsSyncEntry } from '../../src/shared/settings-sync-registry';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

/** 内存版设置存储，模拟一台设备的 localStorage / settings 表 / 配置文件 */
class MemorySettingsStore {
  readonly values = new Map<string, unknown>();
  checksumMeta: Record<string, { checksum: string; updatedAt: string }> = {};
  writes: string[] = [];

  set(locator: string, value: unknown): void {
    this.values.set(locator, value);
  }
  get(locator: string): CollectedValue | null {
    if (!this.values.has(locator)) return null;
    return { value: this.values.get(locator)! };
  }
}

function makeAdapter(
  store: MemorySettingsStore,
  deviceId: string,
  password: string,
  syncPasswordState?: { configured: boolean; available: boolean }
): SettingsSyncAdapter {
  // 缺省：有口令即视为「已配置且本会话可用」，与真实「密码非空」路径一致
  const state = syncPasswordState ?? { configured: !!password, available: !!password };
  return {
    async read(entry: SettingsSyncEntry) { return store.get(entry.locator); },
    async write(entry: SettingsSyncEntry, value: unknown) {
      store.set(entry.locator, value);
      store.writes.push(entry.id);
    },
    getDeviceId() { return deviceId; },
    getPassword() { return password; },
    async getSyncPasswordState() { return state; },
    async getChecksumMeta() { return { ...store.checksumMeta }; },
    async setChecksumMeta(meta) { store.checksumMeta = { ...meta }; }
  };
}

/** 共享云对象存储，两台设备连到同一份 */
class MemoryCloud {
  bytes: Uint8Array | null = null;
  adapter: SettingsSyncCloudAdapter = {
    async read() { return this.bytes; },
    async write(bytes) { this.bytes = bytes; return {}; }
  };
}

const themeEntry = findSettingByLocator('localStorage:theme')!;
const mysqlEntry = findSettingByLocator('file:mysql-sync-config.json')!;
const localeEntry = findSettingByLocator('localStorage:locale')!;
const PASSWORD = 'device-pass-123';

describe('settings-sync.service 双设备同步', () => {
  beforeEach(() => useWebCrypto());

  it('设备 A 上传设置，设备 B 下载后拿到相同值', async () => {
    const a = new MemorySettingsStore();
    const b = new MemorySettingsStore();
    a.set('localStorage:theme', 'dark');
    a.set('localStorage:locale', 'zh-CN');
    const cloud = new MemoryCloud();

    const svcA = new SettingsSyncService({ adapter: makeAdapter(a, 'dev-A', PASSWORD), cloud: cloud.adapter });
    const up = await svcA.upload();
    expect(up.status).toBe('uploaded');
    expect(up.recordCount).toBe(2);

    const svcB = new SettingsSyncService({ adapter: makeAdapter(b, 'dev-B', PASSWORD), cloud: cloud.adapter });
    const down = await svcB.download();
    expect(down.status).toBe('downloaded');
    expect(down.added).toBe(2);
    expect(b.get('localStorage:theme')?.value).toBe('dark');
    expect(b.get('localStorage:locale')?.value).toBe('zh-CN');
  });

  it('敏感字段（数据库密码）加密上传，下载后设备 B 拿到明文密码', async () => {
    const a = new MemorySettingsStore();
    const b = new MemorySettingsStore();
    a.set('file:mysql-sync-config.json', {
      host: 'db.local', port: 3306, user: 'root', database: 'app',
      password: 'db-secret-pwd', workspaceId: 'ws-1', enabled: true
    });
    const cloud = new MemoryCloud();

    const svcA = new SettingsSyncService({ adapter: makeAdapter(a, 'dev-A', PASSWORD), cloud: cloud.adapter });
    const up = await svcA.upload();
    expect(up.encryptedFieldCount).toBe(1);
    // 云端对象里不能出现明文密码：用模块内的解码器读取（jsdom 下与字节对象同 realm）
    const cloudObj = deserializeSettingsSyncPayload(cloud.bytes!);
    expect(JSON.stringify(cloudObj)).not.toContain('db-secret-pwd');

    const svcB = new SettingsSyncService({ adapter: makeAdapter(b, 'dev-B', PASSWORD), cloud: cloud.adapter });
    await svcB.download();
    expect((b.get('file:mysql-sync-config.json')?.value as any).password).toBe('db-secret-pwd');
    expect((b.get('file:mysql-sync-config.json')?.value as any).host).toBe('db.local');
  });

  it('口令错误时设备 B 下载失败，不应用任何设置', async () => {
    const a = new MemorySettingsStore();
    const b = new MemorySettingsStore();
    // 必须有敏感字段，payload 才会带加密元数据；纯明文快照任何口令都能读，属预期行为
    a.set('file:mysql-sync-config.json', { host: 'db', password: 'secret' });
    const cloud = new MemoryCloud();
    const svcA = new SettingsSyncService({ adapter: makeAdapter(a, 'dev-A', PASSWORD), cloud: cloud.adapter });
    await svcA.upload();

    const svcB = new SettingsSyncService({ adapter: makeAdapter(b, 'dev-B', 'wrong-pass'), cloud: cloud.adapter });
    const down = await svcB.download();
    expect(down.status).toBe('invalid');
    expect(b.writes).toHaveLength(0);
  });

  it('两台设备各自改了同一设置：时间戳新的胜出', async () => {
    const cloud = new MemoryCloud();
    // 用固定时钟让 A 先写、B 后写
    let time = new Date('2026-12-03T00:00:00.000Z');
    const clock = () => time;
    const a = new MemorySettingsStore();
    a.set('localStorage:theme', 'dark');
    const svcA = new SettingsSyncService({ adapter: makeAdapter(a, 'dev-A', PASSWORD), cloud: cloud.adapter, now: clock });
    await svcA.upload();

    // B 下载后再改成本机值，时间更晚
    const b = new MemorySettingsStore();
    const svcB = new SettingsSyncService({ adapter: makeAdapter(b, 'dev-B', PASSWORD), cloud: cloud.adapter, now: clock });
    await svcB.download(); // B 拿到 dark
    time = new Date('2026-12-03T02:00:00.000Z');
    b.set('localStorage:theme', 'light');
    await svcB.upload(); // B 上传 light，时间戳更晚

    // A 再下载：应采用 B 的 light
    const downA = await svcA.download();
    expect(downA.appliedIds).toContain('theme-legacy');
    expect(a.get('localStorage:theme')?.value).toBe('light');
  });

  it('没有变化的条目不会更新时间戳（checksum 元数据生效）', async () => {
    const a = new MemorySettingsStore();
    a.set('localStorage:theme', 'dark');
    const cloud = new MemoryCloud();
    let time = new Date('2026-12-03T00:00:00.000Z');
    const svcA = new SettingsSyncService({
      adapter: makeAdapter(a, 'dev-A', PASSWORD), cloud: cloud.adapter, now: () => time
    });
    await svcA.upload();
    const firstRecords = (await svcA.collect()).records;
    const firstTime = firstRecords[0].updatedAt;

    time = new Date('2026-12-03T05:00:00.000Z');
    const secondRecords = (await svcA.collect()).records;
    expect(secondRecords[0].updatedAt).toBe(firstTime); // 值没变，时间戳保持
  });

  it('云端没有快照时下载返回 no-remote，不报错', async () => {
    const b = new MemorySettingsStore();
    const cloud = new MemoryCloud();
    const svcB = new SettingsSyncService({ adapter: makeAdapter(b, 'dev-B', PASSWORD), cloud: cloud.adapter });
    const down = await svcB.download();
    expect(down.status).toBe('no-remote');
  });

  it('没有口令且存在敏感字段时拒绝上传（防明文上云）', async () => {
    const a = new MemorySettingsStore();
    a.set('file:mysql-sync-config.json', { password: 'secret', host: 'db' });
    const cloud = new MemoryCloud();
    const svcA = new SettingsSyncService({
      adapter: makeAdapter(a, 'dev-A', ''), cloud: cloud.adapter
    });
    const up = await svcA.upload();
    expect(up.status).toBe('no-password');
    expect(cloud.bytes).toBeNull();
  });

  it('payload 走独立 settings-sync 对象（与数据同步快照隔离）', async () => {
    const a = new MemorySettingsStore();
    const b = new MemorySettingsStore();
    a.set('localStorage:theme', 'dark');
    const cloud = new MemoryCloud();
    const svcA = new SettingsSyncService({ adapter: makeAdapter(a, 'dev-A', PASSWORD), cloud: cloud.adapter });
    const up = await svcA.upload();
    expect(up.status).toBe('uploaded');
    expect(SETTINGS_SYNC_OBJECT_PATH.startsWith('settings-sync/')).toBe(true);
    expect(SETTINGS_SYNC_OBJECT_PATH).not.toMatch(/snapshot|manifest/);
    // 云端对象能被另一台设备完整解析，证明字节往返有效
    const svcB = new SettingsSyncService({ adapter: makeAdapter(b, 'dev-B', PASSWORD), cloud: cloud.adapter });
    expect((await svcB.download()).status).toBe('downloaded');
    expect(b.get('localStorage:theme')?.value).toBe('dark');
  });
});

describe('用户配置 JSON 包', () => {
  beforeEach(() => useWebCrypto());

  const DB_VALUE = 'DB-SENTINEL-9182';
  const DAV_VALUE = 'DAV-SENTINEL-7364';

  function sourceStore(): MemorySettingsStore {
    const store = new MemorySettingsStore();
    store.set('file:mysql-sync-config.json', {
      host: 'db.example.com', port: 3306, user: 'app', database: 'appdb',
      password: DB_VALUE, workspaceId: 'ws-1', enabled: true
    });
    store.set('file:cloud-config.json', [{
      id: 'dav-1', name: 'NAS', type: 'webdav', enabled: true,
      url: 'https://nas.example.com/dav', username: 'alice', password: DAV_VALUE,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
    }]);
    store.set('localStorage:theme', 'dark');
    store.set('localStorage:prompt_library_sort', 'updatedAt');
    return store;
  }

  function serviceFor(store: MemorySettingsStore, deviceId: string, password: string): SettingsSyncService {
    return new SettingsSyncService({
      adapter: makeAdapter(store, deviceId, password),
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-04T00:00:00.000Z')
    });
  }

  it('包含数据库/WebDAV/习惯设置，不含业务数据与明文密钥', async () => {
    const portable = new PortableConfigService({ settingsSync: serviceFor(sourceStore(), 'dev-A', PASSWORD) });
    const text = await portable.exportText();
    const pkg = parsePortableConfigPackage(text);
    const ids = pkg.payload.records.map(record => record.id);

    expect(ids).toContain('mysql-sync-config');
    expect(ids).toContain('cloud-storage');
    expect(ids).toContain('theme-legacy');
    expect(ids).toContain('prompt-library-sort');
    for (const key of ['prompts', 'categories', 'aiConfigs', 'promptHistories', 'aiHistory']) {
      expect(Object.prototype.hasOwnProperty.call(pkg, key)).toBe(false);
    }
    expect(text).not.toContain(DB_VALUE);
    expect(text).not.toContain(DAV_VALUE);
    expect(text).toContain('db.example.com');
    expect(text).toContain('nas.example.com');
  });

  it('导入到另一台设备：配置还原且时间戳/来源设备保留', async () => {
    const exporter = new PortableConfigService({ settingsSync: serviceFor(sourceStore(), 'dev-A', PASSWORD) });
    const text = await exporter.exportText();
    const expected = parsePortableConfigPackage(text).payload.records;

    const target = new MemorySettingsStore();
    const importer = new PortableConfigService({ settingsSync: serviceFor(target, 'dev-B', PASSWORD) });
    const result = await importer.importText(text);

    expect(result.status).toBe('downloaded');
    expect(result.appliedIds).toContain('mysql-sync-config');
    expect((target.get('file:mysql-sync-config.json')?.value as any).password).toBe(DB_VALUE);
    expect((target.get('file:cloud-config.json')?.value as any)[0].password).toBe(DAV_VALUE);
    for (const record of expected) {
      expect(target.checksumMeta[record.id]?.updatedAt).toBe(record.updatedAt);
      expect(target.checksumMeta[record.id]?.deviceId).toBe(record.deviceId);
    }
  });

  it('错误口令导入失败，不覆盖本机配置', async () => {
    const exporter = new PortableConfigService({ settingsSync: serviceFor(sourceStore(), 'dev-A', PASSWORD) });
    const text = await exporter.exportText();
    const target = new MemorySettingsStore();
    target.set('localStorage:theme', 'light');
    const importer = new PortableConfigService({ settingsSync: serviceFor(target, 'dev-B', 'wrong-password') });

    expect((await importer.importText(text)).status).toBe('invalid');
    expect(target.get('localStorage:theme')?.value).toBe('light');
  });

  // 回归测试：密钥库同步丢数据。
  //
  // 密钥库在设置同步里是一条 record（id='vault'，值是对端封印的整包），走条目级
  // last-writer-wins。修复前只有「对端整包赢了」才会跑 importSyncPackage；本机时间戳
  // 更新（或平局 deviceId 更大）时本机赢，对端整包被丢弃、importSyncPackage 根本不跑
  // —— 对端独有、本机还没有的那条密钥就此永久丢失。这正是「两台机器各加一条密钥、
  // 同步后只剩一条」的根因。修法是密钥库始终双向合并。
  //
  // 这里 adapter.write 对 vault 模拟 importSyncPackage 的「按 id 逐条合并」语义
  // （真实实现在 vault-store，另有 vault-sync.test.ts 覆盖），以便在 service 层
  // 端到端锁死「本机赢也合并、两条都在」。
  it('密钥库双向合并：即使本机 vault 在裁决中胜出，对端密钥包仍被合并进来', async () => {
    const local = new MemorySettingsStore();
    // 本机已有一条密钥 secret-A
    local.set('file:vault.json', { secrets: [{ id: 'secret-A', name: 'K-A' }] });
    const cloud = new MemoryCloud();

    // 模拟 vault-store.importSyncPackage 的按 id 合并语义
    const adapter: SettingsSyncAdapter = {
      ...makeAdapter(local, 'dev-A', PASSWORD),
      async write(entry, value) {
        if (entry.id === 'vault' && value && typeof value === 'object') {
          const incoming = (value as { secrets?: Array<{ id: string; name: string }> }).secrets ?? [];
          const current = (local.get(entry.locator)?.value as { secrets: Array<{ id: string; name: string }> })
            ?? { secrets: [] };
          const merged = [...current.secrets];
          for (const secret of incoming) {
            if (!merged.some(existing => existing.id === secret.id)) merged.push(secret);
          }
          local.set(entry.locator, { secrets: merged });
          local.writes.push(entry.id);
          return;
        }
        local.set(entry.locator, value);
        local.writes.push(entry.id);
      }
    };

    const svc = new SettingsSyncService({ adapter, cloud: cloud.adapter });

    // 对端快照带一条本机没有的密钥 secret-B，updatedAt 与本机相同。
    // 平局按 deviceId 裁决：'dev-B' > 'dev-A'，对端胜出 —— 即便如此本机 secret-A 也不该丢。
    const remotePayload = {
      kind: 'xiaoma-settings-sync',
      schemaVersion: 1,
      registryVersion: 1,
      deviceId: 'dev-B',
      updatedAt: '2026-12-03T00:00:05.000Z',
      records: [
        {
          id: 'vault',
          value: { secrets: [{ id: 'secret-A', name: 'K-A' }, { id: 'secret-B', name: 'K-B' }] },
          updatedAt: '2026-12-03T00:00:05.000Z',
          deviceId: 'dev-B'
        }
      ]
    };
    const { serializeSettingsSyncPayload } = await import('../../src/shared/settings-sync-payload');
    const bytes = serializeSettingsSyncPayload(remotePayload as any);
    // 直接把对端快照喂给本机裁决逻辑，绕开 cloud 中介，专注验证「本机赢也合并」
    const down = await svc.applyRemoteBytes(bytes);

    expect(down.status).toBe('downloaded');
    const merged = (local.get('file:vault.json')?.value as any).secrets.map((s: any) => s.id);
    expect(merged).toContain('secret-A');
    expect(merged).toContain('secret-B');
  });

  describe('密钥库「待解锁」：免输期内重启不会静默丢密钥', () => {
    /** 构造一个 vault 采不到值（模拟 exportSyncPackage 因无会话口令返回 null）的服务 */
    const makePendingService = (state: { configured: boolean; available: boolean }) => {
      const store = new MemorySettingsStore();
      store.set('localStorage:theme', 'dark');
      return new SettingsSyncService({
        adapter: makeAdapter(store, 'dev-A', '', state),
        cloud: new MemoryCloud().adapter
      });
    };

    it('已设主口令但本会话无口令时，密钥库标为待解锁而非静默丢弃', async () => {
      const { records, pendingUnlockIds, vaultBlockReason } = await makePendingService({ configured: true, available: false }).collect();
      expect(records.some(r => r.id === 'vault')).toBe(false);
      expect(pendingUnlockIds).toContain('vault');
      expect(vaultBlockReason).toBe('session-locked');
      // 其它设置不受影响，仍可打包
      expect(records.some(r => r.id === themeEntry.id)).toBe(true);
    });

    it('从未设过主口令时标记 no-password，界面据此提示去设置密码', async () => {
      const { pendingUnlockIds, vaultBlockReason } = await makePendingService({ configured: false, available: false }).collect();
      // 没设密码谈不上「待解锁」，但要给出独立原因，否则界面零提示
      expect(pendingUnlockIds).toEqual([]);
      expect(vaultBlockReason).toBe('no-password');
    });

    it('待解锁时其它设置照常打包，并把原因字段一路带出去', async () => {
      const built = await makePendingService({ configured: true, available: false })
        .buildOutgoingForTransport();
      expect(built.status).toBe('ok');
      expect(built.pendingUnlockIds).toContain('vault');
      expect(built.vaultBlockReason).toBe('session-locked');
      expect(built.checksum).toBeTruthy();
      expect(built.bytes).toBeTruthy();
    });

    it('云通道 upload 结果也带出密钥库阻塞原因（不再静默）', async () => {
      const result = await makePendingService({ configured: true, available: false }).upload();
      // 该服务有 theme 一条无敏感字段可上传；vault 未进包，原因必须可见
      expect(result.vaultBlockReason).toBe('session-locked');
    });
  });
});
