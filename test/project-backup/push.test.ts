import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import git from 'isomorphic-git'

import { backupProject, previewBackupChanges, pushBackupToRemote } from '../../src/main/project-backup/engine'

let tmp: string
let proj: string
let gitdir: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pgit-push-'))
  proj = path.join(tmp, 'proj')
  gitdir = path.join(tmp, 'backup.git')
  fs.mkdirSync(proj)
  fs.writeFileSync(path.join(proj, 'a.txt'), 'hello\n')
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** 注入的假 http client：按脚本依次响应。 */
function fakeHttp(responses: { throws?: Error; statusCode?: number; statusMessage?: string }[]) {
  let call = 0
  const calls: { url?: string; headers: Record<string, string>; agent?: unknown }[] = []
  const client = {
    request: async (req: { url?: string; headers?: Record<string, string>; agent?: unknown }) => {
      calls.push({ url: req.url, headers: { ...(req.headers ?? {}) }, agent: req.agent })
      const script = responses[Math.min(call, responses.length - 1)]
      call += 1
      if (script.throws) throw script.throws
      // 返回一个最小可用的 git 协议响应（对断言参数来说内容不重要）
      const body = (async function* () {
        yield new Uint8Array(0)
      })()
      return { statusCode: script.statusCode ?? 200, statusMessage: script.statusMessage ?? 'OK', headers: {}, body }
    }
  }
  return { client, calls }
}

describe('pushBackupToRemote', () => {
  it('远端异常时返回 ok:false 与错误信息，不抛异常', async () => {
    // push 前本地仓库需要有提交（先查本地 refs）。
    await backupProject({ fs, dir: proj, gitdir })
    const { client } = fakeHttp([{ throws: new Error('getaddrinfo ENOTFOUND') }])
    const result = await pushBackupToRemote({ fs, gitdir, url: 'https://example.com/r.git', http: client as never, retryBaseDelayMs: 1 })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('ENOTFOUND')
  })

  it('把认证参数带给 http client（token 作为密码）', async () => {
    await backupProject({ fs, dir: proj, gitdir })
    // isomorphic-git 的握手：第一次匿名请求 → 服务器 401 → 用 onAuth 凭据重试。
    const { client, calls } = fakeHttp([
      { statusCode: 401, statusMessage: 'Unauthorized' },
      { throws: new Error('stop') }
    ])
    await pushBackupToRemote({
      fs,
      gitdir,
      url: 'https://example.com/r.git',
      username: 'alice',
      token: 'tok-123',
      http: client as never
    })
    expect(calls).toHaveLength(2)
    expect(calls[0].url).toContain('https://example.com/r.git/info/refs')
    expect(calls[0].headers.Authorization).toBeUndefined()
    const basic = Buffer.from('alice:tok-123').toString('base64')
    expect(calls[1].headers.Authorization).toBe(`Basic ${basic}`)
  })

  it('网络超时自动重试：3 次尝试都失败后带重试提示', async () => {
    await backupProject({ fs, dir: proj, gitdir })
    const { client, calls } = fakeHttp([{ throws: new Error('Request timed out') }])
    const result = await pushBackupToRemote({
      fs,
      gitdir,
      url: 'https://example.com/r.git',
      http: client as never,
      retryBaseDelayMs: 1
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('Request timed out')
    expect(result.error).toContain('已自动重试')
    // 一次 push 尝试只发 1 个请求（全抛错），3 次尝试 = 3 个请求
    expect(calls.length).toBe(3)
  })

  it('非网络类错误不重试：认证类失败一次就返回', async () => {
    await backupProject({ fs, dir: proj, gitdir })
    const { client, calls } = fakeHttp([{ throws: new Error('401 Unauthorized: bad credentials') }])
    const result = await pushBackupToRemote({
      fs,
      gitdir,
      url: 'https://example.com/r.git',
      http: client as never,
      retryBaseDelayMs: 1
    })
    expect(result.ok).toBe(false)
    expect(result.error).not.toContain('已自动重试')
    expect(calls.length).toBe(1)
  })

  it('注入系统代理 agent：每次尝试的请求都带上 agent', async () => {
    await backupProject({ fs, dir: proj, gitdir })
    const { client, calls } = fakeHttp([{ throws: new Error('Request timed out') }])
    const agent = { dummy: 'proxy-agent' }
    await pushBackupToRemote({
      fs,
      gitdir,
      url: 'https://example.com/r.git',
      http: client as never,
      retryBaseDelayMs: 1,
      proxyAgent: agent
    })
    // 3 次尝试全走注入的 http client；前 2 次带 agent 走代理，最后 1 次直连兜底
    expect(calls.length).toBe(3)
    expect(calls[0].agent).toBe(agent)
    expect(calls[1].agent).toBe(agent)
    expect(calls[2].agent).toBeUndefined()
  })
})

describe('backupProject 集成远端推送', () => {
  it('配置了 remote 且推送失败：本地提交成功，outcome 里带 pushResult', async () => {
    const { client } = fakeHttp([{ throws: new Error('network down') }])
    const outcome = await backupProject({
      fs,
      dir: proj,
      gitdir,
      remote: { url: 'https://example.com/r.git', token: 't' },
      http: client as never,
      retryBaseDelayMs: 1
    })
    expect(outcome.status).toBe('committed')
    expect(outcome.pushResult).toEqual({ ok: false, error: expect.stringContaining('network down') })
    // 本地历史完好
    const logs = await git.log({ fs, gitdir })
    expect(logs.length).toBe(1)
  })

  it('未配置 remote 时 outcome 不带 pushResult', async () => {
    const outcome = await backupProject({ fs, dir: proj, gitdir })
    expect(outcome.status).toBe('committed')
    expect(outcome.pushResult).toBeUndefined()
  })
})

describe('previewBackupChanges', () => {
  it('首次预览把全部文件计为新增', async () => {
    fs.mkdirSync(path.join(proj, 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(proj, 'node_modules', 'x.js'), 'junk\n')
    const preview = await previewBackupChanges({ fs, dir: proj, gitdir })
    expect(preview.added).toEqual(['a.txt'])
    expect(preview.modified).toEqual([])
    expect(preview.deleted).toEqual([])
  })

  it('提交后预览反映增量变更', async () => {
    await backupProject({ fs, dir: proj, gitdir })
    fs.writeFileSync(path.join(proj, 'a.txt'), 'hello2\n')
    fs.writeFileSync(path.join(proj, 'b.txt'), 'new\n')
    fs.unlinkSync(path.join(proj, 'a.txt'))
    fs.writeFileSync(path.join(proj, 'c.txt'), 'c\n')

    const preview = await previewBackupChanges({ fs, dir: proj, gitdir })
    expect(preview.added.sort()).toEqual(['b.txt', 'c.txt'])
    expect(preview.deleted).toEqual(['a.txt'])
    expect(preview.modified).toEqual([])
  })

  it('无变更时返回空清单', async () => {
    await backupProject({ fs, dir: proj, gitdir })
    const preview = await previewBackupChanges({ fs, dir: proj, gitdir })
    expect(preview.added).toEqual([])
    expect(preview.modified).toEqual([])
    expect(preview.deleted).toEqual([])
    expect(preview.skippedFiles).toEqual([])
  })
})
