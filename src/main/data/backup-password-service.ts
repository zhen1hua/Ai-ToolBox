/**
 * 备份/同步加密口令的统一入口（只存在于 Electron 主进程）。
 *
 * 口令统一（3.2.43）：不再有独立的「备份口令」，加密口令就是应用锁密码。
 * 应用锁密码在 setup / unlock / changePassword / recover 成功时进入内存会话
 * （见 AppLockService.sessionPassword），全程不落盘、不可逆 —— 这正是「绝无
 * 可逆密文」的安全要求。备份文件、云同步 payload、密钥库封印包都用它做
 * PBKDF2 + AES-256-GCM 加密，盐随密文走，多端设同一个应用锁密码即可互解。
 *
 * 代价（必然）：应用锁未设置、已锁定、或重启后尚未解锁时，内存无口令，
 * 加密类同步/备份暂停，等用户解锁后自动恢复。这是「锁着 = 数据不出门」。
 *
 * 旧方案（safeStorage 双信封落盘 backup-password.enc）已废弃：那是一份可逆
 * 密文，与本轮「不搞可逆加密」的要求冲突。本机数据（密钥值、配置）仍由
 * 密钥库主密钥 / safeStorage 保护，不受本次改动影响。
 */

import { appLockService } from '../security/app-lock-service';

export interface BackupPasswordStatus {
  /** 是否已设置过应用锁密码（= 加密口令是否可用） */
  configured: boolean;
  /** 口令不再落盘，只要有应用锁密码即可加密；恒为 true（保留字段兼容界面） */
  encryptionAvailable: boolean;
  /** 加密不可用的原因（口令统一后不再出现系统级不可用） */
  unavailableReason?: string;
}

export class BackupPasswordService {
  /**
   * 取加密口令：返回解锁会话缓存的应用锁密码。
   * 未设应用锁 / 已锁定 / 重启未解锁时返回 null —— 调用方据此暂停加密同步。
   */
  async getPassword(): Promise<string | null> {
    return appLockService.getSessionPassword();
  }

  getStatus(): BackupPasswordStatus {
    const hasPassword = appLockService.status().hasPassword;
    return {
      configured: hasPassword,
      encryptionAvailable: true
    };
  }

  /**
   * @deprecated 口令已与应用锁密码统一，不再单独设置。
   * 设置口令请走应用锁的 setup / changePassword。保留方法只为兼容旧调用点，
   * 不再产生任何持久化效果。
   */
  async setPassword(_password: string): Promise<BackupPasswordStatus> {
    return this.getStatus();
  }

  /**
   * @deprecated 口令随应用锁管理，不再单独清除。
   */
  async clearPassword(): Promise<BackupPasswordStatus> {
    return this.getStatus();
  }

  /** @deprecated 口令不再落盘，恒等价于「是否已设应用锁密码」 */
  hasStoredPassword(): boolean {
    return appLockService.status().hasPassword;
  }
}

export const backupPasswordService = new BackupPasswordService();
