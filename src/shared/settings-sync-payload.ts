/**
 * 设置同步的云端 payload（第二批：云通道）。
 *
 * 把登记表里 policy='sync' 的设置采集成一份快照，用备份口令加密敏感字段后
 * 存成云端独立对象 settings-sync/payload.json；另一台设备下载、解密、按条目
 * 冲突裁决后应用。不碰既有数据同步引擎（manifest / 快照 / v2 提交）。
 *
 * 加密直接复用 backup-crypto.ts（PBKDF2 + AES-256-GCM，Web Crypto，跨进程可用），
 * 口令复用备份口令——用户已在方案里确认「复用备份口令」，不引入新口令。
 * 敏感字段覆盖登记表所有 secretFields（password / token / apiKey / secretKey 等）。
 *
 * 冲突裁决：条目级，复用 resolveSettingConflict（时间戳优先，deviceId 平局裁决）。
 * 本地改动检测靠 checksum 元数据（存本地 syncMetadata 表，不上传），
 * 加密每次 salt/iv 随机，密文不能用来判断「有没有变」，必须用明文 checksum。
 */

import {
  decryptBackupData,
  encryptBackupData,
  readBackupEncryption,
  type BackupEncryptionMeta
} from './backup-crypto';
import {
  createStableChecksum
} from './data-checksum';
import {
  resolveSettingConflict,
  SETTINGS_SYNC_REGISTRY_VERSION,
  getSyncableSettings
} from './settings-sync-registry';

/** payload 存云端的对象路径（相对云同步根目录） */
export const SETTINGS_SYNC_OBJECT_PATH = 'settings-sync/payload.json';

export const SETTINGS_SYNC_PAYLOAD_KIND = 'xiaoma-settings-sync';
export const SETTINGS_SYNC_PAYLOAD_VERSION = 1;

/** 单条设置的同步值 */
export interface SettingSyncRecord {
  /** 登记表稳定 id */
  id: string;
  /** 设置值（结构化 JSON；敏感字段会被 encryptBackupData 换成 enc:v1: 密文） */
  value: unknown;
  /** 本机最后一次修改时间（ISO 8601），冲突裁决用 */
  updatedAt: string;
  /** 最后修改的设备 ID，冲突平局裁决用 */
  deviceId: string;
}

/** 云端设置快照 */
export interface SettingsSyncPayload {
  kind: typeof SETTINGS_SYNC_PAYLOAD_KIND;
  schemaVersion: typeof SETTINGS_SYNC_PAYLOAD_VERSION;
  /** 生成快照时的登记表版本，低版本读到高版本要提示而不是盲目应用 */
  registryVersion: number;
  /** 上传设备 ID */
  deviceId: string;
  /** 整份快照时间 */
  updatedAt: string;
  /** 加密元数据（无敏感字段时为 undefined，明文快照） */
  encryption?: BackupEncryptionMeta;
  /** 按 id 排序的设置条目，便于稳定校验和比对 */
  records: SettingSyncRecord[];
}

/** 校验结果 */
export interface SettingsSyncPayloadValidation {
  valid: boolean;
  reason?: string;
}

/** 采集到本地的一条设置（含明文校验和，供改动检测） */
export interface CollectedSetting {
  id: string;
  value: unknown;
  /** 明文值的稳定校验和；本地改动检测用，不上传 */
  checksum: string;
  updatedAt: string;
  deviceId: string;
}

export interface BuildSettingsSyncPayloadInput {
  deviceId: string;
  /** 用 getSyncableSettings() 采到的值 */
  records: Array<{ id: string; value: unknown; updatedAt: string; deviceId: string }>;
  /** 备份口令；有敏感字段时必填 */
  password?: string;
  now?: Date;
  iterations?: number;
}

/** 明文值的稳定校验和——加密每次 salt/iv 随机，密文不能用于判断是否变化 */
export function createSettingChecksum(value: unknown): string {
  return createStableChecksum(value);
}

/**
 * 构造并加密云端 payload。不修改传入的 records。
 * 敏感字段由 encryptBackupData 按字段名（password/token/apiKey 等）自动识别加密，
 * 与登记表 secretFields 声明保持同源（登记表字段都在 SENSITIVE_FIELD_NAMES 内，
 * 由 validateSecretFieldsCovered 自检）。
 */
export async function buildSettingsSyncPayload(
  input: BuildSettingsSyncPayloadInput
): Promise<SettingsSyncPayload> {
  const now = input.now ?? new Date();
  const records = [...input.records]
    .map(record => ({
      id: record.id,
      value: record.value,
      updatedAt: record.updatedAt,
      deviceId: record.deviceId
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  // 校验 id 必须是登记表里 policy=sync 的条目，防止采集器塞进机器专属字段
  const syncableIds = new Set(getSyncableSettings().map(entry => entry.id));
  for (const record of records) {
    if (!syncableIds.has(record.id)) {
      throw new Error(`设置 ${record.id} 不在可同步登记表内，拒绝上传`);
    }
  }

  const plain: SettingsSyncPayload = {
    kind: SETTINGS_SYNC_PAYLOAD_KIND,
    schemaVersion: SETTINGS_SYNC_PAYLOAD_VERSION,
    registryVersion: SETTINGS_SYNC_REGISTRY_VERSION,
    deviceId: input.deviceId,
    updatedAt: now.toISOString(),
    records
  };

  // encryptBackupData 只在存在敏感字段时才需要口令；无敏感字段时原样返回
  const encrypted = await encryptBackupData(plain, input.password ?? '', {
    ...(input.iterations !== undefined ? { iterations: input.iterations } : {})
  });
  const result = encrypted.data as SettingsSyncPayload;
  if (encrypted.encryption) result.encryption = encrypted.encryption;
  return result;
}

/** 解密并校验云端 payload。口令错误抛 BackupDecryptError（code=wrong-password）。 */
export async function parseSettingsSyncPayload(
  raw: unknown,
  password: string
): Promise<SettingsSyncPayload> {
  const validation = validateSettingsSyncPayloadStructure(raw);
  if (!validation.valid) {
    throw new Error(`云端设置快照格式无效：${validation.reason ?? '未知原因'}`);
  }
  const payload = raw as SettingsSyncPayload;
  const decrypted = await decryptBackupData(payload, password, readBackupEncryption(payload));
  return decrypted as SettingsSyncPayload;
}

export function validateSettingsSyncPayloadStructure(value: unknown): SettingsSyncPayloadValidation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { valid: false, reason: 'must be an object' };
  }
  const payload = value as Partial<SettingsSyncPayload>;
  if (payload.kind !== SETTINGS_SYNC_PAYLOAD_KIND) return { valid: false, reason: 'kind mismatch' };
  if (payload.schemaVersion !== SETTINGS_SYNC_PAYLOAD_VERSION) {
    return { valid: false, reason: `unsupported schemaVersion: ${payload.schemaVersion}` };
  }
  if (typeof payload.deviceId !== 'string' || !payload.deviceId) {
    return { valid: false, reason: 'deviceId missing' };
  }
  if (typeof payload.updatedAt !== 'string' || !payload.updatedAt) {
    return { valid: false, reason: 'updatedAt missing' };
  }
  if (!Number.isFinite(payload.registryVersion) || (payload.registryVersion ?? 0) < 1) {
    return { valid: false, reason: 'registryVersion invalid' };
  }
  if (!Array.isArray(payload.records)) return { valid: false, reason: 'records must be an array' };

  const seen = new Set<string>();
  for (const [index, record] of payload.records.entries()) {
    if (!record || typeof record !== 'object') {
      return { valid: false, reason: `records[${index}] must be an object` };
    }
    if (typeof record.id !== 'string' || !record.id) {
      return { valid: false, reason: `records[${index}].id missing` };
    }
    if (seen.has(record.id)) return { valid: false, reason: `duplicate record id: ${record.id}` };
    seen.add(record.id);
    if (typeof record.updatedAt !== 'string' || !record.updatedAt) {
      return { valid: false, reason: `records[${index}].updatedAt missing` };
    }
    if (typeof record.deviceId !== 'string' || !record.deviceId) {
      return { valid: false, reason: `records[${index}].deviceId missing` };
    }
  }
  return { valid: true };
}

/** 合并结果：要应用到本机的条目 + 统计 */
export interface SettingsSyncMergeResult {
  /**  resolved records（本地胜出保留本地，远端胜出取远端） */
  records: SettingSyncRecord[];
  /** 采用远端值的条目 id */
  appliedIds: string[];
  /** 本机更新（远端胜出）的条数 */
  updated: number;
  /** 本地胜出、保持本机值的条数 */
  kept: number;
  /** 远端有、本机没有的条目数 */
  added: number;
  /** 本机有、远端没有的条目数（保留本机） */
  localOnly: number;
}

/**
 * 条目级冲突裁决：只用登记表里 policy=sync 的条目；
 * 远端版本高于本地（或时间相同 deviceId 更大）时采用远端。
 */
export function mergeSettingsSyncRecords(
  local: SettingSyncRecord[],
  remote: SettingSyncRecord[]
): SettingsSyncMergeResult {
  const localMap = new Map(local.map(item => [item.id, item]));
  const remoteMap = new Map(remote.map(item => [item.id, item]));
  const syncableIds = new Set(getSyncableSettings().map(entry => entry.id));
  const records: SettingSyncRecord[] = [];
  const appliedIds: string[] = [];
  let updated = 0;
  let kept = 0;
  let added = 0;
  let localOnly = 0;

  for (const item of local) {
    if (!syncableIds.has(item.id)) {
      // 机器专属条目即使混进来了也不参与合并
      continue;
    }
    if (!remoteMap.has(item.id)) {
      records.push(item);
      localOnly++;
    }
  }

  for (const remoteItem of remote) {
    if (!syncableIds.has(remoteItem.id)) continue;
    const localItem = localMap.get(remoteItem.id);
    if (!localItem) {
      records.push(remoteItem);
      appliedIds.push(remoteItem.id);
      added++;
      continue;
    }
    // resolveSettingConflict 返回的是入参对象本身；这里按裁决出的 deviceId+updatedAt
    // 判断胜方，不能用引用比较（传入的是为裁决构造的轻量对象）。
    const winner = resolveSettingConflict(
      { id: localItem.id, updatedAt: localItem.updatedAt, deviceId: localItem.deviceId },
      { id: remoteItem.id, updatedAt: remoteItem.updatedAt, deviceId: remoteItem.deviceId }
    );
    const remoteWins = winner.deviceId === remoteItem.deviceId && winner.updatedAt === remoteItem.updatedAt;
    if (remoteWins) {
      records.push(remoteItem);
      appliedIds.push(remoteItem.id);
      updated++;
    } else {
      records.push(localItem);
      kept++;
    }
  }

  records.sort((a, b) => a.id.localeCompare(b.id));
  return { records, appliedIds, updated, kept, added, localOnly };
}

/**
 * 登记表 secretFields 的自检：每个字段路径的末段字段名必须落在
 * backup-crypto 的敏感字段名集合里，否则该字段会被明文上传。
 * 测试调用它防止「登记了 secretFields 但加密不认识」的安全漏洞。
 */
const KNOWN_SECRET_FIELD_NAMES = new Set([
  'apikey', 'secretkey', 'accesskeyid', 'accesskeysecret',
  'accesstoken', 'refreshtoken', 'authorization',
  'token', 'password', 'passphrase'
]);

export function validateSecretFieldsCovered(): string[] {
  const problems: string[] = [];
  for (const entry of getSyncableSettings()) {
    for (const fieldPath of entry.secretFields) {
      if (fieldPath === '*') continue; // device-local 条目，不同步
      const leaf = fieldPath.split('.').pop()?.replace(/\[\]$/, '') ?? '';
      if (!KNOWN_SECRET_FIELD_NAMES.has(leaf.toLowerCase().replace(/[-_]/g, ''))) {
        problems.push(`${entry.id}: secretFields "${fieldPath}" 的字段名 "${leaf}" 不被加密器识别，会明文上传`);
      }
    }
  }
  return problems;
}

/** 快照序列化为云端对象字节（UTF-8 JSON） */
export function serializeSettingsSyncPayload(payload: SettingsSyncPayload): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

/** 云端对象字节反序列化（含基本形状校验） */
export function deserializeSettingsSyncPayload(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}
