/**
 * 应用锁状态广播：锁定动作可能来自主窗口、快捷键或托盘，
 * 所有窗口（含启动器）都要立刻切到锁屏，所以单独放一个不依赖其它模块的文件，
 * 避免 shortcut-manager 与 app-lock-ipc 互相 import 形成环。
 */
import { BrowserWindow } from 'electron'
import type { AppLockStatus } from '@shared/types/app-lock'

export const APP_LOCK_LOCKED_CHANNEL = 'app-lock:locked'

export function broadcastAppLockStatus(status: AppLockStatus): AppLockStatus {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.webContents.send(APP_LOCK_LOCKED_CHANNEL, status)
    } catch (error) {
      console.warn('[app-lock] 广播锁定状态失败:', error)
    }
  }
  return status
}
