// @vitest-environment node

/**
 * 密钥存储主进程服务：加密落盘、改名、分类与来源管理、safeStorage 降级策略。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const electronMock = vi.hoisted(() => {
  const state = { available: true }
  return {
    state,
    app: { getPath: () => '' },
    safeStorage: {
      isEncryptionAvailable: () => state.available,
      encryptString: (plain: string) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
      decryptString: (encrypted: Buffer) => {
        const text = encrypted.toString('utf8')
        if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
        return Buffer.from(text.slice(4), 'hex').toString('utf8')
      },
      getSelectedStorageBackend: () => 'dpapi'
    }
  }
})

vi.mock('electron', () => electronMock)

import { VaultStore } from '../../src/main/vault/vault-store'
import { PRESET_SOURCES, sanitizeSecretName } from '../../src/shared/types/vault'

const SECRET = 'sk-test-only-once-123456'

describe('密钥存储服务', () => {
  let dir: string
  let store: VaultStore

  beforeEach(() => {
    electronMock.state.available = true
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoma-vault-test-'))
    store = new VaultStore(dir, electronMock.safeStorage)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('首次启动带出预置分类与来源，密钥列表为空', async () => {
    const snapshot = await store.getSnapshot()
    expect(snapshot.secrets).toHaveLength(0)
    expect(snapshot.categories.map(c => c.id)).toContain('llm')
    expect(snapshot.categories.map(c => c.name)).toContain('生图模型')
    expect(snapshot.sources.map(s => s.name)).toContain('OpenAI')
    expect(snapshot.sources.map(s => s.url)).toContain('https://platform.openai.com/api-keys')
  })

  it('老库里的旧版预置正则自动升级，用户自己配的保留', async () => {
    await store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET })
    const file = path.join(dir, 'vault.json')
    interface Row {
      id: string
      pattern?: string
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { sources: Row[] }
    raw.sources.find(item => item.id === 'openai')!.pattern = '^sk-(proj-)?[A-Za-z0-9_-]{16,}$'
    raw.sources.find(item => item.id === 'stability')!.pattern = '^sk-[A-Za-z0-9]{40,}$'
    raw.sources.find(item => item.id === 'groq')!.pattern = '^custom_groq_.+$'
    fs.writeFileSync(file, JSON.stringify(raw))

    const reopened = new VaultStore(dir, electronMock.safeStorage)
    const snapshot = await reopened.getSnapshot()
    const patternOf = (id: string) => snapshot.sources.find(item => item.id === id)?.pattern
    const presetPattern = (id: string) => PRESET_SOURCES.find(item => item.id === id)?.pattern
    // 还是旧默认值 → 说明没被用户改过，换成新版
    expect(patternOf('openai')).toBe(presetPattern('openai'))
    expect(patternOf('stability')).toBe(presetPattern('stability'))
    // 用户自己配过 → 原样保留
    expect(patternOf('groq')).toBe('^custom_groq_.+$')
  })

  it('密钥值加密落盘，渲染层拿到的元数据不含值', async () => {
    const record = await store.addSecret({
      name: 'OPENAI_API_KEY',
      categoryId: 'llm',
      sourceId: 'openai',
      value: SECRET,
      note: '主账号'
    })
    expect(record).not.toHaveProperty('encrypted')
    expect(record.note).toBe('主账号')

    const raw = fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')
    expect(raw).not.toContain(SECRET)
    const file = JSON.parse(raw) as { secrets: { encrypted: string }[] }
    // veil 格式：nonce(12B) + ciphertext + authTag(16B) 的十六进制
    expect(file.secrets[0].encrypted.length).toBeGreaterThan((12 + SECRET.length + 16) * 2 - 2)
    expect(await store.revealSecret(record.id)).toBe(SECRET)
  })

  it('名称可随时修改，修改后仍能读到原值，且不允许同分类重名', async () => {
    const record = await store.addSecret({ name: 'OLD_KEY', categoryId: 'llm', sourceId: 'openai', value: SECRET })
    const renamed = await store.updateSecret(record.id, { name: 'NEW_KEY' })
    expect(renamed.name).toBe('NEW_KEY')
    expect(await store.revealSecret(record.id)).toBe(SECRET)

    const snapshot = await store.getSnapshot()
    expect(snapshot.secrets.map(s => s.name)).not.toContain('OLD_KEY')
    await expect(store.addSecret({ name: 'NEW_KEY', categoryId: 'llm', sourceId: 'openai', value: 'x' }))
      .rejects.toThrow('同名密钥')
  })

  it('中文名称允许，非法名称（含换行、空格、空串）被拒绝', async () => {
    const ok = await store.addSecret({ name: '生产环境密钥', categoryId: 'llm', sourceId: 'openai', value: SECRET })
    expect(ok.name).toBe('生产环境密钥')
    for (const name of ['bad name', 'BAD\nKEY', '', 'emoji🔑']) {
      await expect(store.addSecret({ name, categoryId: 'llm', sourceId: 'openai', value: SECRET }))
        .rejects.toThrow('密钥名称')
    }
  })

  it('预置来源名带空格时，预填名称经整理后可通过校验', async () => {
    // 剪贴板候选弹窗按「来源名 + 密钥」预填，Google Gemini 这类来源名自带空格
    expect(sanitizeSecretName('OpenAI 密钥')).toBe('OpenAI-密钥')
    expect(sanitizeSecretName('Google Gemini 密钥')).toBe('Google-Gemini-密钥')
    expect(sanitizeSecretName('  前后空白  ')).toBe('前后空白')
    expect(sanitizeSecretName('a  b')).toBe('a-b')
    expect(sanitizeSecretName('🔑')).toBe('')
    // 整理结果必须能直接入库
    const record = await store.addSecret({
      name: sanitizeSecretName('Google Gemini 密钥'),
      categoryId: 'llm',
      sourceId: 'openai',
      value: SECRET
    })
    expect(record.name).toBe('Google-Gemini-密钥')
  })

  it('预置分类与来源不可删除；有密钥引用时自定义项也不可删除', async () => {    await expect(store.deleteCategory('llm')).rejects.toThrow('预置分类')
    await expect(store.deleteSource('openai')).rejects.toThrow('预置来源')

    const category = await store.addCategory('音频处理')
    const source = await store.addSource({ name: '我的自建平台' })
    await store.addSecret({ name: 'TTS_KEY', categoryId: category.id, sourceId: source.id, value: SECRET })
    await expect(store.deleteCategory(category.id)).rejects.toThrow('还有密钥')
    await expect(store.deleteSource(source.id)).rejects.toThrow('还有密钥')

    await store.updateCategory(category.id, { hidden: true })
    expect((await store.getSnapshot()).categories.map(c => c.id)).not.toContain(category.id)
    expect((await store.getCatalog()).categories.map(c => c.id)).toContain(category.id)
  })

  it('系统加密不可用时拒绝写入，且不产生明文主密钥文件', async () => {
    electronMock.state.available = false
    const isolated = path.join(dir, 'isolated')
    const failStore = new VaultStore(isolated, electronMock.safeStorage)
    await expect(failStore.addSecret({ name: 'ANY_KEY', categoryId: 'llm', sourceId: 'openai', value: SECRET }))
      .rejects.toThrow('无法安全保存密钥')
    expect(fs.existsSync(path.join(isolated, 'master-key.enc'))).toBe(false)
  })

  it('来源 URL 和备注随来源保存，可编辑', async () => {
    const source = await store.addSource({ name: '自建服务', url: 'https://example.com/keys', note: '工作用' })
    const updated = await store.updateSource(source.id, { url: 'https://example.com/v2', note: '' })
    expect(updated.url).toBe('https://example.com/v2')
    expect(updated.note).toBeUndefined()
  })

  it('内置来源 URL 可覆盖编辑，且不污染预置常量', async () => {
    const updated = await store.updateSource('openai', { url: 'https://custom.example.com/keys' })
    expect(updated.url).toBe('https://custom.example.com/keys')
    expect((await store.getCatalog()).sources.find(s => s.id === 'openai')?.url).toBe('https://custom.example.com/keys')
    expect(PRESET_SOURCES.find(s => s.id === 'openai')?.url).toBe('https://platform.openai.com/api-keys')
  })

  it('剪贴板开关默认关闭，可持久化', async () => {
    expect(await store.getClipboardWatchEnabled()).toBe(false)
    expect(await store.setClipboardWatchEnabled(true)).toBe(true)
    expect(await store.getClipboardWatchEnabled()).toBe(true)
    // 新实例（模拟重启）仍为开启
    const reloaded = new VaultStore(dir, electronMock.safeStorage)
    expect(await reloaded.getClipboardWatchEnabled()).toBe(true)
  })

  it('弹窗置顶默认关闭，可持久化', async () => {
    expect(await store.getClipboardModalAlwaysOnTop()).toBe(false)
    expect(await store.setClipboardModalAlwaysOnTop(true)).toBe(true)
    expect(await store.getClipboardModalAlwaysOnTop()).toBe(true)
    const reloaded = new VaultStore(dir, electronMock.safeStorage)
    expect(await reloaded.getClipboardModalAlwaysOnTop()).toBe(true)
    // 置顶是独立的偏好，不应连带改检测开关
    expect(await reloaded.getClipboardWatchEnabled()).toBe(false)
  })

  it('置顶保持时长默认 1 秒，可改并限制在允许区间', async () => {
    expect(await store.getClipboardModalOnTopMs()).toBe(1000)
    expect(await store.setClipboardModalOnTopMs(2500)).toBe(2500)
    const reloaded = new VaultStore(dir, electronMock.safeStorage)
    expect(await reloaded.getClipboardModalOnTopMs()).toBe(2500)
    // 越界与非法值被收敛到区间内，绝不出现「永久置顶」
    expect(await store.setClipboardModalOnTopMs(0)).toBe(200)
    expect(await store.setClipboardModalOnTopMs(999999)).toBe(10000)
    expect(await store.setClipboardModalOnTopMs('abc' as unknown as number)).toBe(1000)
  })

  it('A 精确值去重：已知密钥返回 true，未知返回 false', async () => {
    await store.addSecret({ name: 'KEY1', categoryId: 'llm', sourceId: 'openai', value: SECRET })
    expect(await store.isKnownSecretValue(SECRET)).toBe(true)
    expect(await store.isKnownSecretValue('sk-another-unknown-1234567890')).toBe(false)
  })

  it('B 正则识别：内置规则命中返回来源建议，短文本不触发', async () => {
    const hit = await store.matchSecretPattern('sk-proj-abcdefghijklmnopqrstuvwxyz')
    expect(hit?.sourceId).toBe('openai')
    expect(hit?.sourceName).toBe('OpenAI')
    expect(hit?.scope).toBe('source')
    expect(await store.matchSecretPattern('short')).toBeNull()
  })

  it('识别正则可按来源和密钥分别写入，非法正则拒绝', async () => {
    const source = await store.addSource({ name: '自建平台' })
    const updated = await store.updateSource(source.id, {})
    expect(updated.pattern).toBeUndefined()
    await expect(store.setSourcePattern(source.id, '[invalid')).rejects.toThrow('识别正则')
    const withPattern = await store.setSourcePattern(source.id, '^my_\\w{16,}$')
    expect(withPattern.pattern).toBe('^my_\\w{16,}$')
    expect(await store.matchSecretPattern('my_abcdefghijklmnop')).toMatchObject({ sourceId: source.id, scope: 'source' })

    const secret = await store.addSecret({ name: 'K', categoryId: 'llm', sourceId: source.id, value: SECRET })
    await store.setSecretPattern(secret.id, '^special_\\w{8,}$')
    expect(await store.matchSecretPattern('special_abcdefgh')).toMatchObject({ sourceId: source.id, scope: 'secret' })
  })

  it('弱规则不硬定来源：sk- 形态列出全部候选，前缀唯一的强规则直接认定', async () => {
    // 32 位随机串：DeepSeek / 通义 / Kimi / 硅基流动 / 百川 都长这样，不能只认一家
    const generic = await store.matchSecretPattern(`sk-${'a'.repeat(32)}`)
    expect(generic?.sourceId).toBe('deepseek')
    expect(generic?.alternatives?.map(item => item.sourceId)).toEqual(
      expect.arrayContaining(['qwen', 'kimi', 'siliconflow', 'baichuan', 'stability'])
    )

    // 32 位小写 hex 同样是多家共用：Gitee / AssemblyAI / Azure 语音
    // 已经存过 Gitee 密钥的用户，预填会优先落回 Gitee
    await store.addSecret({ name: 'G', categoryId: 'devops', sourceId: 'gitee', value: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })
    const hex = await store.matchSecretPattern('2674bc962e452205040546b6fb595dd5')
    expect(hex?.sourceId).toBe('gitee')
    expect(hex?.alternatives?.map(item => item.sourceId)).toEqual(
      expect.arrayContaining(['assemblyai', 'azure-speech'])
    )

    // 带独立前缀的强规则命中即认定，不再让用户选
    expect((await store.matchSecretPattern('sk-proj-abcdefghijklmnopqrstuvwxyz'))?.sourceId).toBe('openai')
    expect((await store.matchSecretPattern('glpat-abcdefghij1234567890'))?.sourceId).toBe('gitlab')
    expect((await store.matchSecretPattern('AKIAIOSFODNN7EXAMPLE'))?.sourceId).toBe('aws')
    expect((await store.matchSecretPattern('hf_abcdefghijklmnopqrstuvwxyz0123456789'))?.sourceId).toBe('huggingface')
    expect((await store.matchSecretPattern('pplx-abcdefghijklmnopqrstuvwxyz0123456789'))?.sourceId).toBe('perplexity')
    const proj = await store.matchSecretPattern('sk-proj-abcdefghijklmnopqrstuvwxyz')
    expect(proj?.alternatives).toBeUndefined()
  })

  it('预置来源的识别正则全部可编译', () => {
    const withPattern = PRESET_SOURCES.filter(item => item.pattern)
    for (const source of withPattern) {
      expect(() => new RegExp(source.pattern as string), source.id).not.toThrow()
    }
    // 有前缀特征的平台至少覆盖到 36 家，防止后续改表时把正则弄丢
    expect(withPattern.length).toBeGreaterThanOrEqual(36)
  })

  it('校正取明文：只返回指定来源的密钥值', async () => {
    await store.addSecret({ name: 'A', categoryId: 'llm', sourceId: 'openai', value: SECRET })
    const custom = await store.addSource({ name: '其它' })
    await store.addSecret({ name: 'B', categoryId: 'llm', sourceId: custom.id, value: 'other-value-1234567890' })
    const rows = await store.getSecretsForCalibration('openai')
    expect(rows).toHaveLength(1)
    expect(rows[0].value).toBe(SECRET)
    expect(rows[0].name).toBe('A')
  })

  it('升级后自动补齐新增的预置分类与来源，同时保留用户改过的字段', async () => {
    const legacy = {
      version: 1,
      categories: [{ id: 'llm', name: '大模型', builtin: true, hidden: false, order: 10 }],
      sources: [
        { id: 'openai', name: '我的 OpenAI', builtin: true, hidden: true, url: 'https://example.com', order: 10 }
      ],
      secrets: []
    }
    fs.writeFileSync(path.join(dir, 'vault.json'), JSON.stringify(legacy), 'utf8')
    const fresh = new VaultStore(dir, electronMock.safeStorage)
    const catalog = await fresh.getCatalog()
    const openai = catalog.sources.find(item => item.id === 'openai')
    // 用户改名、官网、隐藏状态都保留
    expect(openai?.name).toBe('我的 OpenAI')
    expect(openai?.url).toBe('https://example.com')
    expect(openai?.hidden).toBe(true)
    // 新版本新增的平台与分类被补齐
    expect(catalog.sources.map(item => item.id)).toContain('siliconflow')
    expect(catalog.sources.map(item => item.id)).toContain('stripe')
    expect(catalog.categories.map(item => item.id)).toContain('data')
    // 用户改名过的分类名不被预设覆盖
    expect(catalog.categories.find(item => item.id === 'llm')?.name).toBe('大模型')
    expect(PRESET_SOURCES.length).toBeGreaterThan(40)
  })

  it('来源可保存校验接口地址，非法协议被拒绝', async () => {
    const source = await store.addSource({ name: '自建网关', probeUrl: ' https://gw.example.com/v1/models?key={key} ' })
    expect(source.probeUrl).toBe('https://gw.example.com/v1/models?key={key}')
    await expect(store.updateSource(source.id, { probeUrl: 'ftp://gw.example.com' })).rejects.toThrow('http')
    const cleared = await store.updateSource(source.id, { probeUrl: '' })
    expect(cleared.probeUrl).toBeUndefined()
  })

  it('来源可保存认证方式与自定义请求头名，非法值被忽略/拒绝', async () => {
    const source = await store.addSource({
      name: '自建网关 3',
      probeUrl: 'https://gw.example.com/v1/models',
      probeAuth: 'header',
      probeHeader: 'X-Api-Key'
    })
    expect(source.probeAuth).toBe('header')
    expect(source.probeHeader).toBe('X-Api-Key')

    await expect(store.updateSource(source.id, { probeHeader: 'bad header' })).rejects.toThrow('请求头名称')

    // 传空字符串表示清除认证方式（回落到内置规则 / Bearer）
    const cleared = await store.updateSource(source.id, { probeAuth: '' })
    expect(cleared.probeAuth).toBeUndefined()

    // 非法认证方式被忽略，不会写进文件
    const ignored = await store.updateSource(source.id, { probeAuth: 'whatever' })
    expect(ignored.probeAuth).toBeUndefined()
  })

  it('探测输入带上来源的校验地址与明文', async () => {
    const source = await store.addSource({ name: '自建网关 2', probeUrl: 'https://gw.example.com/models' })
    const secret = await store.addSecret({ name: 'X', categoryId: 'llm', sourceId: source.id, value: SECRET })
    const input = await store.getProbeInput(secret.id)
    expect(input.probeUrl).toBe('https://gw.example.com/models')
    expect(input.value).toBe(SECRET)
    expect(input.sourceId).toBe(source.id)
  })

  it('保存测试结论，重启后仍在，改密钥值后自动作废', async () => {
    const secret = await store.addSecret({ name: '可测', categoryId: 'llm', sourceId: 'openai', value: SECRET })
    await store.setSecretCheck(secret.id, {
      at: '2026-12-11T06:00:00.000Z',
      status: 'valid',
      message: '密钥有效',
      httpStatus: 200,
      balance: { amount: 1.5, currency: 'USD' }
    })
    const snapshot = await store.getSnapshot()
    expect(snapshot.secrets[0].lastCheck).toMatchObject({
      status: 'valid',
      httpStatus: 200,
      balance: { amount: 1.5, currency: 'USD' }
    })

    const reloaded = new VaultStore(dir, electronMock.safeStorage)
    expect((await reloaded.getSnapshot()).secrets[0].lastCheck?.status).toBe('valid')

    await store.updateSecret(secret.id, { value: 'another-value-123456' })
    expect((await store.getSnapshot()).secrets[0].lastCheck).toBeUndefined()
  })

  it('并发写入测试结论不会互相覆盖', async () => {
    const first = await store.addSecret({ name: 'A1', categoryId: 'llm', sourceId: 'openai', value: 'a'.repeat(24) })
    const second = await store.addSecret({ name: 'B1', categoryId: 'llm', sourceId: 'openai', value: 'b'.repeat(24) })
    await Promise.all([
      store.setSecretCheck(first.id, { at: '2026-12-11T06:00:00.000Z', status: 'valid', message: '密钥有效' }),
      store.setSecretCheck(second.id, { at: '2026-12-11T06:00:00.000Z', status: 'invalid', message: '密钥无效' })
    ])
    const snapshot = await store.getSnapshot()
    expect(snapshot.secrets.find(item => item.id === first.id)?.lastCheck?.status).toBe('valid')
    expect(snapshot.secrets.find(item => item.id === second.id)?.lastCheck?.status).toBe('invalid')
  })
})
