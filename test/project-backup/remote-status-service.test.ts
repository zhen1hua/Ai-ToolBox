/**
 * service 层编排：检查范围（只看已启用项目）、并发、60 秒缓存。
 *
 * 缓存存在的意义是「切一次页面不打一遍 API」，但不能把手动刷新也缓存住，
 * 所以 `force` 必须真的穿透缓存。
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import git from 'isomorphic-git'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ProjectBackupConfigStore } from '@main/project-backup/config'
import { ProjectBackupService } from '@main/project-backup/service'

const fs = await import('node:fs')

let tmp: string
let seq = 0

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

function fakeGithub(): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const pathname = decodeURIComponent(new URL(String(input)).pathname)
    calls.push(pathname)
    if (pathname === '/user') return json({ login: 'alice' })
    const commits = pathname.match(/^\/repos\/[^/]+\/[^/]+\/commits\/(.+)$/)
    if (commits) {
      return json({
        sha: 'remote-sha',
        html_url: 'u',
        commit: { message: '远端更新', author: { name: 'other', date: '2026-12-04T10:00:00Z' } }
      })
    }
    if (pathname.includes('/compare/')) return json({ ahead_by: 2, behind_by: 0, status: 'ahead' })
    return json({ message: 'Not Found' }, 404)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

/** 建一个带 origin 的真实仓库。 */
async function makeRepo(name: string): Promise<string> {
  const dir = path.join(tmp, name)
  await fsp.mkdir(dir, { recursive: true })
  await git.init({ fs, dir, defaultBranch: 'main' })
  await fsp.writeFile(path.join(dir, 'a.txt'), 'x\n', 'utf8')
  await git.add({ fs, dir, filepath: 'a.txt' })
  await git.commit({ fs, dir, message: 'init', author: { name: 't', email: 't@t' } })
  await git.addRemote({ fs, dir, remote: 'origin', url: `https://github.com/alice/${name}.git` })
  return dir
}

async function makeService(fetchImpl: typeof fetch): Promise<ProjectBackupService> {
  seq += 1
  const store = new ProjectBackupConfigStore({ configPath: path.join(tmp, `cfg-${seq}.json`) })
  return new ProjectBackupService(store, fetchImpl, { internalRoot: path.join(tmp, `internal-${seq}`), pushRetryBaseDelayMs: 1 })
}

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'remote-status-svc-'))
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
})

describe('service.checkRemoteUpdates', () => {
  it('只检查已启用的项目，禁用的不发请求', async () => {
    const active = await makeRepo('active-proj')
    const paused = await makeRepo('paused-proj')
    const { fetchImpl, calls } = fakeGithub()
    const scoped = await makeService(fetchImpl)
    await scoped.setGithubToken('ghp_test')
    await scoped.addProject(active)
    await scoped.addProject(paused)
    await scoped.setTargets(active, { local: false, github: true })
    await scoped.setTargets(paused, { local: false, github: true })
    await scoped.setProjectEnabled(paused, false)

    const list = await scoped.checkRemoteUpdates(undefined, { force: true })
    expect(list).toHaveLength(1)
    expect(list[0].path).toBe(active)
    expect(list[0].behindBy).toBe(2)
    expect(calls.some((c) => c.includes('paused-proj'))).toBe(false)
  })

  it('60 秒内复用结果，force 才真正重查', async () => {
    const proj = await makeRepo('cache-proj')
    const { fetchImpl, calls } = fakeGithub()
    const service = await makeService(fetchImpl)
    await service.setGithubToken('ghp_test')
    await service.addProject(proj)
    await service.setTargets(proj, { local: false, github: true })

    await service.checkRemoteUpdates(undefined, { force: true })
    const first = calls.length
    expect(first).toBeGreaterThan(0)

    await service.checkRemoteUpdates()
    expect(calls.length).toBe(first)

    await service.checkRemoteUpdates(undefined, { force: true })
    expect(calls.length).toBeGreaterThan(first)
  })

  it('传了路径就只查这些，即使它们没启用备份', async () => {
    const a = await makeRepo('direct-a')
    const b = await makeRepo('direct-b')
    const { fetchImpl, calls } = fakeGithub()
    const service = await makeService(fetchImpl)
    const list = await service.checkRemoteUpdates([a], { force: true })
    expect(list).toHaveLength(1)
    expect(calls.some((c) => c.includes('direct-a'))).toBe(true)
    expect(calls.some((c) => c.includes('direct-b'))).toBe(false)
    void b
  })

  it('没有项目时直接返回空数组，不发请求', async () => {
    const { fetchImpl, calls } = fakeGithub()
    const service = await makeService(fetchImpl)
    expect(await service.checkRemoteUpdates(undefined, { force: true })).toEqual([])
    expect(calls).toHaveLength(0)
  })
})
