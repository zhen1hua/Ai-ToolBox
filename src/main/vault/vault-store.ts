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
import { createHash, randomUUID } from 'node:crypto'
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
  type VaultSecretTombstone,
  type VaultSnapshot,
  type VaultSource,
  type VaultStatus,
  type VaultSyncImportResult,
  type VaultSyncPackage,
  type VaultSyncSecret,
  type VaultSyncSnapshot
} from '@shared/types/vault'
import { decryptBackupDataMain, encryptBackupDataMain } from './backup-crypto-node'
import { createStableChecksum } from '@shared/data-checksum'
import {
  getPasswordEncryptionUnavailableReason,
  resolveSafeStorage,
  type SafeStorageLike
} from '../cloud/storage-config-secrets'
import { decryptSecretValue, encryptSecretValue, generateMasterKey, isValidMasterKey } from './crypto'
import { decryptSecretEnvelope, encryptSecretEnvelope } from '../security/storage-resilient'

const DATA_FILE = 'vault.json'
const KEY_FILE = 'master-key.enc'
/** 同步封包里的载荷字段名：只在这一处使用，配合加密器的精确判定 */
const SEALED_FIELD = 'plaintextSecret'

interface VaultFile {
  version: 1
  categories: VaultCategory[]
  sources: VaultSource[]
  secrets: VaultSecretRecord[]
  /**
   * 已删除密钥的墓碑。
   *
   * 硬删除会让「删了」和「从来没有」在同步包里无法区分，对端必然把密钥补回来，
   * 所以删除必须留下带时间戳的痕迹参与合并比较。
   */
  deletedSecrets: VaultSecretTombstone[]
  /**
   * 已删除分类 / 来源的墓碑。
   *
   * 目录项跟着整包快照一起同步，包里只发「当前清单」的话，删除在包里没有任何痕迹，
   * 对端下一轮必然把它原样补回来。与密钥墓碑同理：删除必须留下带时间戳的痕迹。
   */
  deletedCatalog: VaultCatalogTombstone[]
  /** 剪贴板密钥检测开关，默认关闭，避免开箱即弹窗 */
  clipboardWatchEnabled: boolean
  /** 检测弹窗是否置顶于所有窗口之上，默认关闭（避免强制抢焦点） */
  clipboardModalAlwaysOnTop: boolean
  /** 弹窗置顶保持时长（毫秒），到点自动取消置顶，默认 1000 */
  clipboardModalOnTopMs: number
}

/**
 * 分类 / 来源的删除墓碑。
 *
 * 分类和来源共用一张表，靠 kind 区分：两者都是 uuid，理论上不会撞 id，
 * 但显式带上 kind 后合并逻辑不必依赖这个假设。
 */
export interface VaultCatalogTombstone {
  id: string
  kind: 'category' | 'source'
  /** 删除时的名字，仅用于排查问题，不参与合并判断 */
  name: string
  deletedAt: string
}

/**
 * 同步快照在共享契约之外多带一个目录墓碑字段。
 *
 * 老版本客户端读到未知字段会忽略，整包照常解析；代价是老版本收不到这条删除
 * （它仍会把目录项补回来）。把字段加进 `VaultSyncSnapshot` 需要改共享契约，
 * 这里先用交叉类型收口在密钥库内部。
 */
type SyncSnapshotWithCatalog = VaultSyncSnapshot & { deletedCatalog?: VaultCatalogTombstone[] }

/**
 * 墓碑保留期。
 *
 * 删除要等长期离线的设备上线后才真正生效，太短会把删掉的密钥又带回来
 * （对端以为本机「没有这条」而补进本机）。180 天足够覆盖「电脑吃灰半年」的场景，
 * 同时避免墓碑无限膨胀。
 */
export const TOMBSTONE_TTL_DAYS = 180
/** 墓碑条数上限，超出按删除时间淘汰最旧的 */
export const TOMBSTONE_LIMIT = 500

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
    deletedSecrets: [],
    deletedCatalog: [],
    clipboardWatchEnabled: false,
    clipboardModalAlwaysOnTop: false,
    clipboardModalOnTopMs: ON_TOP_MS_DEFAULT
  }
}

/** 修剪墓碑：先按 TTL 丢掉过期的，再按条数上限留最新的 */
function pruneTombstones(list: VaultSecretTombstone[], now = Date.now()): VaultSecretTombstone[] {
  const cutoff = now - TOMBSTONE_TTL_DAYS * 24 * 60 * 60 * 1000
  const alive = list.filter(item => {
    const at = Date.parse(item.deletedAt)
    return Number.isFinite(at) && at >= cutoff
  })
  // 同一 id 只留最新的一条
  const byId = new Map<string, VaultSecretTombstone>()
  for (const item of alive) {
    const existing = byId.get(item.id)
    if (!existing || item.deletedAt > existing.deletedAt) byId.set(item.id, item)
  }
  const sorted = [...byId.values()].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
  return sorted.length > TOMBSTONE_LIMIT ? sorted.slice(0, TOMBSTONE_LIMIT) : sorted
}

/** 目录墓碑修剪：规则与密钥墓碑一致，只是去重键要带上 kind */
function pruneCatalogTombstones(list: VaultCatalogTombstone[], now = Date.now()): VaultCatalogTombstone[] {
  const cutoff = now - TOMBSTONE_TTL_DAYS * 24 * 60 * 60 * 1000
  const alive = list.filter(item => {
    const at = Date.parse(item.deletedAt)
    return Number.isFinite(at) && at >= cutoff
  })
  const byKey = new Map<string, VaultCatalogTombstone>()
  for (const item of alive) {
    const key = `${item.kind}\u0000${item.id}`
    const existing = byKey.get(key)
    if (!existing || item.deletedAt > existing.deletedAt) byKey.set(key, item)
  }
  const sorted = [...byKey.values()].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
  return sorted.length > TOMBSTONE_LIMIT ? sorted.slice(0, TOMBSTONE_LIMIT) : sorted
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
      order: preset.order,
      ...(current.updatedAt ? { updatedAt: current.updatedAt } : {})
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

/**
 * 旧版预置校验地址 → 新地址的迁移表。
 *
 * 只迁移「恰好等于旧默认值」的项：用户自己填过别的地址就认为他知道自己在干什么，
 * 不覆盖（这是「预置值可以改」的前提）。没有这张表，预置地址改对了老用户也拿不到，
 * 还得手动去弹窗里改一遍。
 */
const LEGACY_PRESET_PROBE_URLS: Record<string, readonly string[]> = {
  // 旧值指向商汤大装置接口（api.sensenova.cn）。个人版密钥来自 token 平台，
  // 在大装置那边是「认证通过但无权访问」→ 403，会被判定成权限受限。
  sensenova: ['https://api.sensenova.cn/v1/llm/models'],
  // 下面几家旧值都是「公开接口」，无效密钥也返回 200，导致探测永远显示可用
  modelscope: ['https://api-inference.modelscope.cn/v1/models'],
  nvidia: ['https://integrate.api.nvidia.com/v1/models'],
  novita: ['https://api.novita.ai/v3/openai/models'],
  assemblyai: ['https://api.assemblyai.com/v2/account'],
  // 旧值返回的是官网 HTML 页面，根本没有可用的校验接口（新预置已清空 → 迁移后显示「不支持」）
  mobvoi: ['https://openapi.mobvoi.com/v1/models']
}

function isLegacyPresetProbeUrl(id: string, url: string | undefined): boolean {
  if (!url) return false
  return (LEGACY_PRESET_PROBE_URLS[id] ?? []).includes(url)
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
      probeUrl: isLegacyPresetProbeUrl(preset.id, current.probeUrl)
        ? preset.probeUrl
        : (current.probeUrl ?? preset.probeUrl),
      probeAuth: current.probeAuth ?? preset.probeAuth,
      probeHeader: current.probeHeader ?? preset.probeHeader,
      order: preset.order,
      ...(current.updatedAt ? { updatedAt: current.updatedAt } : {})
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
      order: typeof item.order === 'number' ? item.order : 999,
      ...(typeof item.updatedAt === 'string' && item.updatedAt ? { updatedAt: item.updatedAt } : {})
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
      order: typeof item.order === 'number' ? item.order : 999,
      ...(typeof item.updatedAt === 'string' && item.updatedAt ? { updatedAt: item.updatedAt } : {})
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
  if (Array.isArray(raw.deletedSecrets)) {
    base.deletedSecrets = pruneTombstones((raw.deletedSecrets as unknown[]).filter(isRecord).map(item => ({
      id: String(item.id ?? ''),
      name: typeof item.name === 'string' ? item.name : '',
      categoryId: typeof item.categoryId === 'string' ? item.categoryId : '',
      deletedAt: String(item.deletedAt ?? '')
    })).filter(item => item.id && item.deletedAt))
  }
  if (Array.isArray(raw.deletedCatalog)) {
    base.deletedCatalog = pruneCatalogTombstones((raw.deletedCatalog as unknown[]).filter(isRecord).map(item => ({
      id: String(item.id ?? ''),
      kind: item.kind === 'source' ? 'source' as const : 'category' as const,
      name: typeof item.name === 'string' ? item.name : '',
      deletedAt: String(item.deletedAt ?? '')
    })).filter(item => item.id && item.deletedAt))
  }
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
      // 双信封（safeStorage + 机器密钥兜底）：Local State 重置后仍能从机器密钥信封恢复，
      // 避免像 3.2.41 那样「系统密钥一变，整个密钥库读不出来」
      const decoded = decryptSecretEnvelope(encoded.trim(), store)
      if (decoded.value === null) {
        throw new Error(`主密钥文件损坏或系统密钥已变化，请重新设置：${decoded.reason || '无法解密'}`)
      }
      keyHex = decoded.value
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('主密钥文件')) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        throw new Error(`主密钥文件损坏或系统密钥已变化，请重新设置：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (keyHex && !isValidMasterKey(keyHex)) throw new Error('主密钥文件内容无效，请重新设置')

    if (!keyHex) {
      keyHex = generateMasterKey()
      await this.ensureDir()
      const encoded = encryptSecretEnvelope(keyHex, store)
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

  /**
   * 删除密钥。
   *
   * 必须留墓碑：光把记录从数组里摘掉，同步包看起来就和「本机从来没有这条」一样，
   * 对端下一次同步必定把它补回来（用户看到的就是「删了又被同步回来」）。
   * 墓碑带删除时间，合并时与对端的 updatedAt 比谁更晚。
   */
  async deleteSecret(id: string): Promise<void> {
    const file = await this.readFile()
    const record = file.secrets.find(item => item.id === id)
    if (!record) throw new Error('密钥不存在')
    const deletedAt = new Date().toISOString()
    const deletedSecrets = pruneTombstones([
      ...file.deletedSecrets.filter(item => item.id !== id),
      { id: record.id, name: record.name, categoryId: record.categoryId, deletedAt }
    ])
    await this.writeFile({
      ...file,
      secrets: file.secrets.filter(item => item.id !== id),
      deletedSecrets
    })
  }

  /**
   * 清空所有密钥值（应用锁「忘记密码后重置」用）。
   * 分类、来源、校验设置都保留，只把密钥本身抹掉 —— 让重置有成本，
   * 又不至于把用户的目录结构一起毁掉。返回清掉的条数。
   *
   * 同样要留墓碑：否则对端一同步就把所有密钥原样带回来，等于重置没生效。
   */
  async clearAllSecrets(): Promise<number> {
    const file = await this.readFile()
    const count = file.secrets.length
    if (count === 0) return 0
    const deletedAt = new Date().toISOString()
    const moved = file.secrets.map(item => ({
      id: item.id,
      name: item.name,
      categoryId: item.categoryId,
      deletedAt
    }))
    const deletedSecrets = pruneTombstones([
      ...file.deletedSecrets.filter(item => !moved.some(dead => dead.id === item.id)),
      ...moved
    ])
    await this.writeFile({ ...file, secrets: [], deletedSecrets })
    return count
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
      order: Math.max(0, ...file.categories.map(item => item.order)) + 10,
      updatedAt: new Date().toISOString()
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
      hidden: patch.hidden === undefined ? old.hidden : patch.hidden === true,
      updatedAt: new Date().toISOString()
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
    // 删除必须留墓碑：只发当前清单的话，对端下一轮会把这个分类原样补回来
    const deletedCatalog = pruneCatalogTombstones([
      ...file.deletedCatalog.filter(item => !(item.kind === 'category' && item.id === id)),
      { id, kind: 'category', name: category.name, deletedAt: new Date().toISOString() }
    ])
    await this.writeFile({ ...file, categories: file.categories.filter(item => item.id !== id), deletedCatalog })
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
      order: Math.max(0, ...file.sources.map(item => item.order)) + 10,
      updatedAt: new Date().toISOString()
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
      hidden: patch.hidden === undefined ? old.hidden : patch.hidden === true,
      updatedAt: new Date().toISOString()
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
    const deletedCatalog = pruneCatalogTombstones([
      ...file.deletedCatalog.filter(item => !(item.kind === 'source' && item.id === id)),
      { id, kind: 'source', name: source.name, deletedAt: new Date().toISOString() }
    ])
    await this.writeFile({ ...file, sources: file.sources.filter(item => item.id !== id), deletedCatalog })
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
    const updated: VaultSource = {
      ...file.sources[index],
      pattern,
      updatedAt: new Date().toISOString()
    }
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

  // ── 跨设备同步：整包用备份口令封印 ──────────────────────────────────────
  /**
   * 上一次导出的同步包。
   *
   * PBKDF2 默认 21 万次迭代，一次 100ms 上下；设置同步每轮都会采集一次，
   * 不缓存的话光这一条就白烧 CPU。更关键的是：AES-GCM 的 salt/iv 每次随机，
   * 密文变了会让设置同步的 checksum 每轮都判定「本机改过」，于是每轮都上传、
   * 对端每轮都判定远端更新而反复覆盖本地。内容哈希没变就复用同一个包，
   * 密文与 checksum 都稳定下来。
   */
  private syncCache: { contentHash: string; passwordHash: string; pkg: VaultSyncPackage } | null = null

  /** 组装明文快照（仅主进程内存），按 id 排序保证内容哈希稳定 */
  private async buildSyncSnapshot(): Promise<SyncSnapshotWithCatalog> {
    const file = await this.readFile()
    const key = await this.getKey()
    const secrets: VaultSyncSecret[] = []
    for (const record of [...file.secrets].sort((a, b) => a.id.localeCompare(b.id))) {
      // 单条密钥解不开（主密钥变过）不该拖垮整包：跳过它，其余照常同步
      let value: string
      try {
        value = decryptSecretValue(record.encrypted, key)
      } catch {
        continue
      }
      const { encrypted: _encrypted, ...meta } = record
      secrets.push({ ...meta, value })
    }
    return {
      version: 1,
      categories: [...file.categories].sort((a, b) => a.id.localeCompare(b.id)),
      sources: [...file.sources].sort((a, b) => a.id.localeCompare(b.id)),
      clipboardWatchEnabled: file.clipboardWatchEnabled,
      clipboardModalAlwaysOnTop: file.clipboardModalAlwaysOnTop,
      clipboardModalOnTopMs: file.clipboardModalOnTopMs,
      secrets,
      deletedSecrets: [...file.deletedSecrets].sort((a, b) => a.id.localeCompare(b.id)),
      deletedCatalog: [...file.deletedCatalog]
        .sort((a, b) => `${a.kind}${a.id}`.localeCompare(`${b.kind}${b.id}`))
    }
  }

  /**
   * 导出同步包。没有备份口令时返回 null——与其它设置条目一致：
   * 这条设置在这台机器上「不存在」，同步通道会跳过它。
   *
   * 任何异常也返回 null 而不是抛出：设置同步是「一次性采集全部条目」的，
   * 密钥库这一条炸了会连带其它设置一起传不上去。真正的错误由密钥库页面自己报。
   */
  async exportSyncPackage(password: string): Promise<VaultSyncPackage | null> {
    if (!password) return null
    try {
      return await this.sealSyncPackage(password)
    } catch (error) {
      console.warn('[vault] 导出同步包失败，本轮跳过密钥库同步:', error)
      return null
    }
  }

  private async sealSyncPackage(password: string): Promise<VaultSyncPackage | null> {
    const snapshot = await this.buildSyncSnapshot()
    const contentHash = createStableChecksum(snapshot)
    /**
     * 口令也要参与缓存命中判断。
     *
     * 只比内容哈希会漏掉「用户改了备份口令」这一步：vault.json 没变 → 内容哈希没变
     * → 直接返回上一轮用**旧口令**封的包。对端用新口令解外层 payload 没问题，
     * 解密钥库内层却永远失败，而本机看 checksum 没变也不会重传，等于卡死。
     * 存 sha256 而不是原文，避免密码在缓存里多驻留一份。
     */
    const passwordHash = createHash('sha256').update(password).digest('hex')
    if (this.syncCache?.contentHash === contentHash && this.syncCache.passwordHash === passwordHash) {
      return this.syncCache.pkg
    }

    // 加密器默认只认「字段名精确等于 password/token 等」的字段，且不看后缀规则；
    // 这里用显式判定，把「哪个字段要加密」钉死在代码里，不依赖字段命名习惯。
    // 必须用主进程同步实现：主进程走 WebCrypto 的异步 AES 会命中 Node
    // CipherJob 断言（打包环境直接 abort），见 backup-crypto-node.ts 头注释。
    const sealed = encryptBackupDataMain(
      { plaintextSecret: JSON.stringify(snapshot) },
      password,
      { shouldEncrypt: key => key === SEALED_FIELD }
    )
    if (!sealed.encryption) return null
    const pkg: VaultSyncPackage = {
      encryption: sealed.encryption,
      sealedValue: sealed.data.plaintextSecret
    }
    this.syncCache = { contentHash, passwordHash, pkg }
    return pkg
  }

  /**
   * 导入同步包：解封 → 按 id 合并回本地库 → 用本机主密钥重新加密落盘。
   *
   * 合并规则：
   * - 分类 / 来源：按 updatedAt 取新（预置默认值没有时间戳，所以对端的真实修改总会赢）；
   *   只按 id 补缺会让「两边都有的预置来源」上用户手工填的校验接口永远带不过来
   * - 密钥：id 已存在且远端 updatedAt 更新才覆盖；否则保留本机
   * - 同名同分类冲突（两台设备各建了一条同名不同 id 的密钥）跳过并计入 skipped
   */
  async importSyncPackage(pkg: VaultSyncPackage, password: string): Promise<VaultSyncImportResult> {
    if (!pkg || typeof pkg.sealedValue !== 'string' || !pkg.sealedValue) {
      throw new Error('密钥库同步包格式无效')
    }
    if (!password) throw new Error('本机没有设置备份口令，无法解密密钥库同步包')
    const decrypted = decryptBackupDataMain(
      { plaintextSecret: pkg.sealedValue },
      password,
      pkg.encryption
    )
    let snapshot: SyncSnapshotWithCatalog
    try {
      snapshot = JSON.parse(decrypted.plaintextSecret) as SyncSnapshotWithCatalog
    } catch {
      throw new Error('密钥库同步包内容无法解析')
    }
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.secrets)) {
      throw new Error('密钥库同步包版本不受支持')
    }

    const file = await this.readFile()
    const key = await this.getKey()

    /**
     * 目录项（分类 / 来源）的合并：按 updatedAt 判新旧。
     *
     * 早期想过「只补缺、已存在的保留本机」，但那条规则会让最需要同步的东西留不下来：
     * 两边都有同名预置来源时，用户在小厂商上手工填的校验接口永远不会带过去。
     * 预置默认值没有 updatedAt，所以对端任何真正的修改都会赢过本机的未改动状态，
     * 而两边都改过时按时间取最新的一条 —— 与密钥的规则一致。
     */
    /**
     * 目录墓碑合并：与密钥墓碑同一套时间比较规则。
     *
     * - 远端墓碑比本机记录晚 → 删掉本机这条（A 机删了，B 机跟着删）
     * - 本机墓碑比远端记录晚 → 不接收远端这条（否则删了又被同步回来）
     * - 两端都保留，取更晚的删除时间，避免第三台离线设备把它复活
     */
    const catalogTombstones = new Map<string, VaultCatalogTombstone>()
    const catalogKey = (item: { kind: VaultCatalogTombstone['kind']; id: string }): string =>
      `${item.kind}\u0000${item.id}`
    for (const item of file.deletedCatalog) catalogTombstones.set(catalogKey(item), item)
    for (const item of Array.isArray(snapshot.deletedCatalog) ? snapshot.deletedCatalog : []) {
      if (!item || typeof item !== 'object') continue
      const kind = item.kind === 'source' ? 'source' : item.kind === 'category' ? 'category' : null
      if (!kind || typeof item.id !== 'string' || !item.id) continue
      if (typeof item.deletedAt !== 'string' || !item.deletedAt) continue
      const entry: VaultCatalogTombstone = {
        id: item.id,
        kind,
        name: typeof item.name === 'string' ? item.name : '',
        deletedAt: item.deletedAt
      }
      const existing = catalogTombstones.get(catalogKey(entry))
      if (!existing || entry.deletedAt > existing.deletedAt) catalogTombstones.set(catalogKey(entry), entry)
    }

    const mergeCatalog = <T extends { id: string; updatedAt?: string }>(
      local: T[],
      remote: unknown[],
      kind: VaultCatalogTombstone['kind']
    ): { list: T[]; added: number; updated: number } => {
      const list = [...local]
      let added = 0
      let updated = 0
      for (const item of remote) {
        if (!item || typeof item !== 'object') continue
        const candidate = item as T
        if (typeof candidate.id !== 'string' || !candidate.id) continue
        const key = catalogKey({ kind, id: candidate.id })
        const tomb = catalogTombstones.get(key)
        if (tomb) {
          // 删除时间不早于这版内容：删除优先；否则说明删除之后又改过，墓碑作废
          if (tomb.deletedAt >= (candidate.updatedAt ?? '')) continue
          catalogTombstones.delete(key)
        }
        const index = list.findIndex(existing => existing.id === candidate.id)
        if (index < 0) {
          list.push(candidate)
          added++
          continue
        }
        if ((candidate.updatedAt ?? '') > (list[index].updatedAt ?? '')) {
          list[index] = { ...list[index], ...candidate }
          updated++
        }
      }
      return { list, added, updated }
    }

    /**
     * 把墓碑落到本机目录项上。
     *
     * 分类 / 来源还被本机密钥引用时不能删：密钥会变成孤儿（读盘时被过滤掉，等于悄悄丢数据）。
     * 这时保留目录项、墓碑也留着 —— 对端不会把它再推回来，本机也不丢密钥。
     * 预置项同理跳过：它们每次读盘都会由预置表补回，删了只会每轮重复触发写入。
     */
    const applyCatalogTombstones = <T extends { id: string; updatedAt?: string; builtin?: boolean }>(
      list: T[],
      kind: VaultCatalogTombstone['kind'],
      isReferenced: (item: T) => boolean
    ): { list: T[]; removed: number } => {
      const kept: T[] = []
      let removed = 0
      for (const item of list) {
        const key = catalogKey({ kind, id: item.id })
        const tomb = catalogTombstones.get(key)
        if (!tomb) {
          kept.push(item)
          continue
        }
        if (tomb.deletedAt < (item.updatedAt ?? '')) {
          // 删除之后又被改过：删除失效，墓碑作废
          catalogTombstones.delete(key)
          kept.push(item)
          continue
        }
        if (item.builtin === true || isReferenced(item)) {
          kept.push(item)
          continue
        }
        removed++
      }
      return { list: kept, removed }
    }

    const mergedCategories = mergeCatalog(
      file.categories,
      Array.isArray(snapshot.categories) ? snapshot.categories : [],
      'category'
    )
    const mergedSources = mergeCatalog(
      file.sources,
      Array.isArray(snapshot.sources) ? snapshot.sources : [],
      'source'
    )
    const categories = applyCatalogTombstones(
      mergedCategories.list,
      'category',
      item => file.secrets.some(secret => secret.categoryId === item.id)
    )
    const sources = applyCatalogTombstones(
      mergedSources.list,
      'source',
      item => file.secrets.some(secret => secret.sourceId === item.id)
    )

    const nextCategoryIds = new Set(categories.list.map(item => item.id))
    const nextSourceIds = new Set(sources.list.map(item => item.id))

    /**
     * 墓碑合并：删除也是一次修改，必须参与时间比较。
     *
     * - 远端墓碑比本机记录晚 → 删掉本机这条（A 机删除，B 机跟着删）
     * - 本机墓碑比远端记录晚 → 不接收远端这条（否则删了又被同步回来，就是本次的 bug）
     * - 墓碑两端都保留，取更晚的删除时间，避免第三台离线设备把它复活
     */
    const tombstones = new Map<string, VaultSecretTombstone>()
    for (const item of file.deletedSecrets) tombstones.set(item.id, item)
    const rawTombstones = Array.isArray(snapshot.deletedSecrets) ? snapshot.deletedSecrets : []
    for (const item of rawTombstones) {
      if (!isRecord(item)) continue
      const id = typeof item.id === 'string' ? item.id : ''
      const deletedAt = typeof item.deletedAt === 'string' ? item.deletedAt : ''
      if (!id || !deletedAt) continue
      const existing = tombstones.get(id)
      if (!existing || deletedAt > existing.deletedAt) {
        tombstones.set(id, {
          id,
          name: typeof item.name === 'string' ? item.name : '',
          categoryId: typeof item.categoryId === 'string' ? item.categoryId : '',
          deletedAt
        })
      }
    }

    // 先按墓碑剔除本机记录：对端删除时间不早于本机最后修改，说明用户是在对端删的
    const secrets: VaultSecretRecord[] = []
    let removedByTombstone = 0
    for (const record of file.secrets) {
      const tomb = tombstones.get(record.id)
      if (tomb && tomb.deletedAt >= (record.updatedAt || '')) {
        removedByTombstone++
        continue
      }
      secrets.push(record)
    }

    const takenNames = new Set(secrets.map(item => `${item.categoryId}\u0000${item.name}`))
    let addedSecrets = 0
    let updatedSecrets = 0
    let skippedSecrets = 0

    for (const remote of snapshot.secrets) {
      // 长度上限与剪贴板/正则匹配口径一致：坏包不该把超大字符串塞进 vault.json
      if (!remote || typeof remote.id !== 'string' || typeof remote.value !== 'string'
        || !remote.value || remote.value.length > 4096) {
        skippedSecrets++
        continue
      }
      if (!nextCategoryIds.has(remote.categoryId) || !nextSourceIds.has(remote.sourceId)) {
        // 引用了本机不存在（且没随包带过来）的分类/来源，落进去会让记录变成孤儿
        skippedSecrets++
        continue
      }
      const index = secrets.findIndex(item => item.id === remote.id)
      const record = this.toSyncRecord(remote, key)
      const tomb = tombstones.get(remote.id)
      if (tomb && tomb.deletedAt >= (remote.updatedAt || '')) {
        // 对端（或本机）删除时间不早于这版内容：删除优先，不复活
        skippedSecrets++
        continue
      }
      if (index >= 0) {
        if (remote.updatedAt > secrets[index].updatedAt) {
          secrets[index] = record
          // 内容比墓碑新，说明删除之后又被改过：墓碑失效，清掉
          tombstones.delete(remote.id)
          updatedSecrets++
        } else {
          skippedSecrets++
        }
        continue
      }
      // 远端这条比墓碑新（删除后重建了同 id，正常不会发生），墓碑同样失效
      if (tomb) tombstones.delete(remote.id)
      const slot = `${record.categoryId}\u0000${record.name}`
      if (takenNames.has(slot)) {
        skippedSecrets++
        continue
      }
      takenNames.add(slot)
      secrets.push(record)
      addedSecrets++
    }

    // 剪贴板检测偏好跟着一起同步：它决定「复制密钥时会不会弹窗」，换机后行为要一致
    const watchEnabled = snapshot.clipboardWatchEnabled === true
    const alwaysOnTop = snapshot.clipboardModalAlwaysOnTop === true
    const onTopMs = normalizeOnTopMs(snapshot.clipboardModalOnTopMs)
    const prefsChanged = watchEnabled !== file.clipboardWatchEnabled
      || alwaysOnTop !== file.clipboardModalAlwaysOnTop
      || onTopMs !== file.clipboardModalOnTopMs

    const changed = mergedCategories.added > 0 || mergedSources.added > 0
      || mergedCategories.updated > 0 || mergedSources.updated > 0
      || categories.removed > 0 || sources.removed > 0
      || addedSecrets > 0 || updatedSecrets > 0 || removedByTombstone > 0 || prefsChanged

    // 墓碑也要落盘：合并进来的「对端删除」必须留在本机，否则下一轮又会被旧包复活
    const nextTombstones = pruneTombstones([...tombstones.values()])
    const tombstoneKey = (list: VaultSecretTombstone[]): string =>
      list.map(item => `${item.id}@${item.deletedAt}`).sort().join('|')
    const tombstonesChanged = tombstoneKey(nextTombstones) !== tombstoneKey(file.deletedSecrets)

    // 目录墓碑同样要落盘：合并进来的「对端删除」必须留在本机
    const nextCatalogTombstones = pruneCatalogTombstones([...catalogTombstones.values()])
    const catalogTombstoneKey = (list: VaultCatalogTombstone[]): string =>
      list.map(item => `${item.kind}:${item.id}@${item.deletedAt}`).sort().join('|')
    const catalogChanged = catalogTombstoneKey(nextCatalogTombstones) !== catalogTombstoneKey(file.deletedCatalog)

    if (changed || tombstonesChanged || catalogChanged) {
      this.syncCache = null
      await this.writeFile({
        ...file,
        categories: categories.list,
        sources: sources.list,
        secrets,
        deletedSecrets: nextTombstones,
        deletedCatalog: nextCatalogTombstones,
        clipboardWatchEnabled: watchEnabled,
        clipboardModalAlwaysOnTop: alwaysOnTop,
        clipboardModalOnTopMs: onTopMs
      })
    }
    return {
      addedSecrets,
      updatedSecrets,
      skippedSecrets,
      deletedSecrets: removedByTombstone,
      addedCategories: mergedCategories.added,
      updatedCategories: mergedCategories.updated,
      addedSources: mergedSources.added,
      updatedSources: mergedSources.updated
    }
  }

  /** 同步包里的单条密钥 → 落盘记录（重新用本机主密钥加密） */
  private toSyncRecord(remote: VaultSyncSecret, key: string): VaultSecretRecord {
    const check = remote.lastCheck ? normalizeCheck(remote.lastCheck) : undefined
    return {
      id: remote.id,
      name: remote.name,
      categoryId: remote.categoryId,
      sourceId: remote.sourceId,
      note: typeof remote.note === 'string' ? remote.note : '',
      createdAt: remote.createdAt || new Date().toISOString(),
      updatedAt: remote.updatedAt || new Date().toISOString(),
      encrypted: encryptSecretValue(remote.value, key),
      ...(remote.pattern ? { pattern: remote.pattern } : {}),
      ...(check ? { lastCheck: check } : {})
    }
  }
}

export const vaultStore = new VaultStore()
