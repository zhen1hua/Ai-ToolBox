/**
 * git remote 地址 → 浏览器可打开的网页地址。
 *
 * 项目列表里的「打开 GitHub 仓库」拿到的原始地址可能有好几种写法
 * （扫描器读 `.git/config` 原样存下来的），不能直接丢给系统浏览器：
 *   https://github.com/owner/repo.git
 *   git@github.com:owner/repo.git
 *   ssh://git@github.com/owner/repo.git
 * 统一转成 https://github.com/owner/repo。
 */

export function toRepositoryWebUrl(remote?: string | null): string | null {
  const value = (remote ?? '').trim()
  if (!value) return null
  // Windows 本地路径（D:\a\b）会被下面的 host:path 规则误认成 git@host:path
  if (value.includes('\\')) return null

  if (/^https?:\/\//i.test(value)) {
    const cleaned = value.replace(/\.git$/i, '').replace(/\/+$/, '')
    return cleaned || null
  }

  // git@host:owner/repo(.git) 与 ssh://git@host/owner/repo(.git)
  const ssh = value.match(/^(?:ssh:\/\/)?(?:[^@/]+@)?([^:/]+)[:/](.+?)(?:\.git)?\/?$/i)
  if (!ssh) return null
  const host = ssh[1]
  const repoPath = ssh[2].replace(/\.git$/i, '').replace(/^\/+/, '')
  if (!host || !repoPath) return null
  return `https://${host}/${repoPath}`
}
