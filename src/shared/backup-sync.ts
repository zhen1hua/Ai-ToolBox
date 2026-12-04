import {
  parseBackupPayload,
  type BackupType
} from './backup-integrity';
import {
  BackupDecryptError,
  decryptBackupData,
  readBackupEncryption
} from './backup-crypto';
import { createLocalBackupSemanticChecksum } from './backup-checksum';
import type { BackupScope } from './backup-scope';
import type { CloudSyncDataSet } from './cloud-sync-engine';

/** 备份文件同步：本机已读到哪一份备份的进度，按设备分别记录 */
export const BACKUP_SYNC_CHECKPOINT_SETTING_KEY = 'backup.sync.checkpoint';

/**
 * 传输层看到的备份文件。只带同步需要的元数据，避免把整个仓库实现耦合进来。
 * 对应 LocalBackupInfo，但这里不依赖渲染层类型。
 */
export interface BackupSyncSource {
  id: string;
  name: string;
  createdAt: string;
  deviceId?: string;
  syncCounter?: number;
  backupType?: BackupType;
  trigger?: string;
  dataChecksum?: string;
  scope?: BackupScope;
  payload?: unknown;
}

export type BackupSyncSkipReason =
  /** 本机自己写的备份，不需要再合并回来 */
  | 'self-backup'
  /** checkpoint 里已经记下这份备份，之前合并过 */
  | 'already-applied'
  /** 同一台机器还有更新的备份，旧的那份不用读 */
  | 'superseded'
  /** 文件里没有 deviceId（旧版本写的），归属不明，跳过以免把旧数据当新增合并 */
  | 'unattributed'
  /** 只备份了部分业务组，缺的组会被误判成删除 */
  | 'partial-backup'
  | 'invalid-payload'
  | 'password-required'
  | 'wrong-password'
  | 'corrupted'
  /** 解密后的内容和备份自带的语义签名不一致，文件可能被改动或写坏 */
  | 'checksum-mismatch';

export interface BackupSyncSkippedBackup {
  backupId: string;
  deviceId?: string;
  reason: BackupSyncSkipReason;
  /** 只给日志排查用，不显示在界面上 */
  detail?: string;
}

/** 一份可以参与合并的备份：已解密、已校验、已确认是这台机器的最新一份 */
export interface BackupSyncCandidate {
  deviceId: string;
  backupId: string;
  backupName: string;
  createdAt: string;
  syncCounter: number;
  data: CloudSyncDataSet;
  dataChecksum: string;
}

export interface BackupSyncCheckpointEntry {
  backupId: string;
  syncCounter: number;
  readAt: string;
}

/** deviceId → 已读到的备份。只增不减，避免回退到旧备份重复合并 */
export type BackupSyncCheckpoint = Record<string, BackupSyncCheckpointEntry>;

export interface BackupSyncPlan {
  /** 需要合并的备份，按时间从旧到新排列：后合并的版本更新 */
  candidates: BackupSyncCandidate[];
  skipped: BackupSyncSkippedBackup[];
  summary: {
    scanned: number;
    candidates: number;
    skipped: number;
  };
}

export interface BackupSyncPlanOptions {
  /** 本机 deviceId：自己写的备份不参与合并 */
  selfDeviceId: string;
  checkpoint?: BackupSyncCheckpoint;
  /** 跨机共用的备份口令；不传表示没设口令 */
  password?: string | null;
}

const SKIP_WARN_LIMIT = 20;

export function normalizeBackupSyncCounter(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** 版本比较：序号优先（因果信号），序号相同再比创建时间，最后用 id 保证稳定 */
function compareBackupVersions(left: BackupSyncSource, right: BackupSyncSource): number {
  return normalizeBackupSyncCounter(right.syncCounter) - normalizeBackupSyncCounter(left.syncCounter)
    || (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0)
    || String(right.id).localeCompare(String(left.id));
}

/**
 * 每台机器只保留最新的一份备份。多机共用一个目录时，历史文件会越积越多，
 * 逐份合并既慢又容易把中间状态反复套用，只读最新一份即可收敛。
 */
export function selectLatestBackupPerDevice(backups: BackupSyncSource[]): {
  latest: BackupSyncSource[];
  skipped: BackupSyncSkippedBackup[];
} {
  const grouped = new Map<string, BackupSyncSource[]>();
  const skipped: BackupSyncSkippedBackup[] = [];

  for (const backup of backups) {
    if (!backup.deviceId) {
      skipped.push({ backupId: backup.id, reason: 'unattributed' });
      continue;
    }
    const list = grouped.get(backup.deviceId);
    if (list) list.push(backup);
    else grouped.set(backup.deviceId, [backup]);
  }

  const latest: BackupSyncSource[] = [];
  for (const [deviceId, list] of grouped) {
    const sorted = [...list].sort(compareBackupVersions);
    latest.push(sorted[0]);
    for (const superseded of sorted.slice(1)) {
      skipped.push({ backupId: superseded.id, deviceId, reason: 'superseded' });
    }
  }
  return { latest, skipped };
}

/** checkpoint 已记录的备份不再重复合并；序号更小的也视为已读 */
export function isBackupAlreadyApplied(
  entry: BackupSyncCheckpointEntry | undefined,
  backup: BackupSyncSource
): boolean {
  if (!entry) return false;
  if (entry.backupId === backup.id) return true;
  return normalizeBackupSyncCounter(backup.syncCounter) <= normalizeBackupSyncCounter(entry.syncCounter);
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isUsableDataSet(value: unknown): value is CloudSyncDataSet {
  if (!isRecord(value)) return false;
  // 备份数据必须是「集合名 → 数组」的形状；其它形状交给上层当坏数据处理，
  // 否则合并引擎会把它当空库，生成一份全删计划。
  const values = Object.values(value);
  if (values.length === 0) return true;
  return values.every(item => Array.isArray(item) || item === undefined || item === null);
}

function toDecryptSkipReason(error: unknown): BackupSyncSkipReason {
  if (error instanceof BackupDecryptError) {
    if (error.code === 'password-required') return 'password-required';
    if (error.code === 'corrupted') return 'corrupted';
    return 'wrong-password';
  }
  return 'wrong-password';
}

async function readCandidate(
  backup: BackupSyncSource,
  password: string | null
): Promise<{ data: CloudSyncDataSet; dataChecksum: string } | { reason: BackupSyncSkipReason; detail?: string }> {
  if (!backup.payload) return { reason: 'invalid-payload', detail: '备份文件没有内容' };

  let parsed;
  try {
    parsed = parseBackupPayload(backup.payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 解析失败里最典型的是 checksum 对不上（写了一半、拷贝中断），按损坏跳过
    return { reason: message.includes('校验') ? 'corrupted' : 'invalid-payload', detail: message };
  }

  let data = parsed.data as unknown;
  const encryption = readBackupEncryption(backup.payload);
  if (encryption) {
    if (!password) return { reason: 'password-required', detail: '这份备份已加密' };
    try {
      data = await decryptBackupData(parsed.data as any, password, encryption);
    } catch (error) {
      return {
        reason: toDecryptSkipReason(error),
        detail: error instanceof Error ? error.message : String(error)
      };
    }
  }

  if (!isUsableDataSet(data)) {
    return { reason: 'invalid-payload', detail: '备份数据结构不是按集合分组的' };
  }

  const expected = backup.dataChecksum || (parsed.payload as any).dataChecksum;
  const actual = createLocalBackupSemanticChecksum(data);
  if (expected && expected !== actual) {
    return { reason: 'checksum-mismatch', detail: '解密后的内容和备份签名不一致' };
  }
  return { data: data as CloudSyncDataSet, dataChecksum: actual };
}

/**
 * 扫描结果 → 待合并清单。
 *
 * 只做传输层该做的事：挑出每台机器的最新备份、跳过自己/已读/坏文件、解密并校验内容。
 * 真正的增删改判定交给合并引擎（阶段 3），这里不碰本机数据库。
 */
export async function buildBackupSyncPlan(
  backups: BackupSyncSource[],
  options: BackupSyncPlanOptions
): Promise<BackupSyncPlan> {
  const checkpoint = options.checkpoint || {};
  const password = options.password ?? null;
  const { latest, skipped } = selectLatestBackupPerDevice(backups);
  const candidates: BackupSyncCandidate[] = [];

  for (const backup of latest) {
    const deviceId = backup.deviceId as string;
    if (deviceId === options.selfDeviceId) {
      skipped.push({ backupId: backup.id, deviceId, reason: 'self-backup' });
      continue;
    }
    if (isBackupAlreadyApplied(checkpoint[deviceId], backup)) {
      skipped.push({ backupId: backup.id, deviceId, reason: 'already-applied' });
      continue;
    }
    // 部分备份只覆盖选中的组，其它组看起来像「远端没有」，合并会生成删除计划
    if (backup.scope) {
      skipped.push({ backupId: backup.id, deviceId, reason: 'partial-backup' });
      continue;
    }

    const read = await readCandidate(backup, password);
    if ('reason' in read) {
      skipped.push({ backupId: backup.id, deviceId, reason: read.reason, detail: read.detail });
      continue;
    }

    candidates.push({
      deviceId,
      backupId: backup.id,
      backupName: backup.name,
      createdAt: backup.createdAt,
      syncCounter: normalizeBackupSyncCounter(backup.syncCounter),
      data: read.data,
      dataChecksum: read.dataChecksum
    });
  }

  // 旧数据先合并，新的后合并：同一轮里多次合并时，最后一次的结果最接近最新状态
  candidates.sort((left, right) =>
    (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0)
    || left.deviceId.localeCompare(right.deviceId)
  );

  if (skipped.length > SKIP_WARN_LIMIT) {
    console.info(`[backup-sync] 跳过 ${skipped.length} 份备份，仅记录前 ${SKIP_WARN_LIMIT} 条`);
  }

  return {
    candidates,
    skipped,
    summary: {
      scanned: backups.length,
      candidates: candidates.length,
      skipped: skipped.length
    }
  };
}

export function createBackupSyncCheckpointEntry(
  candidate: Pick<BackupSyncCandidate, 'backupId' | 'syncCounter'>,
  readAt: string
): BackupSyncCheckpointEntry {
  return { backupId: candidate.backupId, syncCounter: candidate.syncCounter, readAt };
}

/**
 * 把已合并的备份记进 checkpoint。序号只前进不后退：
 * 万一又读到一份更旧的（手动拷回来的文件），不会把进度改回去导致重复合并。
 */
export function applyBackupSyncCheckpoint(
  checkpoint: BackupSyncCheckpoint,
  candidates: BackupSyncCandidate[],
  readAt: string
): BackupSyncCheckpoint {
  const next: BackupSyncCheckpoint = { ...checkpoint };
  for (const candidate of candidates) {
    const entry = createBackupSyncCheckpointEntry(candidate, readAt);
    const existing = next[candidate.deviceId];
    if (existing && normalizeBackupSyncCounter(existing.syncCounter) > entry.syncCounter) continue;
    next[candidate.deviceId] = entry;
  }
  return next;
}

export function hasBackupSyncCandidates(plan: BackupSyncPlan): boolean {
  return plan.candidates.length > 0;
}

/** 解析设置里存的 checkpoint JSON；坏数据当空进度处理，不让同步整体失败 */
export function parseBackupSyncCheckpoint(raw: string | null | undefined): BackupSyncCheckpoint {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (!isRecord(value)) return {};
    const checkpoint: BackupSyncCheckpoint = {};
    for (const [deviceId, entry] of Object.entries(value)) {
      if (!deviceId || !isRecord(entry)) continue;
      if (typeof entry.backupId !== 'string' || !entry.backupId) continue;
      checkpoint[deviceId] = {
        backupId: entry.backupId,
        syncCounter: normalizeBackupSyncCounter(entry.syncCounter),
        readAt: typeof entry.readAt === 'string' ? entry.readAt : ''
      };
    }
    return checkpoint;
  } catch {
    return {};
  }
}
