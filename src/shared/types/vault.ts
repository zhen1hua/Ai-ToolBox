/**
 * 密钥存储（vault）共享类型与预置清单。
 *
 * 数据模型参考 veil：https://github.com/pioneerdinc/veil （MIT License）
 * 本项目将 veil 的 vault/name/value 三元组扩展为「分类 + 来源 + 密钥」，
 * 密钥值仍使用 veil 的 AES-256-GCM + hex(nonce||ciphertext) 格式加密。
 */

import type { BackupEncryptionMeta } from '../backup-crypto'

export interface VaultCategory {
  id: string
  name: string
  /** 预置项不可删除，但可以隐藏 */
  builtin: boolean
  hidden: boolean
  order: number
  /** 最后一次被用户修改的时间（ISO）。跨设备合并靠它判断谁更新；预置默认值没有这个字段 */
  updatedAt?: string
}

/**
 * 校验接口的认证方式。
 * - bearer：Authorization: Bearer {key}（大多数 OpenAI 兼容平台）
 * - x-api-key：x-api-key: {key}（Anthropic 及其兼容实现）
 * - header：自定义请求头名，值就是密钥
 * - basic：HTTP Basic，密钥作为用户名（Stripe 这类）
 * - none：不加认证头（密钥已经写在地址的 {key} 占位里，如 Gemini）
 */
export type VaultProbeAuth = 'bearer' | 'x-api-key' | 'header' | 'basic' | 'none'

export const VAULT_PROBE_AUTHS = ['bearer', 'x-api-key', 'header', 'basic', 'none'] as const

export function isVaultProbeAuth(value: unknown): value is VaultProbeAuth {
  return typeof value === 'string' && (VAULT_PROBE_AUTHS as readonly string[]).includes(value)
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
  /**
   * 校验接口地址（用于「测试密钥是否有效」）。支持 {key} 占位；
   * 留空时使用内置规则，内置也没有则视为不支持自动检测。
   */
  probeUrl?: string
  /** 校验接口的认证方式，留空时用内置规则（通常是 Bearer） */
  probeAuth?: VaultProbeAuth
  /** probeAuth 为 header 时的请求头名称，例如 api-key */
  probeHeader?: string
  order: number
  /**
   * 最后一次被用户修改的时间（ISO）。跨设备合并靠它判断谁更新：
   * 预置默认值没有这个字段，所以对端任何改动都会覆盖本机的未改动状态。
   */
  updatedAt?: string
}

/**
 * 密钥有效性探测结果：
 * - valid：平台接受了这个密钥
 * - invalid：密钥无效 / 被撤销 / 填写错误
 * - quota：密钥可用，但额度用尽、欠费或计费未开通
 * - rate_limit：密钥可用，只是当下被限流
 * - permission：权限不足或所在地区不被支持
 * - banned：账号被封禁 / 停用（比密钥失效更严重）
 * - error：网络不通、超时或平台故障，无法判定（不当作失效）
 * - unsupported：该平台没有可直接校验的接口（如需要 AK/SK 签名）
 */
export type SecretProbeStatus =
  | 'valid'
  | 'invalid'
  | 'quota'
  | 'rate_limit'
  | 'permission'
  | 'banned'
  | 'error'
  | 'unsupported'

export const SECRET_PROBE_STATUSES = [
  'valid',
  'invalid',
  'quota',
  'rate_limit',
  'permission',
  'banned',
  'error',
  'unsupported'
] as const

export function isSecretProbeStatus(value: unknown): value is SecretProbeStatus {
  return typeof value === 'string' && (SECRET_PROBE_STATUSES as readonly string[]).includes(value)
}

/** 余额（部分平台支持，探测时顺带读取） */
export interface VaultSecretBalance {
  amount: number
  currency: string
}

/** 最近一次探测结果，只保存结论，不保存任何密钥内容 */
export interface VaultSecretCheck {
  /** 探测时间（ISO） */
  at: string
  status: SecretProbeStatus
  /** 面向用户的简短说明（已脱敏） */
  message: string
  httpStatus?: number
  balance?: VaultSecretBalance
}

/** 探测返回给渲染进程的结果（带密钥 id） */
export interface VaultProbeResult extends VaultSecretCheck {
  id: string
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
  /** 最近一次「测试密钥是否有效」的结论 */
  lastCheck?: VaultSecretCheck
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

/**
 * 单条密钥在同步包里的形态。
 *
 * 与落盘的 VaultSecretRecord 的差别只有一处：`encrypted` 换成 `value` 明文。
 * 明文只存在于「主进程内存 → 备份口令密文」这一段，落地即被封印，
 * 换机后由对端主进程重新用本机主密钥加密。
 */
export interface VaultSyncSecret {
  id: string
  name: string
  categoryId: string
  sourceId: string
  note: string
  createdAt: string
  updatedAt: string
  pattern?: string
  lastCheck?: VaultSecretCheck
  /** 明文密钥值 */
  value: string
}

/**
 * 已删除密钥的墓碑。
 *
 * 为什么必须有：合并规则是「远端有、本机没有 → 补进本机」。
 * 只做硬删除的话，「A 机删了这条」和「A 机从来没有这条」在同步包里长得一模一样，
 * 对端一定会把删掉的密钥再补回来（删除动作永久丢失）。
 * 所以删除必须留下带时间戳的痕迹，让两端能比较「删除」和「最后修改」谁更晚。
 */
export interface VaultSecretTombstone {
  id: string
  /** 留名称是为了排查问题时不至于只剩一串 uuid */
  name: string
  categoryId: string
  /** 删除时间（ISO），与密钥的 updatedAt 同一时间轴比较 */
  deletedAt: string
}

/**
 * 已删除分类 / 来源的墓碑。
 *
 * 目录项跟着整包快照一起同步，包里只发「当前清单」的话，删除在包里没有任何痕迹，
 * 对端下一轮必然把它原样补回来 —— 与密钥墓碑同源的问题，规则也一致：
 * 删除时间与记录的 updatedAt 比较，谁更晚谁生效。
 */
export interface VaultCatalogTombstone {
  id: string
  kind: 'category' | 'source'
  /** 删除时的名字，仅用于排查问题，不参与合并判断 */
  name: string
  /** 删除时间（ISO） */
  deletedAt: string
}

/** 封印前的同步快照（只在主进程内存里出现） */
export interface VaultSyncSnapshot {
  version: 1
  categories: VaultCategory[]
  sources: VaultSource[]
  clipboardWatchEnabled: boolean
  clipboardModalAlwaysOnTop: boolean
  clipboardModalOnTopMs: number
  secrets: VaultSyncSecret[]
  /** 删除墓碑；老版本封包没有这个字段，按空数组处理 */
  deletedSecrets?: VaultSecretTombstone[]
  /** 分类 / 来源的删除墓碑；老版本封包没有这个字段，按空数组处理 */
  deletedCatalog?: VaultCatalogTombstone[]
}

/**
 * 跨设备同步包：整包用备份口令（PBKDF2 + AES-256-GCM）封印后的密文。
 *
 * 为什么不复用落盘密文直接同步：落盘密文的主密钥由系统钥匙串 / DPAPI 保护，
 * 换一台机器解不开，同步过去只会是一堆坏数据。所以同步必须重新用「口令」加密。
 *
 * 字段名刻意不含 password/token/secret 等词根：设置同步的字段级加密器按字段名
 * 判断要不要加密，这里已经整体是密文，不需要也不应该被再包一层。
 */
export interface VaultSyncPackage {
  /** 加密参数（salt / 迭代次数），解封用 */
  encryption: BackupEncryptionMeta
  /** 密文，形如 enc:v1:<base64(iv||ciphertext||tag)> */
  sealedValue: string
}

/** 导入同步包的合并结果 */
export interface VaultSyncImportResult {
  addedSecrets: number
  updatedSecrets: number
  /** 远端更旧 / 同名冲突 / 数据不合法 / 已被远端删除而跳过的条数 */
  skippedSecrets: number
  /** 因远端墓碑（删除动作）而从本机删掉的条数 */
  deletedSecrets: number
  addedCategories: number
  updatedCategories: number
  addedSources: number
  updatedSources: number
  /** 因远端墓碑而从本机删掉的分类数 */
  deletedCategories: number
  /** 因远端墓碑而从本机删掉的来源数 */
  deletedSources: number
  /**
   * 远端已删除、但本机还有密钥挂在该分类下，因此没有删掉的分类数。
   *
   * 保留是为了不让密钥变成孤儿（读盘时孤儿密钥会被过滤掉，等于悄悄丢数据）。
   * 这类删除只在本机之外生效，需要调用方能看到而不是当成「已同步」。
   */
  retainedCategories: number
  /** 同上，来源维度的保留数 */
  retainedSources: number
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
  /**
   * 形态无法唯一识别的其它候选来源。
   * 例如 sk- + 随机串同时像 DeepSeek / 通义 / Kimi / 硅基流动，
   * 此时 sourceId 只是「按顺序排序后的第一个」，用户需在弹窗里确认。
   */
  alternatives?: { sourceId: string; sourceName: string }[]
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
  { id: 'video', name: '视频生成', builtin: true, hidden: false, order: 30 },
  { id: 'speech', name: '语音 / 音频', builtin: true, hidden: false, order: 40 },
  { id: 'embedding', name: '嵌入与重排', builtin: true, hidden: false, order: 50 },
  { id: 'translation', name: '翻译', builtin: true, hidden: false, order: 60 },
  { id: 'search', name: '搜索与检索', builtin: true, hidden: false, order: 70 },
  { id: 'devops', name: '云服务 / 开发工具', builtin: true, hidden: false, order: 80 },
  { id: 'data', name: '数据与协作', builtin: true, hidden: false, order: 90 },
  { id: 'messaging', name: '消息与邮件', builtin: true, hidden: false, order: 100 },
  { id: 'payment', name: '支付与商务', builtin: true, hidden: false, order: 110 }
]

/** 32 位小写十六进制：Gitee 私人令牌、AssemblyAI、Azure 语音等都是这个形状，无法唯一识别 */
const HEX32 = '^[0-9a-f]{32}$'

/**
 * 内置来源的剪贴板识别正则（保守匹配，^...$ 整串锚定，避免把含 token 的普通文本误判为密钥）。
 * 这些是"常见密钥形态"的启发式规则，仅用于提示用户，不保证覆盖所有平台；用户可在来源管理里修改。
 */
export const COMMON_SECRET_PATTERN = {
  // 新版 OpenAI 密钥带 sk-proj- 前缀，可唯一识别；老版 sk- + 随机串与 DeepSeek、
  // Stability 等完全同形，归入下面的 genericSk 弱规则，避免把别家密钥认成 OpenAI
  openai: '^sk-proj-[A-Za-z0-9_-]{16,}$',
  anthropic: '^sk-ant-[A-Za-z0-9_-]{16,}$',
  gemini: '^AIza[A-Za-z0-9_-]{30,}$',
  github: '^(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,}|gho_[A-Za-z0-9]{36}|ghu_[A-Za-z0-9]{36})$',
  gitee: HEX32,
  openrouter: '^sk-or-v1-[A-Za-z0-9]{32,}$',
  groq: '^gsk_[A-Za-z0-9]{40,}$',
  xai: '^xai-[A-Za-z0-9]{40,}$',
  huggingface: '^hf_[A-Za-z0-9]{30,}$',
  replicate: '^r8_[A-Za-z0-9]{30,}$',
  stripe: '^(sk|rk)_(live|test)_[A-Za-z0-9]{16,}$',
  slack: '^xox[baprs]-[A-Za-z0-9-]{10,}$',
  telegram: '^[0-9]{8,10}:[A-Za-z0-9_-]{35}$',
  npm: '^npm_[A-Za-z0-9]{36}$',
  notion: '^(secret_[A-Za-z0-9]{43}|ntn_[A-Za-z0-9]{40,})$',
  figma: '^figd_[A-Za-z0-9_-]{30,}$',
  resend: '^re_[A-Za-z0-9]{20,}$',
  sendgrid: '^SG\\.[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{20,}$',
  tavily: '^tvly-[A-Za-z0-9]{20,}$',
  perplexity: '^pplx-[A-Za-z0-9]{32,}$',
  nvidia: '^nvapi-[A-Za-z0-9_-]{30,}$',
  gitlab: '^glpat-[A-Za-z0-9_-]{20,}$',
  supabase: '^sbp_[a-f0-9]{40}$',
  airtable: '^pat[A-Za-z0-9]{14}\\.[a-f0-9]{64}$',
  aws: '^(AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z0-9]{16}$',
  aliyun: '^LTAI[A-Za-z0-9]{12,20}$',
  tencent: '^AKID[A-Za-z0-9]{13,40}$',
  deepl: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:fx$',
  fal: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[a-f0-9]{32}$',
  elevenlabs: '^sk_[a-f0-9]{40,}$',
  deepseek: '^sk-[A-Za-z0-9]{32,}$',
  /**
   * 形似 sk- 的通用密钥：老版 OpenAI、DeepSeek、通义千问、Kimi、硅基流动、
   * 百川、Stability 等厂商的密钥都是 sk- + 随机串，字面上无法区分。
   * 归入「弱规则」：命中后不直接定来源，而是在弹窗里列出候选请用户确认。
   */
  genericSk: '^sk-[A-Za-z0-9]{32,}$',
  /** 32 位小写 hex：Gitee / AssemblyAI / Azure 语音共用，同样只能列候选 */
  genericHex32: HEX32
} as const

/** 弱规则：只能说明「这是一把某种形态的密钥」，不足以唯一确定来源 */
export const WEAK_SECRET_PATTERNS: readonly string[] = [
  COMMON_SECRET_PATTERN.genericSk,
  COMMON_SECRET_PATTERN.genericHex32
]

export function isWeakSecretPattern(pattern: string | undefined): boolean {
  return typeof pattern === 'string' && WEAK_SECRET_PATTERNS.includes(pattern)
}

/**
 * 预置来源清单。
 *
 * - url：密钥申请 / 官网地址（列表里可点开）
 * - probeUrl：只读校验接口，支持 {key} 占位；留空表示暂不支持自动检测
 * - pattern：剪贴板识别正则，只给「前缀唯一」的平台，避免把同一串密钥误归到别家
 *
 * 校验方式全部是「列模型 / 查账号 / 查余额」这类只读接口，不会消耗额度。
 */
interface PresetSourceRow {
  id: string
  name: string
  url?: string
  note?: string
  probeUrl?: string
  pattern?: string
}

const PRESET_SOURCE_ROWS: readonly PresetSourceRow[] = [
  // -------- 大语言模型 --------
  { id: 'openai', name: 'OpenAI', url: 'https://platform.openai.com/api-keys', probeUrl: 'https://api.openai.com/v1/models', pattern: COMMON_SECRET_PATTERN.openai },
  { id: 'anthropic', name: 'Anthropic', url: 'https://console.anthropic.com/settings/keys', probeUrl: 'https://api.anthropic.com/v1/models', pattern: COMMON_SECRET_PATTERN.anthropic },
  { id: 'gemini', name: 'Google Gemini', url: 'https://aistudio.google.com/apikey', probeUrl: 'https://generativelanguage.googleapis.com/v1beta/models?key={key}', pattern: COMMON_SECRET_PATTERN.gemini },
  { id: 'deepseek', name: 'DeepSeek', url: 'https://platform.deepseek.com/api_keys', probeUrl: 'https://api.deepseek.com/user/balance', pattern: COMMON_SECRET_PATTERN.genericSk },
  { id: 'zhipu', name: '智谱 GLM', url: 'https://open.bigmodel.cn/usercenter/apikeys', probeUrl: 'https://open.bigmodel.cn/api/paas/v4/models' },
  { id: 'qwen', name: '通义千问', url: 'https://dashscope.console.aliyun.com/apiKey', probeUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models', pattern: COMMON_SECRET_PATTERN.genericSk },
  { id: 'kimi', name: 'Kimi', url: 'https://platform.moonshot.cn/console/api-keys', probeUrl: 'https://api.moonshot.cn/v1/users/me/balance', pattern: COMMON_SECRET_PATTERN.genericSk },
  { id: 'doubao', name: '豆包 / 火山方舟', url: 'https://console.volcengine.com/ark', probeUrl: 'https://ark.cn-beijing.volces.com/api/v3/models' },
  { id: 'baichuan', name: '百川智能', url: 'https://platform.baichuan-ai.com/console/apikey', probeUrl: 'https://api.baichuan-ai.com/v1/models', pattern: COMMON_SECRET_PATTERN.genericSk },
  { id: 'minimax', name: 'MiniMax', url: 'https://platform.minimaxi.com/user-center/basic-information/interface-key', probeUrl: 'https://api.minimaxi.com/v1/models' },
  { id: 'stepfun', name: '阶跃星辰', url: 'https://platform.stepfun.com/interface-key', probeUrl: 'https://api.stepfun.com/v1/models' },
  { id: 'yi', name: '零一万物', url: 'https://platform.lingyiwanwu.com/apikeys' },
  { id: 'hunyuan', name: '腾讯混元', url: 'https://console.cloud.tencent.com/hunyuan/api-key', probeUrl: 'https://api.hunyuan.cloud.tencent.com/v1/models' },
  { id: 'spark', name: '讯飞星火', url: 'https://console.xfyun.cn/services/bmx1', probeUrl: 'https://spark-api-open.xf-yun.com/v1/models' },
  { id: 'ai360', name: '360 智脑', url: 'https://ai.360.com/platform/apis', probeUrl: 'https://api.360.cn/v1/models' },
  { id: 'siliconflow', name: '硅基流动', url: 'https://cloud.siliconflow.cn/account/ak', probeUrl: 'https://api.siliconflow.cn/v1/user/info', pattern: COMMON_SECRET_PATTERN.genericSk },
  { id: 'modelscope', name: '魔搭 ModelScope', url: 'https://modelscope.cn/my/myaccesstoken', probeUrl: 'https://modelscope.cn/api/v1/users/me' },
  { id: 'sensenova', name: '商汤日日新', url: 'https://platform.sensenova.cn/console/api-key', probeUrl: 'https://token.sensenova.cn/v1/models' },
  { id: 'modelbest', name: '面壁智能 MiniCPM', url: 'https://platform.modelbest.cn', probeUrl: 'https://api.modelbest.cn/v1/models' },
  { id: 'internlm', name: '书生浦语 InternLM', url: 'https://internlm.intern-ai.org.cn', probeUrl: 'https://internlm.intern-ai.org.cn/api/v1/models' },
  { id: 'mobvoi', name: '出门问问', url: 'https://openapi.mobvoi.com' },
  { id: 'tiangong', name: '昆仑万维天工', url: 'https://model-platform.tiangong.cn' },
  { id: 'langboat', name: '澜舟科技', url: 'https://www.langboat.com' },
  { id: 'pangu', name: '华为盘古', url: 'https://www.huaweicloud.com/product/pangu.html' },
  { id: 'bluelm', name: 'vivo 蓝心', url: 'https://developers.vivo.com' },
  { id: 'milm', name: '小米大模型', url: 'https://dev.mi.com' },
  { id: 'openrouter', name: 'OpenRouter', url: 'https://openrouter.ai/settings/keys', probeUrl: 'https://openrouter.ai/api/v1/key', pattern: COMMON_SECRET_PATTERN.openrouter },
  { id: 'groq', name: 'Groq', url: 'https://console.groq.com/keys', probeUrl: 'https://api.groq.com/openai/v1/models', pattern: COMMON_SECRET_PATTERN.groq },
  { id: 'mistral', name: 'Mistral AI', url: 'https://console.mistral.ai/api-keys', probeUrl: 'https://api.mistral.ai/v1/models' },
  { id: 'xai', name: 'xAI (Grok)', url: 'https://console.x.ai', probeUrl: 'https://api.x.ai/v1/models', pattern: COMMON_SECRET_PATTERN.xai },
  { id: 'cohere', name: 'Cohere', url: 'https://dashboard.cohere.com/api-keys', probeUrl: 'https://api.cohere.com/v1/models' },
  { id: 'together', name: 'Together AI', url: 'https://api.together.xyz/settings/api-keys', probeUrl: 'https://api.together.xyz/v1/models' },
  { id: 'fireworks', name: 'Fireworks AI', url: 'https://fireworks.ai/account/api-keys', probeUrl: 'https://api.fireworks.ai/inference/v1/models' },
  { id: 'perplexity', name: 'Perplexity', url: 'https://www.perplexity.ai/settings/api', pattern: COMMON_SECRET_PATTERN.perplexity },
  { id: 'nvidia', name: 'NVIDIA NIM', url: 'https://build.nvidia.com', probeUrl: 'https://api.nvcf.nvidia.com/v2/nvcf/functions', pattern: COMMON_SECRET_PATTERN.nvidia },
  { id: 'huggingface', name: 'Hugging Face', url: 'https://huggingface.co/settings/tokens', probeUrl: 'https://huggingface.co/api/whoami-v2', pattern: COMMON_SECRET_PATTERN.huggingface },
  { id: 'poe', name: 'Poe', url: 'https://poe.com/api_key', probeUrl: 'https://api.poe.com/v1/models' },
  { id: 'novita', name: 'Novita AI', url: 'https://novita.ai/settings/key-management', probeUrl: 'https://api.novita.ai/v3/user/balance' },
  { id: 'openai-compatible', name: 'OpenAI 兼容 / 自建', note: '中转站或自建服务，可在来源管理里填写校验地址' },

  // -------- 生图 / 视频 --------
  { id: 'midjourney', name: 'Midjourney', url: 'https://www.midjourney.com' },
  { id: 'stability', name: 'Stability AI', url: 'https://platform.stability.ai/account/keys', probeUrl: 'https://api.stability.ai/v1/user/account', pattern: COMMON_SECRET_PATTERN.genericSk },
  { id: 'replicate', name: 'Replicate', url: 'https://replicate.com/account/api-tokens', probeUrl: 'https://api.replicate.com/v1/account', pattern: COMMON_SECRET_PATTERN.replicate },
  { id: 'fal', name: 'fal.ai', url: 'https://fal.ai/dashboard/keys', pattern: COMMON_SECRET_PATTERN.fal },
  { id: 'ideogram', name: 'Ideogram', url: 'https://ideogram.ai/manage-api' },
  { id: 'kling', name: '可灵 Kling', url: 'https://app.klingai.com/cn/dev' },

  // -------- 语音 / 音频 --------
  { id: 'elevenlabs', name: 'ElevenLabs', url: 'https://elevenlabs.io/app/settings/api-keys', probeUrl: 'https://api.elevenlabs.io/v1/user', pattern: COMMON_SECRET_PATTERN.elevenlabs },
  { id: 'assemblyai', name: 'AssemblyAI', url: 'https://www.assemblyai.com/dashboard/api-keys', probeUrl: 'https://api.assemblyai.com/v2/transcript?limit=1', pattern: COMMON_SECRET_PATTERN.genericHex32 },
  { id: 'azure-speech', name: 'Azure 语音', url: 'https://portal.azure.com', pattern: COMMON_SECRET_PATTERN.genericHex32 },

  // -------- 翻译 --------
  { id: 'deepl', name: 'DeepL', url: 'https://www.deepl.com/pro-api', probeUrl: 'https://api-free.deepl.com/v2/usage', pattern: COMMON_SECRET_PATTERN.deepl },
  { id: 'google-translate', name: 'Google 翻译', url: 'https://console.cloud.google.com/apis/credentials' },
  { id: 'youdao', name: '有道翻译', url: 'https://ai.youdao.com/console' },
  { id: 'baidu-translate', name: '百度翻译', url: 'https://console.bce.baidu.com/ai' },

  // -------- 搜索 / 检索 --------
  { id: 'tavily', name: 'Tavily', url: 'https://app.tavily.com/home', pattern: COMMON_SECRET_PATTERN.tavily },
  { id: 'serper', name: 'Serper', url: 'https://serper.dev/dashboard' },
  { id: 'exa', name: 'Exa', url: 'https://dashboard.exa.ai/api-keys' },
  { id: 'bocha', name: '博查 Bocha', url: 'https://open.bochaai.com' },

  // -------- 云服务 / 开发工具 --------
  { id: 'github', name: 'GitHub', url: 'https://github.com/settings/tokens', probeUrl: 'https://api.github.com/user', pattern: COMMON_SECRET_PATTERN.github },
  { id: 'gitlab', name: 'GitLab', url: 'https://gitlab.com/-/user_settings/personal_access_tokens', probeUrl: 'https://gitlab.com/api/v4/user', pattern: COMMON_SECRET_PATTERN.gitlab },
  { id: 'gitee', name: 'Gitee', url: 'https://gitee.com/profile/personal_access_tokens', probeUrl: 'https://gitee.com/api/v5/user?access_token={key}', pattern: COMMON_SECRET_PATTERN.gitee },
  { id: 'bitbucket', name: 'Bitbucket', url: 'https://bitbucket.org/account/settings/app-passwords/', probeUrl: 'https://api.bitbucket.org/2.0/user' },
  { id: 'cloudflare', name: 'Cloudflare', url: 'https://dash.cloudflare.com/profile/api-tokens', probeUrl: 'https://api.cloudflare.com/client/v4/user/tokens/verify' },
  { id: 'vercel', name: 'Vercel', url: 'https://vercel.com/account/tokens', probeUrl: 'https://api.vercel.com/v2/user' },
  { id: 'netlify', name: 'Netlify', url: 'https://app.netlify.com/user/applications', probeUrl: 'https://api.netlify.com/api/v1/user' },
  { id: 'npm', name: 'npm', url: 'https://www.npmjs.com/settings/~/tokens', probeUrl: 'https://registry.npmjs.org/-/whoami', pattern: COMMON_SECRET_PATTERN.npm },
  { id: 'aliyun', name: '阿里云', url: 'https://ram.console.aliyun.com/manage/ak', pattern: COMMON_SECRET_PATTERN.aliyun },
  { id: 'tencent-cloud', name: '腾讯云', url: 'https://console.cloud.tencent.com/cam/capi', pattern: COMMON_SECRET_PATTERN.tencent },
  { id: 'huawei-cloud', name: '华为云', url: 'https://console.huaweicloud.com/iam' },
  { id: 'aws', name: 'AWS', url: 'https://console.aws.amazon.com/iam', pattern: COMMON_SECRET_PATTERN.aws },

  // -------- 数据与协作 --------
  { id: 'notion', name: 'Notion', url: 'https://www.notion.so/my-integrations', probeUrl: 'https://api.notion.com/v1/users/me', pattern: COMMON_SECRET_PATTERN.notion },
  { id: 'airtable', name: 'Airtable', url: 'https://airtable.com/create/tokens', probeUrl: 'https://api.airtable.com/v0/meta/whoami', pattern: COMMON_SECRET_PATTERN.airtable },
  { id: 'figma', name: 'Figma', url: 'https://www.figma.com/developers/api#access-tokens', probeUrl: 'https://api.figma.com/v1/me', pattern: COMMON_SECRET_PATTERN.figma },
  { id: 'supabase', name: 'Supabase', url: 'https://supabase.com/dashboard/account/tokens', pattern: COMMON_SECRET_PATTERN.supabase },

  // -------- 消息与邮件 --------
  { id: 'slack', name: 'Slack', url: 'https://api.slack.com/apps', probeUrl: 'https://slack.com/api/auth.test', pattern: COMMON_SECRET_PATTERN.slack },
  { id: 'discord', name: 'Discord', url: 'https://discord.com/developers/applications', probeUrl: 'https://discord.com/api/v10/users/@me' },
  { id: 'telegram', name: 'Telegram Bot', url: 'https://t.me/BotFather', probeUrl: 'https://api.telegram.org/bot{key}/getMe', pattern: COMMON_SECRET_PATTERN.telegram },
  { id: 'feishu', name: '飞书', url: 'https://open.feishu.cn/app' },
  { id: 'dingtalk', name: '钉钉', url: 'https://open.dingtalk.com' },
  { id: 'sendgrid', name: 'SendGrid', url: 'https://app.sendgrid.com/settings/api_keys', probeUrl: 'https://api.sendgrid.com/v3/scopes', pattern: COMMON_SECRET_PATTERN.sendgrid },
  { id: 'resend', name: 'Resend', url: 'https://resend.com/api-keys', probeUrl: 'https://api.resend.com/api-keys', pattern: COMMON_SECRET_PATTERN.resend },

  // -------- 支付与商务 --------
  { id: 'stripe', name: 'Stripe', url: 'https://dashboard.stripe.com/apikeys', probeUrl: 'https://api.stripe.com/v1/balance', pattern: COMMON_SECRET_PATTERN.stripe },
  { id: 'lemonsqueezy', name: 'Lemon Squeezy', url: 'https://app.lemonsqueezy.com/settings/api', probeUrl: 'https://api.lemonsqueezy.com/v1/users/me' },
  { id: 'paypal', name: 'PayPal', url: 'https://developer.paypal.com/dashboard/applications' }
]

export const PRESET_SOURCES: readonly VaultSource[] = PRESET_SOURCE_ROWS.map((row, index) => ({
  ...row,
  builtin: true,
  hidden: false,
  order: (index + 1) * 10
}))

/**
 * 密钥名称允许中文、字母、数字、点、下划线、短横线；长度 1-64 字符。
 * 禁止空白/换行/控制字符，避免破坏按行解析、shell 调用和显示。
 */
export const SECRET_NAME_PATTERN = /^(?![\s])[\p{L}\p{N}_.-]{1,64}$/u

export function isValidSecretName(name: unknown): name is string {
  return typeof name === 'string' && SECRET_NAME_PATTERN.test(name)
}

/**
 * 把任意文本整理成合法密钥名称：空白和标点统一折成短横线，去掉首尾符号并截断。
 * 用于「预填名称」（来源名可能带空格，如 Google Gemini），避免用户一保存就被校验拒绝。
 */
export function sanitizeSecretName(input: unknown): string {
  const raw = typeof input === 'string' ? input.trim() : ''
  return raw
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64)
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
