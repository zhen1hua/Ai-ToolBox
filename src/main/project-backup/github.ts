/**
 * GitHub 备份：用一份 Personal Access Token 打通「建私有仓库 + 推送」。
 *
 * 设计取舍：
 * - 仓库按项目名派生（`<项目名>-backup`），账号由 token 自己决定，用户只需要填 token。
 * - 只在**第一次**推送时确认仓库：不存在就建，存在且为空就复用，
 *   存在且已有内容则拒绝——避免把用户真实的代码仓库当备份目标强推覆盖。
 * - 建仓成功后把 `owner/repo` 记进项目配置，之后直接推，不再做存在性判断。
 */

import { repoNameFor, sanitizeRepoName } from '../../shared/repo-name'

const GITHUB_API = 'https://api.github.com'
/** 出站请求头只能是 ASCII（中文会直接抛 ByteString 错误）。 */
const USER_AGENT = 'xiaoma-guohe-project-backup'
export type GithubFetch = typeof fetch

export class GithubError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
    this.name = 'GithubError'
  }
}

interface GithubRepoInfo {
  full_name: string
  size: number
  private: boolean
  default_branch?: string
}

function authHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json'
  }
  // 空 token = 匿名请求（只能读公开仓库），此时不能带 Authorization 头。
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

async function ghRequest<T>(
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
  fetchImpl: GithubFetch = fetch
): Promise<{ status: number; data: T | null }> {
  let response: Response
  try {
    response = await fetchImpl(`${GITHUB_API}${path}`, {
      method: init.method ?? 'GET',
      headers: authHeaders(token),
      body: init.body === undefined ? undefined : JSON.stringify(init.body)
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new GithubError(`连不上 GitHub：${detail}`)
  }

  const text = await response.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }

  if (response.status === 401) {
    // 匿名请求收到 401 说明仓库是私有的，不是 token 失效。
    throw new GithubError(
      token ? 'GitHub Token 无效或已过期，请到设置里重新填写' : '这是一个私有仓库，需要先配置 GitHub Token 才能读取',
      401
    )
  }
  if (response.status === 403) {
    const message = (data as { message?: string } | null)?.message
    throw new GithubError(
      message?.includes('rate limit')
        ? 'GitHub 接口限流，请稍后再试'
        : `GitHub 拒绝访问：${message ?? 'Token 可能缺少 repo 权限'}`,
      403
    )
  }
  return { status: response.status, data: data as T | null }
}

/** 把项目名变成合法的 GitHub 仓库名；中文等非法字符折成 `-`，全被折掉时用路径哈希兜底。 */
// 仓名派生是纯函数，放在 shared 里让渲染层也能提前显示「会建成什么名字」。
export { isOpaqueRepoName, repoNameFor, sanitizeRepoName } from '../../shared/repo-name'

/** 读取 token 所属账号。 */
export async function getGithubLogin(token: string, fetchImpl: GithubFetch = fetch): Promise<string> {
  const { status, data } = await ghRequest<{ login?: string }>(token, '/user', {}, fetchImpl)
  if (status !== 200 || !data?.login) {
    throw new GithubError('读取 GitHub 账号失败，请确认 Token 有效且至少有 repo 权限', status)
  }
  return data.login
}

/**
 * 确保远端仓库可用，返回 `owner/repo`。
 * @throws 同名仓库已存在且非空时抛错（防止覆盖用户真实仓库）
 */
export async function ensureGithubRepo(
  token: string,
  owner: string,
  repo: string,
  fetchImpl: GithubFetch = fetch
): Promise<{ fullName: string; created: boolean }> {
  const existing = await ghRequest<GithubRepoInfo>(token, `/repos/${owner}/${repo}`, {}, fetchImpl)

  if (existing.status === 200 && existing.data) {
    if (existing.data.size > 0) {
      throw new GithubError(
        `GitHub 上已存在同名非空仓库 ${owner}/${repo}，为免覆盖你的代码，已停止推送。` +
          `请给这个项目换一个备份名称（备份设置里改项目名），或手动清空该仓库。`
      )
    }
    return { fullName: `${owner}/${repo}`, created: false }
  }

  if (existing.status !== 404) {
    throw new GithubError(`查询 GitHub 仓库失败（HTTP ${existing.status}）`, existing.status)
  }

  // 404 → 建一个私有仓库。
  const createdRepo = await ghRequest<GithubRepoInfo>(
    token,
    '/user/repos',
    { method: 'POST', body: { name: repo, private: true, auto_init: false } },
    fetchImpl
  )
  if (createdRepo.status === 422) {
    // 名字被占用（可能刚被别处创建）：当作已存在处理，交给下一次重试判断。
    throw new GithubError(`GitHub 仓库名 ${repo} 已被占用，请换一个备份名称`)
  }
  if (createdRepo.status !== 201 && createdRepo.status !== 200) {
    throw new GithubError(`创建 GitHub 仓库失败（HTTP ${createdRepo.status}）`, createdRepo.status)
  }
  return { fullName: createdRepo.data?.full_name ?? `${owner}/${repo}`, created: true }
}

/** 拼接 https 推送地址。 */
export function repoHttpsUrl(fullName: string): string {
  return `https://github.com/${fullName}.git`
}

export interface GithubRepoSummary {
  fullName: string
  name: string
  /** 仓库大小（KB），GitHub 的 size 单位。 */
  sizeKb: number
  updatedAt: string
  private: boolean
}

/**
 * 列账号下自己的仓库（最多 maxPages 页 × 100）。
 *
 * 预检要回答「同功能不同名的仓库存不存在」，名字不可靠时必须先有一份候选清单，
 * 所以这里会真的拉列表——但只在首次备份时调用一次。
 */
export async function listOwnerRepos(
  token: string,
  options: { perPage?: number; maxPages?: number } = {},
  fetchImpl: GithubFetch = fetch
): Promise<GithubRepoSummary[]> {
  const perPage = options.perPage ?? 100
  const maxPages = options.maxPages ?? 3
  const out: GithubRepoSummary[] = []
  for (let page = 1; page <= maxPages; page += 1) {
    const { status, data } = await ghRequest<
      { full_name?: string; name?: string; size?: number; updated_at?: string; private?: boolean }[]
    >(
      token,
      `/user/repos?per_page=${perPage}&page=${page}&affiliation=owner&sort=updated`,
      {},
      fetchImpl
    )
    if (status !== 200 || !Array.isArray(data)) break
    for (const repo of data) {
      if (!repo.full_name || !repo.name) continue
      out.push({
        fullName: repo.full_name,
        name: repo.name,
        sizeKb: repo.size ?? 0,
        updatedAt: repo.updated_at ?? '',
        private: repo.private ?? false
      })
    }
    if (data.length < perPage) break
  }
  return out
}

/** 读单个仓库的概要；不存在返回 null。 */
export async function getRepoSummary(
  token: string,
  fullName: string,
  fetchImpl: GithubFetch = fetch
): Promise<GithubRepoSummary | null> {
  const { status, data } = await ghRequest<{
    full_name?: string
    name?: string
    size?: number
    updated_at?: string
    private?: boolean
  }>(token, `/repos/${fullName}`, {}, fetchImpl)
  if (status !== 200 || !data?.full_name) return null
  return {
    fullName: data.full_name,
    name: data.name ?? data.full_name.split('/')[1] ?? '',
    sizeKb: data.size ?? 0,
    updatedAt: data.updated_at ?? '',
    private: data.private ?? false
  }
}

/** 读仓库根目录条目名。失败返回 null（比对失败不该阻断预检）。 */
export async function getRepoRootEntries(
  token: string,
  fullName: string,
  fetchImpl: GithubFetch = fetch
): Promise<string[] | null> {
  const { status, data } = await ghRequest<{ name?: string }[]>(
    token,
    `/repos/${fullName}/contents/`,
    {},
    fetchImpl
  )
  if (status !== 200 || !Array.isArray(data)) return null
  return data.map((item) => item.name ?? '').filter(Boolean)
}

/** 读仓库里某个文本文件的内容（用于比对 package.json 的 name）。失败返回 null。 */
export async function getRepoFileText(
  token: string,
  fullName: string,
  filePath: string,
  fetchImpl: GithubFetch = fetch
): Promise<string | null> {
  const { status, data } = await ghRequest<{ content?: string; encoding?: string }>(
    token,
    `/repos/${fullName}/contents/${filePath}`,
    {},
    fetchImpl
  )
  if (status !== 200 || !data?.content) return null
  if (data.encoding && data.encoding !== 'base64') return null
  try {
    // GitHub 返回的 base64 带换行，Buffer 能容忍。
    return Buffer.from(data.content, 'base64').toString('utf8')
  } catch {
    return null
  }
}

/** 远端最新提交的摘要信息。 */
export interface GithubCommitInfo {
  sha: string
  /** 首行说明。 */
  message: string
  /** ISO 时间。 */
  date: string
  author: string
  htmlUrl: string
}

/**
 * 读远端某个分支的最新提交（只读）。
 *
 * 只取 1 个提交，响应体很小——这是「检查有没有更新」最省流量的做法，
 * 比拉整段历史或 `git fetch` 都轻。
 * 分支不存在返回 `null`；仓库为空时 GitHub 返回 409，也按「没有提交」处理。
 */
export async function getBranchHead(
  token: string,
  fullName: string,
  branch: string,
  fetchImpl: GithubFetch = fetch
): Promise<GithubCommitInfo | null> {
  const { status, data } = await ghRequest<{
    sha?: string
    html_url?: string
    commit?: { message?: string; author?: { name?: string; date?: string } }
  }>(token, `/repos/${fullName}/commits/${encodeURIComponent(branch)}?per_page=1`, {}, fetchImpl)
  if ((status !== 200 && status !== 409) || !data?.sha) return null
  return {
    sha: data.sha,
    message: (data.commit?.message ?? '').split('\n')[0].slice(0, 200),
    date: data.commit?.author?.date ?? '',
    author: data.commit?.author?.name ?? '',
    htmlUrl: data.html_url ?? ''
  }
}

/**
 * 读远端分支最近的提交列表（只读）。
 *
 * 只在一条退路上用：本地 HEAD 里有还没推送的提交时，compare 的 base 在服务端不存在，
 * GitHub 直接 404，算不出差额。此时拿远端分支最近若干个 sha，逐个问本地「有没有这个提交」，
 * 找到最近的共同提交后再比较一次。
 */
export async function listBranchCommits(
  token: string,
  fullName: string,
  branch: string,
  options: { perPage?: number; page?: number; fetchImpl?: GithubFetch } = {}
): Promise<GithubCommitInfo[]> {
  const perPage = options.perPage ?? 100
  const page = options.page ?? 1
  const fetchImpl = options.fetchImpl ?? fetch
  const { status, data } = await ghRequest<
    {
      sha?: string
      html_url?: string
      commit?: { message?: string; author?: { name?: string; date?: string } }
    }[]
  >(
    token,
    `/repos/${fullName}/commits?sha=${encodeURIComponent(branch)}&per_page=${perPage}&page=${page}`,
    {},
    fetchImpl
  )
  if (status !== 200 || !Array.isArray(data)) return []
  return data
    .filter((item): item is typeof item & { sha: string } => Boolean(item.sha))
    .map((item) => ({
      sha: item.sha,
      message: (item.commit?.message ?? '').split('\n')[0].slice(0, 200),
      date: item.commit?.author?.date ?? '',
      author: item.commit?.author?.name ?? '',
      htmlUrl: item.html_url ?? ''
    }))
}

/** 两个提交之间的关系。`aheadBy`/`behindBy` 都是相对 `base` 说的。 */
export interface CompareResult {
  /** head 独有、base 里没有的提交数（head 领先 base）。 */
  aheadBy: number
  /** base 独有、head 里没有的提交数（base 领先 head）。 */
  behindBy: number
  /** identical / ahead / behind / diverged。 */
  status: string
}

/**
 * 比较两个提交（只读）。用于算出「落后几个提交」。
 *
 * `base` 是本地 HEAD、`head` 是远端最新时：
 * `aheadBy` = 远端比我多的（我需要拉下来的），`behindBy` = 我比远端多的（我需要推上去的）。
 * 两边没有共同祖先或提交不在仓库里时返回 `null`，调用方降级处理。
 */
export async function compareCommits(
  token: string,
  fullName: string,
  base: string,
  head: string,
  fetchImpl: GithubFetch = fetch
): Promise<CompareResult | null> {
  if (base === head) return { aheadBy: 0, behindBy: 0, status: 'identical' }
  const { status, data } = await ghRequest<{ ahead_by?: number; behind_by?: number; status?: string }>(
    token,
    `/repos/${fullName}/compare/${base}...${head}`,
    {},
    fetchImpl
  )
  if (status !== 200 || !data) return null
  return {
    aheadBy: data.ahead_by ?? 0,
    behindBy: data.behind_by ?? 0,
    status: data.status ?? 'diverged'
  }
}

/** 读仓库的默认分支名（远端裸空仓库也能读）。失败返回 null。 */
export async function getDefaultBranch(
  token: string,
  fullName: string,
  fetchImpl: GithubFetch = fetch
): Promise<string | null> {
  const { status, data } = await ghRequest<{ default_branch?: string }>(
    token,
    `/repos/${fullName}`,
    {},
    fetchImpl
  )
  if (status !== 200 || !data?.default_branch) return null
  return data.default_branch
}
