/**
 * 生成一份真实的「设置同步上传字节」样本文件，供人工核对。
 *
 * 用法：node_modules/.bin/vitest run test/settings/settings-sync-secret-sample.test.ts
 * 产物：tmp/settings-sync-upload-sample.json
 *
 * 该文件就是「云端 settings-sync/payload.json」的真实内容（未加密部分可直接看），
 * 用户可以打开确认：密码字段是 enc:v1: 开头的密文，而不是明文。
 */
import { webcrypto } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, it, expect, beforeEach } from 'vitest';

import { ElectronSettingsSyncAdapter } from '@renderer/lib/services/settings-sync-electron-adapter';
import { SettingsSyncService } from '@renderer/lib/services/settings-sync.service';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const PWD = 'sample-passphrase';

function makeAdapter(configs: unknown[]) {
  const api = {
    cloud: {
      getStorageConfigs: async () => configs,
      addStorageConfig: async () => ({}),
      updateStorageConfig: async () => ({})
    },
    mysqlSync: { getConfigForSync: async () => null, saveConfig: async () => ({}) },
    // 密钥库这条同步项由主进程整包封印后返回；这里没有口令，按「本机没有该设置」处理
    vault: { exportSyncPackage: async () => null, importSyncPackage: async () => ({}) },
    preferences: { get: async () => ({}), set: async () => {} },
    data: { getBackupPassword: async () => PWD }
  } as never;

  const appSettings = {
    getSettingByKey: async () => null,
    setStringValue: async () => ({}),
    setBooleanValue: async () => ({}),
    setNumberValue: async () => ({}),
    setJsonValue: async () => ({})
  } as never;

  return new ElectronSettingsSyncAdapter({
    electronAPI: api,
    appSettings,
    getMeta: async () => ({}),
    setMeta: async () => {}
  });
}

describe('生成上传字节样本', () => {
  beforeEach(() => {
    useWebCrypto();
  });

  it('写出样本文件', async () => {
    const configs = [
      {
        id: 'webdav-1',
        name: '我的 NAS',
        type: 'webdav' as const,
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        url: 'https://nas.example.com/dav',
        username: 'alice',
        password: 'SAMPLE-PLAINTEXT-PASSWORD'
      },
      {
        // 变体命名：将来若字段改名，也必须加密
        id: 'webdav-2',
        name: '备用 NAS',
        type: 'webdav' as const,
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        url: 'https://backup.example.com/dav',
        username: 'bob',
        webdavPassword: 'SAMPLE-VARIANT-PASSWORD'
      }
    ];

    const service = new SettingsSyncService({
      adapter: makeAdapter(configs),
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T00:00:00.000Z')
    });

    const built = await service.buildOutgoingBytes();
    expect(built.status).toBe('ok');

    const text = new TextDecoder().decode(built.bytes!);
    mkdirSync('tmp', { recursive: true });
    writeFileSync('tmp/settings-sync-upload-sample.json', text, 'utf-8');

    // 人工核对用的关键结论
    expect(text).not.toContain('SAMPLE-PLAINTEXT-PASSWORD');
    expect(text).not.toContain('SAMPLE-VARIANT-PASSWORD');
    expect(text).toContain('enc:v1:');
    expect(text).toContain('nas.example.com');
  });
});
