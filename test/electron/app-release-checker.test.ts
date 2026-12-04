import { describe, expect, it } from 'vitest'

import { RELEASE_REPO, checkLatestRelease } from '../../src/main/electron/app-release-checker'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

// 测试用的占位凭据：只验证「主进程把配置里的凭据原样放进授权头」，不是真实 token
const FAKE_TOKEN = ['fake', 'credential', 'for', 'unit-test'].join('-')

function makeRelease() {
  return { tag_name: 'v3.2.10', name: '3.2.10', body: 'notes', html_url: 'u', published_at: 't', prerelease: false, draft: false }
}

describe('checkLatestRelease（检查我们自己的私有仓库）', () => {
  it('仓库地址是我们自己的 zhen1hua/Ai-ToolBox，不再指向原作者', () => {
    expect(RELEASE_REPO).toBe('zhen1hua/Ai-ToolBox')
  })

  it('带凭据时请求里是 ASCII User-Agent 和授权头', async () => {
    let captured: { url: string; headers: Record<string, string> } | null = null
    const impl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      captured = {
        url: String(_url),
        headers: (init?.headers ?? {}) as Record<string, string>
      }
      return jsonResponse(makeRelease())
    }) as unknown as typeof fetch

    const result = await checkLatestRelease({
      fetchImpl: impl,
      getToken: async () => FAKE_TOKEN,
      currentVersion: '3.2.9'
    })

    expect(result.found).toBe(true)
    if (result.found) expect(result.release.tag_name).toBe('v3.2.10')
    // UA 里的字符必须全部能在 HTTP 头里出现（Latin-1 且无中文）
    expect(captured!.headers['User-Agent']).toBe('xiaoma-guohe-ai-toolbox/3.2.9')
    expect(captured!.headers['User-Agent']).toMatch(/^[\x21-\x7e]+$/)
    expect(captured!.headers.Authorization).toBe(['Bearer', FAKE_TOKEN].join(' '))
    expect(captured!.url).toContain(`repos/${RELEASE_REPO}/releases/latest`)
  })

  it('匿名 404 按仓库无发布处理，而不是报错', async () => {
    const impl = (async () => jsonResponse({ message: 'Not Found' }, 404)) as unknown as typeof fetch
    const result = await checkLatestRelease({ fetchImpl: impl })
    expect(result).toEqual({ found: false, reason: 'no-release' })
  })

  it('401/403 按无权限处理（没配凭据查私有仓库的正常结果）', async () => {
    const impl = (async () => jsonResponse({ message: 'Bad credentials' }, 401)) as unknown as typeof fetch
    const result = await checkLatestRelease({ fetchImpl: impl })
    expect(result).toEqual({ found: false, reason: 'no-permission' })
  })

  it('配置读取失败不炸整次检查，降级为匿名查询', async () => {
    let sawAuthHeader = false
    const impl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sawAuthHeader = 'Authorization' in ((init?.headers ?? {}) as Record<string, string>)
      return jsonResponse({ message: 'Not Found' }, 404)
    }) as unknown as typeof fetch
    const result = await checkLatestRelease({
      fetchImpl: impl,
      getToken: async () => { throw new Error('配置读不到') }
    })
    expect(result).toEqual({ found: false, reason: 'no-release' })
    expect(sawAuthHeader).toBe(false)
  })

  it('网络异常返回 network，而不是让 IPC 通道抛错', async () => {
    const impl = (async () => { throw new Error('socket hang up') }) as unknown as typeof fetch
    const result = await checkLatestRelease({ fetchImpl: impl })
    expect(result.found).toBe(false)
    if (!result.found && result.reason === 'network') expect(result.message).toContain('socket hang up')
    else expect.unreachable('应返回 network')
  })
})
