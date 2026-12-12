/**
 * 渲染层日志兜底捕获。
 *
 * 把 console.warn/error 转发到主进程的统一日志（脱敏后落盘），
 * 这样用户在设置页「复制诊断日志」时能拿到渲染层的问题线索，
 * 而不只是主进程的。原始 console 输出保留，DevTools 照常可见。
 *
 * 依赖 preload 暴露的 logDiagnostic（fire-and-forget），不阻塞界面。
 */

type LogDiagnostic = (level: string, scope: string, args: unknown[]) => void

let installed = false

export function installRendererLogCapture(): void {
  if (installed) return
  installed = true

  const logDiagnostic = (globalThis as any)?.electronAPI?.app?.logDiagnostic as LogDiagnostic | undefined
  if (typeof logDiagnostic !== 'function') return

  const originalWarn = console.warn.bind(console)
  const originalError = console.error.bind(console)

  console.warn = (...args: unknown[]) => {
    originalWarn(...args)
    try { logDiagnostic('warn', 'renderer', args) } catch { /* 日志失败不影响界面 */ }
  }
  console.error = (...args: unknown[]) => {
    originalError(...args)
    try { logDiagnostic('error', 'renderer', args) } catch { /* 日志失败不影响界面 */ }
  }
}
