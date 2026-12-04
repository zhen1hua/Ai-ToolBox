/**
 * 备份仓库名的派生规则。
 *
 * 主进程用它决定推送到哪个仓库，渲染进程用它**提前告诉用户会建成什么名字**——
 * 两边必须是同一份实现，否则界面显示的和实际建出来的会不一致。
 */

/** GitHub 仓库名上限 100，留出后缀余量。 */
const MAX_REPO_NAME = 80

/**
 * 把项目名折成合法的 GitHub 仓库名。
 * 全中文（或全是非法字符）时用种子哈希兜底，保证稳定且唯一。
 */
export function sanitizeRepoName(name: string, fallbackSeed = ''): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, MAX_REPO_NAME)

  if (cleaned.length > 0 && cleaned !== '.' && cleaned !== '..') return cleaned

  // 全中文项目名：用种子哈希给一个稳定且唯一的名字。
  let hash = 0
  const seed = `${name}|${fallbackSeed}`
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  return `project-${hash.toString(16).padStart(8, '0')}`
}

/**
 * 项目对应的仓库名。统一加 `-backup` 后缀：
 * 备份仓库是整份快照并会强推，跟同名源码仓库混在一起太危险。
 */
export function repoNameFor(name: string, fallbackSeed = ''): string {
  const base = sanitizeRepoName(name, fallbackSeed)
  return `${base}-backup`.slice(0, 100)
}

/**
 * 这个名字是不是只能靠哈希认出来（说明项目名里几乎没有 ASCII）。
 * 是的话界面上要提醒用户改名，否则 GitHub 上根本对不上是哪个项目。
 */
export function isOpaqueRepoName(name: string): boolean {
  return /^project-[0-9a-f]{8}(-backup)?$/.test(name)
}
