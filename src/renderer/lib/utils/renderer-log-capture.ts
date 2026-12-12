/**
 * 渲染层日志兜底捕获。
 *
 * 把 console.log/info/debug/warn/error 以及未捕获异常转发到主进程的统一日志
 * （脱敏后落盘 + 实时推给设置页流水框），这样用户在「诊断日志」页能看到
 * 主进程和渲染层的完整链路，而不只是主进程的。原始 console 输出保留，
 * DevTools 照常可见。
 *
 * 依赖 preload 暴露的 logDiagnostic（fire-and-forget），不阻塞界面。
 */

type LogDiagnostic = (level: string, scope: string, args: unknown[]) => void

const MAX_ARG_CHARS = 2000

let installed = false

/** IPC 只能结构化克隆可序列化的值：循环引用、DOM 节点、函数一律先转成字符串 */
function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) {
    return `${value.name}: ${value.message}${value.stack ? `\n${value.stack}` : ''}`
  }
  if (value === null || value === undefined) return String(value)
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`

  try {
    const seen = new WeakSet<object>()
    return JSON.stringify(value, (_key, val: unknown) => {
      if (typeof val === 'bigint') return `${val}n`
      if (typeof val === 'function') return `[Function ${val.name || 'anonymous'}]`
      if (val instanceof Error) return `${val.name}: ${val.message}`
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[Circular]'
        seen.add(val)
      }
      return val
    })
  } catch {
    return String(value)
  }
}

function serializeArgs(args: readonly unknown[]): string[] {
  return args.map(arg => {
    const text = safeStringify(arg)
    return text.length > MAX_ARG_CHARS ? `${text.slice(0, MAX_ARG_CHARS)}…[截断]` : text
  })
}

export function installRendererLogCapture(): void {
  if (installed) return
  installed = true

  const logDiagnostic = (globalThis as any)?.electronAPI?.app?.logDiagnostic as LogDiagnostic | undefined
  if (typeof logDiagnostic !== 'function') return

  const send = (level: string, scope: string, args: readonly unknown[]) => {
    try {
      logDiagnostic(level, scope, serializeArgs(args))
    } catch {
      // 日志失败不影响界面
    }
  }

  const hook = (method: 'log' | 'info' | 'debug' | 'warn' | 'error', level: string) => {
    const original = (console[method] as (...args: unknown[]) => void).bind(console)
    ;(console as any)[method] = (...args: unknown[]) => {
      original(...args)
      send(level, 'renderer', args)
    }
  }

  hook('log', 'info')
  hook('info', 'info')
  hook('debug', 'debug')
  hook('warn', 'warn')
  hook('error', 'error')

  // 未捕获异常/未处理的 Promise 拒绝：DevTools 里能看到，但用户复制日志时看不到，
  // 这里补一条，排障时能知道界面到底炸在哪。
  window.addEventListener('error', event => {
    const detail = event.error instanceof Error
      ? event.error
      : `${event.message || '脚本错误'} (${event.filename || 'unknown'}:${event.lineno || 0})`
    send('error', 'renderer:uncaught', [detail])
  })
  window.addEventListener('unhandledrejection', event => {
    send('error', 'renderer:unhandledrejection', [event.reason])
  })
}
