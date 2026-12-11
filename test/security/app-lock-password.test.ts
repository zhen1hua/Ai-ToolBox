import { describe, expect, it } from 'vitest'
import {
  APP_LOCK_MAX_LENGTH,
  formatRecoveryCode,
  generateRecoveryCode,
  getPasswordKinds,
  isValidRecoveryCode,
  normalizeRecoveryCode,
  RECOVERY_CODE_LENGTH,
  validateAppLockPassword
} from '@shared/app-lock-password'

describe('应用锁密码规则', () => {
  it('少于 6 位不通过', () => {
    expect(validateAppLockPassword('Ab1!')).toEqual({ ok: false, problem: 'too-short' })
    expect(validateAppLockPassword('Ab1!x')).toEqual({ ok: false, problem: 'too-short' })
  })

  it('恰好 6 位且两类字符通过', () => {
    expect(validateAppLockPassword('abc123').ok).toBe(true)
    expect(validateAppLockPassword('Abcdef').ok).toBe(true)
    expect(validateAppLockPassword('abc!@#').ok).toBe(true)
  })

  it('只含一类字符不通过', () => {
    expect(validateAppLockPassword('abcdefgh').problem).toBe('kinds')
    expect(validateAppLockPassword('123456789').problem).toBe('kinds')
    expect(validateAppLockPassword('ABCDEFGH').problem).toBe('kinds')
    expect(validateAppLockPassword('!@#$%^&*').problem).toBe('kinds')
  })

  it('全角 / 空白 / 超长不通过', () => {
    expect(validateAppLockPassword('abc１２３').problem).toBe('non-ascii')
    expect(validateAppLockPassword(' abc123').problem).toBe('whitespace')
    expect(validateAppLockPassword('abc 123').problem).toBe('non-ascii')
    expect(validateAppLockPassword(`a1${'x'.repeat(APP_LOCK_MAX_LENGTH)}`).problem).toBe('too-long')
  })

  it('非字符串与空串不通过', () => {
    expect(validateAppLockPassword(undefined).problem).toBe('empty')
    expect(validateAppLockPassword(123456).problem).toBe('empty')
    expect(validateAppLockPassword('').problem).toBe('empty')
  })

  it('字符类别统计正确', () => {
    expect(getPasswordKinds('aA1!')).toEqual(['lower', 'upper', 'digit', 'symbol'])
    expect(getPasswordKinds('a1')).toEqual(['lower', 'digit'])
    expect(getPasswordKinds('中文')).toEqual([])
  })
})

describe('恢复码', () => {
  it('长度固定且只用排除易混字符后的字母表', () => {
    for (let i = 0; i < 20; i += 1) {
      const code = generateRecoveryCode()
      expect(code).toHaveLength(RECOVERY_CODE_LENGTH)
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]+$/)
      expect(code).not.toMatch(/[0O1IL]/)
    }
  })

  it('两次生成不会相同', () => {
    expect(generateRecoveryCode()).not.toBe(generateRecoveryCode())
  })

  it('格式化与归一化互为逆操作', () => {
    const code = generateRecoveryCode()
    const formatted = formatRecoveryCode(code)
    expect(formatted).toContain('-')
    expect(normalizeRecoveryCode(formatted)).toBe(code)
    expect(normalizeRecoveryCode(` ${code.toLowerCase()} `)).toBe(code)
  })

  it('格式校验拒绝长度不符和表外字符', () => {
    expect(isValidRecoveryCode(generateRecoveryCode())).toBe(true)
    expect(isValidRecoveryCode('ABCD')).toBe(false)
    expect(isValidRecoveryCode('A'.repeat(RECOVERY_CODE_LENGTH))).toBe(true)
    // O / 0 / I / 1 / L 都不在字母表里
    expect(isValidRecoveryCode('O'.repeat(RECOVERY_CODE_LENGTH))).toBe(false)
    expect(isValidRecoveryCode('1'.repeat(RECOVERY_CODE_LENGTH))).toBe(false)
    expect(isValidRecoveryCode(null)).toBe(false)
  })
})
