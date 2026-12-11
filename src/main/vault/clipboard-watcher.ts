/**
 * 剪贴板密钥检测：主进程定时轮询，命中后推给渲染进程弹窗询问。
 *
 * 安全约束：
 * - 候选明文只在内存流转，不写日志、不落盘；用户不保存则丢弃。
 * - A 精确比对：与已存密钥相同的不再提示（只检测新密钥）。
 * - B 正则识别：命中来源/密钥级 pattern 才提示。
 * - 去重：同一份剪贴板内容只判断一次；用户重新复制（内容变化）则重新询问。
 *
 * 规范化：从网页、聊天窗口、终端复制时常带尾部换行或零宽字符，
 * 而识别正则都是 ^...$ 锚定的。必须先规范化再比对，否则会出现
 * 「第一次能弹、之后同样的密钥复制进来却再也不弹」。
 */
import { BrowserWindow, clipboard } from 'electron'
import type { VaultClipboardCandidate } from '@shared/types/vault'
import { vaultStore } from './vault-store'

/**
 * 轮询间隔：越小越跟手，读一次剪贴板本身开销极低。
 * 200ms 是体感与开销的折中——用户复制完密钥后，最多等 0.2 秒就会开始唤出窗口，
 * 而 400ms 时这一步就白等了小半秒（弹窗总延迟里它是最固定的那一段）。
 */
const POLL_INTERVAL_MS = 200
const MIN_LEN = 16
const MAX_LEN = 4096

/** 去掉零宽字符（ZWSP/ZWNJ/ZWJ/word joiner/BOM）与首尾空白，避免锚定正则被尾部换行破坏 */
export function normalizeClipboardText(raw: string): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trim()
}

export class ClipboardWatcher {
  private timer: NodeJS.Timeout | null = null
  /** 上一次处理过的原始剪贴板内容，用于判断「是否是一次新的复制」 */
  private lastRaw = ''
  /**
   * 因为窗口正在加载而没能送出去的候选。
   *
   * 窗口在后台闲置超过 60 秒会被销毁（window-manager.releaseWindow），
   * 检测到密钥时才重建。重建中的页面里，监听器还没注册，直接 send 会丢；
   * 这里留一份，让渲染层挂载完成后主动取一次。
   */
  private pending: VaultClipboardCandidate | null = null
  static readonly PENDING_TTL_MS = 60_000
  /**
   * 命中候选时的回调（由 IPC 注册）。在推事件给渲染进程之前调用，
   * 用来提前唤醒/置顶窗口：否则用户会先看到主窗口、再过一秒才看到弹窗。
   */
  onDetected: (() => void) | null = null

  /** 渲染层挂载后调用：取走那份没送出去的候选（过期或已被取走则返回 null） */
  takePending(now = Date.now()): VaultClipboardCandidate | null {
    const pending = this.pending
    this.pending = null
    if (!pending) return null
    const at = Date.parse(pending.detectedAt ?? '')
    if (Number.isFinite(at) && now - at > ClipboardWatcher.PENDING_TTL_MS) return null
    return pending
  }

  /** 由 IPC 注册时调用一次；定时器常驻，开关在 tick 内检查 */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => { void this.tick() }, POLL_INTERVAL_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private async tick(): Promise<void> {
    try {
      if (!(await vaultStore.getClipboardWatchEnabled())) {
        this.lastRaw = ''
        return
      }
      let raw: string
      try {
        raw = clipboard.readText()
      } catch {
        return
      }
      if (!raw || raw === this.lastRaw) return
      this.lastRaw = raw

      // 只对规范化后的值做比对与入库，换行/空白不会被带进密钥库
      const text = normalizeClipboardText(raw)
      if (text.length < MIN_LEN || text.length > MAX_LEN) return

      // A：与已存密钥精确比对，相同则不提示
      if (await vaultStore.isKnownSecretValue(text)) return
      // B：正则识别
      const match = await vaultStore.matchSecretPattern(text)
      if (!match) return

      const candidate = {
        value: text,
        sourceId: match.sourceId,
        sourceName: match.sourceName,
        categoryId: match.categoryId,
        scope: match.scope,
        ...(match.alternatives ? { alternatives: match.alternatives } : {}),
        detectedAt: new Date().toISOString()
      }
      // 先把窗口唤出来（最小化/托盘时尤其明显），再推候选事件，
      // 让「窗口出现」和「弹窗出现」发生在同一瞬间而不是相隔一秒
      try {
        this.onDetected?.()
      } catch {
        // 唤出失败不影响弹窗本身
      }
      const windows = BrowserWindow.getAllWindows().filter(window => !window.webContents.isDestroyed())
      // 一个窗口都没有（正在重建）时也留一份，等页面挂载后来取
      if (windows.length === 0) this.pending = candidate
      for (const window of windows) {
        // 窗口可能是刚重建的（后台闲置超过 60 秒会被销毁释放内存），
        // 页面还没加载完就 send 会撞在「监听器尚未注册」的空窗上，事件直接丢掉。
        // 留一份 pending 给渲染层挂载后取，用户看到的是「窗口起来 → 弹窗同时到位」。
        if (window.webContents.isLoading()) {
          this.pending = candidate
          window.webContents.once('did-finish-load', () => {
            if (!window.webContents.isDestroyed()) {
              window.webContents.send('vault:clipboard-candidate', candidate)
            }
          })
        } else {
          window.webContents.send('vault:clipboard-candidate', candidate)
        }
      }
    } catch {
      // 检测失败不能影响主进程，静默跳过本轮
    }
  }
}

export const clipboardWatcher = new ClipboardWatcher()
