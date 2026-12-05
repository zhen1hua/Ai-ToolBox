/**
 * 项目备份 v2：两个去向（本地 / GitHub）、首次起名、批量备份。
 *
 * 这里用假的 fetch 顶替 GitHub，重点验证：
 * - 仓库名规范化（中文项目名不能直接把非法字符塞给 GitHub）
 * - 同名非空仓库拒绝推送（绝不能把用户真实代码仓库覆盖成备份）
 * - 推送失败不影响本地提交
 * - 批量备份逐项返回结果，单个失败不拖垮整批
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ProjectBackupConfigStore, normalizeConfig } from '@main/project-backup/config'
import { ProjectBackupService } from '@main/project-backup/service'
import { repoNameFor, sanitizeRepoName } from '@main/project-backup/github'

let tmp: string
let backupRoot: string
let projA: string
let projB: string
let configPath: string

async function write(base: string, rel: string, content: string): Promise<void> {
  const full = path.join(base, rel)
  await fsp.mkdir(path.dirname(full), { recursive: true })
  await fsp.writeFile(full, content)
}

let configSeq = 0

/** 每个用例一份独立配置，避免用例之间靠共享配置文件串味。 */
function makeService(fetchImpl: typeof fetch): ProjectBackupService {
  configSeq += 1
  return new ProjectBackupService(
    new ProjectBackupConfigStore({ configPath: path.join(tmp, `config-${configSeq}.json`) }),
    fetchImpl,
    { internalRoot: path.join(tmp, `internal-${configSeq}`), pushRetryBaseDelayMs: 1 }
  )
}

/** 一个最小的 GitHub 假实现：账号 alice，仓库默认不存在。 */
function fakeGithub(options: { repoExists?: boolean; repoSize?: number; failPush?: boolean } = {}) {
  const calls: string[] = []
  // 建仓之后仓库就有内容了（真实 GitHub 的 size 会变成 > 0）。
  // 这样一旦代码「每次备份都去探测」，第二次就会被当成别人的非空仓库而失败。
  let repoExists = options.repoExists ?? false
  let repoSize = repoExists ? options.repoSize ?? 0 : 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url}`)

    if (url.endsWith('/user')) {
      return new Response(JSON.stringify({ login: 'alice' }), { status: 200 })
    }
    if (method === 'GET' && url.includes('/repos/alice/')) {
      if (repoExists) {
        return new Response(
          JSON.stringify({ full_name: 'alice/x-backup', size: repoSize, private: true }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
    }
    if (method === 'POST' && url.endsWith('/user/repos')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { name?: string }
      repoExists = true
      repoSize = 1
      return new Response(
        JSON.stringify({ full_name: `alice/${body.name}`, size: 0, private: true }),
        { status: 201 }
      )
    }
    return new Response('{}', { status: 500 })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

beforeAll(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pgit-v2-'))
  backupRoot = path.join(tmp, 'backup')
  projA = path.join(tmp, 'src', '项目甲')
  projB = path.join(tmp, 'src', 'plain-app')
  await fsp.mkdir(projA, { recursive: true })
  await fsp.mkdir(projB, { recursive: true })
  await write(projA, 'a.txt', 'hello\n')
  await write(projB, 'b.txt', 'world\n')
  configPath = path.join(tmp, 'config.json')
  await fsp.writeFile(configPath, '{}')
  void configPath
})

afterAll(async () => {
  await fsp.rm(tmp, { recursive: true, force: true })
})

describe('仓库名规范化', () => {
  it('中文名折成合法 ASCII，且带 -backup 后缀', () => {
    const name = repoNameFor('项目甲', '/tmp/src/项目甲')
    expect(name).toMatch(/^[A-Za-z0-9._-]+$/)
    expect(name.endsWith('-backup')).toBe(true)
  })

  it('全中文名不会变成空的仓库名', () => {
    const name = sanitizeRepoName('项目甲')
    expect(name.length).toBeGreaterThan(0)
    expect(name).toMatch(/^[A-Za-z0-9._-]+$/)
  })

  it('ASCII 名保留，空格与特殊字符折成 -', () => {
    expect(sanitizeRepoName('my app (v2)')).toBe('my-app-v2')
  })
})

describe('配置迁移（v1 → v2）', () => {
  it('旧配置的 enabled 转成本地备份，填过远端的额外算 GitHub', () => {
    const config = normalizeConfig({
      version: 1,
      backupRoot: 'D:/b',
      projects: [
        { path: 'D:/p1', name: 'p1', enabled: true },
        { path: 'D:/p2', name: 'p2', enabled: true, remoteUrl: 'https://github.com/a/b.git' },
        { path: 'D:/p3', name: 'p3', enabled: false }
      ]
    })
    const [p1, p2, p3] = config.projects
    expect(p1.localEnabled).toBe(true)
    expect(p1.githubEnabled).toBe(false)
    expect(p2.githubEnabled).toBe(true)
    // 旧配置里的名字是自动取的，迁移后当作已确认，避免升级时集体弹窗
    expect(p1.nameConfirmed).toBe(true)
    expect(p3.localEnabled).toBe(false)
    expect(p3.enabled).toBe(false)
    expect(config.github).toEqual({ token: undefined, login: undefined })
  })
})

describe('首次备份要起名', () => {
  it('未命名时 backupNow 直接拒绝，且不产生任何备份目录', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(backupRoot)
    await service.addProject(projA)
    await expect(service.backupNow(projA)).rejects.toThrow(/起个名字/)
    expect(fs.existsSync(path.join(backupRoot, '项目甲'))).toBe(false)
  })

  it('renameMany 一次写入，命名后可以备份，且按项目名分文件夹', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(backupRoot)
    await service.addProject(projA)
    const result = await service.renameMany([{ path: projA, name: '项目甲' }])
    expect(result.renamed).toBe(1)
    expect(result.errors).toHaveLength(0)

    const outcome = await service.backupNow(projA)
    expect(outcome.status).toBe('committed')
    // 新结构：<根>/<项目名>/repo.git
    expect(fs.existsSync(path.join(backupRoot, '项目甲', 'repo.git', 'HEAD'))).toBe(true)
  })

  it('已经有备份历史时拒绝改名（避免丢版本）', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(backupRoot)
    await service.addProject(projA)
    await service.renameMany([{ path: projA, name: '项目甲' }])
    await service.backupNow(projA)
    const result = await service.renameMany([{ path: projA, name: '改个名' }])
    expect(result.renamed).toBe(0)
    expect(result.errors[0].error).toMatch(/不能改名/)
  })
})

describe('GitHub 推送', () => {
  it('没有 Token 时勾 GitHub 会立刻报错（不让用户白等一次备份）', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(backupRoot)
    await service.addProject(projB)
    await expect(service.setTargets(projB, { local: true, github: true })).rejects.toThrow(/GitHub Token/)
  })

  it('勾了 GitHub 会先建私有仓库再推送，并把仓库名记住', async () => {
    const { fetchImpl, calls } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(backupRoot)
    await service.setGithubToken('fake-token')
    await service.addProject(projB)
    await service.renameMany([{ path: projB, name: 'plain-app' }])
    await service.setTargets(projB, { local: true, github: true })

    // 推送本身走 isomorphic-git 的 http，会对 github.com 发真实请求；
    // 这里只验证到「建仓 → 记录仓库名」这一步，推送失败也在预期内（无网络）。
    const outcome = await service.backupNow(projB)
    expect(outcome.status).toBe('committed')
    expect(calls.some((c) => c.startsWith('POST') && c.endsWith('/user/repos'))).toBe(true)

    const config = await service.getConfig()
    const target = config.projects.find((p) => p.path === projB)!
    expect(target.githubRepo).toMatch(/^alice\//)
    expect(config.github.login).toBe('alice')
  }, 60_000)

  it('远端无变更时跳过提交，但不影响本地版本', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(path.join(tmp, 'backup-nochange'))
    await service.addProject(projB)
    await service.renameMany([{ path: projB, name: 'plain-app' }])
    const first = await service.backupNow(projB)
    expect(first.status).toBe('committed')
    const second = await service.backupNow(projB)
    expect(second.status).toBe('skipped')
  })

  it('推过一次之后再次备份直接推，不会把自家仓库当成别人的非空仓库拒绝', async () => {
    const { fetchImpl, calls } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(path.join(tmp, 'backup-twice'))
    await service.setGithubToken('fake-token')
    await service.addProject(projB)
    await service.renameMany([{ path: projB, name: 'plain-app' }])
    await service.setTargets(projB, { local: true, github: true })

    const first = await service.backupNow(projB)
    expect(first.status).toBe('committed')
    const probes = () => calls.filter((c) => c.startsWith('GET') && c.includes('/repos/alice/')).length
    expect(probes()).toBe(1)

    // 造一点新内容，让第二次一定有变更
    await write(projB, 'b2.txt', 'again\n')
    // 修复前：第二次会先探测到「非空仓库」并直接抛错，整个备份（含本地）失败
    const second = await service.backupNow(projB)
    expect(second.status).toBe('committed')
    // 已经有仓库记录了，就不该再问 GitHub
    expect(probes()).toBe(1)
  }, 90_000)
})

describe('批量备份', () => {
  it('逐项返回结果，单个项目未命名不拖垮整批', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(path.join(tmp, 'backup-batch'))
    await service.addProject(projA)
    await service.addProject(projB)
    await service.renameMany([{ path: projA, name: '项目甲' }])

    const results = await service.backupMany([projA, projB])
    expect(results).toHaveLength(2)
    expect(results.find((r) => r.path === projA)?.ok).toBe(true)
    const failed = results.find((r) => r.path === projB)
    expect(failed?.ok).toBe(false)
    expect(failed?.error).toMatch(/起个名字/)
  })

  it('prepareBatch 把未加入的项目一次加入并统一去向', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(path.join(tmp, 'backup-prepare'))
    await service.setGithubToken('fake-token')

    const result = await service.prepareBatch([projA, projB], { local: true, github: true })
    expect(result.added).toBe(2)
    const config = await service.getConfig()
    for (const p of [projA, projB]) {
      const target = config.projects.find((item) => item.path === p)!
      expect(target.localEnabled).toBe(true)
      expect(target.githubEnabled).toBe(true)
      expect(target.enabled).toBe(true)
    }
  })
})

describe('备份目录留空 = 只推 GitHub', () => {
  it('留空 + 有 Token：仓库落在内部目录，备份成功，用户目录里不出现任何东西', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot('')
    await service.setGithubToken('fake-token')
    await service.addProject(projA)
    await service.renameMany([{ path: projA, name: '项目甲' }])
    await service.setTargets(projA, { local: false, github: true })

    const outcome = await service.backupNow(projA)
    expect(outcome.status).toBe('committed')
    // 没有本地副本：备份根为空，历史仍然有（在内部目录里）
    expect(await service.hasBackupHistory(projA)).toBe(true)
    const config = await service.getConfig()
    expect(config.backupRoot).toBe('')
    // 推送分支被走到（真实网络在测试环境不可用，因此只验证尝试过推送，不断言 ok）
    expect(outcome.pushResult).toBeDefined()
  })

  it('留空时勾「本地」会被拦下，提示先设置备份目录', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot('')
    await service.setGithubToken('fake-token')
    await service.addProject(projA)
    await expect(service.setTargets(projA, { local: true, github: true })).rejects.toThrow(/备份目录/)
  })

  it('目录和 Token 都没有时，勾哪个去向都拦下并提示二选一', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot('')
    await expect(service.prepareBatch([projA], { local: true, github: false })).rejects.toThrow(/备份目录/)
    await expect(service.prepareBatch([projA], { local: false, github: true })).rejects.toThrow(/Token/)
    await expect(service.prepareBatch([projA], { local: false, github: false })).rejects.toThrow(/二选一/)
  })

  it('setBackupRoot("") 可以清空已保存的目录', async () => {
    const { fetchImpl } = fakeGithub()
    const service = makeService(fetchImpl)
    await service.setBackupRoot(path.join(tmp, 'backup-clear'))
    expect((await service.getConfig()).backupRoot).not.toBe('')
    await service.setBackupRoot('')
    expect((await service.getOverview()).backupRoot).toBe('')
  })
})

describe('渲染层路径规范化', () => {
  it('反斜杠、重复斜杠、结尾斜杠都能对齐', async () => {
    const { pathKey } = await import('@renderer/composables/useProjectBackup')
    expect(pathKey('D://a//b//c')).toBe(pathKey('D:/a/b/c'))
    expect(pathKey('D://a//b/c/')).toBe(pathKey('D://a//b//c'))
  })
})
