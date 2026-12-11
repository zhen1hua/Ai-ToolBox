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

export const PRESET_SOURCES: readonly VaultSource[] = [
  { id: 'openai', name: 'OpenAI', builtin: true, hidden: false, url: 'https://platform.openai.com/api-keys', order: 10 },
  { id: 'anthropic', name: 'Anthropic', builtin: true, hidden: false, url: 'https://console.anthropic.com/settings/keys', order: 20 },
  { id: 'gemini', name: 'Google Gemini', builtin: true, hidden: false, url: 'https://aistudio.google.com/apikey', order: 30 },
  { id: 'deepseek', name: 'DeepSeek', builtin: true, hidden: false, url: 'https://platform.deepseek.com/api_keys', order: 40 },
  { id: 'zhipu', name: '智谱 GLM', builtin: true, hidden: false, url: 'https://open.bigmodel.cn/usercenter/apikeys', order: 50 },
  { id: 'qwen', name: '通义千问', builtin: true, hidden: false, url: 'https://dashscope.console.aliyun.com/apiKey', order: 60 },
  { id: 'kimi', name: 'Kimi', builtin: true, hidden: false, url: 'https://platform.moonshot.cn/console/api-keys', order: 70 },
  { id: 'doubao', name: '豆包', builtin: true, hidden: false, url: 'https://console.volcengine.com/ark', order: 80 },
  { id: 'midjourney', name: 'Midjourney', builtin: true, hidden: false, order: 90 },
  { id: 'stability', name: 'Stability AI', builtin: true, hidden: false, url: 'https://platform.stability.ai/account/keys', order: 100 },
  { id: 'deepl', name: 'DeepL', builtin: true, hidden: false, url: 'https://www.deepl.com/pro-api', order: 110 },
  { id: 'google-translate', name: 'Google 翻译', builtin: true, hidden: false, order: 120 },
  { id: 'youdao', name: '有道翻译', builtin: true, hidden: false, order: 130 },
  { id: 'baidu-translate', name: '百度翻译', builtin: true, hidden: false, order: 140 },
  { id: 'github', name: 'GitHub', builtin: true, hidden: false, url: 'https://github.com/settings/tokens', order: 150 },
  { id: 'gitee', name: 'Gitee', builtin: true, hidden: false, url: 'https://gitee.com/profile/personal_access_tokens', order: 160 },
  { id: 'aliyun', name: '阿里云', builtin: true, hidden: false, order: 170 },
  { id: 'tencent-cloud', name: '腾讯云', builtin: true, hidden: false, order: 180 }
]

/** 密钥名称用纯 ASCII，避免破坏任何按行解析或 shell 调用场景 */
export const SECRET_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/

export function isValidSecretName(name: unknown): name is string {
  return typeof name === 'string' && SECRET_NAME_PATTERN.test(name)
}

export function isNonEmptyName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 64
}
