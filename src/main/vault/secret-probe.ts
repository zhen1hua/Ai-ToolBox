/**
 * 密钥有效性探测。
 *
 * 参考了这几类实现的做法：
 * - TruffleHog（安全扫描器）：每个厂商一个 detector，只读端点 + verified / not-verified / indeterminate 三态，
 *   401/404 才算确定无效，5xx 与超时一律算「不确定」，避免误判。
 * - one-api / new-api（API 网关）：错误分类决定渠道是否停用（invalid_api_key、account_deactivated、
 *   billing_not_active、insufficient_quota、permission_error、余额/欠费字样）。
 * - llm-api-key-checker / keycheck / Cherry Studio：批量并发 + 实时进度 + 分类统计，优先拉 /models，
 *   有余额接口的厂商顺带查余额。
 *
 * 本模块只做「只读校验」：一律调用列表 / 账号 / 余额接口，绝不发起推理请求，测试本身不消耗额度。
 * 明文密钥只在主进程内存里短暂存在，不落盘、不打日志，对外文案一律脱敏。
 */
import type {
  SecretProbeStatus,
  VaultProbeAuth,
  VaultSecretBalance,
  VaultSecretCheck
} from '@shared/types/vault'

export type ProbeFetch = (url: string, init?: RequestInit) => Promise<Response>

export interface ProbeRequest {
  sourceId: string
  /** 该来源自定义的校验地址，支持 {key} 占位；为空时用内置规则 */
  probeUrl?: string
  /** 该来源指定的认证方式；为空时用内置规则 */
  probeAuth?: VaultProbeAuth
  /** probeAuth 为 header 时的请求头名称 */
  probeHeader?: string
  /** 密钥明文，调用方负责从密钥库解密后传入 */
  value: string
}

interface ProbeTarget {
  url: string
  headers: Record<string, string>
}

interface ProbeSpec {
  /** 内置默认地址（probeUrl 为空时使用），{key} 会被替换 */
  url: string
  /** 认证头；缺省用 Bearer */
  auth?: (key: string) => Record<string, string>
  /** 从响应体里取余额等附加信息 */
  parse?: (body: string) => { balance?: VaultSecretBalance }
}

const DEFAULT_TIMEOUT_MS = 15_000
const MAX_BODY_BYTES = 16_384
const MAX_DETAIL_CHARS = 120

/** 密钥无效（确定失效） */
const INVALID_HINTS = [
  'invalid_api_key',
  'invalid api key',
  'api key not valid',
  'api_key_invalid',
  'incorrect api key',
  'invalid authentication',
  'authentication failed',
  'authentication_error',
  'invalid token',
  'token is invalid',
  'invalid x-api-key',
  'unauthorized',
  'api key is invalid'
]

/** 额度 / 计费问题：密钥本身可用，只是没钱了 */
const QUOTA_HINTS = [
  'insufficient_quota',
  'insufficient quota',
  'insufficient balance',
  'insufficient credit',
  'billing_not_active',
  'billing',
  'credit balance',
  'balance is too low',
  'no free quota',
  'quota exceeded',
  'exceeded your current quota',
  'recharge',
  'payment required',
  '余额不足',
  '已欠费',
  '欠费',
  '额度不足'
]

/** 限流：密钥可用，只是当下请求太密 */
const RATE_LIMIT_HINTS = [
  'rate limit',
  'rate_limit',
  'too many requests',
  'requests per',
  'slow down',
  '请求过于频繁',
  '频率限制'
]

/** 账号被封 / 停用：比密钥失效更严重，单列一类 */
const BANNED_HINTS = [
  'account_deactivated',
  'account has been deactivated',
  'account is deactivated',
  'access terminated',
  'account suspended',
  'account has been suspended',
  'organization has been disabled',
  'organization has been restricted',
  'violation of our policies',
  'banned',
  '账号已封禁',
  '已被停用'
]

/** 权限 / 区域受限 */
const PERMISSION_HINTS = [
  'permission_error',
  'permission denied',
  'forbidden',
  'not allowed',
  'unsupported country',
  'unsupported region',
  'not available in your',
  'region',
  'location',
  'country'
]

/**
 * 内置探测规则。
 * 只收录「认证方式不是纯 Bearer」或「需要从响应体解析额外信息」的平台；
 * 其余 OpenAI 兼容平台由来源上的 probeUrl + Bearer 统一处理。
 */
const PROBES: Record<string, ProbeSpec> = {
  // OpenAI 兼容：拉模型列表，只读且不消耗额度
  openai: { url: 'https://api.openai.com/v1/models' },
  zhipu: { url: 'https://open.bigmodel.cn/api/paas/v4/models' },
  qwen: { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models' },
  doubao: { url: 'https://ark.cn-beijing.volces.com/api/v3/models' },
  baichuan: { url: 'https://api.baichuan-ai.com/v1/models' },
  minimax: { url: 'https://api.minimaxi.com/v1/models' },
  stepfun: { url: 'https://api.stepfun.com/v1/models' },
  hunyuan: { url: 'https://api.hunyuan.cloud.tencent.com/v1/models' },
  spark: { url: 'https://spark-api-open.xf-yun.com/v1/models' },
  ai360: { url: 'https://api.360.cn/v1/models' },
  // 模型列表接口是公开的（不带 key 也 200），拿它校验会永远显示可用；改用户信息接口
  modelscope: { url: 'https://modelscope.cn/api/v1/users/me' },
  // 个人版密钥属于 token 平台；大装置的 /v1/llm/models 对它返回 403
  sensenova: { url: 'https://token.sensenova.cn/v1/models' },
  modelbest: { url: 'https://api.modelbest.cn/v1/models' },
  internlm: { url: 'https://internlm.intern-ai.org.cn/api/v1/models' },
  groq: { url: 'https://api.groq.com/openai/v1/models' },
  mistral: { url: 'https://api.mistral.ai/v1/models' },
  xai: { url: 'https://api.x.ai/v1/models' },
  cohere: { url: 'https://api.cohere.com/v1/models' },
  together: { url: 'https://api.together.xyz/v1/models' },
  fireworks: { url: 'https://api.fireworks.ai/inference/v1/models' },
  // integrate.api.nvidia.com/v1/models 无需鉴权，假 key 也 200；换需要鉴权的 functions 列表
  nvidia: { url: 'https://api.nvcf.nvidia.com/v2/nvcf/functions' },
  poe: { url: 'https://api.poe.com/v1/models' },
  // 同样是公开模型列表，改余额接口（无效 key 回 403 INVALID_API_KEY）
  novita: { url: 'https://api.novita.ai/v3/user/balance' },
  'github-models': { url: 'https://models.github.ai/catalog/models' },

  anthropic: {
    url: 'https://api.anthropic.com/v1/models',
    auth: key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' })
  },
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/models?key={key}'
  },
  deepseek: {
    url: 'https://api.deepseek.com/user/balance',
    parse: body => {
      const info = pickFirst(json(body)?.balance_infos)
      const amount = Number.parseFloat(String(info?.total_balance ?? ''))
      return Number.isFinite(amount)
        ? { balance: { amount, currency: String(info?.currency ?? 'CNY') } }
        : {}
    }
  },
  kimi: {
    url: 'https://api.moonshot.cn/v1/users/me/balance',
    parse: body => {
      const amount = Number.parseFloat(String(json(body)?.data?.available_balance ?? ''))
      return Number.isFinite(amount) ? { balance: { amount, currency: 'CNY' } } : {}
    }
  },
  siliconflow: {
    url: 'https://api.siliconflow.cn/v1/user/info',
    parse: body => {
      const amount = Number.parseFloat(String(json(body)?.data?.balance ?? ''))
      return Number.isFinite(amount) ? { balance: { amount, currency: 'CNY' } } : {}
    }
  },
  openrouter: {
    url: 'https://openrouter.ai/api/v1/key',
    parse: body => {
      const data = json(body)?.data
      const amount = Number.parseFloat(String(data?.limit_remaining ?? ''))
      if (Number.isFinite(amount)) return { balance: { amount, currency: 'USD' } }
      const total = Number.parseFloat(String(data?.limit ?? ''))
      const usage = Number.parseFloat(String(data?.usage ?? ''))
      if (Number.isFinite(total)) {
        return { balance: { amount: Number.parseFloat((total - (Number.isFinite(usage) ? usage : 0)).toFixed(4)), currency: 'USD' } }
      }
      return {}
    }
  },
  github: { url: 'https://api.github.com/user' },
  gitee: { url: 'https://gitee.com/api/v5/user?access_token={key}' },
  gitlab: {
    url: 'https://gitlab.com/api/v4/user',
    auth: key => ({ 'PRIVATE-TOKEN': key })
  },
  bitbucket: { url: 'https://api.bitbucket.org/2.0/user' },
  cloudflare: { url: 'https://api.cloudflare.com/client/v4/user/tokens/verify' },
  vercel: { url: 'https://api.vercel.com/v2/user' },
  netlify: { url: 'https://api.netlify.com/api/v1/user' },
  npm: { url: 'https://registry.npmjs.org/-/whoami' },
  stripe: {
    url: 'https://api.stripe.com/v1/balance',
    auth: key => ({ Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}` })
  },
  telegram: { url: 'https://api.telegram.org/bot{key}/getMe' },
  slack: { url: 'https://slack.com/api/auth.test' },
  discord: {
    url: 'https://discord.com/api/v10/users/@me',
    auth: key => ({ Authorization: `Bot ${key}` })
  },
  notion: {
    url: 'https://api.notion.com/v1/users/me',
    auth: key => ({ Authorization: `Bearer ${key}`, 'Notion-Version': '2022-06-28' })
  },
  figma: {
    url: 'https://api.figma.com/v1/me',
    auth: key => ({ 'X-Figma-Token': key })
  },
  airtable: { url: 'https://api.airtable.com/v0/meta/whoami' },
  resend: { url: 'https://api.resend.com/api-keys' },
  replicate: { url: 'https://api.replicate.com/v1/account' },
  huggingface: { url: 'https://huggingface.co/api/whoami-v2' },
  elevenlabs: {
    url: 'https://api.elevenlabs.io/v1/user',
    auth: key => ({ 'xi-api-key': key })
  },
  assemblyai: {
    // /v2/account 对无效 token 也回 200 {}，等于永远有效；改 transcript 列表
    url: 'https://api.assemblyai.com/v2/transcript?limit=1',
    auth: key => ({ authorization: key })
  },
  stability: { url: 'https://api.stability.ai/v1/user/account' },
  lemonsqueezy: { url: 'https://api.lemonsqueezy.com/v1/users/me' },
  sendgrid: { url: 'https://api.sendgrid.com/v3/scopes' },
  deepl: {
    // DeepL 免费版密钥以 :fx 结尾，走 api-free；付费版走 api
    url: 'https://{host}.deepl.com/v2/usage',
    auth: key => ({ Authorization: `DeepL-Auth-Key ${key}` })
  }
}

const UNSUPPORTED_MESSAGE = '该平台未提供可直接校验的接口（可能需要 AK/SK 签名或应用密钥），请到官网确认'

function nowIso(now?: () => Date): string {
  const date = now ? now() : new Date()
  return date.toISOString()
}

function json(text: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function pickFirst(value: unknown): Record<string, any> | undefined {
  return Array.isArray(value) && value.length > 0 ? (value[0] as Record<string, any>) : undefined
}

/** 把密钥明文从任何对外文案里抹掉，防止错误信息把密钥带进界面或日志 */
function redact(text: string, key: string): string {
  if (!text || !key) return text
  return text.split(key).join('••••')
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : '未知错误'
}

function truncate(text: string, max = MAX_DETAIL_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

/** 从错误响应里挑出最有信息量的一句（各家格式不同：error.message / message / detail / msg） */
function extractDetail(body: string): string {
  const text = body.trim()
  if (!text) return ''
  const data = json(text)
  if (data) {
    const error = data.error
    if (typeof error === 'string') return truncate(error)
    if (error && typeof error === 'object') {
      const message = (error as Record<string, unknown>).message
      if (typeof message === 'string' && message) return truncate(message)
      const code = (error as Record<string, unknown>).code
      if (typeof code === 'string' && code) return truncate(code)
    }
    for (const field of ['message', 'msg', 'detail', 'error_msg', 'reason']) {
      const value = (data as Record<string, unknown>)[field]
      if (typeof value === 'string' && value) return truncate(value)
    }
  }
  if (text.startsWith('<')) return ''
  return truncate(text)
}

function withDetail(base: string, detail: string): string {
  return detail ? `${base}：${detail}` : base
}

function hasAny(lower: string, hints: string[]): boolean {
  return hints.some(hint => lower.includes(hint))
}

function classify(httpStatus: number, body: string): { status: SecretProbeStatus; message: string } {
  const lower = body.toLowerCase()
  const detail = extractDetail(body)
  const banned = hasAny(lower, BANNED_HINTS)
  const quota = hasAny(lower, QUOTA_HINTS)
  const rateLimit = hasAny(lower, RATE_LIMIT_HINTS)
  const permission = hasAny(lower, PERMISSION_HINTS)
  const invalid = hasAny(lower, INVALID_HINTS)

  if (httpStatus >= 200 && httpStatus < 300) {
    // 部分平台（Slack / Telegram / Cloudflare）用 200 + ok:false 表示失败
    const data = json(body)
    if (data && (data.ok === false || data.success === false)) {
      const reason = extractDetail(body)
      if (hasAny(lower, BANNED_HINTS)) return { status: 'banned', message: withDetail('账号已被停用', reason) }
      return { status: 'invalid', message: withDetail('密钥无效', reason) }
    }
    return { status: 'valid', message: '密钥有效' }
  }

  if (httpStatus === 401) {
    if (banned) return { status: 'banned', message: withDetail('账号已被停用', detail) }
    return { status: 'invalid', message: withDetail('密钥无效或已被撤销', detail) }
  }
  if (httpStatus === 402) {
    return { status: 'quota', message: withDetail('账户余额不足', detail) }
  }
  if (httpStatus === 429) {
    // 429 既可能是限流，也可能是额度耗尽；文案里带额度字样时优先按额度处理
    if (quota) return { status: 'quota', message: withDetail('额度用尽', detail) }
    return { status: 'rate_limit', message: withDetail('请求过于频繁，被限流', detail) }
  }
  if (httpStatus === 403) {
    if (banned) return { status: 'banned', message: withDetail('账号已被停用', detail) }
    if (quota) return { status: 'quota', message: withDetail('额度或计费异常', detail) }
    if (permission) return { status: 'permission', message: withDetail('权限或区域受限', detail) }
    return { status: 'invalid', message: withDetail('密钥被拒绝访问', detail) }
  }
  if (httpStatus === 400) {
    // Gemini 对无效密钥返回 400 + API_KEY_INVALID，不能只看状态码
    if (banned) return { status: 'banned', message: withDetail('账号已被停用', detail) }
    if (invalid) return { status: 'invalid', message: withDetail('密钥无效', detail) }
    if (quota) return { status: 'quota', message: withDetail('额度或计费异常', detail) }
    if (rateLimit) return { status: 'rate_limit', message: withDetail('请求过于频繁', detail) }
    return { status: 'error', message: withDetail('请求被平台拒绝', detail) }
  }
  if (httpStatus === 404) {
    return { status: 'error', message: withDetail('校验接口不存在，平台可能已调整 API', detail) }
  }
  if (httpStatus === 405 || httpStatus === 501) {
    return { status: 'unsupported', message: '该地址不支持只读校验，请检查校验地址' }
  }
  if (httpStatus >= 500) {
    return { status: 'error', message: withDetail('平台服务异常，稍后重试', detail) }
  }
  if (banned) return { status: 'banned', message: withDetail('账号已被停用', detail) }
  if (invalid) return { status: 'invalid', message: withDetail('密钥无效', detail) }
  if (quota) return { status: 'quota', message: withDetail('额度或计费异常', detail) }
  if (rateLimit) return { status: 'rate_limit', message: withDetail('请求过于频繁', detail) }
  if (permission) return { status: 'permission', message: withDetail('权限或区域受限', detail) }
  return { status: 'error', message: withDetail(`校验失败（HTTP ${httpStatus}）`, detail) }
}

async function readBody(response: Response): Promise<string> {
  try {
    const text = await response.text()
    return text.length > MAX_BODY_BYTES ? text.slice(0, MAX_BODY_BYTES) : text
  } catch {
    return ''
  }
}

function normalizeUrl(url: string): string {
  return url.trim()
}

/** 拼接探测请求：自定义地址优先，内置规则兜底认证方式 */
function buildTarget(request: ProbeRequest, key: string): ProbeTarget | null {
  const spec = PROBES[request.sourceId]
  const custom = typeof request.probeUrl === 'string' ? normalizeUrl(request.probeUrl) : ''

  let url = custom || spec?.url || ''
  if (!url) return null

  if (url.includes('{key}')) {
    url = url.split('{key}').join(encodeURIComponent(key))
  } else if (url.includes('{host}')) {
    url = url.split('{host}').join(key.endsWith(':fx') ? 'api-free' : 'api')
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'xiaoma-guohe-vault'
  }
  // 用户显式指定的认证方式优先；否则内置平台用自己的方式，其余 Bearer
  const auth = spec?.auth?.(key)
  if (request.probeAuth) {
    applyAuth(headers, request.probeAuth, key, request.probeHeader)
  } else if (auth) {
    Object.assign(headers, auth)
  } else {
    headers.Authorization = `Bearer ${key}`
  }

  return { url, headers }
}

function applyAuth(headers: Record<string, string>, mode: VaultProbeAuth, key: string, headerName?: string): void {
  const name = (headerName ?? '').trim()
  switch (mode) {
    case 'x-api-key':
      headers['x-api-key'] = key
      break
    case 'header':
      headers[name || 'api-key'] = key
      break
    case 'basic':
      headers.Authorization = `Basic ${Buffer.from(`${key}:`, 'utf8').toString('base64')}`
      break
    case 'none':
      // 密钥已经通过 URL 里的 {key} 传入，例如 Gemini
      break
    case 'bearer':
    default:
      headers.Authorization = `Bearer ${key}`
  }
}

/**
 * 探测单个密钥是否有效。
 * 任何情况下都返回结果对象，不抛异常——批量测试时单条失败不该中断整批。
 */
export async function probeSecretValue(
  request: ProbeRequest,
  options: { fetchImpl?: ProbeFetch; timeoutMs?: number; now?: () => Date } = {}
): Promise<VaultSecretCheck> {
  const at = nowIso(options.now)
  const sourceId = typeof request?.sourceId === 'string' ? request.sourceId : ''
  const key = typeof request?.value === 'string' ? request.value.trim() : ''

  if (!key) {
    return { at, status: 'invalid', message: '密钥值为空' }
  }

  const target = buildTarget({ ...request, sourceId }, key)
  if (!target) {
    return { at, status: 'unsupported', message: UNSUPPORTED_MESSAGE }
  }

  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as ProbeFetch | undefined)
  if (typeof fetchImpl !== 'function') {
    return { at, status: 'error', message: '当前环境没有可用的网络请求能力' }
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(target.url, {
      method: 'GET',
      headers: target.headers,
      signal: controller.signal,
      redirect: 'follow'
    })
    const body = await readBody(response)
    const verdict = classify(response.status, body)
    const extra: { balance?: VaultSecretBalance } = {}
    const spec = PROBES[sourceId]
    if (verdict.status === 'valid' && spec?.parse) {
      try {
        Object.assign(extra, spec.parse(body))
      } catch {
        // 解析失败不影响有效性结论
      }
    }
    return {
      at,
      status: verdict.status,
      message: redact(verdict.message, key),
      httpStatus: response.status,
      ...extra
    }
  } catch (error) {
    const aborted = (error as { name?: string } | null)?.name === 'AbortError'
    const message = aborted
      ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）`
      : `无法连接：${redact(truncate(errorText(error)), key)}`
    return { at, status: 'error', message }
  } finally {
    clearTimeout(timer)
  }
}

/** 供界面提示用：该来源是否支持自动测试 */
export function isProbeSupported(sourceId: string, probeUrl?: string): boolean {
  return Boolean(probeUrl?.trim()) || Object.prototype.hasOwnProperty.call(PROBES, sourceId)
}

export { UNSUPPORTED_MESSAGE }
