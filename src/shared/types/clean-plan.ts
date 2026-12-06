/**
 * 「清理临时文件」的计划结构。
 *
 * 界面不再只拿一行汇总，而是拿到逐条明细：哪条目录、多大、凭什么判定可清、
 * 删了怎么恢复。判据由 agent_scanner.py 计算（生态清单 + git 证据 + 源码特征），
 * 这里只做类型约束与传输。
 *
 * 级别约定：
 * - safe    纯缓存，删了自动重建
 * - caution 构建产物，删了需重新构建（附命令）
 * - risky   依赖目录，删了需重装依赖，界面上默认不勾选
 */

export type CleanLevel = 'safe' | 'caution' | 'risky'

export type CleanSkipReason = 'protected' | 'source' | 'tracked' | 'reparse' | 'unknown'

export interface CleanPlanTarget {
  /** 绝对路径 */
  path: string
  size: number
  level: CleanLevel
  /** 目录名（dist / build / __pycache__ ...） */
  kind: string
  /** 展示名，例如「Node 依赖目录」 */
  label: string
  /** 为什么判定可清（含 git 规则文本） */
  reason: string
  /** 删了怎么恢复 */
  rebuild: string
  /** 识别出的生态，例如 node / rust */
  ecosystem: string
  /** 所属项目展示名 */
  project: string
  /** 所属项目根路径 */
  projectPath: string
}

export interface CleanPlanSkip {
  path: string
  size: number
  reason: CleanSkipReason
  reasonText: string
  project: string
}

export interface CleanPlanSummary {
  count: number
  bytes: number
  byLevel: Record<CleanLevel, number>
  skipped: number
  maxTargetsReached: boolean
}

export interface CleanPlan {
  version: number
  summary: CleanPlanSummary
  targets: CleanPlanTarget[]
  skipped: CleanPlanSkip[]
  /** 扫描器侧错误（如还没有扫描结果） */
  error?: string
  message?: string
}

export interface CleanTempResult {
  /** yes=false 时返回计划；yes=true 时为 null */
  plan: CleanPlan | null
  /** 已移入回收站的路径 */
  trashed: string[]
  /** 失败项与原因 */
  failed: { path: string; error: string }[]
  /** 计划内被勾选项目的预估大小合计 */
  freedBytes: number
}

export interface CleanTempOptions {
  /** false/省略 = 只构建计划（dry-run）；true = 执行清理 */
  yes?: boolean
  /** 要清理的路径（必须是计划里出现过的路径，主进程会重新校验） */
  paths?: string[]
  /** 是否允许清理 risky 级别（node_modules 等） */
  includeRisky?: boolean
}
