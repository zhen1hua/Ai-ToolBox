import { describe, it, expect } from 'vitest';
import { webcrypto } from 'node:crypto';
import {
  buildSettingsSyncPayload,
  parseSettingsSyncPayload,
  validateSettingsSyncPayloadStructure,
  validateSecretFieldsCovered,
  createSettingChecksum,
  mergeSettingsSyncRecords,
  serializeSettingsSyncPayload,
  deserializeSettingsSyncPayload,
  SETTINGS_SYNC_OBJECT_PATH,
  type SettingSyncRecord
} from '../../src/shared/settings-sync-payload';
import { encryptBackupData } from '../../src/shared/backup-crypto';

// test/setup.ts 的 beforeEach 会把 crypto 换成只有 getRandomValues 的假对象，
// 加密测试必须在用例内部重新装回完整 webcrypto（含 subtle）。
function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const TEST_PASSWORD = 'shared-pass-123456';

function rec(id: string, value: unknown, updatedAt: string, deviceId: string): SettingSyncRecord {
  return { id, value, updatedAt, deviceId };
}

describe('settings-sync-payload 加密往返', () => {
  it('登记表所有 sync 条目的 secretFields 都被加密器识别', () => {
    expect(validateSecretFieldsCovered()).toEqual([]);
  });

  it('云端路径是独立于数据同步 engine 的 settings-sync 对象', () => {
    expect(SETTINGS_SYNC_OBJECT_PATH).toContain('settings-sync/');
    expect(SETTINGS_SYNC_OBJECT_PATH).not.toContain('snapshot');
  });

  it('敏感字段加密后不再以明文出现，正确口令能还原', async () => {
    useWebCrypto();
    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A',
      password: TEST_PASSWORD,
      records: [
        rec('mysql-sync-config', {
          host: '192.168.1.10', port: 3306, user: 'root', database: 'app',
          password: 'super-secret-db-pwd', workspaceId: 'ws-1', tablePrefix: 'xiaoma_', enabled: true
        }, '2026-12-03T00:00:00.000Z', 'dev-A'),
        rec('theme-legacy', 'dark', '2026-12-03T00:00:00.000Z', 'dev-A')
      ]
    });

    const json = JSON.stringify(payload);
    expect(json).toContain('192.168.1.10'); // 非敏感字段明文
    expect(json).not.toContain('super-secret-db-pwd'); // 密码已加密
    expect(payload.encryption).toBeDefined();
    expect(payload.encryption!.fieldCount).toBe(1);

    const plain = await parseSettingsSyncPayload(payload, TEST_PASSWORD);
    expect((plain.records[0].value as any).password).toBe('super-secret-db-pwd');
    expect((plain.records[1].value)).toBe('dark');
  });

  it('多个敏感字段分别加密，数量与 fieldCount 一致', async () => {
    useWebCrypto();
    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A', password: TEST_PASSWORD,
      records: [
        rec('cloud-storage', { configs: [
          { id: 'c1', password: 'webdav-pwd-1' },
          { id: 'c2', password: 'webdav-pwd-2' }
        ] }, '2026-12-03T00:00:00.000Z', 'dev-A'),
        rec('web-cloud-storage', [{ id: 'c3', password: 'web-pwd-3' }], '2026-12-03T00:00:00.000Z', 'dev-A')
      ]
    });
    expect(payload.encryption!.fieldCount).toBe(3);
    const plain = await parseSettingsSyncPayload(payload, TEST_PASSWORD);
    expect((plain.records[0].value as any).configs[0].password).toBe('webdav-pwd-1');
    expect((plain.records[1].value as any)[0].password).toBe('web-pwd-3');
  });

  it('密钥库记录的内层密文不能被外层当成自己的字段解密', async () => {
    useWebCrypto();
    // 密钥库跨设备封包自带一份 encryption/salt：{ encryption, sealedValue: 'enc:v1:...' }
    // 外层若遍历进去拿自己的 key 解它，AES-GCM 必然认证失败，整份 payload 会被
    // 误判成「口令错误」——这正是云端配置永远 invalid 的根因。
    const vaultPackage = await encryptBackupData(
      { plaintextSecret: JSON.stringify({ keys: [{ id: 'k1', value: 'sk-live' }] }) },
      TEST_PASSWORD,
      { shouldEncrypt: key => key === 'plaintextSecret' }
    );
    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A',
      password: TEST_PASSWORD,
      records: [
        rec('vault', {
          encryption: vaultPackage.encryption,
          sealedValue: (vaultPackage.data as any).plaintextSecret
        }, '2026-12-12T00:00:00.000Z', 'dev-A'),
        rec('mysql-sync-config', { host: 'h', user: 'u', database: 'd', password: 'db-pwd' },
          '2026-12-12T00:00:00.000Z', 'dev-A')
      ]
    });

    // 外层只认自己加密的那 1 个字段，内层密文整块跳过
    expect(payload.encryption!.fieldCount).toBe(1);
    const plain = await parseSettingsSyncPayload(payload, TEST_PASSWORD);
    // 记录按 id 排序，先取到对应记录再断言
    const plainVault = plain.records.find(record => record.id === 'vault');
    const plainMysql = plain.records.find(record => record.id === 'mysql-sync-config');
    expect((plainVault?.value as any).sealedValue).toBe((vaultPackage.data as any).plaintextSecret);
    expect((plainMysql?.value as any).password).toBe('db-pwd');
  });

  it('错误口令解密失败', async () => {
    useWebCrypto();
    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A', password: TEST_PASSWORD,
      records: [rec('mysql-sync-config', { password: 'x' }, '2026-12-03T00:00:00.000Z', 'dev-A')]
    });
    await expect(parseSettingsSyncPayload(payload, 'wrong-password')).rejects.toThrow();
  });

  it('拒绝上传非 sync 策略的条目（机器专属字段防泄漏）', async () => {
    useWebCrypto();
    await expect(buildSettingsSyncPayload({
      deviceId: 'dev-A', password: TEST_PASSWORD,
      records: [rec('setting-backup-directory', '/Users/me/project', '2026-12-03T00:00:00.000Z', 'dev-A')]
    })).rejects.toThrow(/不在可同步登记表/);
  });

  it('每次加密 salt/iv 随机，但明文 checksum 稳定（用于改动检测）', async () => {
    useWebCrypto();
    const value = { password: 'p', host: 'h' };
    const a = await buildSettingsSyncPayload({
      deviceId: 'dev-A', password: TEST_PASSWORD,
      records: [rec('mysql-sync-config', value, '2026-12-03T00:00:00.000Z', 'dev-A')]
    });
    const b = await buildSettingsSyncPayload({
      deviceId: 'dev-A', password: TEST_PASSWORD,
      records: [rec('mysql-sync-config', value, '2026-12-03T00:00:00.000Z', 'dev-A')]
    });
    expect(JSON.stringify(a.records[0].value)).not.toBe(JSON.stringify(b.records[0].value));
    expect(createSettingChecksum(value)).toBe(createSettingChecksum({ password: 'p', host: 'h' }));
    expect(createSettingChecksum(value)).not.toBe(createSettingChecksum({ password: 'changed', host: 'h' }));
  });
});

describe('settings-sync-payload 结构校验与序列化', () => {
  it('序列化到字节再反序列化不丢失', async () => {
    useWebCrypto();
    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A', password: TEST_PASSWORD,
      records: [rec('theme-legacy', 'light', '2026-12-03T00:00:00.000Z', 'dev-A')]
    });
    const restored = deserializeSettingsSyncPayload(serializeSettingsSyncPayload(payload));
    expect(validateSettingsSyncPayloadStructure(restored).valid).toBe(true);
    const plain = await parseSettingsSyncPayload(restored, TEST_PASSWORD);
    expect(plain.records[0].value).toBe('light');
  });

  it('拒绝非法结构', () => {
    expect(validateSettingsSyncPayloadStructure(null).valid).toBe(false);
    expect(validateSettingsSyncPayloadStructure({ kind: 'wrong' }).valid).toBe(false);
    expect(validateSettingsSyncPayloadStructure({
      kind: 'xiaoma-settings-sync', schemaVersion: 1, deviceId: 'd', updatedAt: 't', registryVersion: 1,
      records: [rec('theme-legacy', 'x', 't', 'd'), rec('theme-legacy', 'y', 't', 'd')]
    }).valid).toBe(false); // 重复 id
  });
});

describe('settings-sync-payload 冲突裁决', () => {
  it('时间戳新的胜出', () => {
    const local = [rec('theme-legacy', 'local-dark', '2026-12-03T00:00:00.000Z', 'dev-B')];
    const remote = [rec('theme-legacy', 'remote-light', '2026-12-03T01:00:00.000Z', 'dev-A')];
    const result = mergeSettingsSyncRecords(local, remote);
    expect(result.appliedIds).toContain('theme-legacy');
    expect(result.records[0].value).toBe('remote-light');
    expect(result.updated).toBe(1);
  });

  it('时间相同按 deviceId 字典序大者胜出', () => {
    const t = '2026-12-03T00:00:00.000Z';
    const local = [rec('theme-legacy', 'local', t, 'dev-B')];
    const remote = [rec('theme-legacy', 'remote', t, 'dev-A')];
    const result = mergeSettingsSyncRecords(local, remote);
    expect(result.records[0].value).toBe('local'); // B > A
    expect(result.kept).toBe(1);
  });

  it('本地独有条目保留，远端独有条目应用', () => {
    const local = [rec('prompt-display-mode', 'card', '2026-12-03T00:00:00.000Z', 'dev-B')];
    const remote = [rec('locale', 'zh-CN', '2026-12-03T00:00:00.000Z', 'dev-A')];
    const result = mergeSettingsSyncRecords(local, remote);
    expect(result.localOnly).toBe(1);
    expect(result.added).toBe(1);
    expect(result.records.map(r => r.id).sort()).toEqual(['locale', 'prompt-display-mode']);
  });

  it('机器专属条目即使混入也不参与合并', () => {
    const local = [rec('setting-backup-device-id', 'local-id', '2026-12-03T00:00:00.000Z', 'dev-B')];
    const remote = [rec('setting-backup-device-id', 'remote-id', '2026-12-03T01:00:00.000Z', 'dev-A')];
    const result = mergeSettingsSyncRecords(local, remote);
    expect(result.records).toHaveLength(0);
  });
});
