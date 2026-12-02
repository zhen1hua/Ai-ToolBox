import { createStableChecksum } from './data-checksum';
import { isBackupScope, type BackupScope } from './backup-scope';
import {
  readBackupEncryption,
  type BackupEncryptionMeta
} from './backup-crypto';

export const BACKUP_PAYLOAD_SCHEMA_VERSION = 1;

export type BackupType = 'manual' | 'automatic';

export interface BackupMetadata {
  backupType?: BackupType;
  trigger?: string;
  deviceId?: string;
  dataChecksum?: string;
  /** 备份包含的业务组范围；缺省表示完整备份（旧备份兼容） */
  scope?: BackupScope;
  /** 敏感字段加密元数据；缺省表示旧版明文备份 */
  encryption?: BackupEncryptionMeta;
  /**
   * 备份文件同步：本机单调递增的序号。同一台机器连续两次备份时递增，
   * 与 createdAt 一起用来判断哪份备份更新（时钟不可靠，序号才是因果信号）。
   */
  syncCounter?: number;
}

export interface BackupPayload<TData = any> {
  schemaVersion: typeof BACKUP_PAYLOAD_SCHEMA_VERSION;
  id: string;
  name: string;
  description?: string;
  createdAt: string;
  size?: number;
  data: TData;
  checksum: string;
  checksumAlgorithm: 'fnv1a32';
  backupType?: BackupType;
  trigger?: string;
  deviceId?: string;
  dataChecksum?: string;
  scope?: BackupScope;
  encryption?: BackupEncryptionMeta;
  syncCounter?: number;
}

export interface ParsedBackupPayload<TData = any> {
  payload: BackupPayload<TData> | LegacyBackupPayload<TData>;
  data: TData;
  checksum?: string;
  legacy: boolean;
}

interface LegacyBackupPayload<TData = any> {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
  size?: number;
  data: TData;
  checksum?: string;
  checksumAlgorithm?: string;
  schemaVersion?: number;
  [key: string]: any;
}

export function createBackupPayload<TData>(
  input: {
    id: string;
    name: string;
    description?: string;
    createdAt: string;
    data: TData;
  } & BackupMetadata
): BackupPayload<TData> {
  return {
    schemaVersion: BACKUP_PAYLOAD_SCHEMA_VERSION,
    id: input.id,
    name: input.name,
    description: input.description,
    createdAt: input.createdAt,
    data: input.data,
    checksum: createBackupDataChecksum(input.data),
    checksumAlgorithm: 'fnv1a32',
    backupType: input.backupType,
    trigger: input.trigger,
    deviceId: input.deviceId,
      dataChecksum: input.dataChecksum,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.encryption ? { encryption: input.encryption } : {}),
      ...(input.syncCounter !== undefined ? { syncCounter: input.syncCounter } : {})
  };
}

export function createBackupDataChecksum(data: any): string {
  return createStableChecksum(data);
}

export function parseBackupPayload<TData = any>(value: unknown): ParsedBackupPayload<TData> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('备份文件格式无效');
  }

  const payload = value as LegacyBackupPayload<TData>;
  if (!('data' in payload) || payload.data === undefined || payload.data === null) {
    throw new Error('备份文件缺少 data 字段');
  }

  // scope 是可选元数据：结构非法时不当成错误，仅去掉它，让消费方回退到按字段推断。
  // 这样旧备份（无 scope）和第三方生成的备份都能正常解析。
  if ('scope' in payload && !isBackupScope(payload.scope)) {
    delete payload.scope;
  }

  // encryption 存在但结构非法时不能静默当明文处理：否则加密备份会被当成明文导入，
  // 把密文占位符写进数据库。这里显式报错，让用户知道备份格式有问题。
  if (payload.encryption !== undefined && !readBackupEncryption(payload)) {
    throw new Error('备份的加密信息无效，无法读取');
  }

  if (typeof payload.id !== 'string' || !payload.id) {
    throw new Error('备份文件缺少 id 字段');
  }

  if (typeof payload.name !== 'string' || !payload.name) {
    throw new Error('备份文件缺少 name 字段');
  }

  if (typeof payload.createdAt !== 'string' || !payload.createdAt) {
    throw new Error('备份文件缺少 createdAt 字段');
  }

  if (payload.schemaVersion !== undefined && payload.schemaVersion !== BACKUP_PAYLOAD_SCHEMA_VERSION) {
    throw new Error(`不支持的备份格式版本: ${payload.schemaVersion}`);
  }

  if (payload.checksum !== undefined) {
    if (typeof payload.checksum !== 'string' || !payload.checksum) {
      throw new Error('备份文件校验码无效');
    }

    const actualChecksum = createBackupDataChecksum(payload.data);
    if (payload.checksum !== actualChecksum) {
      throw new Error('备份数据校验失败，文件可能已损坏或未完整同步');
    }
  }

  return {
    payload,
    data: payload.data,
    checksum: payload.checksum,
    legacy: payload.checksum === undefined
  };
}

export function unwrapBackupData<TData = any>(value: unknown): TData {
  if (isBackupPayload(value)) {
    return parseBackupPayload<TData>(value).data;
  }

  return value as TData;
}

export function isBackupPayload(value: unknown): boolean {
  return !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'data' in value &&
    ('checksum' in value || 'schemaVersion' in value || 'createdAt' in value);
}
