/**
 * 剪贴板密钥检测：主进程定时轮询，命中后推给渲染进程弹窗询问。
 *
 * 安全约束：
 * - 候选明文只在内存流转，不写日志、不落盘；用户不保存则丢弃。
 * - A 精确比对：与已存密钥相同的不再提示（只检测新密钥）。
 * - B 正则识别：命中来源/密钥级 pattern 才提示。
 * - 去重：同一内容在冷却期内不重复提示；用户主动忽略后同一内容不再提示。
 */
import { BrowserWindow, clipboard } from 'electron'
import { vaultStore } from './vault-store'

const POLL_INTERVAL_MS = 1500
const DISMISS_TTL_MS = 5 * 60 * 1000

export class ClipboardWatcher {
  private timer: NodeJS.Timeout | null = null
  private lastText = ''
  private readonly dismissed = new Map<string, number>()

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

  /** 渲染进程处理完候选后调用，避免同一内容反复弹窗 */
  dismiss(value: string): void {
    if (typeof value === 'string') this.dismissed.set(value, Date.now())
    // 清理过期项
    const now = Date.now()
    for (const [key, at] of this.dismissed) {
      if (now - at > DISMISS_TTL_MS) this.dismissed.delete(key)
    }
  }

  private async tick(): Promise<void> {
    try {
      if (!(await vaultStore.getClipboardWatchEnabled())) {
        this.lastText = ''
        return
      }
      let text: string
      try {
        text = clipboard.readText()
      } catch {
        return
      }
      if (!text || text === this.lastText) return
      this.lastText = text
      if (text.length < 16 || text.length > 4096) return
      if (this.dismissed.has(text)) return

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
        detectedAt: new Date().toISOString()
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
