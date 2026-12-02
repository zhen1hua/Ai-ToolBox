import {
  createCloudSyncSemanticChecksum,
  createCloudSyncSemanticSignature,
  type CloudSyncDataSet
} from './cloud-sync-engine';
import { createBackupDataChecksum } from './backup-integrity';
import { normalizeForChecksum, stableSerialize } from './data-checksum';

/**
 * 本地备份的语义签名：基于明文计算、忽略数组顺序与对象键顺序。
 * 加密备份每次 salt/iv 都会变，密文签名不可比，复用与跨机校验都只能靠这两个函数。
 */
export function createLocalBackupSemanticChecksum(data: any): string {
  try {
    return `semantic-v1:${createCloudSyncSemanticChecksum({
      ...(data as CloudSyncDataSet),
      syncTombstones: Array.isArray(data?.syncTombstones) ? data.syncTombstones : []
    })}`;
  } catch {
    return `raw-v1:${createBackupDataChecksum(data)}`;
  }
}

export function createLocalBackupSemanticSignature(data: any): string {
  try {
    return `semantic-v1:${createCloudSyncSemanticSignature({
      ...(data as CloudSyncDataSet),
      syncTombstones: Array.isArray(data?.syncTombstones) ? data.syncTombstones : []
    })}`;
  } catch {
    return `raw-v1:${stableSerialize(normalizeForChecksum(data))}`;
  }
}
