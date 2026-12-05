/**
 * service 层的预检入口：token 校验、账号名回填、未加入配置的项目也能预检。
 */

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ProjectBackupConfigStore } from '@main/project-backup/config'
import { ProjectBackupService } from '@main/project-backup/service'

let tmp: string
let proj: string

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

function fakeGithub() {
  const calls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const pathname = decodeURIComponent(url.pathname)
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${pathname}`)

    if (pathname === '/user') return json({ login: 'alice' })
    if (pathname === '/user/repos') return json([])
    if (method === 'GET' && /^\/repos\/alice\/[^/]+$/.test(pathname)) {
      return json({ message: 'Not Found' }, 404)
    }
    return json({ message: 'unexpected ' + pathname }, 500)
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

let seq = 0
function makeService(fetchImpl: typeof fetch) {
  seq += 1
  return new ProjectBackupService(
    new ProjectBackupConfigStore({ configPath: path.join(tmp, `cfg-${seq}.json`) }),
    fetchImpl,
    { internalRoot: path.join(tmp, `internal-${seq}`), pushRetryBaseDelayMs: 1 }
  )
}

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgit-precheck-svc-'))
  proj = path.join(tmp, 'demo-app')
  await fsp.mkdir(path.join(proj, 'src'), { recursive: true })
  await fsp.writeFile(path.join(proj, 'package.json'), JSON.stringify({ name: 'demo-app' }), 'utf8')
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true })
})

describe('service.precheck', () => {
  it('没填 Token 时直接说清楚，不发任何请求', async () => {
    const { fetchImpl, calls } = fakeGithub()
    const service = makeService(fetchImpl)
    await expect(service.precheck(proj)).rejects.toThrow(/GitHub Token/)
    expect(calls).toHaveLength(0)
  })

  it('有 Token 没记账号名时，预检会顺带把 login 写回配置', async () => {
    const { fetchImpl, calls } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setGithubToken('fake-token')
    // setGithubToken 已经拿过一次 login，这里清掉模拟「历史配置只有 token」的情况
    const store = new ProjectBackupConfigStore({
      configPath: path.join(tmp, `cfg-${seq}.json`)
    })
    await store.update((cfg) => {
      cfg.github = { token: 'fake-token' }
    })

    const result = await service.precheck(proj)
    expect(result.repoName).toBe('demo-app-backup')
    expect(result.compared).toBe(0)
    expect(calls.some((c) => c === 'GET /user')).toBe(true)

    const config = await service.getConfig()
    expect(config.github.login).toBe('alice')
  })

  it('还没加入备份的项目也能预检（按目录名推导仓名）', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setGithubToken('fake-token')

    const result = await service.precheck(proj)
    expect(result.repoName).toBe('demo-app-backup')
    expect(result.localPackageName).toBe('demo-app')
    expect((await service.getConfig()).projects).toHaveLength(0)
  })
})
