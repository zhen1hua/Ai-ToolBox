/**
 * 云备份落盘前的封印：有口令就按字段加密，没口令就摘掉凭据字段。
 *
 * 云备份文件是上传到网盘（/ iCloud / WebDAV）的，任何能访问存储的人都能下载它。
 * 所以这里的规则比本地备份更硬：
 * - 有加密口令（= 已设应用锁且当前已解锁）→ 与本地备份同一套 PBKDF2 + AES-256-GCM，
 *   密文格式完全一致，可以互相解密；
 * - 没有口令 → 绝不把 apiKey / 数据库密码这类字段写出去，摘掉后照常备份，
 *   并把「摘了几个」交给调用方提示用户。
 *
 * 用主进程版（node:crypto）而不是 shared 版：主进程的 WebCrypto 在打包后有闪退历史
 * （3.2.41），node 版没有这个坑，且两者密文格式一致。
 */

import { encryptBackupDataMain } from '../vault/backup-crypto-node'
import { backupPasswordService } from '../data/backup-password-service'
import { stripBackupCredentials } from '@shared/backup-credentials'
import type { BackupEncryptionMeta } from '@shared/backup-crypto'

export interface SealedCloudBackupData<T> {
  data: T
  /** 有值表示整份备份已加密，恢复时必须提供同一口令 */
  encryption?: BackupEncryptionMeta
  /** > 0 表示这份备份不含密钥（无口令降级），界面必须明确告知 */
  credentialsOmitted: number
}

/**
 * 云备份数据封印。只返回副本，不改入参。
 */
export async function sealCloudBackupData<T>(data: T): Promise<SealedCloudBackupData<T>> {
  const password = await backupPasswordService.getPassword()
  if (password) {
    const sealed = encryptBackupDataMain(data, password)
    return { data: sealed.data, encryption: sealed.encryption, credentialsOmitted: 0 }
  }

  const stripped = stripBackupCredentials(data)
  return { data: stripped.data, credentialsOmitted: stripped.omitted }
}
