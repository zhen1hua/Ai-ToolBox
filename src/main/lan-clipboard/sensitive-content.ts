/**
 * 敏感剪贴板标记：让「从密钥库复制出来的内容」不参与局域网广播。
 *
 * 为什么需要：局域网剪贴板是「本机剪贴板变了就推给所有已配对设备」的语义，
 * 它分不清用户复制的是购物链接还是 API 密钥。密钥库的复制按钮如果不做任何事，
 * 一次复制就等于把所有已配对设备（包括手机网页入口）都写进了一份明文密钥。
 *
 * 实现取舍：
 * - 按「内容指纹」而不是时间窗。时间窗只能猜「这几秒内变的内容都别发」，
 *   用户复制完密钥 300ms 内又复制了别的东西就会被一起吞掉；指纹能精确认领。
 *   指纹算法与 lan-clipboard 的判重标识完全一致（sha256(utf8 文本)），
 *   所以这里记下的 identity 与 watcher 读到的必然是同一个。
 * - 带 TTL 且**不是**一次性的：同一串文本在有效期内始终算敏感。
 *   标记在本机剪贴板里还留着这串密钥时也要持续生效——否则「手机网页入口启动时
 *   把当前剪贴板塞进列表」这一步会把它补发出去。
 * - 只存哈希，不存明文，标记完立刻丢掉原文。
 */

import { createTextSnapshot } from './clipboard-bridge'

/** 标记有效期：密钥在剪贴板里最多停留这么久（与「复制后 15 秒自动清空」配合） */
export const SENSITIVE_MARK_TTL_MS = 120_000

const marks = new Map<string, number>()

/** 登记一段敏感文本（形如密钥）。同一内容重复登记会刷新有效期。 */
export function markSensitiveClipboardText(
  text: string,
  options: { ttlMs?: number; now?: number } = {}
): void {
  if (typeof text !== 'string' || text.length === 0) return
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? SENSITIVE_MARK_TTL_MS
  // 顺手清掉过期项，避免长时间开着应用时 Map 只增不减
  for (const [identity, expiresAt] of marks) {
    if (expiresAt <= now) marks.delete(identity)
  }
  marks.set(createTextSnapshot(text).identity, now + ttlMs)
}

/** 这条内容是不是刚从密钥库复制出来的？（只查询，不消费） */
export function isSensitiveClipboardIdentity(identity: string, now = Date.now()): boolean {
  if (typeof identity !== 'string' || identity.length === 0) return false
  const expiresAt = marks.get(identity)
  if (expiresAt === undefined) return false
  if (expiresAt <= now) {
    marks.delete(identity)
    return false
  }
  return true
}

/** 当前登记的条数（测试与诊断用） */
export function sensitiveMarkCount(): number {
  return marks.size
}

/** 清空全部标记（测试用） */
export function clearSensitiveClipboardMarks(): void {
  marks.clear()
}
