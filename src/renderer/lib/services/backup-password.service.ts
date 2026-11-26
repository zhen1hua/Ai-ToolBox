/**
 * 备份口令的渲染层封装。
 *
 * - 桌面端：口令通过 IPC 存在主进程的独立加密文件（不在备份目录、不在 settings 表）。
 *   创建/恢复本机备份、导出备份时自动使用；导入外部备份时可用本机口令先试，失败再由用户输入。
 * - Web / 移动端：没有主进程安全存储，口令只在本次会话内保存在内存；导入时由用户输入。
 *
 * 口令绝不写进备份文件，也不进任何会被备份导出的数据结构。
 */

import { PlatformDetector } from '@shared/platform';

export interface BackupPasswordStatus {
  configured: boolean;
  encryptionAvailable: boolean;
  unavailableReason?: string;
}

type ElectronDataApi = {
  getBackupPasswordStatus?: () => Promise<BackupPasswordStatus>;
  getBackupPassword?: () => Promise<string | null>;
  setBackupPassword?: (password: string) => Promise<BackupPasswordStatus>;
  clearBackupPassword?: () => Promise<BackupPasswordStatus>;
};

function dataApi(): ElectronDataApi | null {
  if (typeof window === 'undefined') return null;
  return ((window as any).electronAPI?.data as ElectronDataApi) ?? null;
}

class BackupPasswordService {
  /** Web/移动端会话内口令，刷新即失效 */
  private sessionPassword: string | null = null;

  async getStatus(): Promise<BackupPasswordStatus> {
    const api = dataApi();
    if (api?.getBackupPasswordStatus) return api.getBackupPasswordStatus();
    return {
      configured: this.sessionPassword !== null,
      encryptionAvailable: true
    };
  }

  /** 设置口令：桌面端持久化到主进程安全文件，Web/移动端只留本次会话 */
  async setPassword(password: string): Promise<BackupPasswordStatus> {
    const api = dataApi();
    if (api?.setBackupPassword) return api.setBackupPassword(password);
    this.sessionPassword = password;
    return { configured: true, encryptionAvailable: true };
  }

  async clearPassword(): Promise<BackupPasswordStatus> {
    const api = dataApi();
    if (api?.clearBackupPassword) return api.clearBackupPassword();
    this.sessionPassword = null;
    return { configured: false, encryptionAvailable: true };
  }

  /** 取本机口令，用于创建/导出加密备份；未设置返回 null */
  async getLocalPassword(): Promise<string | null> {
    const api = dataApi();
    if (api?.getBackupPassword) {
      const stored = await api.getBackupPassword();
      // 本机未持久化，但用户在本次会话输入过（如跨机导入时解锁），用会话口令
      return stored ?? this.sessionPassword;
    }
    return this.sessionPassword;
  }

  /** 记住用户为本份导入临时输入的口令，便于本次会话后续操作（不写磁盘） */
  rememberSessionPassword(password: string): void {
    this.sessionPassword = password;
  }
}

export const backupPasswordService = new BackupPasswordService();
