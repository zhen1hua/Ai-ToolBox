/**
 * 诊断日志的共享定义（主进程 / 渲染进程 / 测试共用）。
 *
 * 设计原则：
 * - 只记事件元数据与错误文本，不记业务数据本身；
 * - 任何进入日志的文本都要先脱敏，密钥 / token / 口令绝不落盘，
 *   更不能通过「一键复制」被顺手贴到聊天或工单里；
 * - 这里的函数都是纯函数，不依赖 electron / fs，方便单测。
 */

export type DiagnosticLogLevel = 'error' | 'warn' | 'info' | 'debug'

export interface DiagnosticLogEntry {
  /** ISO 时间戳 */
  at: string
  level: DiagnosticLogLevel
  /** 来源模块，如 main / renderer / mysql-sync */
  scope: string
  /** 已经脱敏并截断的单行文本 */
  message: string
}

/** 日志保留天数：超过的文件在写入与复制时都会清理 */
export const DIAGNOSTIC_LOG_RETENTION_DAYS = 7

/** 一键复制的总量上限，避免一次贴出几十 MB 卡死剪贴板 */
export const DIAGNOSTIC_LOG_MAX_COLLECT_BYTES = 2 * 1024 * 1024

/** 单条消息截断长度：stack 再长也只留开头，避免一行撑爆日志文件 */
export const DIAGNOSTIC_LOG_MAX_MESSAGE_CHARS = 2048

/** 需要脱敏的字段名（大小写不敏感，匹配 key=value / "key": "value" 两种写法） */
const SENSITIVE_KEYS = [
  'password', 'passwd', 'pwd', 'secret', 'token', 'apikey', 'api_key', 'api-key',
  'authorization', 'auth', 'accesskey', 'access_key', 'secretkey', 'secret_key',
  'privatekey', 'private_key', 'credential', 'credentials', 'masterkey', 'master_key',
  'sessionpassword', 'session_password', 'backuppassword', 'backup_password',
  'api-secret', 'clientsecret', 'client_secret', '口令', '密码', '密钥'
]

const SENSITIVE_KEY_RE = new RegExp(
  `(["']?(${SENSITIVE_KEYS.join('|')})["']?\\s*[:=]\\s*)(["']?)([^"',;\\s}\\]]{2,})\\3`,
  'gi'
)

/** 常见密钥字面量：sk- / ghp_ / AIza / xox / JWT / 私钥头 / 数据库连接串里的密码 */
const SECRET_LITERAL_RES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(sc-|sk-ant-|sk-proj-)[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b([a-z][a-z0-9+.-]*:\/\/[^:/\s]+:)([^@/\s]{3,})@/gi
]

const REDACTED = '[已脱敏]'

/**
 * 脱敏：先把 key=value 里的值抹掉，再抹掉独立的密钥字面量。
 * 已经脱敏过的内容不会重复处理（替换结果不含上述模式）。
 */
export function sanitizeDiagnosticText(text: string): string {
  if (!text) return ''
  let out = text.replace(SENSITIVE_KEY_RE, (_m, prefix: string, _key: string, quote: string) =>
    `${prefix}${quote}${REDACTED}${quote}`
  )
  for (const re of SECRET_LITERAL_RES) {
    re.lastIndex = 0
    out = out.replace(re, (match, ...groups) => {
      // 数据库连接串保留 `scheme://user:`，只替换密码部分
      if (groups.length && typeof groups[0] === 'string' && match.includes('://')) {
        return `${groups[0]}${REDACTED}@`
      }
      return REDACTED
    })
  }
  return out
}

/** 把任意 console 参数转成可读字符串；Error 保留堆栈，对象走 JSON */
export function formatDiagnosticArgs(args: readonly unknown[]): string {
  const parts: string[] = []
  for (const arg of args) {
    if (arg instanceof Error) {
      parts.push(`${arg.name}: ${arg.message}${arg.stack ? `\n${arg.stack}` : ''}`)
      continue
    }
    if (typeof arg === 'string') {
      parts.push(arg)
      continue
    }
    if (arg === null || arg === undefined || typeof arg === 'number' || typeof arg === 'boolean' || typeof arg === 'bigint') {
      parts.push(String(arg))
      continue
    }
    try {
      parts.push(JSON.stringify(arg))
    } catch {
      parts.push(String(arg))
    }
  }
  const joined = parts.join(' ')
  const sanitized = sanitizeDiagnosticText(joined)
  return sanitized.length > DIAGNOSTIC_LOG_MAX_MESSAGE_CHARS
    ? `${sanitized.slice(0, DIAGNOSTIC_LOG_MAX_MESSAGE_CHARS)}…[截断]`
    : sanitized
}

/** 把一条日志格式化成可追加到文本文件的行 */
export function formatDiagnosticLine(entry: DiagnosticLogEntry): string {
  const level = entry.level.toUpperCase().padEnd(5, ' ')
  return `[${entry.at}][${level}][${entry.scope}] ${entry.message}`
}

/** 从文件名解析日期：app-YYYY-MM-DD.log → 时间戳；解析失败返回 NaN */
export function parseDailyLogDate(fileName: string): number {
  const match = /^app-(\d{4}-\d{2}-\d{2})\.log$/i.exec(fileName)
  if (!match) return Number.NaN
  const time = Date.parse(`${match[1]}T00:00:00Z`)
  return Number.isFinite(time) ? time : Number.NaN
}
