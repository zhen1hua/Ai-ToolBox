/**
 * 检查应用新版本（主进程）。
 *
 * 只查我们自己的私有仓库 zhen1hua/Ai-ToolBox，不查他人的项目。
 * 匿名请求对私有仓库只会得到 404，所以带上备份配置里的 GitHub Token；
 * Token 从 projectBackupService 的配置读，不经过渲染层。
 * User-Agent 必须是 ASCII：HTTP 头不允许中文名（小马过河Ai-ToolBox），
 * 之前把中文名塞进请求头，fetch 直接抛 non ISO-8859-1 异常，检查整体失效。
 */

export interface AppRelease {
  tag_name: string
  name: string
  body: string
  html_url: string
  published_at: string
  prerelease: boolean
  draft: boolean
}

export type AppReleaseCheckResult =
  | { found: true; release: AppRelease }
  | { found: false; reason: 'no-release' | 'no-permission' | 'network' | `http-${number}`; message?: string }

export const RELEASE_REPO = 'zhen1hua/Ai-ToolBox'

/** fetch 与配置读取都可注入，测试不用真的发请求。 */
export async function checkLatestRelease(deps: {
  fetchImpl?: typeof fetch
  getToken?: () => Promise<string>
  currentVersion?: string
}): Promise<AppReleaseCheckResult> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const currentVersion = deps.currentVersion ?? '0.0.0'
  try {
    let token = ''
    try {
      token = (await deps.getToken?.()) ?? ''
    } catch {
      // 配置读不到就匿名查；私有仓库会返回 no-permission，界面给对应提示
    }
    const headers: Record<string, string> = {
      'User-Agent': `xiaoma-guohe-ai-toolbox/${currentVersion}`,
      'Accept': 'application/vnd.github+json'
    }
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetchImpl(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`, { headers })
    if (res.status === 404) return { found: false, reason: 'no-release' }
    if (res.status === 401 || res.status === 403) return { found: false, reason: 'no-permission' }
    if (!res.ok) return { found: false, reason: `http-${res.status}` }
    const release = (await res.json()) as Record<string, unknown>
    return {
      found: true,
      release: {
        tag_name: String(release.tag_name ?? ''),
        name: String(release.name ?? ''),
        body: String(release.body ?? ''),
        html_url: String(release.html_url ?? ''),
        published_at: String(release.published_at ?? ''),
        prerelease: Boolean(release.prerelease),
        draft: Boolean(release.draft)
      }
    }
  } catch (error) {
    return {
      found: false,
      reason: 'network',
      message: error instanceof Error ? error.message : String(error)
    }
  }
}
