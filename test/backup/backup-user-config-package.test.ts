/**
 * 完整备份里的用户配置段：格式往返、旧备份兼容、摘要稳定。
 *
 * 背景：用户拿「完整备份」去换机时，数据库/WebDAV 连接与模型 Key 必须跟着走，
 * 否则导入后连接配置还是空的。
 */
import { describe, it, expect } from 'vitest';

import {
  createBackupPayload,
  readBackupUserConfig,
  type BackupUserConfig
} from '@shared/backup-integrity';
import { digestBackupUserConfig } from '@renderer/lib/services/backup-user-config';

/** 与真实便携包同形状的最小配置段 */
function makeUserConfig(recordCount = 2): BackupUserConfig {
  return {
    format: 'portable-config',
    registryVersion: 3,
    recordCount,
    package: {
      kind: 'xiaoma-portable-config-package',
      schemaVersion: 1,
      registryVersion: 3,
      exportedAt: '2026-12-04T00:00:00.000Z',
      payload: {
        version: 1,
        deviceId: 'dev-A',
        createdAt: '2026-12-04T00:00:00.000Z',
        records: [
          {
            id: 'mysql-sync-config',
            value: { host: 'db.example.com', user: 'sync', database: 'main', password: 'enc:v1:abc' },
            updatedAt: '2026-12-04T00:00:00.000Z',
            deviceId: 'dev-A'
          }
        ]
      }
    }
  };
}

function buildPayload(userConfig?: BackupUserConfig) {
  return createBackupPayload({
    id: 'backup-1',
    name: 'backup-2026-12-04',
    createdAt: '2026-12-04T00:00:00.000Z',
    data: { prompts: [], categories: [] },
    userConfig
  });
}

describe('完整备份携带用户配置', () => {
  it('写入后能原样读回来', () => {
    const config = makeUserConfig();
    const payload = buildPayload(config);
    const read = readBackupUserConfig(payload);
    expect(read).not.toBeNull();
    expect(read?.format).toBe('portable-config');
    expect(read?.recordCount).toBe(2);
    expect((read?.package as any).payload.records[0].id).toBe('mysql-sync-config');
  });

  it('旧备份没有配置段时返回 null，不影响业务数据导入', () => {
    expect(readBackupUserConfig(buildPayload())).toBeNull();
    expect(readBackupUserConfig({ data: { prompts: [] } })).toBeNull();
    expect(readBackupUserConfig(null)).toBeNull();
  });

  it('配置段结构非法时按「没有」处理，不阻断恢复', () => {
    expect(readBackupUserConfig({ userConfig: 'not-an-object' })).toBeNull();
    expect(readBackupUserConfig({ userConfig: { format: 'unknown', package: {} } })).toBeNull();
    expect(readBackupUserConfig({ userConfig: { format: 'portable-config' } })).toBeNull();
  });

  it('配置摘要能区分内容变化，用于判断能否复用旧备份', () => {
    const a = digestBackupUserConfig(makeUserConfig(2));
    const b = digestBackupUserConfig(makeUserConfig(2));
    const c = digestBackupUserConfig(makeUserConfig(3));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(digestBackupUserConfig(null)).toBeNull();
  });
});
