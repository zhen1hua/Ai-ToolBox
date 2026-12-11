/**
 * 应用锁 IPC：密码与恢复码明文只在调用瞬间跨一次桥，主进程只回结果和状态。
 * 锁定动作要广播给所有窗口（主窗口、启动器），让它们立刻切到锁屏。
 */
import { ipcMain } from 'electron'
import type { AppLockActionResult } from '@shared/types/app-lock'
import { appLockService } from '../security/app-lock-service'
import { broadcastAppLockStatus } from './app-lock-broadcast'
import { ShortcutManager } from './shortcut-manager'

/**
 * 应用锁开关决定「锁定应用」快捷键能否注册（没开锁时注册了也没意义），
 * 所以开关状态一变就重排一次快捷键。
 */
function refreshLockShortcut(): void {
  try {
    void ShortcutManager.getInstance().reregisterShortcuts()
  } catch (error) {
    console.warn('[app-lock] 重排锁定快捷键失败:', error)
  }
}

export function registerAppLockIpcHandlers(): void {
  ipcMain.handle('app-lock:status', () => appLockService.status())

  ipcMain.handle('app-lock:setup', (_event, password: string): AppLockActionResult => {
    const result = appLockService.setup(password)
    if (result.ok) refreshLockShortcut()
    return result
  })

  ipcMain.handle('app-lock:unlock', (_event, password: string): AppLockActionResult => appLockService.unlock(password))

  ipcMain.handle('app-lock:lock', () => broadcastAppLockStatus(appLockService.lock()))

  ipcMain.handle('app-lock:set-unlock-duration', (_event, minutes: number): AppLockActionResult =>
    appLockService.setUnlockDuration(minutes)
  )

  ipcMain.handle('app-lock:change-password', (_event, oldPassword: string, newPassword: string): AppLockActionResult =>
    appLockService.changePassword(oldPassword, newPassword)
  )

  ipcMain.handle('app-lock:recover', (_event, recoveryCode: string, newPassword: string): AppLockActionResult =>
    appLockService.recover(recoveryCode, newPassword)
  )

  ipcMain.handle('app-lock:regenerate-recovery', (_event, password: string): AppLockActionResult =>
    appLockService.regenerateRecovery(password)
  )

  ipcMain.handle('app-lock:disable', (_event, password: string): AppLockActionResult => {
    const result = appLockService.disable(password)
    if (result.ok) refreshLockShortcut()
    return result
  })

  ipcMain.handle('app-lock:reset', (_event, confirmText: string): AppLockActionResult => {
    const result = appLockService.reset(confirmText)
    if (result.ok) refreshLockShortcut()
    return result
  })
}
