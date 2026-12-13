/**
 * 渲染层云备份的封印 / 解封（Web 端与移动端共用）。
 *
 * 与主进程的 `src/main/cloud/cloud-backup-encryption.ts` 规则完全一致，只是加密实现
 * 用 shared 版（WebCrypto）而不是 node 版：
 * - 有口令（= 已设应用锁且当前可用）→ 按字段加密，格式与本地备份、桌面端云备份一致；
 * - 没有口令 → 摘掉凭据字段后照常备份，并把「摘了几个」交给调用方提示用户。
 *
 * 云备份文件放在 WebDAV / iCloud 上，任何拿到存储访问权的人都能下载，
 * 所以这里不允许出现「无口令时仍上传明文密钥」的路径。
 */

import {
  decryptBackupData,
  encryptBackupData,
  type BackupEncryptionMeta
} from '@shared/backup-crypto'
import { stripBackupCredentials } from '@shared/backup-credentials'
import { backupPasswordService } from './backup-password.service'

export interface SealedCloudBackupData<T> {
  data: T
  /** 有值表示整份备份已加密，恢复时必须能拿到同一口令 */
  encryption?: BackupEncryptionMeta
  /** > 0 表示这份备份不含密钥（无口令降级），界面必须明确告知 */
  credentialsOmitted: number
}

/** 上传前封印。只返回副本，不改入参。 */
export async function sealCloudBackupData<T>(data: T): Promise<SealedCloudBackupData<T>> {
  const password = await backupPasswordService.getLocalPassword()
  if (password) {
    const sealed = await encryptBackupData(data, password)
    return { data: sealed.data, encryption: sealed.encryption, credentialsOmitted: 0 }
  }

  const stripped = stripBackupCredentials(data)
  return { data: stripped.data, credentialsOmitted: stripped.omitted }
}

/** 恢复前解封。加密备份没有可用口令时抛 BackupDecryptError('password-required')。 */
export async function unsealCloudBackupData<T>(
  data: T,
  encryption: BackupEncryptionMeta | undefined
): Promise<T> {
  if (!encryption) return data
  const password = await backupPasswordService.getLocalPassword()
  return await decryptBackupData(data, password ?? '', encryption)
}
