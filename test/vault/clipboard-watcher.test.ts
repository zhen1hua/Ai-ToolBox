import { beforeEach, describe, expect, it, vi } from 'vitest'

/** 共享状态：由 vi.hoisted 提前创建，供 electron / vault-store 的 mock 使用 */
const h = vi.hoisted(() => ({
  text: '',
  enabled: false,
  known: new Set<string>(),
  match: null as null | { sourceId: string; sourceName: string; categoryId: string; scope: string },
  sent: [] as { channel: string; payload: any }[],
  readCount: 0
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
        send: (channel: string, payload: any) => { h.sent.push({ channel, payload }) }
      }
    }]
  }
}))

vi.mock('../../src/main/vault/vault-store', () => ({
  vaultStore: {
    getClipboardWatchEnabled: async () => h.enabled,
    isKnownSecretValue: async (value: string) => h.known.has(value),
    matchSecretPattern: async () => h.match
  }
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
  })

  it('开关关闭时不读剪贴板、不推送', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = false
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    expect(h.readCount).toBe(0)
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

  it('用户忽略后同一内容不再提示', async () => {
    const watcher = new ClipboardWatcher()
    h.enabled = true
    h.text = SK_KEY
    h.match = OPENAI_MATCH
    await tickOnce(watcher)
    watcher.dismiss(SK_KEY)
    h.text = ''
    await tickOnce(watcher)
    h.text = SK_KEY
    await tickOnce(watcher)
    expect(h.sent).toHaveLength(1)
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
})
