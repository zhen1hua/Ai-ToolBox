/**
 * 备份口令的本机存储（只存在于 Electron 主进程）。
 *
 * 方案：备份文件里的敏感字段用「用户口令 + PBKDF2 + AES-GCM」加密，口令本身绝不写进备份文件。
 * 但自动备份是无人值守的，创建时必须能拿到口令，所以本机需要保存一份。保存位置在
 * userData/backup-password.enc —— 不在备份目录、不在 settings 表（settings 会被备份导出），
 * 并且用 Electron safeStorage（Windows DPAPI / macOS 钥匙串 / Linux 密钥环）加密。
 *
 * 系统加密不可用时不写明文、直接报错：否则本机口令泄露后备份文件也形同明文。
 * 跨机恢复靠用户在导入时输入口令，不依赖这个文件。
 */

import * as path from 'path';
import { app } from 'electron';
import { fsService } from './fs-service';
import {
  getPasswordEncryptionUnavailableReason,
  resolveSafeStorage
} from '../cloud/storage-config-secrets';

const PASSWORD_FILE = 'backup-password.enc';

export interface BackupPasswordStatus {
  /** 是否已经设置过备份口令 */
  configured: boolean;
  /** 系统加密是否可用（不可用时无法设置口令） */
  encryptionAvailable: boolean;
  /** 加密不可用的原因，用于界面提示 */
  unavailableReason?: string;
}

export class BackupPasswordService {
  private get filePath(): string {
    return path.join(app.getPath('userData'), PASSWORD_FILE);
  }

  getStatus(): BackupPasswordStatus {
    const store = resolveSafeStorage();
    const reason = getPasswordEncryptionUnavailableReason(store);
    return {
      configured: this.hasStoredPassword(),
      encryptionAvailable: reason === null,
      ...(reason ? { unavailableReason: reason } : {})
    };
  }

  hasStoredPassword(): boolean {
    try {
      // 用同步方式只为判断存在性；真正读取在 getPassword 里。
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('fs') as typeof import('fs');
      return fs.existsSync(this.filePath);
    } catch {
      return false;
    }
  }

  /** 读取本机口令。未设置返回 null；加密不可用或文件损坏时抛错。 */
  async getPassword(): Promise<string | null> {
    if (!this.hasStoredPassword()) return null;
    const store = resolveSafeStorage();
    const reason = getPasswordEncryptionUnavailableReason(store);
    if (reason || !store) {
      throw new Error(`无法读取备份口令：${reason || '系统加密不可用'}`);
    }
    try {
      const encoded = await fsService.readFile(this.filePath);
      return store.decryptString(Buffer.from(encoded.trim(), 'base64'));
    } catch (error) {
      throw new Error(`备份口令文件损坏或密钥已变化，请重新设置：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 设置本机口令：用 safeStorage 加密后写独立文件。 */
  async setPassword(password: string): Promise<BackupPasswordStatus> {
    if (typeof password !== 'string' || password.trim().length < 6) {
      throw new Error('备份口令至少需要 6 个字符');
    }
    const store = resolveSafeStorage();
    const reason = getPasswordEncryptionUnavailableReason(store);
    if (reason || !store) {
      throw new Error(`当前系统无法安全保存备份口令：${reason || '系统加密不可用'}`);
    }
    const encoded = store.encryptString(password).toString('base64');
    await fsService.writeFile(this.filePath, encoded);
    return this.getStatus();
  }

  /** 清除本机口令（跨机恢复或换口令时用）。 */
  async clearPassword(): Promise<BackupPasswordStatus> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('fs') as typeof import('fs');
      if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
    } catch (error) {
      throw new Error(`清除备份口令失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return this.getStatus();
  }
}

export const backupPasswordService = new BackupPasswordService();
