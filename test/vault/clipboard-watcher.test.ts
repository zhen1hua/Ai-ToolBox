import { beforeEach, describe, expect, it, vi } from 'vitest'

/** 共享状态：由 vi.hoisted 提前创建，供 electron / vault-store 的 mock 使用 */
const h = vi.hoisted(() => ({
  text: '',
  enabled: false,
  known: new Set<string>(),
  match: null as null | { sourceId: string; sourceName: string; categoryId: string; scope: string },
  sent: [] as { channel: string; payload: any }[],
  readCount: 0,
  matchArg: '',
  marked: [] as string[]
}))

vi.mock('electron', () => ({
  clipboard: {
    readText: () => {
      h.readCount += 1
      return h.text
    }
  },
  BrowserWindow: {
    getAllWindows: () => [{
      webContents: {
        isDestroyed: () => false,
        // 真实环境里窗口可能正在加载（后台闲置被销毁后重建）；替身按「已加载完」处理
        isLoading: () => false,
        send: (channel: string, payload: any) => { h.sent.push({ channel, payload }) }
      }
    }]
  }
}))

vi.mock('../../src/main/vault/vault-store', () => ({
  vaultStore: {
    getClipboardWatchEnabled: async () => h.enabled,
    isKnownSecretValue: async (value: string) => h.known.has(value),
    matchSecretPattern: async (value: string) => {
      h.matchArg = value
      return h.match
    }
  }
}))

vi.mock('../../src/main/lan-clipboard/sensitive-content', () => ({
  markSensitiveClipboardText: (text: string) => { h.marked.push(text) }
}))

const { ClipboardWatcher } = await import('../../src/main/vault/clipboard-watcher')

const SK_KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'
const OPENAI_MATCH = { sourceId: 'openai', sourceName: 'OpenAI', categoryId: 'llm', scope: 'source' }

/** tick 是私有的：测试里直接驱动一轮，避免依赖定时器时序 */
function tickOnce(watcher: InstanceType<typeof ClipboardWatcher>): Promise<void> {
  return (watcher as unknown as { tick: () => Promise<void> }).tick()
}

describe('剪贴板密钥检测', () => {
  beforeEach(() => {
    h.text = ''
    h.enabled = false
    h.known = new Set()
    h.match = null
    h.sent = []
    h.readCount = 0
    h.matchArg = ''
    h.marked = []
  })

  it('开关关闭时仍读剪贴板打标（安全不受弹窗开关影响），只是不推送', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = false
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    expect(h.readCount).toBe(1)
    expect(h.marked).toEqual([SK_KEY])
    expect(h.sent).toHaveLength(0)
  })

  it('命中正则的新密钥推送一次候选，带来源与分类', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0].channel).toBe('vault:clipboard-candidate')
    expect(h.sent[0].payload).toMatchObject({
      value: SK_KEY,
      sourceId: 'openai',
      sourceName: 'OpenAI',
      categoryId: 'llm',
      scope: 'source'
    })
  })

  it('与已存密钥相同的值不提示（A 去重）', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    h.known = new Set([SK_KEY])
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(0)
  })

  it('内容未变不重复推送', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(1)
  })

  it('尾部带换行或空白的密钥仍能识别（复制自网页/终端常见）', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = `  ${SK_KEY}\n`
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(1)
    // 比对与候选值都用规范化后的内容，不把换行存进密钥库
    expect(h.matchArg).toBe(SK_KEY)
    expect(h.sent[0].payload.value).toBe(SK_KEY)
  })

  it('重新复制同一把密钥会再次询问', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    // 用户关掉弹窗后剪贴板被别的内容覆盖，再复制一次同样的密钥
    h.text = ''
    await tickOnce(watcher)
    h.text = 'unrelated long text that is not a secret'
    h.match = null
    await tickOnce(watcher)
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(2)
  })

  it('过短或无匹配的内容不提示', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = 'short'
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    h.text = 'a'.repeat(64)
    h.match = null
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(0)
  })

  it('命中时先触发 onDetected（提前唤出窗口），再推候选事件', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    const order: string[] = []
    watcher.onDetected = () => order.push('detected')
    const originalLen = h.sent.length
    await tickOnce(watcher)
    order.push('sent:' + (h.sent.length - originalLen))
    expect(order).toEqual(['detected', 'sent:1'])
  })

  it('未命中时不触发 onDetected，避免无谓地把窗口拉出来', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = 'plain text without any secret'
    h.match = null
    let called = 0
    watcher.onDetected = () => { called += 1 }
    await tickOnce(watcher)
    expect(called).toBe(0)
  })

  it('关闭开关后不再推送', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    h.enabled = false
    h.text = 'sk-proj-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(1)
  })

  it('命中新密钥时立刻打局域网敏感标记（弹窗前），再推候选', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    expect(h.marked).toEqual([SK_KEY])
    expect(h.sent).toHaveLength(1)
  })

  it('复制已存密钥也打标记但不弹窗（显示→手动复制路径）', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    h.known = new Set([SK_KEY])
    await tickOnce(watcher)
    expect(h.marked).toEqual([SK_KEY])
    expect(h.sent).toHaveLength(0)
  })

  it('普通文本不打标记、不推送', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = 'plain text without any secret'
    h.match = null
    await tickOnce(watcher)
    expect(h.marked).toHaveLength(0)
    expect(h.sent).toHaveLength(0)
  })

  it('打标用剪贴板原文（含换行/零宽字符），与局域网指纹一致', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = false
    // 检测用规范化后的文本，识别得到；打标必须用原文，否则指纹对不上
    h.text = `  ${SK_KEY}\n\u200b`
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    expect(h.matchArg).toBe(SK_KEY)
    expect(h.marked).toEqual([h.text])
  })
})
