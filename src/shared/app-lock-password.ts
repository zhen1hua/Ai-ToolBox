/**
 * 应用锁的密码强度规则与恢复码编解码（主进程与渲染层共用）。
 *
 * 放在 shared 里是因为两处都要用：主进程做最终校验（不信渲染层），
 * 渲染层用同一套规则做实时提示，避免「界面说合格、保存却报错」。
 */

/** 最少 6 位：再短就挡不住随手试 */
export const APP_LOCK_MIN_LENGTH = 6
/** 上限只是防止把超长字符串塞进 scrypt；正常密码远达不到 */
export const APP_LOCK_MAX_LENGTH = 128

export type AppLockPasswordKind = 'lower' | 'upper' | 'digit' | 'symbol'

export type AppLockPasswordProblem =
  | 'empty'
  | 'too-short'
  | 'too-long'
  | 'kinds'
  | 'whitespace'
  | 'non-ascii'

/**
 * 统计密码里出现的字符类别。规则按「大写字母 / 小写字母 / 数字 / 符号」四类算，
 * 任意两类组合即可通过 —— 与提示文案一致。
 */
export function getPasswordKinds(password: string): AppLockPasswordKind[] {
  const kinds: AppLockPasswordKind[] = []
  if (/[a-z]/.test(password)) kinds.push('lower')
  if (/[A-Z]/.test(password)) kinds.push('upper')
  if (/[0-9]/.test(password)) kinds.push('digit')
  // 符号只认 ASCII 标点：中文、全角符号本来就会被 non-ascii 规则拦掉，
  // 若在这里算作「符号」，提示会出现「两类已满足」但保存仍失败的矛盾
  if (/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/.test(password)) kinds.push('symbol')
  return kinds
}

/**
 * 校验密码。至少 6 位，至少两类字符，不允许首尾空白，
 * 不允许非 ASCII（避免输入法全角字符导致下次输不进去）。
 */
export function validateAppLockPassword(password: unknown): { ok: boolean; problem?: AppLockPasswordProblem } {
  if (typeof password !== 'string') return { ok: false, problem: 'empty' }
  if (password.length === 0) return { ok: false, problem: 'empty' }
  if (password.length < APP_LOCK_MIN_LENGTH) return { ok: false, problem: 'too-short' }
  if (password.length > APP_LOCK_MAX_LENGTH) return { ok: false, problem: 'too-long' }
  if (password.trim() !== password) return { ok: false, problem: 'whitespace' }
  if (!/^[\x21-\x7e]+$/.test(password)) return { ok: false, problem: 'non-ascii' }
  if (getPasswordKinds(password).length < 2) return { ok: false, problem: 'kinds' }
  return { ok: true }
}

/**
 * 恢复码字母表：去掉 0/O、1/I/L 这些手抄时最容易看错的字符。
 * 24 位 × 32 种 ≈ 120 bit，作为离线兜底足够。
 */
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export const RECOVERY_CODE_LENGTH = 24
const RECOVERY_GROUP_SIZE = 4

function randomIndex(max: number): number {
  const globalCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (!globalCrypto?.getRandomValues) {
    throw new Error('当前环境缺少安全随机数，无法生成恢复码')
  }
  // 拒绝采样消除取模偏差
  const limit = Math.floor(0x100000000 / max) * max
  const buffer = new Uint32Array(1)
  let value = 0
  do {
    globalCrypto.getRandomValues(buffer)
    value = buffer[0]
  } while (value >= limit)
  return value % max
}

/** 生成恢复码（不带分隔符的 24 位大写串） */
export function generateRecoveryCode(): string {
  let code = ''
  for (let i = 0; i < RECOVERY_CODE_LENGTH; i += 1) {
    code += RECOVERY_ALPHABET[randomIndex(RECOVERY_ALPHABET.length)]
  }
  return code
}

/** 展示用：ABCD-EFGH-IJKM-NPQR-STUV-WXYZ */
export function formatRecoveryCode(code: string): string {
  const normalized = normalizeRecoveryCode(code)
  const groups: string[] = []
  for (let i = 0; i < normalized.length; i += RECOVERY_GROUP_SIZE) {
    groups.push(normalized.slice(i, i + RECOVERY_GROUP_SIZE))
  }
  return groups.join('-')
}

/**
 * 归一化用户输入：去掉分隔符与空格、统一大写。
 * 手抄时常见的 O/0、I/1、L/1 混淆不做自动纠正 —— 字母表里本来就没有这些字符，
 * 强行映射会把「真的输错了」变成「看起来对了但校验失败」，反而更难排查。
 */
export function normalizeRecoveryCode(input: unknown): string {
  if (typeof input !== 'string') return ''
  return input
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/[^A-Z0-9]/g, '')
}

/** 格式是否合法（长度 + 字符都在字母表内） */
export function isValidRecoveryCode(input: unknown): boolean {
  const normalized = normalizeRecoveryCode(input)
  if (normalized.length !== RECOVERY_CODE_LENGTH) return false
  for (const char of normalized) {
    if (!RECOVERY_ALPHABET.includes(char)) return false
  }
  return true
}
