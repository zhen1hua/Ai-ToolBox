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
  isValidPattern,
  isValidSecretName,
  type VaultCategory,
  type VaultSecret,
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
}

function emptyFile(): VaultFile {
  return {
    version: 1,
    categories: PRESET_CATEGORIES.map(item => ({ ...item })),
    sources: PRESET_SOURCES.map(item => ({ ...item })),
    secrets: [],
    clipboardWatchEnabled: false
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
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
  if (Array.isArray(raw.sources)) {
    base.sources = (raw.sources as unknown[]).filter(isRecord).map(item => ({
      id: String(item.id ?? ''),
      name: String(item.name ?? ''),
      builtin: item.builtin === true,
      hidden: item.hidden === true,
      url: typeof item.url === 'string' ? item.url : undefined,
      note: typeof item.note === 'string' ? item.note : undefined,
      pattern: typeof item.pattern === 'string' && item.pattern.length > 0 && item.pattern.length <= 512 ? item.pattern : undefined,
      order: typeof item.order === 'number' ? item.order : 999
    })).filter(item => item.id && item.name)
  }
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
      pattern: typeof item.pattern === 'string' && item.pattern.length > 0 && item.pattern.length <= 512 ? item.pattern : undefined
    })).filter(item => item.id && item.name && item.encrypted)
  }
  base.clipboardWatchEnabled = raw.clipboardWatchEnabled === true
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

  async addSource(input: { name: unknown; url?: string; note?: string }): Promise<VaultSource> {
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
      order: Math.max(0, ...file.sources.map(item => item.order)) + 10
    }
    await this.writeFile({ ...file, sources: [...file.sources, source] })
    return source
  }

  async updateSource(id: string, patch: { name?: unknown; url?: unknown; hidden?: unknown; note?: unknown }): Promise<VaultSource> {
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
    const updated: VaultSource = {
      ...old,
      name,
      url: patch.url === undefined ? old.url : cleanOptional(patch.url),
      note: patch.note === undefined ? old.note : cleanOptional(patch.note),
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
   */
  async matchSecretPattern(candidate: string): Promise<{ sourceId: string; sourceName: string; categoryId: string; scope: 'source' | 'secret' } | null> {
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
    // 再按来源级规则匹配
    for (const source of file.sources) {
      if (!source.pattern || source.hidden) continue
      try {
        if (!new RegExp(source.pattern).test(candidate)) continue
        const firstSecret = file.secrets.find(item => item.sourceId === source.id)
        return {
          sourceId: source.id,
          sourceName: source.name,
          categoryId: firstSecret?.categoryId ?? file.categories.find(item => !item.hidden)?.id ?? '',
          scope: 'source'
        }
      } catch {
        // 非法正则跳过
      }
    }
    return null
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
