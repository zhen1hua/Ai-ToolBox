/**
 * 推送前远端一致性检测（checkRemoteDivergence）。
 *
 * 备份推送是镜像强推，这个检测是防「两台机器共用备份仓互相覆盖」的唯一闸门。
 * 判定规则必须按「宁可误报也不漏报」设计，这里的用例把每条规则的边界钉死：
 * 尤其是方向映射（compare 的 ahead_by 到底是远端多还是本地多）和
 * 「本地提交服务端不认识时按冲突处理」这条保守规则。
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import git from 'isomorphic-git'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { checkRemoteDivergence } from '@main/project-backup/engine'

const fs = await import('node:fs')

let tmp: string

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'remote-divergence-test-'))
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

/**
 * 备份裸仓库（bare）：与引擎同款双目录模式——
 * dir 是临时工作区，gitdir 是裸仓库，add/commit 直接把对象与引用写进 gitdir。
 */
async function makeBareBackup(name: string, commits: string[]): Promise<{ gitdir: string; shas: string[] }> {
  const gitdir = path.join(tmp, name)
  await git.init({ fs, dir: gitdir, gitdir, defaultBranch: 'main', bare: true })
  const work = path.join(tmp, `${name}-work`)
  await fsp.mkdir(work, { recursive: true })
  await git.init({ fs, dir: work, defaultBranch: 'main' })
  const shas: string[] = []
  for (const [i, msg] of commits.entries()) {
    await fsp.writeFile(path.join(work, `f${i}.txt`), `${msg}\n`, 'utf8')
    await git.add({ fs, dir: work, gitdir, filepath: `f${i}.txt` })
    const sha = await git.commit({
      fs,
      dir: work,
      gitdir,
      message: msg,
      author: { name: 'tester', email: 'tester@example.com' }
    })
    shas.push(sha)
  }
  return { gitdir, shas }
}

/** 假 GitHub：分支头 + compare 两条路由。 */
function fakeFetch(routes: {
  head?: () => Response | null
  compare?: (base: string, head: string) => Response | null
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const pathname = decodeURIComponent(url.pathname)
    const m = pathname.match(/^\/repos\/[^/]+\/[^/]+\/commits\/([^?]+)/)
    if (m) return routes.head?.() ?? json({ message: 'Not Found' }, 404)
    if (pathname.includes('/compare/')) {
      const [base, head] = pathname.split('/compare/')[1].split('...')
      return routes.compare?.(base, head) ?? json({ message: 'Not Found' }, 404)
    }
    return json({ message: 'Not Found' }, 404)
  }) as unknown as typeof fetch
}

const URL_GH = 'https://github.com/zhen1hua/demo-backup.git'
const TOKEN = 'test-token'

describe('checkRemoteDivergence', () => {
  it('非 GitHub 远端不做检测（Gitee 等走原有推送路径）', async () => {
    const { gitdir } = await makeBareBackup('gitee', ['init'])
    const result = await checkRemoteDivergence({ fs, gitdir, url: 'https://gitee.com/a/b.git', token: TOKEN })
    expect(result.checked).toBe(false)
    expect(result.conflict).toBe(false)
    expect(result.reason).toBe('not-github')
  })

  it('本地还没有首次备份（无 HEAD）：放行', async () => {
    const gitdir = path.join(tmp, 'fresh.git')
    await git.init({ fs, dir: gitdir, gitdir, defaultBranch: 'main', bare: true })
    const result = await checkRemoteDivergence({
      fs,
      gitdir,
      url: URL_GH,
      token: TOKEN,
      fetchImpl: fakeFetch({ head: () => json({ message: 'Not Found' }, 404) })
    })
    expect(result.conflict).toBe(false)
    expect(result.reason).toBe('no-local-head')
  })

  it('远端是空仓（没有该分支）：放行', async () => {
    const { gitdir } = await makeBareBackup('empty-remote', ['init'])
    const result = await checkRemoteDivergence({
      fs,
      gitdir,
      url: URL_GH,
      token: TOKEN,
      fetchImpl: fakeFetch({ head: () => json({ message: 'Not Found' }, 404) })
    })
    expect(result.checked).toBe(true)
    expect(result.conflict).toBe(false)
    expect(result.reason).toBe('no-remote-head')
  })

  it('本地与远端同一提交：放行', async () => {
    const { gitdir, shas } = await makeBareBackup('same-head', ['init'])
    const sha = shas[shas.length - 1]
    const result = await checkRemoteDivergence({
      fs,
      gitdir,
      url: URL_GH,
      token: TOKEN,
      fetchImpl: fakeFetch({ head: () => json({ sha, commit: { message: 'init' } }) })
    })
    expect(result.conflict).toBe(false)
    expect(result.reason).toBe('same-head')
  })

  it('远端比本地多 2 个提交：冲突，并带远端最新提交说明', async () => {
    const { gitdir, shas } = await makeBareBackup('remote-ahead', ['local'])
    const localSha = shas[0]
    const remoteSha = 'a'.repeat(40)
    const impl = fakeFetch({
      head: () => json({ sha: remoteSha, commit: { message: '来自另一台机器的备份\n第二行', author: { date: '2026-12-04T10:00:00Z' } } }),
      compare: (base) =>
        base === localSha
          ? json({ ahead_by: 2, behind_by: 0, status: 'ahead' })
          : json({ message: 'Not Found' }, 404)
    })
    const result = await checkRemoteDivergence({ fs, gitdir, url: URL_GH, token: TOKEN, fetchImpl: impl })
    expect(result.conflict).toBe(true)
    expect(result.reason).toBe('remote-ahead')
    expect(result.remoteAhead).toBe(2)
    expect(result.localAhead).toBe(0)
    expect(result.remoteLatest?.message).toBe('来自另一台机器的备份')
  })

  it('本地提交服务端不认识，但远端 head 在本地历史里（上次推送失败后再次备份）：放行快进', async () => {
    // 最常见的误拦场景：上次推送失败，这次备份后本地 HEAD 是没推过的新提交，
    // compare API 比不了——但远端 head 就是上次推过的旧提交，本地包含它，强推只是快进。
    const { gitdir, shas } = await makeBareBackup('local-unpushed-ff', ['pushed', 'unpushed'])
    const remoteSha = shas[0] // 远端停在上一条已推过的提交
    const impl = fakeFetch({
      head: () => json({ sha: remoteSha, commit: { message: 'pushed' } }),
      compare: () => json({ message: 'Not Found' }, 404) // 本地 HEAD 未推过，compare 404
    })
    const result = await checkRemoteDivergence({ fs, gitdir, url: URL_GH, token: TOKEN, fetchImpl: impl })
    expect(result.conflict).toBe(false)
    expect(result.reason).toBe('fast-forward')
  })

  it('本地提交服务端不认识，且远端 head 本地也没有（另一台机器推过）：保守按冲突处理', async () => {
    const { gitdir, shas } = await makeBareBackup('local-unknown', ['unpushed'])
    const localSha = shas[0]
    const remoteSha = 'b'.repeat(40)
    const impl = fakeFetch({
      head: () => json({ sha: remoteSha, commit: { message: 'other machine' } }),
      compare: () => json({ message: 'Not Found' }, 404)
    })
    const result = await checkRemoteDivergence({ fs, gitdir, url: URL_GH, token: TOKEN, fetchImpl: impl })
    expect(result.conflict).toBe(true)
    expect(result.reason).toBe('cannot-verify')
    expect(result.remoteLatest?.message).toBe('other machine')
  })

  it('远端落后于本地（只有本地新提交）：放行，强推只补提交', async () => {
    const { gitdir, shas } = await makeBareBackup('fast-forward', ['old', 'new'])
    const localSha = shas[shas.length - 1]
    const remoteSha = shas[0]
    const impl = fakeFetch({
      head: () => json({ sha: remoteSha, commit: { message: 'old' } }),
      compare: (base) =>
        base === localSha ? json({ ahead_by: 0, behind_by: 1, status: 'behind' }) : json({ message: 'Not Found' }, 404)
    })
    const result = await checkRemoteDivergence({ fs, gitdir, url: URL_GH, token: TOKEN, fetchImpl: impl })
    expect(result.conflict).toBe(false)
    expect(result.reason).toBe('fast-forward')
    expect(result.localAhead).toBe(1)
  })

  it('检测自身网络失败：不拦推送（checked=false），交给推送路径报真实错误', async () => {
    const { gitdir } = await makeBareBackup('net-fail', ['init'])
    const impl = fakeFetch({
      head: () => {
        throw new Error('network down')
      },
      compare: () => json({ message: 'Not Found' }, 404)
    })
    const result = await checkRemoteDivergence({ fs, gitdir, url: URL_GH, token: TOKEN, fetchImpl: impl })
    expect(result.checked).toBe(false)
    expect(result.conflict).toBe(false)
    expect(result.reason).toBe('check-error')
  })
})
