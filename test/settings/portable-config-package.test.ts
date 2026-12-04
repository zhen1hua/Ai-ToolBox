/**
 * 用户配置 JSON 包：只搬手动配置，不搬业务数据；敏感字段加密；导入后保留时间戳与来源设备。
 */
import { webcrypto } from 'node:crypto';
import { describe, it, expect, beforeEach } from 'vitest';

import { SettingsSyncService } from '../../src/renderer/lib/services/settings-sync.service';
import { PortableConfigService } from '../../src/renderer/lib/services/portable-config.service';
import { parsePortableConfigPackage } from '../../src/shared/portable-config-package';
import type { SettingsSyncAdapter, CollectedValue } from '../../src/shared/settings-sync-adapter';
import type { SettingsSyncEntry } from '../../src/shared/settings-sync-registry';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

class MemoryStore {
  readonly values = new Map<string, unknown>();
  checksumMeta: Record<string, { checksum: string; updatedAt: string; deviceId?: string }> = {};
  rotated = false;

  set(locator: string, value: unknown): void {
    this.values.set(locator, value);
  }
  get(locator: string): CollectedValue | null {
    if (!this.values.has(locator)) return null;
    return { value: this.values.get(locator)! };
  }
}

function makeAdapter(store: MemoryStore, deviceId: string, password: string): SettingsSyncAdapter {
  return {
    async read(entry: SettingsSyncEntry) { return store.get(entry.locator); },
    async write(entry: SettingsSyncEntry, value: unknown) { store.set(entry.locator, value); },
    getDeviceId() { return deviceId; },
    rotateDeviceId() { store.rotated = true; },
    getPassword() { return password; },
    async getChecksumMeta() { return { ...store.checksumMeta }; },
    async setChecksumMeta(meta) { store.checksumMeta = { ...meta }; }
  };
}

const PASSWORD = 'portable-config-pwd';
const DB_SECRET = 'DB-PWD-SENTINEL-X9';
const WEBDAV_SECRET = 'WEBDAV-PWD-SENTINEL-Y8';

function sourceStore(): MemoryStore {
  const store = new MemoryStore();
  store.set('file:mysql-sync-config.json', {
    host: 'db.example.com', port: 3306, user: 'app', database: 'appdb',
    password: DB_SECRET, workspaceId: 'ws-1', enabled: true
  });
  store.set('file:cloud-config.json', [{
    id: 'dav-1', name: 'NAS', type: 'webdav', enabled: true,
    url: 'https://nas.example.com/dav', username: 'alice', password: WEBDAV_SECRET,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z'
  }]);
  store.set('localStorage:theme', 'dark');
  store.set('localStorage:prompt_library_sort', 'updatedAt');
  return store;
}

function makeService(store: MemoryStore, deviceId: string, password: string): SettingsSyncService {
  return new SettingsSyncService({
    adapter: makeAdapter(store, deviceId, password),
    cloud: { read: async () => null, write: async () => ({}) },
    now: () => new Date('2026-12-04T00:00:00.000Z')
  });
}

describe('用户配置 JSON 包', () => {
  beforeEach(() => useWebCrypto());

  it('包含数据库/WebDAV/习惯设置，且不含业务数据与明文密钥', async () => {
    const service = new PortableConfigService({
      settingsSync: makeService(sourceStore(), 'dev-A', PASSWORD),
      now: () => new Date('2026-12-04T01:00:00.000Z')
    });
    const text = await service.exportText();
    const pkg = parsePortableConfigPackage(text);
    const ids = pkg.payload.records.map(record => record.id);

    expect(ids).toContain('mysql-sync-config');
    expect(ids).toContain('cloud-storage');
    expect(ids).toContain('theme-legacy');
    expect(ids).toContain('prompt-library-sort');

    // 业务数据不进配置包
    for (const key of ['prompts', 'categories', 'aiConfigs', 'promptHistories', 'aiHistory']) {
      expect(Object.prototype.hasOwnProperty.call(pkg, key)).toBe(false);
    }
    expect(text).not.toContain(DB_SECRET);
    expect(text).not.toContain(WEBDAV_SECRET);
    expect(text).toContain('db.example.com');
    expect(text).toContain('nas.example.com');
  });

  it('导入另一台设备：配置还原、时间戳与来源设备保留、本机设备 ID 重置', async () => {
    const source = sourceStore();
    const exporter = new PortableConfigService({
      settingsSync: makeService(source, 'dev-A', PASSWORD),
      now: () => new Date('2026-12-04T01:00:00.000Z')
    });
    const text = await exporter.exportText();
    const expected = parsePortableConfigPackage(text).payload.records;

    const target = new MemoryStore();
    const importer = new PortableConfigService({
      settingsSync: makeService(target, 'dev-B', PASSWORD)
    });
    const result = await importer.importText(text);

    expect(result.status).toBe('downloaded');
    expect(result.appliedIds).toContain('mysql-sync-config');
    expect((target.get('file:mysql-sync-config.json')?.value as any).password).toBe(DB_SECRET);
    expect((target.get('file:cloud-config.json')?.value as any)[0].password).toBe(WEBDAV_SECRET);

    for (const record of expected) {
      expect(target.checksumMeta[record.id]?.updatedAt).toBe(record.updatedAt);
      expect(target.checksumMeta[record.id]?.deviceId).toBe(record.deviceId);
    }
    expect(target.rotated).toBe(true);
  });

  it('错误口令导入失败，不覆盖本机配置', async () => {
    const exporter = new PortableConfigService({
      settingsSync: makeService(sourceStore(), 'dev-A', PASSWORD)
    });
    const text = await exporter.exportText();

    const target = new MemoryStore();
    target.set('localStorage:theme', 'light');
    const importer = new PortableConfigService({
      settingsSync: makeService(target, 'dev-B', 'wrong-password')
    });
    const result = await importer.importText(text);

    expect(result.status).toBe('invalid');
    expect(target.get('localStorage:theme')?.value).toBe('light');
    expect(target.rotated).toBe(false);
  });

  it('非用户配置文件拒绝导入', () => {
    expect(() => parsePortableConfigPackage(JSON.stringify({
      kind: 'xiaoma-backup', schemaVersion: 1, exportedAt: '2026-12-04T00:00:00.000Z',
      registryVersion: 1, prompts: []
    }))).toThrow(/不是小马过河的用户配置文件/);
  });
});
