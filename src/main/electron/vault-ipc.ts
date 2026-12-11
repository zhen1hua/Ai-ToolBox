/**
 * 密钥存储 IPC：只暴露白名单动作，密文与主密钥永不跨过这座桥。
 * 校验和加密都在 vaultStore 里完成，渲染进程拿不到密钥文件与数据库路径。
 */
import { BrowserWindow, ipcMain, net } from 'electron'
import type { VaultSecretInput, VaultSyncPackage } from '@shared/types/vault'
import { vaultStore } from '../vault/vault-store'
import { clipboardWatcher } from '../vault/clipboard-watcher'
import { probeSecretValue, type ProbeFetch } from '../vault/secret-probe'
import { backupPasswordService } from '../data/backup-password-service'
import { markSensitiveClipboardText } from '../lan-clipboard/sensitive-content'
import { windowManager } from './window-manager'

/**
 * 走 Electron 的 net.fetch：继承 defaultSession 上配置的代理，
 * 用户在设置里挂的代理对密钥校验同样生效。
 */
const probeFetch: ProbeFetch = (url, init) => net.fetch(url, init)

export function registerVaultIpcHandlers(): void {
  ipcMain.handle('vault:status', () => vaultStore.getStatus())
  ipcMain.handle('vault:snapshot', () => vaultStore.getSnapshot())
  ipcMain.handle('vault:catalog', () => vaultStore.getCatalog())

  ipcMain.handle('vault:secret:add', async (_event, input: VaultSecretInput) => {
    const __t0 = Date.now()
    try {
      return await vaultStore.addSecret(input)
    } finally {
      console.warn(`[vault-diag] IPC vault:secret:add 端到端=${Date.now() - __t0}ms`)
    }
  })
  ipcMain.handle('vault:secret:update', async (_event, id: string, patch: Partial<VaultSecretInput>) => {
    const __t0 = Date.now()
    try {
      return await vaultStore.updateSecret(id, patch)
    } finally {
      console.warn(`[vault-diag] IPC vault:secret:update 端到端=${Date.now() - __t0}ms`)
    }
  })
  ipcMain.handle('vault:secret:reveal', (_event, id: string) => vaultStore.revealSecret(id))
  ipcMain.handle('vault:secret:delete', (_event, id: string) => vaultStore.deleteSecret(id))

  /** 忘记应用锁密码、走「重置」时清空所有密钥值；目录结构保留 */
  ipcMain.handle('vault:secret:clear-all', () => vaultStore.clearAllSecrets())

  /**
   * 渲染进程把密钥写进系统剪贴板后调一下：主进程自己解密算内容指纹并打上敏感标记，
   * 局域网剪贴板那一轮就跳过广播。只传 id，明文不跨 IPC。
   */
  ipcMain.handle('vault:secret:mark-copied', async (_event, id: string) => {
    const value = await vaultStore.revealSecret(id)
    markSensitiveClipboardText(value)
  })

  // 跨设备同步：整包用备份口令封印，明文只在主进程内存里停留
  ipcMain.handle('vault:sync:export-package', async (): Promise<VaultSyncPackage | null> => {
    // 口令文件损坏 / 系统钥匙串不可用时 getPassword 会抛错。设置同步是「一次性采集
    // 全部条目」的，这里让它降级成「本机没有这条设置」，别把其它设置一起拖挂。
    let password: string | null = null
    try {
      password = await backupPasswordService.getPassword()
    } catch (error) {
      console.warn('[vault] 读取备份口令失败，本轮跳过密钥库同步:', error)
      return null
    }
    if (!password) return null
    return vaultStore.exportSyncPackage(password)
  })
  ipcMain.handle('vault:sync:import-package', async (_event, pkg: VaultSyncPackage) => {
    const password = await backupPasswordService.getPassword()
    if (!password) throw new Error('访问密码未设置或应用未解锁，无法解密密钥库同步包')
    return vaultStore.importSyncPackage(pkg, password)
  })

  // 测试密钥是否有效：解密 → 只读校验 → 记录结论。明文不出主进程。
  ipcMain.handle('vault:secret:probe', async (_event, id: string) => {
    const input = await vaultStore.getProbeInput(id)
    const check = await probeSecretValue(
      {
        sourceId: input.sourceId,
        probeUrl: input.probeUrl,
        probeAuth: input.probeAuth,
        probeHeader: input.probeHeader,
        value: input.value
      },
      { fetchImpl: probeFetch }
    )
    await vaultStore.setSecretCheck(id, check)
    return { id, ...check }
  })

  ipcMain.handle('vault:category:add', (_event, name: string) => vaultStore.addCategory(name))
  ipcMain.handle('vault:category:update', (_event, id: string, patch: { name?: string; hidden?: boolean }) => vaultStore.updateCategory(id, patch))
  ipcMain.handle('vault:category:delete', (_event, id: string) => vaultStore.deleteCategory(id))

  ipcMain.handle('vault:source:add', (_event, input: { name: string; url?: string; note?: string }) => vaultStore.addSource(input))
  ipcMain.handle('vault:source:update', (_event, id: string, patch: { name?: string; url?: string; hidden?: boolean; note?: string; pattern?: string }) => vaultStore.updateSource(id, patch))
  ipcMain.handle('vault:source:delete', (_event, id: string) => vaultStore.deleteSource(id))

  // 剪贴板检测
  ipcMain.handle('vault:clipboard:get-enabled', () => vaultStore.getClipboardWatchEnabled())
  ipcMain.handle('vault:clipboard:set-enabled', (_event, enabled: boolean) => vaultStore.setClipboardWatchEnabled(enabled))
  ipcMain.handle('vault:clipboard:get-always-on-top', () => vaultStore.getClipboardModalAlwaysOnTop())
  ipcMain.handle('vault:clipboard:get-on-top-ms', () => vaultStore.getClipboardModalOnTopMs())
  /**
   * 渲染层挂载后主动取一次候选。
   * 窗口在后台被销毁后重建时，候选事件可能发在监听器注册之前；
   * 拿到就直接弹窗，拿不到返回 null（正常路径下事件早已送达，这里返回 null）。
   */
  ipcMain.handle('vault:clipboard-candidate:peek', () => clipboardWatcher.takePending())
  ipcMain.handle('vault:clipboard:set-on-top-ms', async (_event, ms: number) => {
    const next = await vaultStore.setClipboardModalOnTopMs(ms)
    // 时长改动在弹窗正显示时也立刻生效：按新时长重新计时
    if (modalVisible && (await vaultStore.getClipboardModalAlwaysOnTop())) await pulseAlwaysOnTop()
    return next
  })
  ipcMain.handle('vault:clipboard:set-always-on-top', async (_event, enabled: boolean) => {
    const next = await vaultStore.setClipboardModalAlwaysOnTop(enabled)
    // 弹窗正开着时改设置：打开就补一次脉冲，关掉则立刻恢复原层级
    if (modalVisible) {
      if (next) await pulseAlwaysOnTop()
      else restorePinnedWindows()
    }
    return next
  })
  // 弹窗显示状态：弹出的瞬间短暂提到最上层，随即自动取消置顶
  ipcMain.on('vault:clipboard:modal-visible', (_event, visible: boolean) => {
    const next = visible === true
    if (next === modalVisible) return
    modalVisible = next
    if (next) void pulseAlwaysOnTop()
    else restorePinnedWindows()
  })

  // 正则校正：样本读取与规则写入（AI 调用在渲染进程复用现有通道）
  ipcMain.handle('vault:calibration:samples', (_event, sourceId: string) => vaultStore.getSecretsForCalibration(sourceId))
  ipcMain.handle('vault:calibration:apply', (_event, input: {
    sourceId: string
    mode: 'source' | 'per-secret'
    pattern?: string
    perSecret?: { id: string; pattern: string }[]
  }) => applyCalibration(input))

  // 定时器常驻，开关在 tick 内检查
  clipboardWatcher.start()
  // 命中候选的瞬间就把窗口唤出并置顶，避免「先出主窗口、一秒后才出弹窗」
  clipboardWatcher.onDetected = () => {
    void pulseAlwaysOnTop()
  }
}

/** 弹窗是否正在显示（渲染进程上报） */
let modalVisible = false
/** 置顶前的原始状态（按窗口 id 记录），脉冲结束后精确恢复 */
const pinnedWindows = new Map<number, boolean>()
/** 脉冲结束后的恢复定时器 */
let restoreTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 置顶时长的兜底值：真实时长由用户在设置里配置（默认 1 秒），
 * 读取失败时退回这个值，避免出现永久置顶。
 */
const ON_TOP_PULSE_FALLBACK_MS = 1000

/** 恢复所有被临时置顶的窗口到用户原本的设置 */
function restorePinnedWindows(): void {
  if (restoreTimer) {
    clearTimeout(restoreTimer)
    restoreTimer = null
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    const previous = pinnedWindows.get(win.id)
    if (previous === undefined) continue
    win.setAlwaysOnTop(previous)
  }
  pinnedWindows.clear()
}

/**
 * 检测到候选时的「脉冲置顶」：先把窗口唤出（最小化/托盘时尤其需要），
 * 再提到最上层，保持用户设定时长后自动取消。
 * 置顶本身只在用户开启「弹窗置顶」时生效；唤出窗口则始终执行，
 * 否则窗口在托盘里时用户根本看不到弹窗。
 */
async function pulseAlwaysOnTop(): Promise<void> {
  /**
   * 先同步把窗口拿出来，再去读配置。
   *
   * 原实现是「await 读完两个设置项 → 再 show」，窗口出现被推迟了几十毫秒；
   * 更麻烦的是窗口在托盘里闲置超过 60 秒会被销毁（window-manager.releaseWindow），
   * 这里不重建的话候选事件根本没人接收，用户就看不到弹窗。
   */
  windowManager.showMainWindow()

  let enabled = false
  let holdMs = ON_TOP_PULSE_FALLBACK_MS
  try {
    enabled = await vaultStore.getClipboardModalAlwaysOnTop()
    if (enabled) holdMs = await vaultStore.getClipboardModalOnTopMs()
  } catch {
    enabled = false
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    if (!enabled) continue
    if (!pinnedWindows.has(win.id)) pinnedWindows.set(win.id, win.isAlwaysOnTop())
    win.setAlwaysOnTop(true, 'screen-saver')
    win.moveTop()
  }
  if (!enabled) return
  if (restoreTimer) clearTimeout(restoreTimer)
  restoreTimer = setTimeout(() => {
    restoreTimer = null
    // 弹窗仍开着也不再置顶：只保留弹出瞬间的那一下
    restorePinnedWindows()
  }, holdMs)
}

async function applyCalibration(input: {
  sourceId: string
  mode: 'source' | 'per-secret'
  pattern?: string
  perSecret?: { id: string; pattern: string }[]
}): Promise<void> {
  if (!input?.sourceId) throw new Error('来源不存在')
  if (input.mode === 'source') {
    await vaultStore.setSourcePattern(input.sourceId, input.pattern)
    // 切换为来源级时，清掉该来源下所有旧的密钥级规则，避免优先级混乱
    for (const secret of await vaultStore.getSecretsForCalibration(input.sourceId)) {
      await vaultStore.setSecretPattern(secret.id, undefined)
    }
  } else {
    await vaultStore.setSourcePattern(input.sourceId, undefined)
    for (const item of input.perSecret ?? []) {
      await vaultStore.setSecretPattern(item.id, item.pattern)
    }
  }
}
