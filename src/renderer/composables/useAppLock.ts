/**
 * 应用锁的渲染层状态机（模块级单例）。
 *
 * 规则（与需求一致）：
 * 1. 只要配过任何一条大模型，就必须有密码；没有密码就弹「设置密码」，不可跳过。
 * 2. 有密码但当前未解锁时，「提示词」和「密钥库」两页禁止使用，其它视图仍可用。
 * 3. 解锁状态由主进程判定（免输时长 / 手动锁定），渲染层只跟随，不自己算。
 *
 * 密码在这次会话里是否有效、免输多久，全部由主进程说了算：
 * 渲染层刷新页面（含 devtools 重载）也会重新向主进程要状态。
 */
import { computed, ref, watch } from 'vue'
import type { AppLockActionResult, AppLockStatus } from '@shared/types/app-lock'
import { databaseService } from '~/lib/services'
import { onDataChange } from '~/lib/services/data-change-events'

/**
 * 解锁成功后立即触发一次设置同步（云存储 + 局域网广播）与 MySQL 在线同步。
 * 免输期内重启后会话口令为空，密钥库同步被跳过；用户补输一次密码后
 * 必须立刻把密钥推上去，而不是等下一个 10 分钟定时轮。
 * 动态 import 避免模块顶层循环依赖（settings-sync 在加载时会注册 MySQL provider）。
 */
async function triggerSyncAfterUnlock(): Promise<void> {
  try {
    const { SettingsSyncScheduler } = await import('~/lib/services/settings-sync-scheduler');
    try {
      SettingsSyncScheduler.getInstance().runNow().catch(() => undefined);
    } catch {
      // 调度器未初始化（未走 main.ts 启动路径）时跳过云/局域网通道
    }
  } catch (error) {
    console.warn('[app-lock] 解锁后设置同步触发失败:', error);
  }
  try {
    const { mysqlSyncScheduler } = await import('~/lib/services/mysql-sync-scheduler');
    await mysqlSyncScheduler.runNow();
  } catch (error) {
    console.warn('[app-lock] 解锁后 MySQL 同步失败:', error);
  }
}

/** 未解锁时禁止使用的视图：提示词（会消耗模型额度）和密钥库（存着密钥） */
const BLOCKED_WHILE_LOCKED = new Set(['prompts', 'vault'])

const EMPTY_STATUS: AppLockStatus = {
  hasPassword: false,
  unlocked: true,
  unlockedForSync: false,
  hasRecoveryCode: false,
  cooldownMs: 0,
  remainingAttempts: 4,
  unlockDurationMinutes: 1440,
  autoPromptDismissed: false
}

export type AppLockGateMode = 'setup' | 'locked' | 'recovery'

const supported = ref(typeof window !== 'undefined' && Boolean(window.electronAPI?.appLock))
const status = ref<AppLockStatus>({ ...EMPTY_STATUS })
const initialized = ref(false)
const gateVisible = ref(false)
const gateMode = ref<AppLockGateMode>('locked')
/** 用户选择「仅使用其它功能」后进入的受限模式 */
const restricted = ref(false)
/** 解锁成功后要跳转的视图（用户是在点别的入口时被拦下的） */
const pendingView = ref<string | null>(null)
/** 本机是否已有大模型配置 */
const aiConfigured = ref(false)

const hasPassword = computed(() => status.value.hasPassword)
const lockActive = computed(() => supported.value && status.value.hasPassword && !status.value.unlocked)
const needsSetup = computed(() =>
  supported.value && aiConfigured.value && !status.value.hasPassword && !status.value.autoPromptDismissed
)

let initializedOnce = false
let unsubscribeLocked: (() => void) | undefined
let unsubscribeData: (() => void) | undefined

function applyStatus(next: AppLockStatus): void {
  status.value = next
}

async function refreshAiPresence(): Promise<boolean> {
  try {
    const configs = await databaseService.aiConfig.getAllAIConfigs()
    aiConfigured.value = configs.length > 0
  } catch (error) {
    console.warn('[app-lock] 读取模型配置失败:', error)
    aiConfigured.value = false
  }
  return aiConfigured.value
}

/** 配了大模型又没密码：立刻要求设置（用户在设置页手动关过锁的除外） */
async function evaluateSetupRequirement(): Promise<void> {
  await refreshAiPresence()
  if (needsSetup.value) {
    gateMode.value = 'setup'
    restricted.value = false
    gateVisible.value = true
  }
}

async function init(): Promise<void> {
  if (initializedOnce) return
  initializedOnce = true
  if (!supported.value) {
    initialized.value = true
    return
  }
  try {
    applyStatus(await window.electronAPI.appLock.status())
  } catch (error) {
    console.warn('[app-lock] 读取锁状态失败:', error)
  }

  await refreshAiPresence()

  if (needsSetup.value) {
    gateMode.value = 'setup'
    gateVisible.value = true
  } else if (lockActive.value) {
    gateMode.value = 'locked'
    gateVisible.value = true
  }

  initialized.value = true

  unsubscribeLocked = window.electronAPI.appLock.onLocked(next => {
    applyStatus(next)
    if (!next.hasPassword) return
    // 快捷键 / 设置页触发的锁定：回到锁屏，并退出受限模式
    restricted.value = false
    pendingView.value = null
    gateMode.value = 'locked'
    gateVisible.value = true
  })

  // 新增/导入模型配置时也要检查一次（跨窗口广播同样会触发）
  unsubscribeData = onDataChange('ai_configs', () => {
    void evaluateSetupRequirement()
  })

  // 会话口令从无到有（setup / unlock / recover 成功）→ 立即触发一次同步，
  // 把因「免输期内重启」而滞后的密钥库同步补上。
  watch(
    () => status.value.unlockedForSync,
    (now, prev) => {
      if (now && !prev) void triggerSyncAfterUnlock()
    }
  )
}

function dispose(): void {
  unsubscribeLocked?.()
  unsubscribeData?.()
  unsubscribeLocked = undefined
  unsubscribeData = undefined
  initializedOnce = false
}

/** 主导航守卫：返回 false 表示提示词/密钥库需要先解锁 */
function canNavigate(view: string): boolean {
  if (!supported.value) return true
  // 还没设密码时，除强制设置弹窗外不额外拦（用户可能主动关闭过应用锁）
  if (!status.value.hasPassword) return true
  if (status.value.unlocked) return true
  return !BLOCKED_WHILE_LOCKED.has(view)
}

/** 当前视图是否属于未解锁时禁用的功能 */
function isProtectedView(view: string): boolean {
  return BLOCKED_WHILE_LOCKED.has(view)
}

function requestUnlock(view?: string): void {
  if (!supported.value) return
  pendingView.value = view ?? null
  restricted.value = false
  gateMode.value = 'locked'
  gateVisible.value = true
}

/** 主动拉起「设置应用锁密码」弹窗：密钥库同步需要它作为加密口令 */
function requestSetup(view?: string): void {
  if (!supported.value) return
  pendingView.value = view ?? null
  restricted.value = false
  gateMode.value = 'setup'
  gateVisible.value = true
}

function enterRestrictedMode(): void {
  restricted.value = true
  gateVisible.value = false
  pendingView.value = null
}

function consumePendingView(): string | null {
  const view = pendingView.value
  pendingView.value = null
  return view
}

function handleUnlocked(next: AppLockStatus): void {
  applyStatus(next)
  gateVisible.value = false
  restricted.value = false
}

async function setupPassword(password: string): Promise<AppLockActionResult> {
  const result = await window.electronAPI.appLock.setup(password)
  if (result.ok) {
    applyStatus(result.status)
    gateMode.value = 'locked'
  }
  return result
}

async function unlock(password: string): Promise<AppLockActionResult> {
  const result = await window.electronAPI.appLock.unlock(password)
  applyStatus(result.status)
  if (result.ok) handleUnlocked(result.status)
  return result
}

async function changePassword(oldPassword: string, newPassword: string): Promise<AppLockActionResult> {
  const result = await window.electronAPI.appLock.changePassword(oldPassword, newPassword)
  applyStatus(result.status)
  return result
}

async function recover(recoveryCode: string, newPassword: string): Promise<AppLockActionResult> {
  const result = await window.electronAPI.appLock.recover(recoveryCode, newPassword)
  applyStatus(result.status)
  return result
}

async function regenerateRecovery(password: string): Promise<AppLockActionResult> {
  const result = await window.electronAPI.appLock.regenerateRecovery(password)
  applyStatus(result.status)
  return result
}

async function setUnlockDuration(minutes: number): Promise<AppLockActionResult> {
  const result = await window.electronAPI.appLock.setUnlockDuration(minutes)
  applyStatus(result.status)
  return result
}

async function disableLock(password: string): Promise<AppLockActionResult> {
  const result = await window.electronAPI.appLock.disable(password)
  applyStatus(result.status)
  return result
}

async function lockNow(): Promise<void> {
  if (!supported.value) return
  try {
    applyStatus(await window.electronAPI.appLock.lock())
  } catch (error) {
    console.warn('[app-lock] 立即锁定失败:', error)
  }
}

/**
 * 忘记密码且恢复码也丢了：重置应用锁。
 * 为了让「重置」不是零成本绕过，重置前会清掉 AI 配置里的密钥和密钥库里的密钥值，
 * 分类/来源/提示词等非密钥数据保留。顺序上先清数据再删锁，最坏情况是用户重试一次。
 */
async function resetWithSecretWipe(confirmText: string): Promise<AppLockActionResult> {
  try {
    const configs = await databaseService.aiConfig.getAllAIConfigs()
    for (const config of configs) {
      if (!config.apiKey || typeof config.id !== 'number') continue
      await databaseService.aiConfig.updateAIConfig(config.id, { apiKey: '' })
    }
  } catch (error) {
    console.warn('[app-lock] 清空模型密钥失败（继续重置）:', error)
  }
  try {
    await window.electronAPI.vault.clearAllSecrets()
  } catch (error) {
    console.warn('[app-lock] 清空密钥库失败（继续重置）:', error)
  }
  const result = await window.electronAPI.appLock.reset(confirmText)
  applyStatus(result.status)
  if (result.ok) {
    aiConfigured.value = false
    restricted.value = false
    gateVisible.value = false
    pendingView.value = null
  }
  return result
}

export function useAppLock() {
  return {
    supported,
    status,
    initialized,
    gateVisible,
    gateMode,
    restricted,
    pendingView,
    aiConfigured,
    hasPassword,
    lockActive,
    needsSetup,
    init,
    dispose,
    canNavigate,
    isProtectedView,
    requestUnlock,
    requestSetup,
    enterRestrictedMode,
    consumePendingView,
    handleUnlocked,
    setupPassword,
    unlock,
    changePassword,
    recover,
    regenerateRecovery,
    setUnlockDuration,
    disableLock,
    lockNow,
    resetWithSecretWipe,
    evaluateSetupRequirement
  }
}
