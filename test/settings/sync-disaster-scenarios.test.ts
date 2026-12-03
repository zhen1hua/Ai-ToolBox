/**
 * 同步灾难场景测试（数据准确性专项）。
 *
 * 目标不是验证 happy path，而是证明异常路径下不会出现：
 *   - 半套配置 + 旧元数据
 *   - 旧配置包覆盖新配置
 *   - 静默丢弃高版本配置
 *   - 明文密钥
 * 全部使用内存适配器，不碰真实账号与数据库。
 */
import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SettingsSyncService } from '../../src/renderer/lib/services/settings-sync.service';
import { PortableConfigService } from '../../src/renderer/lib/services/portable-config.service';
import { mergeSettingsSyncRecords } from '../../src/shared/settings-sync-payload';
import {
  findSettingByLocator,
  getSyncableSettings
} from '../../src/shared/settings-sync-registry';
import type {
  SettingsSyncAdapter,
  SettingsSyncCloudAdapter
} from '../../src/shared/settings-sync-adapter';
import type { SettingsSyncEntry } from '../../src/shared/settings-sync-registry';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const CLOUD_LOCATOR = 'file:cloud-config.json';
const THEME_LOCATOR = 'localStorage:theme';
const SORT_LOCATOR = 'localStorage:prompt_library_sort';
const PASSWORD = 'disaster-passphrase-2026';

/** 故意用不会和真实密钥混淆的哨兵值，避免前缀误判 */
const WEBDAV_SECRET = 'SENTINEL-WEBDAV-PWD-7f31';
const API_TOKEN = 'SENTINEL-API-TOKEN-9c42';

class MemoryStore {
  readonly values = new Map<string, unknown>();
  meta: Record<string, { checksum: string; updatedAt: string; deviceId?: string }> = {};
  rotated = 0;
  deviceId: string;
  failWriteOn: string | null = null;

  constructor(deviceId: string) {
    this.deviceId = deviceId;
  }

  get(locator: string): { value: unknown } | null {
    if (!this.values.has(locator)) return null;
    return { value: clone(this.values.get(locator)) };
  }

  set(locator: string, value: unknown): void {
    this.values.set(locator, clone(value));
  }
}

function makeAdapter(store: MemoryStore, password: string | null): SettingsSyncAdapter {
  return {
    async read(entry: SettingsSyncEntry) { return store.get(entry.locator); },
    async write(entry: SettingsSyncEntry, value: unknown) {
      if (store.failWriteOn === entry.locator) {
        throw new Error(`模拟写入失败：${entry.locator}`);
      }
      store.set(entry.locator, value);
    },
    getDeviceId() { return store.deviceId; },
    rotateDeviceId() {
      store.rotated += 1;
      store.deviceId = `rotated-${store.rotated}`;
    },
    getPassword() { return password; },
    async getChecksumMeta() { return clone(store.meta); },
    async setChecksumMeta(meta) { store.meta = clone(meta); }
  };
}

class MemoryCloud implements SettingsSyncCloudAdapter {
  bytes: Uint8Array | null = null;
  async read() { return this.bytes ? new Uint8Array(this.bytes) : null; }
  async write(bytes: Uint8Array) { this.bytes = new Uint8Array(bytes); return {}; }
}

function makeService(
  store: MemoryStore,
  password: string | null,
  cloud: SettingsSyncCloudAdapter = new MemoryCloud(),
  now: () => Date = () => new Date('2026-12-04T10:00:00.000Z')
): SettingsSyncService {
  return new SettingsSyncService({ adapter: makeAdapter(store, password), cloud, now });
}

function seedConfigs(secretNames: Record<string, string> = {}): unknown[] {
  return [{
    id: 'dav-1',
    name: 'NAS',
    type: 'webdav',
    enabled: true,
    url: 'https://nas.example.com/dav',
    username: 'alice',
    password: WEBDAV_SECRET,
    ...secretNames
  }];
}

function sourceStore(): MemoryStore {
  const store = new MemoryStore('dev-source');
  store.set(CLOUD_LOCATOR, seedConfigs());
  store.set(THEME_LOCATOR, 'dark');
  store.set(SORT_LOCATOR, 'updatedAt');
  return store;
}

async function exportPackage(store: MemoryStore, password = PASSWORD): Promise<string> {
  useWebCrypto();
  const service = new PortableConfigService({
    settingsSync: makeService(store, password) as any
  });
  return await service.exportText();
}

function importService(store: MemoryStore, password: string | null = PASSWORD): PortableConfigService {
  return new PortableConfigService({ settingsSync: makeService(store, password) as any });
}

describe('同步灾难场景：配置包', () => {
  it('重复导入同一份包不会产生漂移', async () => {
    const text = await exportPackage(sourceStore());
    const target = new MemoryStore('dev-target');
    const importer = importService(target);

    const first = await importer.importText(text);
    const firstMeta = clone(target.meta);
    const firstValues = clone([...target.values.entries()]);
    const second = await importer.importText(text);

    expect(first.status).toBe('downloaded');
    expect(second.status).toBe('downloaded');
    expect([...target.values.entries()]).toEqual(firstValues);
    expect(target.meta).toEqual(firstMeta);
  });

  it('损坏 / 错版本 / 混入业务数据的包全部拒绝，且本机配置不变', async () => {
    const valid = JSON.parse(await exportPackage(sourceStore()));
    const target = new MemoryStore('dev-target');
    target.set(THEME_LOCATOR, 'light');
    const importer = importService(target);
    const before = clone(target.get(THEME_LOCATOR));

    const badTexts = [
      '{ not json',
      JSON.stringify({ ...valid, kind: 'xiaoma-full-backup' }),
      JSON.stringify({ ...valid, schemaVersion: 2 }),
      JSON.stringify({ ...valid, payload: { ...valid.payload, records: 'oops' } }),
      JSON.stringify({ ...valid, prompts: [{ uuid: 'p-1' }] })
    ];
    for (const text of badTexts) {
      let status = 'threw';
      try {
        status = (await importer.importText(text)).status;
      } catch {
        // 解析层抛错由文件对话框层捕获；这里只要求本机配置一个字都不动
      }
      expect(['invalid', 'threw'], text.slice(0, 40)).toContain(status);
      expect(target.get(THEME_LOCATOR)).toEqual(before);
      expect(target.rotated).toBe(0);
    }
  });

  it('高版本登记表生成的配置包必须拒绝，不能静默丢掉新配置', async () => {
    const pkg = JSON.parse(await exportPackage(sourceStore()));
    pkg.registryVersion = 999;
    const target = new MemoryStore('dev-target');
    target.set(THEME_LOCATOR, 'light');

    let status = 'threw';
    try {
      status = (await importService(target).importText(JSON.stringify(pkg))).status;
    } catch {
      // 解析层拒绝，由文件对话框层捕获并展示错误
    }

    expect(['invalid', 'threw']).toContain(status);
    expect(target.get(THEME_LOCATOR)?.value).toBe('light');
    expect(target.rotated).toBe(0);
  });

  it('写入中途失败时不能留下半套配置', async () => {
    const text = await exportPackage(sourceStore());
    const target = new MemoryStore('dev-target');
    target.set(THEME_LOCATOR, 'light');
    target.set(SORT_LOCATOR, 'createdAt');
    // 让第二个条目写入失败：当前实现逐条写，会留下第一条已改、第二条未改
    const failingEntry = findSettingByLocator(SORT_LOCATOR)!;
    target.failWriteOn = failingEntry.locator;

    let result: Awaited<ReturnType<PortableConfigService['importText']>> | null = null;
    let threw = false;
    try {
      result = await importService(target).importText(text);
    } catch {
      threw = true;
    }

    expect(threw, '导入失败必须以结构化结果返回，不能把异常抛给界面').toBe(false);
    expect(result?.status).not.toBe('downloaded');
    // 要么全改，要么全不改；绝不能一半 dark 一半 createdAt
    const theme = target.get(THEME_LOCATOR)?.value;
    const sort = target.get(SORT_LOCATOR)?.value;
    expect(theme === 'dark' && sort === 'createdAt').toBe(false);
    expect(target.rotated).toBe(0);
  });

  it('导入只含部分条目的旧包时，不能清掉其余条目的改动元数据', async () => {
    const source = new MemoryStore('dev-source');
    source.set(THEME_LOCATOR, 'dark');
    const text = await exportPackage(source);

    const target = new MemoryStore('dev-target');
    target.set(THEME_LOCATOR, 'light');
    target.set(SORT_LOCATOR, 'createdAt');
    await makeService(target, PASSWORD).upload();
    const sortMetaBefore = clone(target.meta[findSettingByLocator(SORT_LOCATOR)!.id]);

    await importService(target).importText(text);

    expect(target.meta[findSettingByLocator(SORT_LOCATOR)!.id]).toEqual(sortMetaBefore);
  });

  it('时间戳相同时 deviceId 平局裁决必须收敛', () => {
    const id = findSettingByLocator(THEME_LOCATOR)!.id;
    const t = '2026-12-04T10:00:00.000Z';
    const a = { id, value: 'A', updatedAt: t, deviceId: 'dev-A' };
    const b = { id, value: 'B', updatedAt: t, deviceId: 'dev-B' };

    const ab = mergeSettingsSyncRecords([a], [b]).records.find(r => r.id === id)?.value;
    const ba = mergeSettingsSyncRecords([b], [a]).records.find(r => r.id === id)?.value;

    expect(ab).toBe(ba);
  });

  it('新增命名的敏感字段仍不得明文落盘', async () => {
    const store = new MemoryStore('dev-source');
    store.set(CLOUD_LOCATOR, seedConfigs({
      apiToken: API_TOKEN,
      clientSecret: 'SENTINEL-CLIENT-SECRET-3a11',
      webdavPassword: 'SENTINEL-WEBDAV-PWD-8b77'
    }));
    const text = await exportPackage(store);

    expect(text).toContain('enc:v1:');
    for (const secret of [API_TOKEN, 'SENTINEL-CLIENT-SECRET-3a11', 'SENTINEL-WEBDAV-PWD-8b77', WEBDAV_SECRET]) {
      expect(text, `明文泄露：${secret}`).not.toContain(secret);
    }
  });

  it('所有 sync 条目都必须能被配置包采集，没有漏网条目', async () => {
    const store = new MemoryStore('dev-source');
    for (const entry of getSyncableSettings()) {
      store.set(entry.locator, { syncProbe: entry.id });
    }
    const text = await exportPackage(store);
    const payload = JSON.parse(text).payload as { records: Array<{ id: string }> };
    const exportedIds = payload.records.map(record => record.id);

    for (const entry of getSyncableSettings()) {
      expect(exportedIds, `新增配置 ${entry.id} 未进入配置包`).toContain(entry.id);
    }
  });
});

describe('同步灾难场景：JSON 配置包与云通道交叉', () => {
  it('导入旧包后云上较新的配置仍然胜出', async () => {
    const cloud = new MemoryCloud();
    const clockA = () => new Date('2026-12-04T10:00:00.000Z');
    const clockB = () => new Date('2026-12-04T12:00:00.000Z');

    const source = new MemoryStore('dev-source');
    source.set(THEME_LOCATOR, 'dark');
    const text = await exportPackage(source, PASSWORD);

    // B 导入后做了修改并上传
    const b = new MemoryStore('dev-B');
    await importService(b).importText(text);
    b.set(THEME_LOCATOR, 'blue');
    const serviceB = makeService(b, PASSWORD, cloud, clockB);
    await serviceB.upload();

    // A 导入旧包后下载云端
    const a = new MemoryStore('dev-A');
    await importService(a).importText(text);
    const result = await makeService(a, PASSWORD, cloud, clockA).download();

    expect(result.status).toBe('downloaded');
    expect(a.get(THEME_LOCATOR)?.value).toBe('blue');
  });
});
