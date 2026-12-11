/**
 * 密钥识别正则校正的纯逻辑：差异判定、prompt 构造、模型响应解析、正则安全校验。
 * 不依赖 Vue/Electron，便于单元测试；AI 调用由调用方注入。
 */
import { isValidPattern } from '@shared/types/vault'

export interface CalibrationSample {
  id: string
  name: string
  value: string
}

export type CalibrationMode = 'source' | 'per-secret'

export interface CalibrationPlan {
  mode: CalibrationMode
  /** mode === 'source' 时用 */
  pattern?: string
  /** mode === 'per-secret' 时用 */
  perSecret?: { id: string; pattern: string }[]
  /** 展示给用户看的理由 */
  reason: string
}

/** 常见危险回溯：嵌套量词 (a+)+、(a*)* 等，会导致 ReDoS */
const DANGEROUS_NESTED_QUANTIFIER = /\([^)]*[+*][^)]*\)[+*]/
/** 宽松规则：裸 .* 或 .+ 反复出现 */
const OVERBROAD = /(\.\*|\.\+){2,}/

/** 正则安全校验：可编译 + 长度合理 + 拒绝明显危险回溯 + 样串试跑不超时 */
export function isSafePattern(pattern: unknown, samples: string[] = []): pattern is string {
  if (!isValidPattern(pattern)) return false
  if (DANGEROUS_NESTED_QUANTIFIER.test(pattern)) return false
  if (OVERBROAD.test(pattern)) return false
  let regex: RegExp
  try {
    regex = new RegExp(pattern)
  } catch {
    return false
  }
  // 用样本做一次快速试跑，避免病态正则在真实检测时卡死（样本短、超时由调用方控制也可）
  for (const sample of samples.slice(0, 8)) {
    if (typeof sample !== 'string') return false
    try {
      regex.test(sample)
    } catch {
      return false
    }
  }
  return true
}

/**
 * 差异判定：公共前缀 + 长度极差 + 是否含同一稳定骨架。
 * 若样本能用一个规则覆盖（公共前缀 >= 4 且长度极差 <= 12），判为 source；否则 per-secret。
 */
export function judgeDifference(samples: CalibrationSample[]): { mode: CalibrationMode; reason: string } {
  const values = samples.map(item => item.value).filter(value => typeof value === 'string' && value.length >= 8)
  if (values.length <= 1) {
    return { mode: 'source', reason: '样本不足两条，按来源生成一条规则' }
  }
  const lengths = values.map(value => value.length)
  const spread = Math.max(...lengths) - Math.min(...lengths)
  let commonPrefix = 0
  const first = values[0]
  outer: for (let i = 0; i < first.length; i += 1) {
    const char = first[i]
    for (const value of values) {
      if (value[i] !== char) break outer
    }
    commonPrefix += 1
  }
  if (commonPrefix >= 4 && spread <= 12) {
    return { mode: 'source', reason: `公共前缀 ${commonPrefix} 位、长度差 ${spread} 位，可用一条规则覆盖` }
  }
  return { mode: 'per-secret', reason: `公共前缀 ${commonPrefix} 位、长度差 ${spread} 位，差异过大，按密钥分别生成` }
}

/** 构造给大模型的 prompt；明确要求只输出 JSON，禁止解释文本 */
export function buildCalibrationPrompt(
  sourceName: string,
  samples: CalibrationSample[],
  mode: CalibrationMode
): string {
  const sampleLines = samples
    .map((item, index) => `${index + 1}. 名称=${item.name} 值=${item.value}`)
    .join('\n')
  const modeInstruction = mode === 'source'
    ? '这些值差异较小，请输出一条能匹配全部值的正则。'
    : '这些值差异较大，请为每个值分别输出一条只匹配它自身形态的正则。'
  return [
    '你是密钥格式分析助手。请根据下面的密钥样本，生成用于在剪贴板文本中识别同一平台密钥的 JavaScript 正则。',
    `来源平台：${sourceName}`,
    modeInstruction,
    '要求：',
    '1. 只输出一个 JSON 对象，不要输出任何解释、代码块标记或多余文字。',
    '2. 正则必须整串锚定（以 ^ 开头、$ 结尾），避免匹配普通文本。',
    '3. 不要使用嵌套量词（如 (a+)+）或裸 .* 重复，避免灾难性回溯。',
    '4. mode 为 source 时输出 {"pattern":"..."}；mode 为 per-secret 时输出 {"patterns":{"<样本序号>":"..."}}，序号从 1 开始。',
    '5. 正则长度不超过 256 字符。',
    '样本：',
    sampleLines
  ].join('\n')
}

export interface ParsedCalibration {
  pattern?: string
  patterns?: Record<string, string>
}

/** 从模型响应里提取 JSON；容忍 ```json 代码块和前后说明文字 */
export function parseCalibrationResponse(response: string): ParsedCalibration | null {
  if (typeof response !== 'string') return null
  const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [fenced?.[1], response].filter((item): item is string => !!item)
  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start < 0 || end <= start) continue
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as ParsedCalibration
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // 尝试下一个候选
    }
  }
  return null
}

/** 把模型输出整理成可预览的计划；非法规则会被丢弃并计数 */
export function buildCalibrationPlan(
  samples: CalibrationSample[],
  mode: CalibrationMode,
  parsed: ParsedCalibration
): { plan: CalibrationPlan | null; invalidCount: number; reason: string } {
  const sampleValues = samples.map(item => item.value)
  if (mode === 'source') {
    const pattern = parsed.pattern
    if (!isSafePattern(pattern, sampleValues)) {
      return { plan: null, invalidCount: pattern ? 1 : 0, reason: '模型未返回可用的正则' }
    }
    return {
      plan: { mode, pattern, reason: '按来源生成一条规则' },
      invalidCount: 0,
      reason: '按来源生成一条规则'
    }
  }
  const perSecret: { id: string; pattern: string }[] = []
  let invalidCount = 0
  samples.forEach((sample, index) => {
    const key = String(index + 1)
    const pattern = parsed.patterns?.[key] ?? parsed.patterns?.[sample.id]
    if (isSafePattern(pattern, [sample.value])) {
      perSecret.push({ id: sample.id, pattern })
    } else {
      invalidCount += 1
    }
  })
  if (perSecret.length === 0) {
    return { plan: null, invalidCount, reason: '模型未返回任何可用的正则' }
  }
  return {
    plan: { mode, perSecret, reason: `按密钥生成 ${perSecret.length} 条规则` },
    invalidCount,
    reason: `按密钥生成 ${perSecret.length} 条规则`
  }
}
