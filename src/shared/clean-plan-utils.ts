/**
 * 清理计划的解析与「可执行路径」筛选。
 *
 * 放在 shared 里有两个原因：
 * 1. 主进程和渲染进程对「哪些路径允许删」必须是同一套口径；
 * 2. 这段逻辑要能被单测覆盖（IPC handler 本身很难测）。
 *
 * 注意：这里刻意不依赖 node:path —— shared 也会被打进渲染层。
 * 路径比较只做「分隔符归一 + 大小写不敏感 + 去尾斜杠」，不做 resolve。
 * 这样做反而更安全：`../` 之类的注入路径没法和计划里的绝对路径对上，直接被拒。
 */

import type { CleanPlan, CleanPlanTarget, CleanLevel } from './types/clean-plan'

export interface CleanPathDecision {
  path: string
  size: number
  level: CleanLevel
}

export interface CleanPathRejection {
  path: string
  error: string
}

export interface CleanPathSelection {
  allowed: CleanPathDecision[]
  rejected: CleanPathRejection[]
}

/** 路径比较键：Windows 大小写不敏感，分隔符统一成反斜杠。 */
export function cleanPathKey(input: string): string {
  return String(input ?? '')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .trim()
    .toLowerCase()
}

/**
 * 从扫描器 stdout 里截出计划 JSON。
 *
 * json 模式下扫描器保证只输出一段 JSON，这里仍按首尾大括号截取，
 * 以防某个 warning 漏到 stdout 上。
 */
export function parseCleanPlan(stdout: string): CleanPlan {
  const text = String(stdout ?? '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new Error('清理计划解析失败：扫描器没有返回 JSON')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new Error('清理计划解析失败：返回内容不是合法 JSON')
  }
  const plan = parsed as CleanPlan
  if (!plan || !Array.isArray(plan.targets) || !Array.isArray(plan.skipped) || !plan.summary) {
    throw new Error('清理计划解析失败：缺少 targets/skipped/summary')
  }
  return plan
}

/**
 * 规范化「项目范围」参数。
 *
 * 界面勾选给的是项目根路径数组，送给扫描器当 `--only`。这里只做三件事：
 * 去掉空值、按路径键去重、保留用户给的原始写法（Python 侧再 realpath 比对）。
 * 同一套口径给主进程和渲染层用，避免一边去重一边不去重。
 */
export function normalizeProjectScope(paths?: string[] | null): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of Array.isArray(paths) ? paths : []) {
    if (typeof raw !== 'string') continue
    const value = raw.trim()
    if (!value) continue
    const key = cleanPathKey(value)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}

/**
 * 按「本次计划」筛选渲染层请求删除的路径。
 *
 * 三道关：
 * - 不在计划里 → 拒绝（防注入：渲染进程被攻破也删不掉任意路径）
 * - risky 且未显式确认 → 拒绝（node_modules 之类必须单独点头）
 * - 其余放行，返回计划里记录的大小，供统计「实际释放」
 */
export function selectCleanPaths(
  plan: CleanPlan | null,
  requested: string[],
  includeRisky: boolean
): CleanPathSelection {
  const allowed: CleanPathDecision[] = []
  const rejected: CleanPathRejection[] = []
  if (!plan || !Array.isArray(plan.targets)) {
    return { allowed, rejected }
  }

  const byKey = new Map<string, CleanPlanTarget>()
  for (const target of plan.targets) {
    byKey.set(cleanPathKey(target.path), target)
  }

  const seen = new Set<string>()
  for (const raw of Array.isArray(requested) ? requested : []) {
    const key = cleanPathKey(raw)
    if (!key || seen.has(key)) continue
    seen.add(key)

    const target = byKey.get(key)
    if (!target) {
      rejected.push({ path: String(raw), error: '不在本次清理计划内，已跳过' })
      continue
    }
    if (target.level === 'risky' && !includeRisky) {
      rejected.push({ path: target.path, error: '依赖目录需要单独确认，已跳过' })
      continue
    }
    allowed.push({ path: target.path, size: target.size, level: target.level })
  }

  return { allowed, rejected }
}
