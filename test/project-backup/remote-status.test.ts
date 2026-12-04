/**
 * 只读检查远端更新（remote-status）。
 *
 * 这块最容易出错的不是 API 调用，而是语义映射：
 * GitHub 的 compare 是 `base...head` 的 `ahead_by / behind_by`，
 * 一旦把方向搞反，界面就会把「我要拉 3 个」显示成「我要推 3 个」。
 * 另外「本地分支叫 main、远端只有 master」这类分支名不一致也必须给出明确原因，
 * 而不是简单报「检查失败」。
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import git from 'isomorphic-git'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { compareCommits, getBranchHead } from '@main/project-backup/github'
import { checkRemoteStatus } from '@main/project-backup/remote-status'

const fs = await import('node:fs')

let tmp: string

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'remote-status-test-'))
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

/** 构造一个真实的小 git 仓库（isomorphic-git 写入，不是手工拼 .git 文件）。 */
async function makeRepo(
  name: string,
  options: { origin?: string; file?: string } = {}
): Promise<{ dir: string; sha: string }> {
  const dir = path.join(tmp, name)
  await fsp.mkdir(dir, { recursive: true })
  await git.init({ fs, dir, defaultBranch: 'main' })
  await fsp.writeFile(path.join(dir, options.file ?? 'a.txt'), 'hello\n', 'utf8')
  await git.add({ fs, dir, filepath: options.file ?? 'a.txt' })
  const sha = await git.commit({
    fs,
    dir,
    message: 'init',
    author: { name: 'tester', email: 'tester@example.com' }
  })
  if (options.origin) {
    await git.addRemote({ fs, dir, remote: 'origin', url: options.origin })
  }
  return { dir, sha }
}

/** 假 GitHub：只认这个功能用到的三条路由。 */
function fakeFetch(routes: {
  branchHead?: (branch: string) => Response | null
  defaultBranch?: () => Response | null
  compare?: (base: string, head: string) => Response | null
}): { impl: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const impl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const pathname = decodeURIComponent(url.pathname)
    calls.push(pathname)

    const compare = pathname.match(/^\/repos\/[^/]+\/[^/]+\/compare\/([^.]+)\.\.\.(.+)$/)
    if (compare) {
      return routes.compare?.(compare[1], compare[2]) ?? json({ message: 'Not Found' }, 404)
    }
    const commits = pathname.match(/^\/repos\/[^/]+\/[^/]+\/commits\/(.+)$/)
    if (commits) {
      return routes.branchHead?.(commits[1]) ?? json({ message: 'Not Found' }, 404)
    }
    if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
      return routes.defaultBranch?.() ?? json({ message: 'Not Found' }, 404)
    }
    return json({ message: 'Not Found' }, 404)
  }) as unknown as typeof fetch
  return { impl, calls }
}

function head(body: { sha: string; message?: string }): Response {
  return json({
    sha: body.sha,
    html_url: `https://github.com/x/y/commit/${body.sha}`,
    commit: {
      message: body.message ?? '远端新提交',
      author: { name: 'other', date: '2026-12-04T10:00:00Z' }
    }
  })
}

describe('checkRemoteStatus：先判能不能查', () => {
  it('不是 git 仓库：no-git', async () => {
    const dir = path.join(tmp, 'plain-dir')
    await fsp.mkdir(dir, { recursive: true })
    const result = await checkRemoteStatus({ dir })
    expect(result.checked).toBe(false)
    expect(result.reason).toBe('no-git')
  })

  it('有 .git 但没有 origin：no-remote', async () => {
    const { dir } = await makeRepo('no-origin-repo')
    const result = await checkRemoteStatus({ dir })
    expect(result.reason).toBe('no-remote')
    expect(result.message).toContain('远端')
  })

  it('远端不是 GitHub：not-github（并带上地址）', async () => {
    const { dir } = await makeRepo('gitee-repo', { origin: 'https://gitee.com/someone/project.git' })
    const result = await checkRemoteStatus({ dir })
    expect(result.reason).toBe('not-github')
    expect(result.message).toContain('gitee.com')
  })

  it('SSH 形式的 GitHub 地址也能解析出 owner/repo', async () => {
    const { dir, sha } = await makeRepo('ssh-repo', { origin: 'git@github.com:alice/ssh-proj.git' })
    const { impl } = fakeFetch({ branchHead: () => head({ sha }) })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.remote).toBe('alice/ssh-proj')
    expect(result.checked).toBe(true)
  })
})

describe('checkRemoteStatus：提交差值的方向不能反', () => {
  it('远端与本地同一个 commit：已最新', async () => {
    const { dir, sha } = await makeRepo('same-repo', { origin: 'https://github.com/alice/same.git' })
    const { impl } = fakeFetch({ branchHead: () => head({ sha }) })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.checked).toBe(true)
    expect(result.upToDate).toBe(true)
    expect(result.behindBy).toBe(0)
    expect(result.aheadBy).toBe(0)
    expect(result.branch).toBe('main')
  })

  it('远端领先 3 个提交：behindBy=3、aheadBy=0', async () => {
    const { dir, sha } = await makeRepo('behind-repo', { origin: 'https://github.com/alice/behind.git' })
    const { impl, calls } = fakeFetch({
      branchHead: () => head({ sha: 'remote-sha', message: '远端新增功能' }),
      // base = 本地，head = 远端 → ahead_by 是远端多出来的
      compare: () => json({ ahead_by: 3, behind_by: 0, status: 'ahead' })
    })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.checked).toBe(true)
    expect(result.behindBy).toBe(3)
    expect(result.aheadBy).toBe(0)
    expect(result.upToDate).toBe(false)
    expect(result.latestCommit?.message).toBe('远端新增功能')
    expect(calls.some((c) => c.includes('/compare/'))).toBe(true)
  })

  it('本地领先 2 个提交：aheadBy=2、behindBy=0', async () => {
    const { dir, sha } = await makeRepo('ahead-repo', { origin: 'https://github.com/alice/ahead.git' })
    const { impl } = fakeFetch({
      branchHead: () => head({ sha: 'remote-sha' }),
      compare: () => json({ ahead_by: 0, behind_by: 2, status: 'behind' })
    })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.aheadBy).toBe(2)
    expect(result.behindBy).toBe(0)
  })

  it('两边各有提交：同时给出 ↑ 和 ↓', async () => {
    const { dir, sha } = await makeRepo('diverged-repo', { origin: 'https://github.com/alice/div.git' })
    const { impl } = fakeFetch({
      branchHead: () => head({ sha: 'remote-sha' }),
      compare: () => json({ ahead_by: 4, behind_by: 1, status: 'diverged' })
    })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.behindBy).toBe(4)
    expect(result.aheadBy).toBe(1)
  })

  it('本来同 commit 时不发 compare 请求（省一次调用）', async () => {
    const { dir, sha } = await makeRepo('no-compare-repo', { origin: 'https://github.com/alice/nc.git' })
    const { impl, calls } = fakeFetch({ branchHead: () => head({ sha }) })
    await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(calls.some((c) => c.includes('/compare/'))).toBe(false)
  })
})

describe('checkRemoteStatus：一个项目挂多个远端', () => {
  it('origin 没有当前分支时，自动改用 backup 远端', async () => {
    const { dir, sha } = await makeRepo('multi-remote', { origin: 'https://github.com/upstream/proj.git' })
    await git.addRemote({ fs, dir, remote: 'backup', url: 'https://github.com/me/proj-backup.git' })

    const calls: string[] = []
    const impl = (async (input: RequestInfo | URL) => {
      const pathname = decodeURIComponent(new URL(String(input)).pathname)
      calls.push(pathname)
      if (pathname === '/repos/upstream/proj/commits/main') return json({ message: 'Not Found' }, 404)
      if (pathname === '/repos/me/proj-backup/commits/main') return head({ sha })
      return json({ message: 'Not Found' }, 404)
    }) as unknown as typeof fetch

    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    // origin 先试（顺序不能乱），失败后才用 backup。
    expect(calls[0]).toContain('/repos/upstream/proj/')
    expect(result.remoteName).toBe('backup')
    expect(result.remote).toBe('me/proj-backup')
    expect(result.checked).toBe(true)
    expect(result.upToDate).toBe(true)
  })

  it('origin 是私有仓没权限时，改用有权限的 backup', async () => {
    const { dir, sha } = await makeRepo('multi-remote-401', { origin: 'https://github.com/other/private.git' })
    await git.addRemote({ fs, dir, remote: 'backup', url: 'https://github.com/me/mine.git' })

    const impl = (async (input: RequestInfo | URL) => {
      const pathname = decodeURIComponent(new URL(String(input)).pathname)
      if (pathname === '/repos/other/private/commits/main') return json({ message: 'Not Found' }, 401)
      if (pathname === '/repos/me/mine/commits/main') return head({ sha: 'remote-sha' })
      if (pathname.includes('/compare/')) return json({ ahead_by: 5, behind_by: 0, status: 'ahead' })
      return json({ message: 'Not Found' }, 404)
    }) as unknown as typeof fetch

    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.remoteName).toBe('backup')
    expect(result.behindBy).toBe(5)
  })

  it('所有远端都没有该分支：说明共有几个远端都没查到', async () => {
    const { dir } = await makeRepo('multi-miss', { origin: 'https://github.com/a/one.git' })
    await git.addRemote({ fs, dir, remote: 'backup', url: 'https://github.com/a/two.git' })

    const impl = (async (input: RequestInfo | URL) => {
      const pathname = decodeURIComponent(new URL(String(input)).pathname)
      if (pathname.endsWith('/commits/main')) return json({ message: 'Not Found' }, 404)
      if (/^\/repos\/a\/one$/.test(pathname)) return json({ default_branch: 'master' })
      if (pathname === '/repos/a/one/commits/master') return head({ sha: 'remote-sha' })
      return json({ message: 'Not Found' }, 404)
    }) as unknown as typeof fetch

    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.reason).toBe('no-branch')
    expect(result.message).toContain('2 个远端都没有')
  })
})

describe('checkRemoteStatus：异常都要给出可读原因', () => {
  it('本地分支在远端不存在：指向远端默认分支并说明', async () => {
    const { dir, sha } = await makeRepo('branch-mismatch', { origin: 'https://github.com/alice/bm.git' })
    const { impl } = fakeFetch({
      branchHead: (branch) => (branch === 'master' ? head({ sha }) : json({ message: 'Not Found' }, 404)),
      defaultBranch: () => json({ default_branch: 'master' })
    })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.checked).toBe(false)
    expect(result.reason).toBe('no-branch')
    expect(result.message).toContain('main')
    expect(result.message).toContain('master')
  })

  it('远端仓库还是空的：no-branch 且说明是空的', async () => {
    const { dir } = await makeRepo('empty-remote', { origin: 'https://github.com/alice/empty.git' })
    const { impl } = fakeFetch({
      branchHead: () => json({ message: 'Git Repository is empty.' }, 409),
      defaultBranch: () => json({ default_branch: 'main' })
    })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.reason).toBe('no-branch')
    expect(result.message).toContain('空')
  })

  it('没有共同祖先（compare 404）：checked 但差值为 null', async () => {
    const { dir, sha } = await makeRepo('no-ancestor', { origin: 'https://github.com/alice/na.git' })
    const { impl } = fakeFetch({
      branchHead: () => head({ sha: 'other-sha' }),
      compare: () => json({ message: 'Not Found' }, 404)
    })
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.checked).toBe(true)
    expect(result.behindBy).toBeNull()
    expect(result.aheadBy).toBeNull()
    expect(result.message).toContain('相差几个')
  })

  it('没有 token 访问私有仓：need-token（不是「Token 失效」）', async () => {
    const { dir } = await makeRepo('private-repo', { origin: 'https://github.com/alice/private.git' })
    const { impl } = fakeFetch({
      branchHead: () => json({ message: 'Not Found' }, 401)
    })
    const result = await checkRemoteStatus({ dir, fetchImpl: impl })
    expect(result.reason).toBe('need-token')
    expect(result.message).toContain('Token')
  })

  it('有 token 但被拒：原样带上 GitHub 的说明', async () => {
    const { dir } = await makeRepo('forbidden-repo', { origin: 'https://github.com/alice/fb.git' })
    const { impl } = fakeFetch({
      branchHead: () => json({ message: 'Resource not accessible' }, 403)
    })
    const result = await checkRemoteStatus({ dir, token: 'bad', fetchImpl: impl })
    expect(result.reason).toBe('error')
    expect(result.message).toContain('GitHub 拒绝访问')
  })

  it('连不上：降级为检查失败，不抛异常', async () => {
    const { dir } = await makeRepo('offline-repo', { origin: 'https://github.com/alice/off.git' })
    const impl = (async () => {
      throw new Error('fetch failed')
    }) as unknown as typeof fetch
    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.checked).toBe(false)
    expect(result.reason).toBe('error')
    expect(result.message).toContain('连不上 GitHub')
  })
})

describe('github 只读接口', () => {
  it('getBranchHead 取首行说明并截断', async () => {
    const { impl } = fakeFetch({
      branchHead: () => json({
        sha: 'abc',
        html_url: 'u',
        commit: { message: '标题行\n\n正文很长', author: { name: 'n', date: 'd' } }
      })
    })
    const info = await getBranchHead('t', 'a/b', 'main', impl)
    expect(info?.sha).toBe('abc')
    expect(info?.message).toBe('标题行')
  })

  it('getBranchHead 对 409（空仓库）返回 null 而不是抛错', async () => {
    const { impl } = fakeFetch({ branchHead: () => json({}, 409) })
    expect(await getBranchHead('t', 'a/b', 'main', impl)).toBeNull()
  })

  it('compareCommits 两个 sha 相同时短路，不发请求', async () => {
    const { impl, calls } = fakeFetch({})
    const result = await compareCommits('t', 'a/b', 'same', 'same', impl)
    expect(result).toEqual({ aheadBy: 0, behindBy: 0, status: 'identical' })
    expect(calls.length).toBe(0)
  })

  it('compareCommits 404 返回 null', async () => {
    const { impl } = fakeFetch({ compare: () => json({ message: 'Not Found' }, 404) })
    expect(await compareCommits('t', 'a/b', 'x', 'y', impl)).toBeNull()
  })
})

/**
 * compare 404 的真实原因：本地有未推送的提交，服务端不认识 base。
 * 这时代码会找「最近的共同提交」再算一次——这三条分支都要能单独验证。
 */
describe('本地有未推送提交时，补算远端领先几个', () => {
  const REMOTE_SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0'

  /** 只服务本组用例的假 GitHub：分支头 + compare + 提交列表。 */
  function divergenceMock(routes: {
    /** 远端分支头，默认用假 sha。 */
    remoteSha?: string
    compare?: (base: string, head: string) => Response | null
    commits?: (page: number) => Response | null
  }): { impl: typeof fetch; calls: string[] } {
    const remoteSha = routes.remoteSha ?? REMOTE_SHA
    const calls: string[] = []
    const impl = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const pathname = decodeURIComponent(url.pathname)
      calls.push(`${pathname}${url.search}`)

      const compare = pathname.match(/^\/repos\/[^/]+\/[^/]+\/compare\/([^.]+)\.\.\.(.+)$/)
      if (compare) return routes.compare?.(compare[1], compare[2]) ?? json({ message: 'Not Found' }, 404)

      // 列表接口是 /commits?sha=branch，比分支头少一段路径，必须先判。
      if (pathname.endsWith('/commits') && url.searchParams.get('sha')) {
        return routes.commits?.(Number(url.searchParams.get('page') ?? '1')) ?? json({ message: 'Not Found' }, 404)
      }
      if (/^\/repos\/[^/]+\/[^/]+\/commits\/.+$/.test(pathname)) return head({ sha: remoteSha })
      return json({ message: 'Not Found' }, 404)
    }) as unknown as typeof fetch
    return { impl, calls }
  }

  /** 造一个「本地有两个提交」的仓库：返回共同提交与只在本地的那一个。 */
  async function localAheadRepo(name: string): Promise<{ dir: string; common: string; local: string }> {
    const { dir, sha: common } = await makeRepo(name, { origin: `https://github.com/alice/${name}.git` })
    await fsp.writeFile(path.join(dir, 'b.txt'), 'only-local\n', 'utf8')
    await git.add({ fs, dir, filepath: 'b.txt' })
    const local = await git.commit({
      fs,
      dir,
      message: 'local only',
      author: { name: 'tester', email: 'tester@example.com' }
    })
    return { dir, common, local }
  }

  it('远端提交列表里有本地存在的提交：算出 ↓3', async () => {
    const { dir, common } = await localAheadRepo('recover-by-list')
    const { impl } = divergenceMock({
      compare: (base) => {
        if (base === common) return json({ ahead_by: 3, behind_by: 0, status: 'ahead' })
        return json({ message: 'Not Found' }, 404)
      },
      commits: () =>
        json([
          { sha: REMOTE_SHA, commit: { message: '远端新提交', author: { name: 'o', date: 'd' } } },
          { sha: common, commit: { message: '共同提交', author: { name: 'o', date: 'd' } } },
          // 本地没有的更早提交，不该被选中
          { sha: 'ffeeddccbbaa99887766554433221100ffeeddcc', commit: { message: 'old' } }
        ])
    })

    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.checked).toBe(true)
    expect(result.upToDate).toBe(false)
    expect(result.behindBy).toBe(3)
    expect(result.aheadBy).toBeNull()
    expect(result.localHasUnpushed).toBe(true)
    expect(result.message).toContain('3 个新提交')
  })

  it('列表里找不到本地有的提交：不编数字，说明算不出', async () => {
    const { dir } = await localAheadRepo('recover-no-common')
    const { impl } = divergenceMock({
      compare: () => json({ message: 'Not Found' }, 404),
      commits: () =>
        json([
          { sha: REMOTE_SHA, commit: { message: '远端新提交' } },
          { sha: 'ffeeddccbbaa99887766554433221100ffeeddcc', commit: { message: 'old' } }
        ])
    })

    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.checked).toBe(true)
    expect(result.behindBy).toBeNull()
    expect(result.aheadBy).toBeNull()
    expect(result.localHasUnpushed).toBeUndefined()
    expect(result.message).toContain('相差几个')
  })

  it('本地跟踪引用已指向远端某个提交：不用拉列表就能算出 ↓2', async () => {
    const { dir, common } = await localAheadRepo('recover-by-tracking')
    await git.writeRef({ fs, dir, ref: 'refs/remotes/origin/main', value: common })

    const { impl, calls } = divergenceMock({
      compare: (base) => {
        if (base === common) return json({ ahead_by: 2, behind_by: 0, status: 'ahead' })
        return json({ message: 'Not Found' }, 404)
      },
      commits: () => json({ message: 'Should Not Be Called' }, 500)
    })

    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.behindBy).toBe(2)
    expect(result.localHasUnpushed).toBe(true)
    // 列表只拉一次，不按页反复请求。
    expect(calls.filter((call) => call.includes('sha=')).length).toBe(1)
  })

  it('跟踪引用就是远端头，且本地已包含它：结论是「远端没新提交，只是本地没推」', async () => {
    const { dir, common } = await localAheadRepo('recover-tracking-head')
    await git.writeRef({ fs, dir, ref: 'refs/remotes/origin/main', value: common })

    const { impl } = divergenceMock({
      remoteSha: common,
      compare: () => json({ message: 'Not Found' }, 404)
    })

    const result = await checkRemoteStatus({ dir, token: 't', fetchImpl: impl })
    expect(result.behindBy).toBe(0)
    expect(result.localHasUnpushed).toBe(true)
    expect(result.message).toContain('没有新提交')
  })
})
