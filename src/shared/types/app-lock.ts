/**
 * 应用锁（本地密码）的共享类型。
 *
 * 密码只存在本机：主进程用 scrypt 存哈希，整包再用系统加密（DPAPI / 钥匙串）封一次。
 * 明文密码、恢复码明文都不落盘；恢复码只在设置/重置的那一刻返回一次。
 */

export interface AppLockStatus {
  /** 是否已经设置过密码 */
  hasPassword: boolean
  /** 本次进程内是否已解锁；没有密码时恒为 true */
  unlocked: boolean
  /**
   * 同步口令（主口令）是否当前可用。
   *
   * 与 `unlocked` 的区别：`unlocked` 是「门禁视角」，免输期内重启也返回 true；
   * `unlockedForSync` 是「加密视角」，只有本会话真正输过密码（sessionPassword
   * 非空）才为 true。两者在「免输期内重启」会不一致 —— 界面显示已解锁，但
   * 密钥库/加密备份的口令其实丢了，需要再输一次密码才能启用加密同步。
   */
  unlockedForSync: boolean
  /** 是否已登记恢复码（正常设置一定有；老数据缺字段时可能没有） */
  hasRecoveryCode: boolean
  /** 最近一次修改时间 */
  updatedAt?: string
  /** 连续失败进入冷却后还需等待的毫秒数，0 表示可以立即尝试 */
  cooldownMs: number
  /** 冷却前还剩几次尝试机会 */
  remainingAttempts: number
  /** 输一次密码后多少分钟内免输；0 表示每次启动都要输 */
  unlockDurationMinutes: number
  /**
   * 用户是否在设置里主动关掉过应用锁。
   * 关掉之后不再「一配大模型就强制弹设密码」，否则开关等于关不掉。
   */
  autoPromptDismissed: boolean
}

export type AppLockErrorCode =
  | 'weak-password'
  | 'wrong-password'
  | 'invalid-recovery'
  | 'cooldown'
  | 'already-configured'
  | 'not-configured'
  | 'confirm-mismatch'
  | 'unavailable'
  | 'unknown'

/** 所有写操作统一返回结果，不让渲染层去解析 IPC 抛错字符串 */
export type AppLockActionResult =
  | { ok: true; status: AppLockStatus; recoveryCode?: string }
  | { ok: false; code: AppLockErrorCode; message: string; status: AppLockStatus }

/** 忘记密码时要求用户输入的确认词（与界面提示保持一致） */
export const APP_LOCK_RESET_CONFIRM_TEXT = 'RESET'
