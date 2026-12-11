/**
 * 密钥存储（vault）共享类型与预置清单。
 *
 * 数据模型参考 veil：https://github.com/pioneerdinc/veil （MIT License）
 * 本项目将 veil 的 vault/name/value 三元组扩展为「分类 + 来源 + 密钥」，
 * 密钥值仍使用 veil 的 AES-256-GCM + hex(nonce||ciphertext) 格式加密。
 */

export interface VaultCategory {
  id: string
  name: string
  /** 预置项不可删除，但可以隐藏 */
  builtin: boolean
  hidden: boolean
  order: number
}

export interface VaultSource {
  id: string
  name: string
  builtin: boolean
  hidden: boolean
  /** 该平台的密钥申请地址，方便回溯来源 */
  url?: string
  note?: string
  /** 剪贴板识别用的正则特征（字符串形式，由用户确认后写入） */
  pattern?: string
  order: number
}

/** 落盘记录（encrypted 为密文，永不发给渲染进程） */
export interface VaultSecretRecord {
  id: string
  name: string
  categoryId: string
  sourceId: string
  note: string
  createdAt: string
  updatedAt: string
  encrypted: string
  /** 同来源下密钥差异过大时，按密钥单独生成的识别正则 */
  pattern?: string
}

/** 发给渲染进程的密钥元数据，不含值 */
export type VaultSecret = Omit<VaultSecretRecord, 'encrypted'>

export interface VaultSnapshot {
  categories: VaultCategory[]
  sources: VaultSource[]
  secrets: VaultSecret[]
}

export interface VaultStatus {
  configured: boolean
  encryptionAvailable: boolean
  unavailableReason?: string
}

/** 剪贴板检测命中后推给渲染进程的候选（明文仅在内存中，不落盘） */
export interface VaultClipboardCandidate {
  /** 候选明文，仅用于弹窗展示与保存，绝不写日志/落盘 */
  value: string
  /** 识别到的来源建议 */
  sourceId: string
  sourceName: string
  categoryId: string
  scope: 'source' | 'secret'
  /** 命中时间（ISO），用于去重 */
  detectedAt: string
}

export interface VaultSecretInput {
  name: string
  categoryId: string
  sourceId: string
  note?: string
  value: string
}

export const PRESET_CATEGORIES: readonly VaultCategory[] = [
  { id: 'llm', name: '大语言模型', builtin: true, hidden: false, order: 10 },
  { id: 'image', name: '生图模型', builtin: true, hidden: false, order: 20 },
  { id: 'translation', name: '翻译', builtin: true, hidden: false, order: 30 },
  { id: 'embedding', name: '嵌入模型', builtin: true, hidden: false, order: 40 },
  { id: 'speech', name: '语音合成', builtin: true, hidden: false, order: 50 },
  { id: 'devops', name: '云服务 / 开发工具', builtin: true, hidden: false, order: 60 }
]

/**
 * 内置来源的剪贴板识别正则（保守匹配，^...$ 整串锚定，避免把含 token 的普通文本误判为密钥）。
 * 这些是"常见密钥形态"的启发式规则，仅用于提示用户，不保证覆盖所有平台；用户可在来源管理里修改。
 */
export const COMMON_SECRET_PATTERN = {
  openai: '^sk-(proj-)?[A-Za-z0-9_-]{16,}$',
  anthropic: '^sk-ant-[A-Za-z0-9_-]{16,}$',
  gemini: '^AIza[A-Za-z0-9_-]{30,}$',
  github: '^(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|gho_[A-Za-z0-9]{36}|ghu_[A-Za-z0-9]{36})$',
  gitee: '^[A-Za-z0-9]{32}$'
} as const

export const PRESET_SOURCES: readonly VaultSource[] = [
  { id: 'openai', name: 'OpenAI', builtin: true, hidden: false, url: 'https://platform.openai.com/api-keys', pattern: COMMON_SECRET_PATTERN.openai, order: 10 },
  { id: 'anthropic', name: 'Anthropic', builtin: true, hidden: false, url: 'https://console.anthropic.com/settings/keys', pattern: COMMON_SECRET_PATTERN.anthropic, order: 20 },
  { id: 'gemini', name: 'Google Gemini', builtin: true, hidden: false, url: 'https://aistudio.google.com/apikey', pattern: COMMON_SECRET_PATTERN.gemini, order: 30 },
  { id: 'deepseek', name: 'DeepSeek', builtin: true, hidden: false, url: 'https://platform.deepseek.com/api_keys', pattern: '^sk-[A-Za-z0-9]{32,}$', order: 40 },
  { id: 'zhipu', name: '智谱 GLM', builtin: true, hidden: false, url: 'https://open.bigmodel.cn/usercenter/apikeys', order: 50 },
  { id: 'qwen', name: '通义千问', builtin: true, hidden: false, url: 'https://dashscope.console.aliyun.com/apiKey', pattern: '^sk-[A-Za-z0-9]{32,}$', order: 60 },
  { id: 'kimi', name: 'Kimi', builtin: true, hidden: false, url: 'https://platform.moonshot.cn/console/api-keys', pattern: '^sk-[A-Za-z0-9]{32,}$', order: 70 },
  { id: 'doubao', name: '豆包', builtin: true, hidden: false, url: 'https://console.volcengine.com/ark', order: 80 },
  { id: 'midjourney', name: 'Midjourney', builtin: true, hidden: false, order: 90 },
  { id: 'stability', name: 'Stability AI', builtin: true, hidden: false, url: 'https://platform.stability.ai/account/keys', pattern: '^sk-[A-Za-z0-9]{40,}$', order: 100 },
  { id: 'deepl', name: 'DeepL', builtin: true, hidden: false, url: 'https://www.deepl.com/pro-api', order: 110 },
  { id: 'google-translate', name: 'Google 翻译', builtin: true, hidden: false, order: 120 },
  { id: 'youdao', name: '有道翻译', builtin: true, hidden: false, order: 130 },
  { id: 'baidu-translate', name: '百度翻译', builtin: true, hidden: false, order: 140 },
  { id: 'github', name: 'GitHub', builtin: true, hidden: false, url: 'https://github.com/settings/tokens', pattern: COMMON_SECRET_PATTERN.github, order: 150 },
  { id: 'gitee', name: 'Gitee', builtin: true, hidden: false, url: 'https://gitee.com/profile/personal_access_tokens', pattern: COMMON_SECRET_PATTERN.gitee, order: 160 },
  { id: 'aliyun', name: '阿里云', builtin: true, hidden: false, order: 170 },
  { id: 'tencent-cloud', name: '腾讯云', builtin: true, hidden: false, order: 180 }
]

/**
 * 密钥名称允许中文、字母、数字、点、下划线、短横线；长度 1-64 字符。
 * 禁止空白/换行/控制字符，避免破坏按行解析、shell 调用和显示。
 */
export const SECRET_NAME_PATTERN = /^(?![\s])[\p{L}\p{N}_.-]{1,64}$/u

export function isValidSecretName(name: unknown): name is string {
  return typeof name === 'string' && SECRET_NAME_PATTERN.test(name)
}

/** 校验用户/大模型给出的识别正则是否可安全编译（不含标志位，拒绝危险回溯由主进程做） */
export function isValidPattern(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 512) return false
  if (/\s/.test(pattern.trim())) return false
  try {
    new RegExp(pattern)
    return true
  } catch {
    return false
  }
}

export function isNonEmptyName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 64
}
