/**
 * 角色库本地副本（override）的版本模型
 *
 * 上游清单是只读的远端产物，用户改不了；「就地编辑」保存的是本机的一份覆盖副本，
 * 与上游原文分开存放。这里只放纯逻辑（不碰文件、不碰 IPC），主进程落盘与渲染层
 * 展示共用同一套规则，避免两边各写一份版本号算法。
 *
 * 版本语义与提示词历史一致：
 * - 每次保存生成一个新版本，`version` 递增，`history` 新的在前；
 * - `content` 恒等于 `history[0].content`，读取方不必自己算「当前是哪一版」；
 * - 「恢复自 vN」不是把历史删回去，而是把 vN 的内容再存成一个新版本——
 *   这样「我恢复过一次」这件事本身也留在记录里，和提示词历史版本的行为一致。
 */

/** 单个角色最多保留多少个历史版本（含当前），超出丢最旧的 */
export const OVERRIDE_MAX_VERSIONS = 30

/** 用户直接保存时写入的说明；展示时按当前语言本地化 */
export const OVERRIDE_EDIT_DESCRIPTION = '编辑更新'

/** 「恢复自 vN」的说明；与提示词历史的写法保持一致，展示时同样本地化 */
export function overrideRestoreDescription(version: number): string {
  return `恢复自 v${version}`
}

export interface AgencyOverrideVersion {
  /** 递增版本号，从 1 开始 */
  version: number
  content: string
  createdAt: string
  /** 保存时写的说明：编辑更新 / 恢复自 vN / 用户自定义 */
  changeDescription: string
}

export interface AgencyOverrideRecord {
  /** 文件结构版本，便于以后迁移 */
  schema: 1
  agentId: string
  /** 当前生效的正文，恒等于 history[0].content */
  content: string
  updatedAt: string
  /** 新的在前 */
  history: AgencyOverrideVersion[]
}

/** 列表/卡片只需要摘要，不把正文读进内存 */
export interface AgencyOverrideSummary {
  agentId: string
  /** 当前版本号 */
  version: number
  updatedAt: string
  versionCount: number
}

/** 按 agentId 索引的摘要表：卡片上的「已改」角标只看这个 */
export type AgencyOverrideIndex = Record<string, AgencyOverrideSummary>

/** 正文不能为空：空副本等于把角色清空，用户要清空应该点「还原上游原文」 */
export function isValidOverrideContent(content: unknown): content is string {
  return typeof content === 'string' && content.trim().length > 0
}

export function summarizeOverride(record: AgencyOverrideRecord): AgencyOverrideSummary {
  return {
    agentId: record.agentId,
    version: record.history[0]?.version ?? 0,
    updatedAt: record.updatedAt,
    versionCount: record.history.length,
  }
}

/**
 * 保存一版：内容没变就不生成新版本（否则点两次保存就多两版噪声）。
 * 返回 null 表示这次保存没有任何变化，调用方按「已是最新」处理。
 */
export function createOverrideRecord(input: {
  agentId: string
  content: string
  description: string
  previous?: AgencyOverrideRecord | null
  now?: string
}): AgencyOverrideRecord | null {
  const { agentId, content, description } = input
  if (!agentId || !isValidOverrideContent(content)) return null
  const previous = input.previous ?? null
  if (previous && previous.content === content) return null
  const now = input.now ?? new Date().toISOString()
  const nextVersion = (previous?.history[0]?.version ?? 0) + 1
  const history: AgencyOverrideVersion[] = [
    { version: nextVersion, content, createdAt: now, changeDescription: description },
    ...(previous?.history ?? []),
  ].slice(0, OVERRIDE_MAX_VERSIONS)
  return { schema: 1, agentId, content, updatedAt: now, history }
}

/**
 * 恢复某个历史版本：把它的内容存成新版本，而不是回滚版本列表。
 * 版本不存在时返回 null。
 */
export function restoreOverrideVersion(
  record: AgencyOverrideRecord,
  version: number,
  now: string = new Date().toISOString()
): AgencyOverrideRecord | null {
  const target = record.history.find((item) => item.version === version)
  if (!target) return null
  const nextVersion = (record.history[0]?.version ?? 0) + 1
  const history: AgencyOverrideVersion[] = [
    {
      version: nextVersion,
      content: target.content,
      createdAt: now,
      changeDescription: overrideRestoreDescription(version),
    },
    ...record.history,
  ].slice(0, OVERRIDE_MAX_VERSIONS)
  return { ...record, content: target.content, updatedAt: now, history }
}

/** 解析落盘文件；结构不合法一律当作没有副本，绝不让坏文件把正文显示成空白 */
export function parseOverrideRecord(raw: string): AgencyOverrideRecord | null {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const bag = data as Record<string, unknown>
  if (typeof bag.agentId !== 'string' || !bag.agentId) return null
  if (!isValidOverrideContent(bag.content)) return null
  if (!Array.isArray(bag.history)) return null
  const history: AgencyOverrideVersion[] = []
  for (const item of bag.history) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (typeof entry.version !== 'number' || !Number.isFinite(entry.version)) continue
    if (!isValidOverrideContent(entry.content)) continue
    history.push({
      version: entry.version,
      content: entry.content,
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : '',
      changeDescription: typeof entry.changeDescription === 'string' ? entry.changeDescription : '',
    })
  }
  if (history.length === 0) return null
  // 老文件里 content 与 history[0] 可能不一致：以 history[0] 为准，保证「当前版本」只有一个来源
  const [first] = history
  return {
    schema: 1,
    agentId: bag.agentId,
    content: first.content,
    updatedAt: typeof bag.updatedAt === 'string' && bag.updatedAt ? bag.updatedAt : first.createdAt,
    history,
  }
}
