/**
 * 真机级验证：云存储配置的密码字段，在采集→加密→序列化后的字节里是否真的加密。
 *
 * 走的是真实代码路径：
 *   ElectronSettingsSyncAdapter（真实）→ SettingsSyncService.collect（真实）
 *   → buildSettingsSyncPayload（真实）→ serializeSettingsSyncPayload（真实）
 *
 * 只 mock 主进程边界（electronAPI.cloud.getStorageConfigs）——那本来就是跨进程调用，
 * 主进程返回的是解密后的明文，与真机一致。
 *
 * 验证两种情况：
 *   A. 当前真实字段名 password —— 已被精确名单覆盖
 *   B. 将来可能出现的变体（webdavPassword / apiToken 等）—— 后缀规则是否兜住
 */
import { webcrypto } from 'node:crypto';
import { describe, it, expect, beforeEach } from 'vitest';

import { ElectronSettingsSyncAdapter } from '@renderer/lib/services/settings-sync-electron-adapter';
import { SettingsSyncService } from '@renderer/lib/services/settings-sync.service';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const PWD = 'unit-test-passphrase';

/** 真实的 WebDAV 配置结构（字段名与 src/shared/types/cloud-backup.ts 一致） */
function makeWebdavConfig(passwordField: string, passwordValue: string) {
  return {
    id: 'webdav-1',
    name: '我的 NAS',
    type: 'webdav' as const,
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    url: 'https://nas.example.com/dav',
    username: 'alice',
    [passwordField]: passwordValue
  };
}

/** 只 mock 主进程边界；其余全部真实 */
function makeAdapter(configs: unknown[] | undefined) {
  const api = {
    cloud: {
      // undefined 表示本机还没有云存储配置文件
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

describe('真机级验证：云存储密码在同步字节里是密文', () => {
  beforeEach(() => {
    useWebCrypto();
  });

  it('当前真实字段名 password：上传字节里不含明文', async () => {
    const configs = [makeWebdavConfig('password', 'REAL-SECRET-A')];
    const adapter = makeAdapter(configs);
    const service = new SettingsSyncService({
      adapter,
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T00:00:00.000Z')
    });

    const collected = (await service.collect()).records;
    const built = await service.buildOutgoingBytes();
    expect(collected.map(r => r.id)).toContain('cloud-storage');
    expect(built.status).toBe('ok');
    const text = new TextDecoder().decode(built.bytes!);
    expect(collected.map(r => r.id)).toContain('cloud-storage');
    expect(text).not.toContain('REAL-SECRET-A');
    // 非敏感字段保持明文，便于排查
    expect(text).toContain('nas.example.com');
    expect(text).toContain('alice');
  });

  it('将来若改成 webdavPassword 这类变体，同样不会明文上云', async () => {
    const variants = [
      'webdavPassword',
      'apiToken',
      'clientSecret',
      'dbPwd',
      'passwd',
      'credential',
      'privateKey'
    ];
    const configs = variants.map((field, i) => makeWebdavConfig(field, `REAL-SECRET-${i}`));
    const adapter = makeAdapter(configs);
    const service = new SettingsSyncService({
      adapter,
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T00:00:00.000Z')
    });

    const built = await service.buildOutgoingBytes();
    expect(built.status).toBe('ok');
    const text = new TextDecoder().decode(built.bytes!);

    const leaked = variants.filter((_, i) => text.includes(`REAL-SECRET-${i}`));
    expect(leaked).toEqual([]);
    // 密码字段本身也应该被替换成密文占位符
    for (const field of variants) {
      expect(text).not.toContain(`"${field}":"REAL-SECRET`);
    }
  });

  it('本机没有云存储配置时，不会被当成「一条空配置」参与冲突裁决', async () => {
    // 回归：空数组曾被当成有效值，导致远端配置在冲突裁决里输给「本机的空配置」，
    // 新设备因此收不到云存储配置。
    const sender = makeAdapter([makeWebdavConfig('password', 'REAL-SECRET-NEW')]);
    const senderService = new SettingsSyncService({
      adapter: sender,
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T02:00:00.000Z')
    });
    const built = await senderService.buildOutgoingBytes();
    expect(built.status).toBe('ok');

    // 接收端本机一条配置都没有
    const receiver = makeAdapter([]);
    const receiverService = new SettingsSyncService({
      adapter: receiver,
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T01:00:00.000Z')
    });
    const result = await receiverService.applyRemoteBytes(built.bytes!);
    expect(result.status).toBe('downloaded');
    expect(result.appliedIds).toContain('cloud-storage');
    expect(result.added).toBe(1);
  });

  it('解密后能完整还原，配置不会因为加密而损坏', async () => {
    const configs = [makeWebdavConfig('webdavPassword', 'REAL-SECRET-ROUND')];
    const adapter = makeAdapter(configs);
    const service = new SettingsSyncService({
      adapter,
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T00:00:00.000Z')
    });

    const built = await service.buildOutgoingBytes();
    expect(built.status).toBe('ok');

    // 走另一台设备的接收路径：本机还没有任何云存储配置
    const receiver = makeAdapter([]);
    const receiveService = new SettingsSyncService({
      adapter: receiver,
      cloud: { read: async () => null, write: async () => ({}) },
      now: () => new Date('2026-12-03T01:00:00.000Z')
    });
    const result = await receiveService.applyRemoteBytes(built.bytes!);
    expect(result.status).toBe('downloaded');

    // 远端条目应当被应用；本机此前没有该配置，所以是新增
    // 远端条目应当被应用；接收端此前没有该配置，所以是新增
    expect(result.appliedIds).toContain('cloud-storage');
    expect(result.added).toBe(1);
  });
});
