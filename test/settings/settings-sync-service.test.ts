import { describe, it, expect, beforeEach } from 'vitest';
import { webcrypto } from 'node:crypto';
import { SettingsSyncService } from '../../src/renderer/lib/services/settings-sync.service';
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

function makeAdapter(store: MemorySettingsStore, deviceId: string, password: string): SettingsSyncAdapter {
  return {
    async read(entry: SettingsSyncEntry) { return store.get(entry.locator); },
    async write(entry: SettingsSyncEntry, value: unknown) {
      store.set(entry.locator, value);
      store.writes.push(entry.id);
    },
    getDeviceId() { return deviceId; },
    getPassword() { return password; },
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
    const firstRecords = await svcA.collect();
    const firstTime = firstRecords[0].updatedAt;

    time = new Date('2026-12-03T05:00:00.000Z');
    const secondRecords = await svcA.collect();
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
