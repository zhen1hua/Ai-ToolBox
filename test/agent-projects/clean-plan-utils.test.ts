import { describe, it, expect } from 'vitest'
import {
  parseCleanPlan,
  selectCleanPaths,
  cleanPathKey,
  normalizeProjectScope,
} from '../../src/shared/clean-plan-utils'
import type { CleanPlan } from '../../src/shared/types/clean-plan'

function plan(targets: { path: string; size: number; level: "safe" | "caution" | "risky" }[]): CleanPlan {
  return {
    version: 1,
    summary: {
      count: targets.length,
      bytes: targets.reduce((s, t) => s + t.size, 0),
      byLevel: { safe: 0, caution: 0, risky: 0 },
      skipped: 0,
      maxTargetsReached: false,
    },
    targets: targets.map((t) => ({
      path: t.path,
      size: t.size,
      level: t.level,
      kind: 'dist',
      label: '构建输出目录',
      reason: 'Node.js 的构建产物，不在版本控制中',
      rebuild: 'npm install && npm run build',
      ecosystem: 'node',
      project: 'demo',
      projectPath: 'D:\\demo',
    })),
    skipped: [],
  }
}

describe('清理计划解析', () => {
  it('能从混杂前导文本里截出 JSON 段', () => {
    const raw = 'warning: something\n{"version":1,"summary":{"count":0,"bytes":0,"byLevel":{"safe":0,"caution":0,"risky":0},"skipped":0,"maxTargetsReached":false},"targets":[],"skipped":[]}\n'
    const parsed = parseCleanPlan(raw)
    expect(parsed.version).toBe(1)
    expect(parsed.targets).toEqual([])
  })

  it('没有 JSON 时抛错', () => {
    expect(() => parseCleanPlan('暂无扫描结果，请先运行 scan')).toThrow(/没有返回 JSON/)
  })

  it('缺少必需字段时抛错', () => {
    expect(() => parseCleanPlan('{"version":1}')).toThrow(/缺少/)
  })
})

describe('可执行路径筛选', () => {
  it('只放行计划内路径，其余拒绝', () => {
    const p = plan([
      { path: 'D:\\demo\\dist', size: 100, level: 'caution' },
      { path: 'D:\\demo\\__pycache__', size: 20, level: 'safe' },
    ])
    const result = selectCleanPaths(p, ['D:\\demo\\dist', 'C:\\Windows\\System32'], false)

    expect(result.allowed.map((a) => a.path)).toEqual(['D:\\demo\\dist'])
    expect(result.allowed[0].size).toBe(100)
    expect(result.rejected).toHaveLength(1)
    expect(result.rejected[0].error).toMatch(/不在本次清理计划内/)
  })

  it('risky 默认拒绝，显式确认后放行', () => {
    const p = plan([{ path: 'D:\\demo\\node_modules', size: 500, level: 'risky' }])

    const without = selectCleanPaths(p, ['D:\\demo\\node_modules'], false)
    expect(without.allowed).toHaveLength(0)
    expect(without.rejected[0].error).toMatch(/需要单独确认/)

    const withRisky = selectCleanPaths(p, ['D:\\demo\\node_modules'], true)
    expect(withRisky.allowed).toHaveLength(1)
    expect(withRisky.allowed[0].size).toBe(500)
  })

  it('大小写与斜杠方向不影响匹配（Windows 口径）', () => {
    const p = plan([{ path: 'D:\\Demo\\Dist', size: 10, level: 'caution' }])
    const result = selectCleanPaths(p, ['d:/demo/dist'], false)
    expect(result.allowed).toHaveLength(1)
  })

  it('尾斜杠忽略，重复请求只算一次', () => {
    const p = plan([{ path: 'D:\\demo\\dist', size: 10, level: 'caution' }])
    const result = selectCleanPaths(p, ['D:\\demo\\dist\\', 'D:\\demo\\dist'], false)
    expect(result.allowed).toHaveLength(1)
  })

  it('夹带 ../ 的路径对不上计划，一律拒绝', () => {
    const p = plan([{ path: 'D:\\demo\\dist', size: 10, level: 'caution' }])
    const result = selectCleanPaths(p, ['D:\\demo\\dist\\..\\..\\Windows'], false)
    expect(result.allowed).toHaveLength(0)
    expect(result.rejected).toHaveLength(1)
  })

  it('计划为空时全部拒绝，不抛错', () => {
    expect(selectCleanPaths(null, ['D:\\demo\\dist'], false)).toEqual({ allowed: [], rejected: [] })
    expect(selectCleanPaths(plan([]), ['D:\\demo\\dist'], false).rejected).toHaveLength(1)
  })

  it('cleanPathKey 归一后稳定', () => {
    expect(cleanPathKey('D:/A/B/')).toBe('d:\\a\\b')
    expect(cleanPathKey('')).toBe('')
  })
})

describe('项目范围规范化', () => {
  it('空输入返回空数组（调用方据此退化为全量）', () => {
    expect(normalizeProjectScope(undefined)).toEqual([])
    expect(normalizeProjectScope(null)).toEqual([])
    expect(normalizeProjectScope([])).toEqual([])
  })

  it('去掉空串与纯空白，保留原始写法', () => {
    expect(normalizeProjectScope(['  D:\\demo  ', '', '   '])).toEqual(['D:\\demo'])
  })

  it('按路径口径去重（大小写 / 斜杠 / 尾斜杠视为同一个）', () => {
    expect(
      normalizeProjectScope(['D:\\demo', 'd:/demo/', 'D:\\demo\\', 'D:\\DEMO'])
    ).toEqual(['D:\\demo'])
  })

  it('不同项目都保留，顺序不变', () => {
    expect(normalizeProjectScope(['D:\\a', 'D:\\b'])).toEqual(['D:\\a', 'D:\\b'])
  })
})
