/**
 * 备份前预检：这个项目在 GitHub 上是不是已经有仓库了？
 *
 * 起因是一个具体问题：项目改过名之后（例如 AI-Gist → Ai-ToolBox），
 * 旧名字的备份仓还留在账号里，而新名字会生成另一套仓名，两者字符上毫无关系，
 * 靠名字相似度永远认不出来。所以除了名字，还要比一次**内容**：
 * 根目录条目重合度 + package.json 的 name。
 *
 * 这里只读：读本地根目录、读远端 contents，不建仓、不推送、不改任何东西。
 */

import {
  GithubError,
  getRepoFileText,
  getRepoRootEntries,
  getRepoSummary,
  listOwnerRepos,
  repoNameFor,
  type GithubFetch,
  type GithubRepoSummary
} from './github'
import { readPackageName, readProjectGit, readRootEntries, type ProjectGitInfo } from './project-git'
import { isNoiseEntry } from './ignore'

/** 名字命中或内容够像，都会进候选；低于这个分数只作为名字提示保留。 */
const SIMILARITY_THRESHOLD = 45
const BACKUP_SUFFIX = '-backup'
const MAX_COMPARE = 10

interface GitPoolEntry {
  repo: GithubRepoSummary
  nameHint: boolean
}

export interface RepoCandidate {
  fullName: string
  name: string
  sizeKb: number
  updatedAt: string
  /** 0-100。 */
  similarity: number
  /** 为什么认为它像（给用户看的依据，不是内部日志）。 */
  reasons: string[]
  /** 名字本身就和目标仓名相关（即使内容不像）。 */
  nameHint: boolean
  private: boolean
}

export interface PrecheckResult {
  /** 将要创建的仓名（不含 owner）。 */
  repoName: string
  /** 这个仓名是否已经存在。 */
  exists: boolean
  /** 已存在时的仓库信息。 */
  existing: { fullName: string; updatedAt: string; sizeKb: number } | null
  /** 项目自身的 git 信息（有无 origin、当前分支）。 */
  git: ProjectGitInfo
  localPackageName: string | null
  localEntries: string[]
  candidates: RepoCandidate[]
  /** 实际比对过的仓库数。 */
  compared: number
  /** 列表里一共有多少个仓库（说明扫描范围）。 */
  scanned: number
  /** 非致命问题（限流、候选太多只比了一部分等）。 */
  warning: string | null
  /**
   * GitHub 侧没查成的原因（Token 失效、断网、限流）。
   *
   * 非空时 `candidates` 为空、`exists` 不可信——只做了本机检查，
   * 界面必须把这些信息标成「未确认」，不能让用户以为「账号里确实没有旧备份仓」。
   */
  githubError: string | null
}

/** 去掉非字母数字，用于名字相关性判断（`ai-toolbox-backup` → `aitoolboxbackup`）。 */
export function normalizeRepoName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/** 候选仓名和目标仓名是否「看起来是同一个项目」。 */
export function isNameRelated(candidate: string, target: string): boolean {
  const strip = (value: string) => normalizeRepoName(value.replace(/-?backup(-.*)?$/i, ''))
  const a = strip(candidate)
  const b = strip(target)
  if (!a || !b) return false
  return a === b || a.includes(b) || b.includes(a)
}

/**
 * 内容相似度：0-100。
 *
 * - 包名相同是最硬的证据（改名的项目通常不改 package.json 的 name）
 *   ——但改名场景里这条会失效（远端还是旧包名），所以不能只靠它。
 * - 根目录重合是次要证据，且要用**两种口径**同时看：
 *   - 包含度 `重合 / 较小一侧`：容忍某一侧多出来的东西（本地构建产物、远端历史残留）；
 *   - Jaccard：容忍某一侧特别小（只有两三个条目的小仓库，包含度容易满分）。
 *   只用其中一个都会误判，必须两个都过关才给高分。
 */
export function scoreRepoSimilarity(
  local: { entries: string[]; packageName: string | null },
  remote: { entries: string[]; packageName: string | null }
): { score: number; reasons: string[] } {
  const reasons: string[] = []
  let score = 0

  if (
    local.packageName &&
    remote.packageName &&
    local.packageName.toLowerCase() === remote.packageName.toLowerCase()
  ) {
    score += 60
    reasons.push(`package.json 的 name 相同：${local.packageName}`)
  }

  const a = new Set(local.entries.map((name) => name.toLowerCase()))
  const b = new Set(remote.entries.map((name) => name.toLowerCase()))
  const shared = [...a].filter((name) => b.has(name))
  const union = new Set([...a, ...b])
  const smaller = Math.min(a.size, b.size)
  const jaccard = union.size === 0 ? 0 : shared.length / union.size
  const containment = smaller === 0 ? 0 : shared.length / smaller
  const detail = `根目录 ${shared.length} 项重合（占较小一侧 ${Math.round(containment * 100)}%）`

  if (shared.length >= 4 && containment >= 0.6 && jaccard >= 0.35) {
    score += 50
    reasons.push(detail)
  } else if (shared.length >= 2 && (containment >= 0.5 || jaccard >= 0.3)) {
    score += 20
    reasons.push(detail)
  }

  return { score: Math.min(100, score), reasons }
}

/** 读远端仓库的比对特征；读不到就返回空，不阻断预检。 */
async function readRemoteFeature(
  token: string,
  fullName: string,
  fetchImpl: GithubFetch
): Promise<{ entries: string[]; packageName: string | null } | null> {
  const raw = await getRepoRootEntries(token, fullName, fetchImpl)
  if (!raw) return null
  // 和本地用同一把尺子筛噪音，否则两边口径不一致会虚低重合度
  const entries = raw.filter((name) => !isNoiseEntry(name))
  let packageName: string | null = null
  if (entries.some((name) => name.toLowerCase() === 'package.json')) {
    const text = await getRepoFileText(token, fullName, 'package.json', fetchImpl)
    if (text) {
      try {
        const parsed = JSON.parse(text) as { name?: unknown }
        if (typeof parsed.name === 'string' && parsed.name.trim()) packageName = parsed.name.trim()
      } catch {
        // 包描述文件坏了就当没有，不影响其余比对。
      }
    }
  }
  return { entries, packageName }
}

export interface PrecheckOptions {
  /** 源项目目录。 */
  dir: string
  /** 配置里的项目名（决定仓名）。 */
  name: string
  token: string
  owner: string
  fetchImpl?: GithubFetch
  listPages?: number
  compareLimit?: number
}

export async function precheckProject(options: PrecheckOptions): Promise<PrecheckResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const { dir, name, token, owner } = options
  const compareLimit = options.compareLimit ?? MAX_COMPARE

  const git = readProjectGit(dir)
  const localEntries = await readRootEntries(dir)
  const localPackageName = await readPackageName(dir)
  const repoName = repoNameFor(name, dir)
  const fullName = `${owner}/${repoName}`

  let githubError: string | null = null
  let existingSummary: GithubRepoSummary | null = null
  let allRepos: GithubRepoSummary[] = []

  try {
    // 目标仓名是否已存在：单独查一次，比从列表里筛更准（列表可能超过分页上限）。
    existingSummary = await getRepoSummary(token, fullName, fetchImpl)
    allRepos = await listOwnerRepos(token, { maxPages: options.listPages ?? 3 }, fetchImpl)
  } catch (error) {
    // 预检是提示、不是闸门：查不动 GitHub 也照样把本机结论给出去。
    githubError =
      error instanceof GithubError ? error.message : `查询 GitHub 失败：${error instanceof Error ? error.message : String(error)}`
  }

  const others = allRepos.filter((repo) => repo.fullName.toLowerCase() !== fullName.toLowerCase())

  // 候选池：名字相关的优先，其次是所有备份仓（按最近更新排），
  // 最后把剩下的仓库也补进来——「同功能不同名」的旧备份仓可能既不带 -backup 后缀、
  // 名字也毫不相干，只靠前两轮会直接漏掉。名额仍有上限，避免 API 调用爆炸。
  const nameHits = others.filter((repo) => isNameRelated(repo.name, repoName))
  const byUpdated = [...others].sort((left, right) => (right.updatedAt > left.updatedAt ? 1 : -1))
  const backupRepos = byUpdated.filter((repo) => repo.name.toLowerCase().endsWith(BACKUP_SUFFIX))
  const queue: GitPoolEntry[] = []
  const seen = new Set<string>()
  const push = (repo: GithubRepoSummary, nameHint: boolean) => {
    const key = repo.fullName.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    queue.push({ repo, nameHint })
  }
  for (const repo of nameHits.slice(0, compareLimit)) push(repo, true)
  for (const repo of backupRepos) {
    if (queue.length >= compareLimit) break
    push(repo, false)
  }
  for (const repo of byUpdated) {
    if (queue.length >= compareLimit) break
    push(repo, false)
  }

  const candidates: RepoCandidate[] = []
  let compared = 0
  let failed = 0
  for (const entry of queue) {
    compared += 1
    const feature = await readRemoteFeature(token, entry.repo.fullName, fetchImpl)
    if (!feature) {
      failed += 1
      continue
    }
    const { score, reasons } = scoreRepoSimilarity(
      { entries: localEntries, packageName: localPackageName },
      feature
    )
    if (score < SIMILARITY_THRESHOLD && !entry.nameHint) continue
    candidates.push({
      fullName: entry.repo.fullName,
      name: entry.repo.name,
      sizeKb: entry.repo.sizeKb,
      updatedAt: entry.repo.updatedAt,
      similarity: score,
      reasons: reasons.length > 0 ? reasons : ['仓库名与这个项目相近'],
      nameHint: entry.nameHint,
      private: entry.repo.private
    })
  }

  candidates.sort((left, right) => right.similarity - left.similarity)

  let warning: string | null = null
  if (githubError) {
    // 整段查询失败时不叠加「部分比对失败」这种次级提示，避免信息打架。
  } else if (failed > 0) {
    warning = `有 ${failed} 个仓库没能读取内容（可能没有权限或已触发限流），比对结果可能不完整。`
  } else if (queue.length >= compareLimit && others.length > compareLimit) {
    warning = `账号下仓库较多，只比对了最近更新的 ${compareLimit} 个。`
  }

  return {
    repoName,
    exists: Boolean(existingSummary),
    existing: existingSummary
      ? {
          fullName: existingSummary.fullName,
          updatedAt: existingSummary.updatedAt,
          sizeKb: existingSummary.sizeKb
        }
      : null,
    git,
    localPackageName,
    localEntries,
    candidates,
    compared,
    scanned: allRepos.length,
    warning,
    githubError
  }
}
