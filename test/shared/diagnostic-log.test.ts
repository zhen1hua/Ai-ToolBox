import { describe, expect, it } from 'vitest'

import {
  formatDiagnosticArgs,
  formatDiagnosticLine,
  parseDailyLogDate,
  sanitizeDiagnosticText,
  DIAGNOSTIC_LOG_MAX_MESSAGE_CHARS,
  type DiagnosticLogEntry
} from '../../src/shared/diagnostic-log'

describe('diagnostic-log 脱敏', () => {
  it('抹掉 key=value / JSON 形式的敏感字段', () => {
    const cases = [
      'api_key=sk-abcdefghijklmnopqrst',
      'password: "hunter2secret"',
      '"token": "ghp_1234567890abcdefghijklmnopqrstuvwx"',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij'
    ]
    for (const text of cases) {
      const out = sanitizeDiagnosticText(text)
      expect(out).toContain('[已脱敏]')
    }
  })

  it('抹掉独立的密钥字面量', () => {
    expect(sanitizeDiagnosticText('key is sk-abcdefghijklmnop1234 ok')).not.toContain('sk-abcdefghijklmnop1234')
    expect(sanitizeDiagnosticText('token ghp_abcdefghijklmnopqrstuvwxyz012345')).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz012345')
    expect(sanitizeDiagnosticText('AIzaSyD-abcdefghijklmnopqrstuvwxyz123456')).not.toContain('AIzaSyD-abcdefghijklmnopqrstuvwxyz123456')
  })

  it('抹掉数据库连接串里的密码但保留结构', () => {
    const out = sanitizeDiagnosticText('mysql://alice:sup3rsecret@db.example.com:3306/mydb')
    expect(out).not.toContain('sup3rsecret')
    expect(out).toContain('mysql://alice:')
    expect(out).toContain('@db.example.com')
  })

  it('普通文本原样保留', () => {
    expect(sanitizeDiagnosticText('同步失败：连接超时 (ECONNREFUSED)')).toBe('同步失败：连接超时 (ECONNREFUSED)')
  })
})

describe('diagnostic-log 格式化', () => {
  it('formatDiagnosticArgs 保留 Error 堆栈并脱敏', () => {
    const err = new Error('request failed with api_key=sk-abcdefghijklmnopqrst')
    const out = formatDiagnosticArgs([err])
    expect(out).toContain('Error:')
    expect(out).not.toContain('sk-abcdefghijklmnopqrst')
  })

  it('formatDiagnosticArgs 截断超长消息', () => {
    const out = formatDiagnosticArgs(['x'.repeat(5000)])
    expect(out.length).toBeLessThanOrEqual(DIAGNOSTIC_LOG_MAX_MESSAGE_CHARS + 20)
    expect(out).toContain('截断')
  })

  it('formatDiagnosticLine 输出统一格式', () => {
    const entry: DiagnosticLogEntry = {
      at: '2026-12-13T01:00:00.000Z',
      level: 'warn',
      scope: 'mysql-sync',
      message: '配置应用失败'
    }
    const line = formatDiagnosticLine(entry)
    expect(line).toContain('[2026-12-13T01:00:00.000Z]')
    expect(line).toContain('[WARN ]')
    expect(line).toContain('[mysql-sync]')
    expect(line).toContain('配置应用失败')
  })

  it('parseDailyLogDate 只认 app-YYYY-MM-DD.log', () => {
    expect(Number.isFinite(parseDailyLogDate('app-2026-12-13.log'))).toBe(true)
    expect(Number.isNaN(parseDailyLogDate('import-error.log'))).toBe(true)
    expect(Number.isNaN(parseDailyLogDate('app-bad.log'))).toBe(true)
  })
})
