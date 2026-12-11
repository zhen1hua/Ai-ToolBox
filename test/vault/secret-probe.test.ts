import { describe, expect, it, vi } from 'vitest'
import { probeSecretValue, type ProbeFetch } from '@main/vault/secret-probe'

function makeResponse(status: number, body = ''): Response {
  return { status, text: async () => body } as unknown as Response
}

function stubFetch(status: number, body = '') {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchImpl: ProbeFetch = async (url, init) => {
    calls.push({ url, init })
    return makeResponse(status, body)
  }
  return { fetchImpl, calls }
}

const NO_KEY_LEAK = 'sk-test-abcdefghijklmnopqrstuvwxyz0123456789'

describe('probeSecretValue', () => {
  it('2xx 判定为可用', async () => {
    const { fetchImpl } = stubFetch(200, '{"data":[]}')
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl })
    expect(result.status).toBe('valid')
    expect(result.httpStatus).toBe(200)
    expect(result.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('401 判定为密钥无效，并带上平台原文', async () => {
    const { fetchImpl } = stubFetch(401, JSON.stringify({ error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } }))
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl })
    expect(result.status).toBe('invalid')
    expect(result.message).toContain('Incorrect API key')
  })

  it('Gemini 的 400 + API_KEY_INVALID 也算无效（不能只看状态码）', async () => {
    const { fetchImpl } = stubFetch(400, JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }))
    const result = await probeSecretValue({ sourceId: 'gemini', value: 'AIzaSyFakeKeyFakeKeyFakeKeyFakeKey' }, { fetchImpl })
    expect(result.status).toBe('invalid')
  })

  it('402 / 欠费文案判定为额度不足', async () => {
    const { fetchImpl } = stubFetch(402, JSON.stringify({ error: { message: 'Insufficient balance, please recharge' } }))
    const result = await probeSecretValue({ sourceId: 'deepseek', value: 'sk-1234567890' }, { fetchImpl })
    expect(result.status).toBe('quota')
  })

  it('429 默认按限流处理，带额度字样时改判额度不足', async () => {
    const rate = stubFetch(429, JSON.stringify({ error: { message: 'Rate limit reached' } }))
    const r1 = await probeSecretValue({ sourceId: 'groq', value: 'gsk_test' }, { fetchImpl: rate.fetchImpl })
    expect(r1.status).toBe('rate_limit')

    const quota = stubFetch(429, JSON.stringify({ error: { message: 'You exceeded your current quota' } }))
    const r2 = await probeSecretValue({ sourceId: 'groq', value: 'gsk_test' }, { fetchImpl: quota.fetchImpl })
    expect(r2.status).toBe('quota')
  })

  it('403 + 地区限制判定为权限受限', async () => {
    const { fetchImpl } = stubFetch(403, JSON.stringify({ error: { message: 'Country, region, or territory not supported' } }))
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl })
    expect(result.status).toBe('permission')
  })

  it('403 + 账号停用判定为封禁', async () => {
    const { fetchImpl } = stubFetch(403, JSON.stringify({ error: { message: 'This organization has been disabled.', code: 'account_deactivated' } }))
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl })
    expect(result.status).toBe('banned')
  })

  it('5xx 视为无法判定，而不是密钥失效', async () => {
    const { fetchImpl } = stubFetch(503, 'Service Unavailable')
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl })
    expect(result.status).toBe('error')
    expect(result.message).toContain('服务异常')
  })

  it('200 但 ok:false 的接口（Slack）判定为无效', async () => {
    const { fetchImpl } = stubFetch(200, JSON.stringify({ ok: false, error: 'invalid_auth' }))
    const result = await probeSecretValue({ sourceId: 'slack', value: 'xoxb-invalid' }, { fetchImpl })
    expect(result.status).toBe('invalid')
  })

  it('内置认证方式：Anthropic 使用 x-api-key 与版本头', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{"data":[]}')
    await probeSecretValue({ sourceId: 'anthropic', value: 'sk-ant-test' }, { fetchImpl })
    const headers = calls[0].init?.headers as Record<string, string>
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/models')
    expect(headers['x-api-key']).toBe('sk-ant-test')
    expect(headers['anthropic-version']).toBeTruthy()
    expect(headers.Authorization).toBeUndefined()
  })

  it('内置认证方式：Gemini 把密钥放进 query 并做 URL 编码', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{"models":[]}')
    await probeSecretValue({ sourceId: 'gemini', value: 'AIza+test/key' }, { fetchImpl })
    expect(calls[0].url).toContain('/v1beta/models?key=AIza%2Btest%2Fkey')
  })

  it('自定义来源用自己的校验地址，并按 Bearer 认证', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{}')
    const result = await probeSecretValue(
      { sourceId: 'my-gateway', probeUrl: 'https://gateway.example.com/v1/models?token={key}', value: 'abc123' },
      { fetchImpl }
    )
    expect(result.status).toBe('valid')
    expect(calls[0].url).toBe('https://gateway.example.com/v1/models?token=abc123')
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer abc123')
  })

  it('没有校验地址也没有内置规则的平台标记为不支持', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{}')
    const result = await probeSecretValue({ sourceId: 'midjourney', value: 'whatever' }, { fetchImpl })
    expect(result.status).toBe('unsupported')
    expect(calls).toHaveLength(0)
  })

  it('网络异常写成「无法连接」而不是判定失效', async () => {
    const fetchImpl: ProbeFetch = async () => {
      throw new Error('getaddrinfo ENOTFOUND api.openai.com')
    }
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl })
    expect(result.status).toBe('error')
    expect(result.message).toContain('无法连接')
  })

  it('超时会中止请求并给出可读提示', async () => {
    const fetchImpl: ProbeFetch = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    })
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl, timeoutMs: 10 })
    expect(result.status).toBe('error')
    expect(result.message).toContain('请求超时')
  })

  it('错误信息里绝不出现密钥明文', async () => {
    const { fetchImpl } = stubFetch(401, JSON.stringify({ error: { message: `Incorrect API key provided: ${NO_KEY_LEAK}` } }))
    const result = await probeSecretValue({ sourceId: 'openai', value: NO_KEY_LEAK }, { fetchImpl })
    expect(result.message).not.toContain(NO_KEY_LEAK)
    expect(result.message).toContain('••••')
  })

  it('支持余额查询的平台顺带解析余额（DeepSeek）', async () => {
    const { fetchImpl, calls } = stubFetch(
      200,
      JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '12.34', granted_balance: '0.00', topped_up_balance: '12.34' }]
      })
    )
    const result = await probeSecretValue({ sourceId: 'deepseek', value: 'sk-deepseek' }, { fetchImpl })
    expect(calls[0].url).toBe('https://api.deepseek.com/user/balance')
    expect(result.status).toBe('valid')
    expect(result.balance).toEqual({ amount: 12.34, currency: 'CNY' })
  })

  it('空密钥直接判为无效，不发请求', async () => {
    const spy = vi.fn()
    const result = await probeSecretValue({ sourceId: 'openai', value: '   ' }, { fetchImpl: spy as unknown as ProbeFetch })
    expect(result.status).toBe('invalid')
    expect(spy).not.toHaveBeenCalled()
  })

  it('来源可指定认证方式，覆盖内置规则', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{}')
    await probeSecretValue(
      { sourceId: 'anthropic', value: 'sk-ant-abc', probeAuth: 'bearer' },
      { fetchImpl }
    )
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer sk-ant-abc')
    expect(headers['x-api-key']).toBeUndefined()
    expect(headers['anthropic-version']).toBeUndefined()
  })

  it('支持自定义请求头认证', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{}')
    await probeSecretValue(
      {
        sourceId: 'custom-gw',
        probeUrl: 'https://gw.example.com/v1/models',
        probeAuth: 'header',
        probeHeader: 'X-Api-Key',
        value: 'secret-123'
      },
      { fetchImpl }
    )
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers['X-Api-Key']).toBe('secret-123')
    expect(headers.Authorization).toBeUndefined()
  })

  it('支持「不加认证头」模式，密钥只放在地址里', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{}')
    await probeSecretValue(
      {
        sourceId: 'custom-gw',
        probeUrl: 'https://gw.example.com/v1beta/models?key={key}',
        probeAuth: 'none',
        value: 'AIza-plain'
      },
      { fetchImpl }
    )
    expect(calls[0].url).toBe('https://gw.example.com/v1beta/models?key=AIza-plain')
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
  })

  it('支持 Basic 认证（密钥作为用户名）', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{}')
    await probeSecretValue(
      { sourceId: 'custom-gw', probeUrl: 'https://gw.example.com/v1/balance', probeAuth: 'basic', value: 'sk_live_x' },
      { fetchImpl }
    )
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('sk_live_x:').toString('base64')}`)
  })

  it('商汤等小厂商使用各自的模型列表接口', async () => {
    const { fetchImpl, calls } = stubFetch(200, '{}')
    // 个人版密钥属于 token 平台；大装置的 /v1/llm/models 对它只回 403
    await probeSecretValue({ sourceId: 'sensenova', value: 'sk-sensenova' }, { fetchImpl })
    expect(calls[0].url).toBe('https://token.sensenova.cn/v1/models')
  })

  it('公开接口不能当作校验地址（假密钥也返回 200，等于永远显示可用）', async () => {
    // 这几家旧地址都是公开模型列表/官网页面，已换成需要鉴权的只读接口
    const expectations: Record<string, string> = {
      modelscope: 'https://modelscope.cn/api/v1/users/me',
      nvidia: 'https://api.nvcf.nvidia.com/v2/nvcf/functions',
      novita: 'https://api.novita.ai/v3/user/balance',
      assemblyai: 'https://api.assemblyai.com/v2/transcript?limit=1'
    }
    for (const [sourceId, url] of Object.entries(expectations)) {
      const { fetchImpl, calls } = stubFetch(200, '{}')
      await probeSecretValue({ sourceId, value: 'sk-test-value-123456' }, { fetchImpl })
      expect(calls[0].url).toBe(url)
    }
    // 出门问问没有可用的只读校验接口，不配地址 → 明确报「不支持」而不是假可用
    const { fetchImpl, calls } = stubFetch(200, '{}')
    const result = await probeSecretValue({ sourceId: 'mobvoi', value: 'sk-test-value-123456' }, { fetchImpl })
    expect(result.status).toBe('unsupported')
    expect(calls).toHaveLength(0)
  })
})
