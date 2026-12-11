/**
 * 密钥存储主进程服务。
 *
 * 存储格式与 veil（https://github.com/pioneerdinc/veil，MIT License）一致：
 * 值用 AES-256-GCM 加密为 hex(nonce||ciphertext||tag)，分类沿用 veil 的 vault 概念。
 * 与 veil 原版不同的是：主密钥用 Electron safeStorage（Windows DPAPI / macOS 钥匙串 /
 * Linux 密钥环）加密保存，密钥值不经过命令行参数，从根本上避免同机进程偷看。
 */
import fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import {
  PRESET_CATEGORIES,
  PRESET_SOURCES,
  isNonEmptyName,
  isSecretProbeStatus,
  isValidPattern,
  isValidSecretName,
  isVaultProbeAuth,
  isWeakSecretPattern,
  type VaultCategory,
  type VaultSecret,
  type VaultSecretCheck,
  type VaultSecretInput,
  type VaultSecretRecord,
  type VaultSnapshot,
  type VaultSource,
  type VaultStatus
} from '@shared/types/vault'
import {
  getPasswordEncryptionUnavailableReason,
  resolveSafeStorage,
  type SafeStorageLike
} from '../cloud/storage-config-secrets'
import { decryptSecretValue, encryptSecretValue, generateMasterKey, isValidMasterKey } from './crypto'

const DATA_FILE = 'vault.json'
const KEY_FILE = 'master-key.enc'

interface VaultFile {
  version: 1
  categories: VaultCategory[]
  sources: VaultSource[]
  secrets: VaultSecretRecord[]
  /** 剪贴板密钥检测开关，默认关闭，避免开箱即弹窗 */
  clipboardWatchEnabled: boolean
  /** 检测弹窗是否置顶于所有窗口之上，默认关闭（避免强制抢焦点） */
  clipboardModalAlwaysOnTop: boolean
  /** 弹窗置顶保持时长（毫秒），到点自动取消置顶，默认 1000 */
  clipboardModalOnTopMs: number
}

/** 置顶时长的允许区间：太短看不到置顶效果，太长又会变成长期压在所有窗口之上 */
export const ON_TOP_MS_MIN = 200
export const ON_TOP_MS_MAX = 10000
export const ON_TOP_MS_DEFAULT = 1000

function normalizeOnTopMs(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return ON_TOP_MS_DEFAULT
  return Math.min(ON_TOP_MS_MAX, Math.max(ON_TOP_MS_MIN, Math.round(num)))
}

function emptyFile(): VaultFile {
  return {
    version: 1,
    categories: PRESET_CATEGORIES.map(item => ({ ...item })),
    sources: PRESET_SOURCES.map(item => ({ ...item })),
    secrets: [],
    clipboardWatchEnabled: false,
    clipboardModalAlwaysOnTop: false,
    clipboardModalOnTopMs: ON_TOP_MS_DEFAULT
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 补齐新版本新增的预置分类 / 来源。
 * 老用户的 vault.json 里不会自动出现新厂商，这里在读取时合并：
 * - 已有条目保留用户改过的名称、隐藏状态、官网、识别正则（只在该字段缺失时用预设补）
 * - 排序跟随最新预设，保证分组顺序稳定
 * - 用户自建条目原样排在后面
 */
function mergePresetCategories(existing: VaultCategory[]): VaultCategory[] {
  const byId = new Map(existing.map(item => [item.id, item]))
  const merged = PRESET_CATEGORIES.map(preset => {
    const current = byId.get(preset.id)
    if (!current) return { ...preset }
    byId.delete(preset.id)
    return {
      ...preset,
      name: current.name || preset.name,
      hidden: current.hidden,
      order: preset.order
    }
  })
  return [...merged, ...[...byId.values()].sort((a, b) => a.order - b.order)]
}

/**
 * 历史版本的预置识别正则。只用于「老用户 vault.json 里还躺着旧默认值」时换成新值：
 * 若当前值与旧默认值一致，说明用户没自己改过；否则（例如用大模型校正过）原样保留。
 */
const LEGACY_PRESET_PATTERNS: Record<string, readonly string[]> = {
  // 旧版把老版 OpenAI 的 sk- 泛匹配当成 OpenAI，会把 DeepSeek / 通义等的密钥一起吞掉
  openai: ['^sk-(proj-)?[A-Za-z0-9_-]{16,}$'],
  // 旧版把 Stability 的 sk-40 位当强规则，会误认老版 OpenAI 密钥
  stability: ['^sk-[A-Za-z0-9]{40,}$'],
  // 旧版 Gitee 用「任意 32 位字母数字」，会把别的 32 位串一并认成 Gitee
  gitee: ['^[A-Za-z0-9]{32}$']
}

function isLegacyPresetPattern(id: string, pattern: string | undefined): boolean {
  if (!pattern) return false
  return (LEGACY_PRESET_PATTERNS[id] ?? []).includes(pattern)
}

function mergePresetSources(existing: VaultSource[]): VaultSource[] {
  const byId = new Map(existing.map(item => [item.id, item]))
  const merged = PRESET_SOURCES.map(preset => {
    const current = byId.get(preset.id)
    if (!current) return { ...preset }
    byId.delete(preset.id)
    return {
      ...preset,
      name: current.name || preset.name,
      hidden: current.hidden,
      url: current.url ?? preset.url,
      note: current.note ?? preset.note,
      pattern: isLegacyPresetPattern(preset.id, current.pattern)
        ? preset.pattern
        : (current.pattern ?? preset.pattern),
      probeUrl: current.probeUrl ?? preset.probeUrl,
      probeAuth: current.probeAuth ?? preset.probeAuth,
      probeHeader: current.probeHeader ?? preset.probeHeader,
      order: preset.order
    }
  })
  return [...merged, ...[...byId.values()].sort((a, b) => a.order - b.order)]
}

/** 只保留结构完整的探测结论，字段被手改坏时直接丢弃 */
function normalizeCheck(raw: unknown): VaultSecretCheck | undefined {
  if (!isRecord(raw) || !isSecretProbeStatus(raw.status)) return undefined
  const balance = isRecord(raw.balance) && Number.isFinite(Number(raw.balance.amount))
    ? { amount: Number(raw.balance.amount), currency: typeof raw.balance.currency === 'string' ? raw.balance.currency : 'CNY' }
    : undefined
  return {
    at: typeof raw.at === 'string' ? raw.at : '',
    status: raw.status,
    message: typeof raw.message === 'string' ? raw.message.slice(0, 300) : '',
    ...(typeof raw.httpStatus === 'number' && Number.isFinite(raw.httpStatus) ? { httpStatus: raw.httpStatus } : {}),
    ...(balance ? { balance } : {})
  }
}

function normalizeFile(raw: unknown): VaultFile {
  if (!isRecord(raw)) throw new Error('密钥库文件格式无效')
  const base = emptyFile()
  if (Array.isArray(raw.categories)) {
    base.categories = (raw.categories as unknown[]).filter(isRecord).map(item => ({
      id: String(item.id ?? ''),
      name: String(item.name ?? ''),
      builtin: item.builtin === true,
      hidden: item.hidden === true,
      order: typeof item.order === 'number' ? item.order : 999
    })).filter(item => item.id && item.name)
  }
  base.categories = mergePresetCategories(base.categories)
  if (Array.isArray(raw.sources)) {
    base.sources = (raw.sources as unknown[]).filter(isRecord).map(item => ({
      id: String(item.id ?? ''),
      name: String(item.name ?? ''),
      builtin: item.builtin === true,
      hidden: item.hidden === true,
      url: typeof item.url === 'string' ? item.url : undefined,
      note: typeof item.note === 'string' ? item.note : undefined,
      pattern: typeof item.pattern === 'string' && item.pattern.length > 0 && item.pattern.length <= 512 ? item.pattern : undefined,
      probeUrl: typeof item.probeUrl === 'string' && item.probeUrl.length > 0 && item.probeUrl.length <= 1024 ? item.probeUrl : undefined,
      probeAuth: isVaultProbeAuth(item.probeAuth) ? item.probeAuth : undefined,
      probeHeader: typeof item.probeHeader === 'string' && item.probeHeader.length > 0 && item.probeHeader.length <= 64 ? item.probeHeader : undefined,
      order: typeof item.order === 'number' ? item.order : 999
    })).filter(item => item.id && item.name)
  }
  base.sources = mergePresetSources(base.sources)
  if (Array.isArray(raw.secrets)) {
    base.secrets = (raw.secrets as unknown[]).filter(isRecord).map(item => ({
      id: String(item.id ?? ''),
      name: String(item.name ?? ''),
      categoryId: String(item.categoryId ?? ''),
      sourceId: String(item.sourceId ?? ''),
      note: typeof item.note === 'string' ? item.note : '',
      createdAt: String(item.createdAt ?? ''),
      updatedAt: String(item.updatedAt ?? ''),
      encrypted: String(item.encrypted ?? ''),
      pattern: typeof item.pattern === 'string' && item.pattern.length > 0 && item.pattern.length <= 512 ? item.pattern : undefined,
      lastCheck: normalizeCheck(item.lastCheck)
    })).filter(item => item.id && item.name && item.encrypted)
  }
  base.clipboardWatchEnabled = raw.clipboardWatchEnabled === true
  base.clipboardModalAlwaysOnTop = raw.clipboardModalAlwaysOnTop === true
  base.clipboardModalOnTopMs = normalizeOnTopMs(raw.clipboardModalOnTopMs)
  return base
}

function toPublic(record: VaultSecretRecord): VaultSecret {
  const { encrypted: _encrypted, ...rest } = record
  return rest
}

export class VaultStore {
  private cache: VaultFile | null = null
  private cachedKey: string | null = null

  /** dir 可注入，便于测试；生产环境落在 userData/vault */
  constructor(
    private readonly dir?: string,
    private readonly storage?: SafeStorageLike
  ) {}

  private get vaultDir(): string {
    return this.dir ?? path.join(app.getPath('userData'), 'vault')
  }

  private get dataPath(): string {
    return path.join(this.vaultDir, DATA_FILE)
  }

  private get keyPath(): string {
    return path.join(this.vaultDir, KEY_FILE)
  }

  private get safeStorage(): SafeStorageLike | null {
    return this.storage ?? resolveSafeStorage()
  }

  getStatus(): VaultStatus {
    const store = this.safeStorage
    const reason = getPasswordEncryptionUnavailableReason(store)
    return {
      configured: this.cachedKey !== null || this.hasKeyFileSync(),
      encryptionAvailable: reason === null,
      ...(reason ? { unavailableReason: reason } : {})
    }
  }

  private hasKeyFileSync(): boolean {
    try {
      return fs.existsSync(this.keyPath)
    } catch {
      return false
    }
  }

  private async getKey(): Promise<string> {
    if (this.cachedKey) return this.cachedKey
    const store = this.safeStorage
    const reason = getPasswordEncryptionUnavailableReason(store)
    if (reason || !store) throw new Error(`无法安全保存密钥：${reason || '系统加密不可用'}`)

    let keyHex: string | null = null
    try {
      const encoded = await fsp.readFile(this.keyPath, 'utf8')
      keyHex = store.decryptString(Buffer.from(encoded.trim(), 'base64'))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        throw new Error(`主密钥文件损坏或系统密钥已变化，请重新设置：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (keyHex && !isValidMasterKey(keyHex)) throw new Error('主密钥文件内容无效，请重新设置')

    if (!keyHex) {
      keyHex = generateMasterKey()
      await this.ensureDir()
      const encoded = store.encryptString(keyHex).toString('base64')
      await fsp.writeFile(this.keyPath, encoded, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    }
    this.cachedKey = keyHex
    return keyHex
  }

  private async ensureDir(): Promise<void> {
    await fsp.mkdir(this.vaultDir, { recursive: true, mode: 0o700 })
  }

  private async readFile(): Promise<VaultFile> {
    if (this.cache) return this.cache
    let raw: unknown
    try {
      raw = JSON.parse(await fsp.readFile(this.dataPath, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      raw = emptyFile()
    }
    this.cache = normalizeFile(raw)
    return this.cache
  }

  private async writeFile(file: VaultFile): Promise<void> {
    await this.ensureDir()
    const tmp = `${this.dataPath}.${process.pid}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 })
    await fsp.rename(tmp, this.dataPath)
    this.cache = file
  }

  async getSnapshot(): Promise<VaultSnapshot> {
    const file = await this.readFile()
    return {
      categories: file.categories.filter(item => !item.hidden).sort((a, b) => a.order - b.order),
      sources: file.sources.filter(item => !item.hidden).sort((a, b) => a.order - b.order),
      secrets: file.secrets.map(toPublic).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    }
  }

  /** 管理弹窗用：包含隐藏项 */
  async getCatalog(): Promise<{ categories: VaultCategory[]; sources: VaultSource[] }> {
    const file = await this.readFile()
    return {
      categories: [...file.categories].sort((a, b) => a.order - b.order),
      sources: [...file.sources].sort((a, b) => a.order - b.order)
    }
  }

  private assertReferences(file: VaultFile, categoryId: string, sourceId: string): void {
    if (!file.categories.some(item => item.id === categoryId && !item.hidden)) throw new Error('请选择有效的密钥分类')
    if (!file.sources.some(item => item.id === sourceId && !item.hidden)) throw new Error('请选择有效的来源平台')
  }

  private assertNameAvailable(file: VaultFile, name: string, categoryId: string, exceptId?: string): void {
    if (file.secrets.some(item => item.name === name && item.categoryId === categoryId && item.id !== exceptId)) {
      throw new Error('同一分类下已有同名密钥，请换一个名称')
    }
  }

  async addSecret(input: VaultSecretInput): Promise<VaultSecret> {
    if (!isValidSecretName(input?.name)) throw new Error('密钥名称只能包含中文、字母、数字、点、下划线和短横线（1-64 字符，不能含空格）')
    if (typeof input.value !== 'string' || !input.value) throw new Error('密钥值不能为空')
    const file = await this.readFile()
    this.assertReferences(file, input.categoryId, input.sourceId)
    this.assertNameAvailable(file, input.name, input.categoryId)
    const key = await this.getKey()
    const now = new Date().toISOString()
    const record: VaultSecretRecord = {
      id: randomUUID(),
      name: input.name,
      categoryId: input.categoryId,
      sourceId: input.sourceId,
      note: typeof input.note === 'string' ? input.note : '',
      createdAt: now,
      updatedAt: now,
      encrypted: encryptSecretValue(input.value, key)
    }
    await this.writeFile({ ...file, secrets: [...file.secrets, record] })
    return toPublic(record)
  }

  /** 支持随时改名；改名不重新加密密钥值 */
  async updateSecret(id: string, patch: Partial<Omit<VaultSecretInput, 'value'> & { value?: string }>): Promise<VaultSecret> {
    const file = await this.readFile()
    const index = file.secrets.findIndex(item => item.id === id)
    if (index < 0) throw new Error('密钥不存在')
    const old = file.secrets[index]
    const name = patch.name === undefined ? old.name : patch.name
    const categoryId = patch.categoryId === undefined ? old.categoryId : patch.categoryId
    const sourceId = patch.sourceId === undefined ? old.sourceId : patch.sourceId
    if (!isValidSecretName(name)) throw new Error('密钥名称只能包含中文、字母、数字、点、下划线和短横线（1-64 字符，不能含空格）')
    this.assertReferences(file, categoryId, sourceId)
    this.assertNameAvailable(file, name, categoryId, id)

    let encrypted = old.encrypted
    if (typeof patch.value === 'string' && patch.value) {
      encrypted = encryptSecretValue(patch.value, await this.getKey())
    }
    const updated: VaultSecretRecord = {
      ...old,
      name,
      categoryId,
      sourceId,
      note: patch.note === undefined ? old.note : String(patch.note),
      encrypted,
      // 密钥值变了，上一次的有效性结论就作废
      lastCheck: typeof patch.value === 'string' && patch.value ? undefined : old.lastCheck,
      updatedAt: new Date().toISOString()
    }
    const secrets = [...file.secrets]
    secrets[index] = updated
    await this.writeFile({ ...file, secrets })
    return toPublic(updated)
  }

  async revealSecret(id: string): Promise<string> {
    const file = await this.readFile()
    const record = file.secrets.find(item => item.id === id)
    if (!record) throw new Error('密钥不存在')
    return decryptSecretValue(record.encrypted, await this.getKey())
  }

  /**
   * 探测用：一次性取出来源、校验地址与明文，供主进程内的 secret-probe 使用。
   * 明文只在这里短暂停留，绝不返回渲染进程。
   */
  async getProbeInput(id: string): Promise<{
    id: string
    sourceId: string
    probeUrl?: string
    probeAuth?: VaultSource['probeAuth']
    probeHeader?: string
    value: string
  }> {
    const file = await this.readFile()
    const record = file.secrets.find(item => item.id === id)
    if (!record) throw new Error('密钥不存在')
    const source = file.sources.find(item => item.id === record.sourceId)
    return {
      id: record.id,
      sourceId: record.sourceId,
      probeUrl: source?.probeUrl,
      probeAuth: source?.probeAuth,
      probeHeader: source?.probeHeader,
      value: decryptSecretValue(record.encrypted, await this.getKey())
    }
  }

  /**
   * 批量测试会并发调用，这里用一条串行队列保证「读-改-写」不互相覆盖，
   * 否则多个结果返回时会丢掉部分 lastCheck。
   */
  private checkQueue: Promise<unknown> = Promise.resolve()

  async setSecretCheck(id: string, check: VaultSecretCheck): Promise<VaultSecret> {
    const task = this.checkQueue.then(async () => {
      const file = await this.readFile()
      const index = file.secrets.findIndex(item => item.id === id)
      if (index < 0) throw new Error('密钥不存在')
      const updated: VaultSecretRecord = { ...file.secrets[index], lastCheck: normalizeCheck(check) }
      const secrets = [...file.secrets]
      secrets[index] = updated
      await this.writeFile({ ...file, secrets })
      return toPublic(updated)
    })
    this.checkQueue = task.catch(() => undefined)
    return task
  }

  async deleteSecret(id: string): Promise<void> {
    const file = await this.readFile()
    if (!file.secrets.some(item => item.id === id)) throw new Error('密钥不存在')
    await this.writeFile({ ...file, secrets: file.secrets.filter(item => item.id !== id) })
  }

  async addCategory(name: unknown): Promise<VaultCategory> {
    if (!isNonEmptyName(name)) throw new Error('分类名称不能为空且不能超过 64 字符')
    const trimmed = name.trim()
    const file = await this.readFile()
    if (file.categories.some(item => item.name === trimmed)) throw new Error('分类名称已存在')
    const category: VaultCategory = {
      id: randomUUID(),
      name: trimmed,
      builtin: false,
      hidden: false,
      order: Math.max(0, ...file.categories.map(item => item.order)) + 10
    }
    await this.writeFile({ ...file, categories: [...file.categories, category] })
    return category
  }

  async updateCategory(id: string, patch: { name?: unknown; hidden?: unknown }): Promise<VaultCategory> {
    const file = await this.readFile()
    const index = file.categories.findIndex(item => item.id === id)
    if (index < 0) throw new Error('分类不存在')
    const old = file.categories[index]
    let name = old.name
    if (patch.name !== undefined) {
      if (!isNonEmptyName(patch.name)) throw new Error('分类名称不能为空且不能超过 64 字符')
      name = patch.name.trim()
      if (file.categories.some(item => item.name === name && item.id !== id)) throw new Error('分类名称已存在')
    }
    const updated: VaultCategory = {
      ...old,
      name,
      hidden: patch.hidden === undefined ? old.hidden : patch.hidden === true
    }
    const categories = [...file.categories]
    categories[index] = updated
    await this.writeFile({ ...file, categories })
    return updated
  }

  async deleteCategory(id: string): Promise<void> {
    const file = await this.readFile()
    const category = file.categories.find(item => item.id === id)
    if (!category) throw new Error('分类不存在')
    if (category.builtin) throw new Error('预置分类不能删除，可以隐藏它')
    if (file.secrets.some(item => item.categoryId === id)) throw new Error('该分类下还有密钥，请先迁移或删除密钥')
    await this.writeFile({ ...file, categories: file.categories.filter(item => item.id !== id) })
  }

  async addSource(input: { name: unknown; url?: string; note?: string; probeUrl?: string; probeAuth?: unknown; probeHeader?: string }): Promise<VaultSource> {
    if (!isNonEmptyName(input?.name)) throw new Error('来源名称不能为空且不能超过 64 字符')
    const name = input.name.trim()
    const file = await this.readFile()
    if (file.sources.some(item => item.name === name)) throw new Error('来源名称已存在')
    const source: VaultSource = {
      id: randomUUID(),
      name,
      builtin: false,
      hidden: false,
      url: typeof input.url === 'string' && input.url.trim() ? input.url.trim() : undefined,
      note: typeof input.note === 'string' && input.note.trim() ? input.note.trim() : undefined,
      probeUrl: typeof input.probeUrl === 'string' && input.probeUrl.trim() ? input.probeUrl.trim() : undefined,
      probeAuth: isVaultProbeAuth(input.probeAuth) ? input.probeAuth : undefined,
      probeHeader: typeof input.probeHeader === 'string' && input.probeHeader.trim() ? input.probeHeader.trim() : undefined,
      order: Math.max(0, ...file.sources.map(item => item.order)) + 10
    }
    await this.writeFile({ ...file, sources: [...file.sources, source] })
    return source
  }

  async updateSource(id: string, patch: { name?: unknown; url?: unknown; hidden?: unknown; note?: unknown; probeUrl?: unknown; probeAuth?: unknown; probeHeader?: unknown }): Promise<VaultSource> {
    const file = await this.readFile()
    const index = file.sources.findIndex(item => item.id === id)
    if (index < 0) throw new Error('来源不存在')
    const old = file.sources[index]
    let name = old.name
    if (patch.name !== undefined) {
      if (!isNonEmptyName(patch.name)) throw new Error('来源名称不能为空且不能超过 64 字符')
      name = patch.name.trim()
      if (file.sources.some(item => item.name === name && item.id !== id)) throw new Error('来源名称已存在')
    }
    const cleanOptional = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() ? value.trim() : undefined
    const probeUrl = patch.probeUrl === undefined ? old.probeUrl : cleanOptional(patch.probeUrl)
    if (probeUrl && !/^https?:\/\//i.test(probeUrl)) throw new Error('校验接口地址必须以 http:// 或 https:// 开头')
    const probeAuth = patch.probeAuth === undefined
      ? old.probeAuth
      : (isVaultProbeAuth(patch.probeAuth) ? patch.probeAuth : undefined)
    const probeHeader = patch.probeHeader === undefined ? old.probeHeader : cleanOptional(patch.probeHeader)
    if (probeHeader && !/^[A-Za-z0-9._-]{1,64}$/.test(probeHeader)) throw new Error('请求头名称只能包含字母、数字、点、下划线和短横线')
    const updated: VaultSource = {
      ...old,
      name,
      url: patch.url === undefined ? old.url : cleanOptional(patch.url),
      note: patch.note === undefined ? old.note : cleanOptional(patch.note),
      probeUrl,
      probeAuth,
      probeHeader,
      hidden: patch.hidden === undefined ? old.hidden : patch.hidden === true
    }
    const sources = [...file.sources]
    sources[index] = updated
    await this.writeFile({ ...file, sources })
    return updated
  }

  async deleteSource(id: string): Promise<void> {
    const file = await this.readFile()
    const source = file.sources.find(item => item.id === id)
    if (!source) throw new Error('来源不存在')
    if (source.builtin) throw new Error('预置来源不能删除，可以隐藏它')
    if (file.secrets.some(item => item.sourceId === id)) throw new Error('该来源下还有密钥，请先迁移或删除密钥')
    await this.writeFile({ ...file, sources: file.sources.filter(item => item.id !== id) })
  }

  // ---------------- 剪贴板检测 ----------------

  async getClipboardWatchEnabled(): Promise<boolean> {
    const file = await this.readFile()
    return file.clipboardWatchEnabled
  }

  async setClipboardWatchEnabled(enabled: unknown): Promise<boolean> {
    const file = await this.readFile()
    const next = enabled === true
    await this.writeFile({ ...file, clipboardWatchEnabled: next })
    return next
  }

  async getClipboardModalAlwaysOnTop(): Promise<boolean> {
    const file = await this.readFile()
    return file.clipboardModalAlwaysOnTop
  }

  async setClipboardModalAlwaysOnTop(enabled: unknown): Promise<boolean> {
    const file = await this.readFile()
    const next = enabled === true
    await this.writeFile({ ...file, clipboardModalAlwaysOnTop: next })
    return next
  }

  /** 弹窗置顶保持时长（毫秒）：到点由主进程自动取消置顶 */
  async getClipboardModalOnTopMs(): Promise<number> {
    const file = await this.readFile()
    return file.clipboardModalOnTopMs
  }

  async setClipboardModalOnTopMs(ms: unknown): Promise<number> {
    const file = await this.readFile()
    const next = normalizeOnTopMs(ms)
    await this.writeFile({ ...file, clipboardModalOnTopMs: next })
    return next
  }

  /**
   * A：精确值比对。解密已存密钥，与候选文本逐条比对。
   * 仅返回是否已知，绝不返回明文；比对在主进程完成，密文不出库。
   */
  async isKnownSecretValue(candidate: string): Promise<boolean> {
    if (typeof candidate !== 'string' || !candidate) return false
    const file = await this.readFile()
    if (file.secrets.length === 0) return false
    const key = await this.getKey()
    for (const record of file.secrets) {
      try {
        if (decryptSecretValue(record.encrypted, key) === candidate) return true
      } catch {
        // 单条损坏不影响其它条目
      }
    }
    return false
  }

  /**
   * B：正则识别。返回命中的来源建议（仅 id/name/categoryId），供弹窗预填。
   * 顺序：密钥级 pattern 优先（更具体），再来源级 pattern（更通用）。
   *
   * 区分「强规则」与「弱规则」：sk- + 随机串这类形态多家共用，谁先声明就归谁
   * 会造成误判（Qwen 的密钥被标成 DeepSeek）。因此把这类共用形态交给
   * alternatives 列表，弹窗里让用户确认，而不是静默地选一个。
   */
  async matchSecretPattern(candidate: string): Promise<{
    sourceId: string
    sourceName: string
    categoryId: string
    scope: 'source' | 'secret'
    alternatives?: { sourceId: string; sourceName: string }[]
  } | null> {
    if (typeof candidate !== 'string' || candidate.length < 16 || candidate.length > 4096) return null
    const file = await this.readFile()
    // 先按密钥级规则匹配：需要知道每条密钥对应的来源/分类
    for (const record of file.secrets) {
      if (!record.pattern) continue
      try {
        if (!new RegExp(record.pattern).test(candidate)) continue
        const source = file.sources.find(item => item.id === record.sourceId && !item.hidden)
        if (!source) continue
        return { sourceId: source.id, sourceName: source.name, categoryId: record.categoryId, scope: 'secret' }
      } catch {
        // 非法正则跳过（写入时已校验，这里是防御）
      }
    }
    // 再按来源级规则匹配：先收集全部命中，再决定是唯一认定了还是只给出候选
    const hits: { source: VaultSource; weak: boolean }[] = []
    for (const source of file.sources) {
      if (!source.pattern || source.hidden) continue
      try {
        if (!new RegExp(source.pattern).test(candidate)) continue
        hits.push({ source, weak: isWeakSecretPattern(source.pattern) })
      } catch {
        // 非法正则跳过
      }
    }
    if (hits.length === 0) return null
    // 强规则（前缀唯一）只要命中就直接认定，例如 Stability 的 sk-40 位、AWS 的 AKIA
    const strong = hits.filter(item => !item.weak)
    const pool = strong.length > 0 ? strong : hits
    // 弱规则排序：用户已经存过哪家，就更可能又复制了哪家（稳定排序，同分保持预置顺序）
    if (!strong.length && pool.length > 1) {
      const used = new Map<string, number>()
      for (const record of file.secrets) used.set(record.sourceId, (used.get(record.sourceId) ?? 0) + 1)
      pool.sort((a, b) => (used.get(b.source.id) ?? 0) - (used.get(a.source.id) ?? 0))
    }
    const primary = pool[0].source
    const categoryOf = (sourceId: string): string =>
      file.secrets.find(item => item.sourceId === sourceId)?.categoryId ??
      file.categories.find(item => !item.hidden)?.id ??
      ''
    const alternatives = pool.slice(1).map(item => ({ sourceId: item.source.id, sourceName: item.source.name }))
    return {
      sourceId: primary.id,
      sourceName: primary.name,
      categoryId: categoryOf(primary.id),
      scope: 'source',
      ...(alternatives.length > 0 ? { alternatives } : {})
    }
  }

  /** 校正用：读取指定来源下所有密钥明文，仅内存返回给调用方，不落盘、不出日志 */
  async getSecretsForCalibration(sourceId: string): Promise<{ id: string; name: string; value: string }[]> {
    const file = await this.readFile()
    const records = file.secrets.filter(item => item.sourceId === sourceId)
    if (records.length === 0) return []
    const key = await this.getKey()
    return records.map(item => ({
      id: item.id,
      name: item.name,
      value: decryptSecretValue(item.encrypted, key)
    }))
  }

  /** 写入来源级识别正则；传 undefined 清空 */
  async setSourcePattern(sourceId: string, pattern: string | undefined): Promise<VaultSource> {
    const file = await this.readFile()
    const index = file.sources.findIndex(item => item.id === sourceId)
    if (index < 0) throw new Error('来源不存在')
    if (pattern !== undefined && !isValidPattern(pattern)) throw new Error('识别正则格式无效或过长')
    const updated: VaultSource = { ...file.sources[index], pattern }
    const sources = [...file.sources]
    sources[index] = updated
    await this.writeFile({ ...file, sources })
    return updated
  }

  /** 写入密钥级识别正则；传 undefined 清空 */
  async setSecretPattern(secretId: string, pattern: string | undefined): Promise<VaultSecret> {
    const file = await this.readFile()
    const index = file.secrets.findIndex(item => item.id === secretId)
    if (index < 0) throw new Error('密钥不存在')
    if (pattern !== undefined && !isValidPattern(pattern)) throw new Error('识别正则格式无效或过长')
    const updated: VaultSecretRecord = { ...file.secrets[index], pattern }
    const secrets = [...file.secrets]
    secrets[index] = updated
    await this.writeFile({ ...file, secrets })
    return toPublic(updated)
  }
}

export const vaultStore = new VaultStore()
