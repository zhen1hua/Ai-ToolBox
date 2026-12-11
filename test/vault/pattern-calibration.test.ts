// @vitest-environment node

/**
 * 正则校正纯逻辑：差异判定、prompt、响应解析、计划构造、ReDoS 防护。
 */
import { describe, expect, it } from 'vitest'
import {
  buildCalibrationPlan,
  buildCalibrationPrompt,
  isSafePattern,
  judgeDifference,
  parseCalibrationResponse,
  type CalibrationSample
} from '../../src/renderer/lib/vault/pattern-calibration'

const samples: CalibrationSample[] = [
  { id: '1', name: 'A', value: 'sk-abcdefghijklmnopqrstuvwx' },
  { id: '2', name: 'B', value: 'sk-1234567890abcdefghijklmn' }
]

describe('正则校正逻辑', () => {
  it('差异小判为来源级，差异大判为密钥级', () => {
    expect(judgeDifference([
      { id: '1', name: 'A', value: 'sk-proj-abcdefghijklmnop' },
      { id: '2', name: 'B', value: 'sk-proj-1234567890abcdefgh' }
    ]).mode).toBe('source')
    expect(judgeDifference([
      { id: '1', name: 'A', value: 'aaa_abcdefghijklmnop' },
      { id: '2', name: 'B', value: 'totally-different-token-value' }
    ]).mode).toBe('per-secret')
  })

  it('prompt 只要求 JSON 且包含样本与规则要求', () => {
    const prompt = buildCalibrationPrompt('测试平台', samples, 'source')
    expect(prompt).toContain('只输出一个 JSON 对象')
    expect(prompt).toContain('sk-abcdefghijklmnopqrstuvwx')
    expect(prompt).toContain('^')
  })

  it('响应解析支持纯 JSON 与代码块', () => {
    expect(parseCalibrationResponse('{"pattern":"^sk-.+$"}')?.pattern).toBe('^sk-.+$')
    expect(parseCalibrationResponse('结果：\n```json\n{"pattern":"^sk-.+$"}\n```')?.pattern).toBe('^sk-.+$')
    expect(parseCalibrationResponse('不是 JSON')).toBeNull()
  })

  it('危险嵌套量词与非法正则被拒绝', () => {
    expect(isSafePattern('^(a+)+$')).toBe(false)
    expect(isSafePattern('[invalid')).toBe(false)
    expect(isSafePattern('^sk-[A-Za-z0-9]{16,}$')).toBe(true)
  })

  it('来源级计划：合法规则通过，非法规则拒绝', () => {
    const ok = buildCalibrationPlan(samples, 'source', { pattern: '^sk-[A-Za-z0-9]{20,}$' })
    expect(ok.plan?.mode).toBe('source')
    expect(ok.invalidCount).toBe(0)
    const bad = buildCalibrationPlan(samples, 'source', { pattern: '^.*.*$' })
    expect(bad.plan).toBeNull()
  })

  it('按密钥级计划：逐条生成，非法项被跳过', () => {
    const plan = buildCalibrationPlan(samples, 'per-secret', {
      patterns: { '1': '^sk-[a-z]{20,}$', '2': '[invalid' }
    })
    expect(plan.plan?.perSecret).toHaveLength(1)
    expect(plan.plan?.perSecret?.[0].id).toBe('1')
    expect(plan.invalidCount).toBe(1)
  })
})
