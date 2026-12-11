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
import { vaultStore } from './vault-store'

/** 轮询间隔：越小越跟手，读一次剪贴板本身开销极低 */
const POLL_INTERVAL_MS = 400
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
   * 命中候选时的回调（由 IPC 注册）。在推事件给渲染进程之前调用，
   * 用来提前唤醒/置顶窗口：否则用户会先看到主窗口、再过一秒才看到弹窗。
   */
  onDetected: (() => void) | null = null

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
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.webContents.isDestroyed()) {
          window.webContents.send('vault:clipboard-candidate', candidate)
        }
      }
    } catch {
      // 检测失败不能影响主进程，静默跳过本轮
    }
  }
}

export const clipboardWatcher = new ClipboardWatcher()
