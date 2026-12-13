/**
 * 应用锁（本地密码）：守住「配过大模型之后」的那些功能。
 *
 * 设计取舍：
 * - 密码不做密钥派生源，只做门禁。密钥库本身有独立主密钥（系统钥匙串），
 *   所以改密码/重置密码不会让既有数据解不开。
 * - 密码与恢复码都只存 scrypt 哈希 + 随机盐，整包再用系统加密封一层。
 *   文件放 userData/app-lock.dat，不放备份目录、不进设置同步。
 * - 系统钥匙串不可用（如 Linux 没有密钥环）时退回「机器密钥」AES-GCM：
 *   key = scrypt(本机 machineId + 固定盐)。文件被拷到别的机器解不开，
 *   比退回明文好，同时避免 Linux 用户完全用不了这个功能。
 * - 没有短信/邮箱，找回只靠设置密码时生成的恢复码；恢复码用一次即换新。
 *   恢复码也丢了，只能「重置应用锁」——渲染层会同时清掉 AI 配置里的密钥
 *   和密钥库的密钥值，避免「重置 = 零成本绕过」。
 * - 「输一次管多久」只按 lastUnlockAt 判定：重启后仍在有效期内仍视为已解锁。
 * - 会话口令在免输期内会以系统加密存一份到 app-lock-session.dat
 *   （见 session-secret-store），让「一天输一次」也覆盖重启后的加密同步。
 *   系统加密不可用、或免输时长设为 0 时不落盘，行为退回纯内存。
 */
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { app } from 'electron'
import {
  generateRecoveryCode,
  isValidRecoveryCode,
  normalizeRecoveryCode,
  validateAppLockPassword
} from '@shared/app-lock-password'
import type { AppLockActionResult, AppLockStatus } from '@shared/types/app-lock'
import { getPasswordEncryptionUnavailableReason, resolveSafeStorage } from '../cloud/storage-config-secrets'
import { machineId } from '../electron/machine-id'
import {
  clearSessionSecret,
  loadSessionSecret,
  saveSessionSecret,
  type SessionSecretStoreOptions
} from './session-secret-store'

const DATA_FILE = 'app-lock.dat'
const SKIPPED_FILE = 'app-lock-skipped.flag'
const ENVELOPE_VERSION = 1
const SCRYPT_COST = { N: 16384, r: 8, p: 1 }
const KEY_LENGTH = 32
const SALT_BYTES = 16
const IV_BYTES = 12

/**
 * 失败退避：前 4 次可以直接重试，第 5 次起开始冷却，之后每次失败冷却翻档，
 * 封顶 15 分钟。参考 Bitwarden/Sigil 这类成熟应用锁的做法 ——
 * 既能挡住连点尝试，又不会把「手抖输错一次」的用户卡半天。
 */
const FREE_ATTEMPTS = 4
const ATTEMPT_COOLDOWNS_MS = [30_000, 60_000, 120_000, 300_000, 900_000]

/**
 * 「输一次密码管多久」的可选档位（分钟）。
 * 0 表示每次启动都要输；默认一天——用户的原话就是「默认每天需输入一次」。
 */
export const APP_LOCK_UNLOCK_DURATIONS = [0, 60, 480, 1440, 10080, 43200] as const
export const APP_LOCK_DEFAULT_UNLOCK_MINUTES = 1440
const MAX_UNLOCK_MINUTES = 365 * 24 * 60

interface StoredLock {
  v: 1
  password: { salt: string; hash: string }
  recovery: { salt: string; hash: string }
  createdAt: string
  updatedAt: string
  failures: number
  cooldownRound: number
  lockedUntil: number
  /** 解锁后多少分钟内免输密码 */
  unlockDurationMinutes: number
  /** 最近一次输入正确密码的时间戳；0 表示已手动锁定 */
  lastUnlockAt: number
}

interface Envelope {
  v: number
  cipher: 'safeStorage' | 'machine'
  data: string
}

function scryptHash(secret: string, salt: Buffer): Buffer {
  return crypto.scryptSync(secret, salt, KEY_LENGTH, SCRYPT_COST)
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseStoredLock(raw: unknown): StoredLock | null {
  if (!isRecord(raw)) return null
  const password = raw.password
  const recovery = raw.recovery
  if (!isRecord(password) || typeof password.salt !== 'string' || typeof password.hash !== 'string') return null
  return {
    v: 1,
    password: { salt: password.salt, hash: password.hash },
    recovery: isRecord(recovery) && typeof recovery.salt === 'string' && typeof recovery.hash === 'string'
      ? { salt: recovery.salt, hash: recovery.hash }
      : { salt: '', hash: '' },
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    failures: typeof raw.failures === 'number' && Number.isFinite(raw.failures) ? Math.max(0, Math.floor(raw.failures)) : 0,
    cooldownRound: typeof raw.cooldownRound === 'number' && Number.isFinite(raw.cooldownRound) ? Math.max(0, Math.floor(raw.cooldownRound)) : 0,
    lockedUntil: typeof raw.lockedUntil === 'number' && Number.isFinite(raw.lockedUntil) ? raw.lockedUntil : 0,
    unlockDurationMinutes: typeof raw.unlockDurationMinutes === 'number' && Number.isFinite(raw.unlockDurationMinutes)
      ? Math.min(MAX_UNLOCK_MINUTES, Math.max(0, Math.floor(raw.unlockDurationMinutes)))
      : APP_LOCK_DEFAULT_UNLOCK_MINUTES,
    lastUnlockAt: typeof raw.lastUnlockAt === 'number' && Number.isFinite(raw.lastUnlockAt) ? Math.max(0, raw.lastUnlockAt) : 0
  }
}

export class AppLockService {
  /** 本次进程内是否已解锁；重启（新进程）即回到 false */
  private sessionUnlocked = false

  /**
   * 解锁会话里的主口令（内存缓存）。
   *
   * 这是「一个口令两用」的关键：应用锁密码既是本地门禁，也是密钥库跨设备
   * 同步、加密备份的端到端加密口令。口令在 setup / unlock / changePassword /
   * recover 成功的那一刻进内存，lock / disable / reset 即清除。
   *
   * 重启后若仍在免输期内，会从 app-lock-session.dat 把口令捞回来
   * （系统加密保护，过期即删）。撑不到就返回 null，同步暂停并提示重新输入。
   */
  private sessionPassword: string | null = null

  /** 是否已经从磁盘尝试过恢复会话口令；只做一次，避免每轮状态查询都读盘 */
  private sessionRestoreAttempted = false

  /** 取解锁会话缓存的主口令，供备份/同步加密使用；未解锁或已锁定返回 null */
  getSessionPassword(): string | null {
    // 只在还没尝试过恢复时读盘：锁定状态下每轮同步都会问一次，别每次都去解一遍锁文件
    if (!this.sessionPassword && !this.sessionRestoreAttempted) {
      this.restoreSessionPassword(this.readStored())
    }
    return this.sessionPassword
  }

  constructor(
    private readonly dir?: string,
    private readonly sessionOptions: SessionSecretStoreOptions = {}
  ) {}

  private get filePath(): string {
    return path.join(this.dir ?? app.getPath('userData'), DATA_FILE)
  }

  private get skippedPath(): string {
    return path.join(this.dir ?? app.getPath('userData'), SKIPPED_FILE)
  }

  /** 用户主动关掉过应用锁：不再自动强制设置密码 */
  hasSkippedAutoPrompt(): boolean {
    try {
      return fs.existsSync(this.skippedPath)
    } catch {
      return false
    }
  }

  private markSkippedAutoPrompt(): void {
    try {
      fs.writeFileSync(this.skippedPath, new Date().toISOString(), 'utf8')
    } catch (error) {
      console.warn('[app-lock] 记录「已主动关闭」失败:', error)
    }
  }

  private clearSkippedAutoPrompt(): void {
    try {
      fs.rmSync(this.skippedPath, { force: true })
    } catch {
      /* 删不掉不影响主流程 */
    }
  }

  private readStored(): StoredLock | null {
    let envelopeRaw: string
    try {
      envelopeRaw = fs.readFileSync(this.filePath, 'utf8')
    } catch {
      return null
    }
    let envelope: Envelope
    try {
      envelope = JSON.parse(envelopeRaw) as Envelope
    } catch {
      console.warn('[app-lock] 锁文件不是合法 JSON，按未设置处理')
      return null
    }
    if (!isRecord(envelope) || typeof envelope.data !== 'string') return null
    let payload: string | null = null
    try {
      payload = this.open(envelope)
    } catch (error) {
      console.warn('[app-lock] 锁文件解不开，按未设置处理:', error)
      return null
    }
    if (!payload) return null
    try {
      return parseStoredLock(JSON.parse(payload))
    } catch {
      return null
    }
  }

  private writeStored(stored: StoredLock): void {
    const payload = JSON.stringify(stored)
    const envelope = this.seal(payload)
    const dir = path.dirname(this.filePath)
    fs.mkdirSync(dir, { recursive: true })
    const tmp = `${this.filePath}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(envelope), 'utf8')
    fs.renameSync(tmp, this.filePath)
  }

  private machineKey(): Buffer {
    // machineId 缺失时（极少见）退回固定串，仍能跑通，只是加密强度下降
    const seed = machineId() || 'xiaoma-guohe-fallback'
    return crypto.scryptSync(seed, 'xiaoma-guohe/app-lock/v1', KEY_LENGTH, SCRYPT_COST)
  }

  /** 用系统加密；不可用时用机器密钥，返回实际使用的方案 */
  private seal(payload: string): Envelope {
    const store = resolveSafeStorage()
    const reason = getPasswordEncryptionUnavailableReason(store)
    if (!reason && store) {
      try {
        return { v: ENVELOPE_VERSION, cipher: 'safeStorage', data: store.encryptString(payload).toString('base64') }
      } catch (error) {
        console.warn('[app-lock] 系统加密失败，改用机器密钥:', error)
      }
    }
    const iv = crypto.randomBytes(IV_BYTES)
    const cipher = crypto.createCipheriv('aes-256-gcm', this.machineKey(), iv)
    const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      v: ENVELOPE_VERSION,
      cipher: 'machine',
      data: Buffer.concat([iv, tag, encrypted]).toString('base64')
    }
  }

  private open(envelope: Envelope): string | null {
    const raw = Buffer.from(envelope.data, 'base64')
    if (envelope.cipher === 'safeStorage') {
      const store = resolveSafeStorage()
      const reason = getPasswordEncryptionUnavailableReason(store)
      if (reason || !store) {
        throw new Error(`系统加密当前不可用：${reason || '未知原因'}`)
      }
      return store.decryptString(raw)
    }
    if (envelope.cipher === 'machine') {
      if (raw.length <= IV_BYTES + 16) throw new Error('锁文件内容不完整')
      const iv = raw.subarray(0, IV_BYTES)
      const tag = raw.subarray(IV_BYTES, IV_BYTES + 16)
      const body = raw.subarray(IV_BYTES + 16)
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.machineKey(), iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
    }
    throw new Error('未知的锁文件加密方式')
  }

  /**
   * 是否处于解锁状态。
   * - 没设密码：永远解锁
   * - 免输时长为 0：只在本次进程会话内有效
   * - 否则按 lastUnlockAt + 时长判断（重启后仍在有效期内就不用再输）
   */
  private isUnlocked(stored: StoredLock | null): boolean {
    if (!stored) return true
    if (stored.unlockDurationMinutes <= 0) return this.sessionUnlocked
    if (this.sessionUnlocked && !stored.lastUnlockAt) return true
    const deadline = stored.lastUnlockAt + stored.unlockDurationMinutes * 60_000
    return Date.now() < deadline
  }

  /** 会话口令缓存用的参数：目录 + 测试替身 */
  private sessionStoreOptions(): SessionSecretStoreOptions {
    return { ...this.sessionOptions, dir: this.dir }
  }

  /**
   * 免输期内重启时把口令从磁盘捞回来。
   *
   * 只尝试一次：手动锁定会删掉缓存文件，锁后每轮状态查询都去读一遍纯属浪费。
   * 恢复条件严格对齐 isUnlocked —— 过期、已锁定、免输时长 0 都不恢复，
   * 也就不会出现「锁了还能解密」的漏洞。
   */
  private restoreSessionPassword(stored: StoredLock | null): void {
    if (this.sessionRestoreAttempted || this.sessionPassword) return
    this.sessionRestoreAttempted = true
    if (!stored || !this.isUnlocked(stored)) return
    const restored = loadSessionSecret(this.sessionStoreOptions())
    if (restored) this.sessionPassword = restored
  }

  /**
   * 把口令写进 / 移出磁盘缓存。
   * 免输时长 0、没有口令、没有锁文件时一律删除 —— 这三种情况都不该留副本。
   */
  private persistSessionPassword(password: string | null, stored: StoredLock | null): void {
    if (!password || !stored || stored.unlockDurationMinutes <= 0) {
      clearSessionSecret(this.dir)
      return
    }
    const expiresAt = stored.lastUnlockAt + stored.unlockDurationMinutes * 60_000
    saveSessionSecret(password, expiresAt, this.sessionStoreOptions())
  }

  /** 锁定 / 关闭 / 重置：口令既出内存也出磁盘 */
  private dropSessionPassword(): void {
    this.sessionPassword = null
    clearSessionSecret(this.dir)
  }

  private buildStatus(stored: StoredLock | null): AppLockStatus {
    // 免输期内重启：先把缓存的会话口令捞回来，unlockedForSync 才是真实值
    this.restoreSessionPassword(stored)
    const hasPassword = stored !== null
    const now = Date.now()
    const cooldownMs = stored && stored.lockedUntil > now ? stored.lockedUntil - now : 0
    return {
      hasPassword,
      unlocked: this.isUnlocked(stored),
      // 同步口令可用性 = 内存里有口令（本会话输过，或免输期内从磁盘恢复成功）
      unlockedForSync: this.sessionPassword !== null,
      hasRecoveryCode: !!stored?.recovery.hash,
      ...(stored?.updatedAt ? { updatedAt: stored.updatedAt } : {}),
      cooldownMs,
      remainingAttempts: Math.max(0, FREE_ATTEMPTS - (stored?.failures ?? 0)),
      unlockDurationMinutes: stored?.unlockDurationMinutes ?? APP_LOCK_DEFAULT_UNLOCK_MINUTES,
      autoPromptDismissed: !hasPassword && this.hasSkippedAutoPrompt()
    }
  }

  status(): AppLockStatus {
    return this.buildStatus(this.readStored())
  }

  private fail(stored: StoredLock, code: 'wrong-password' | 'invalid-recovery', message: string): AppLockActionResult {
    const failures = stored.failures + 1
    const next: StoredLock = {
      ...stored,
      failures,
      cooldownRound: stored.cooldownRound + 1,
      updatedAt: new Date().toISOString()
    }
    if (failures > FREE_ATTEMPTS) {
      const index = Math.min(failures - FREE_ATTEMPTS - 1, ATTEMPT_COOLDOWNS_MS.length - 1)
      next.lockedUntil = Date.now() + ATTEMPT_COOLDOWNS_MS[index]
    }
    try {
      this.writeStored(next)
    } catch (error) {
      console.warn('[app-lock] 记录失败次数时写盘失败:', error)
    }
    const status = this.buildStatus(next)
    const suffix = status.cooldownMs > 0
      ? `，请 ${Math.ceil(status.cooldownMs / 1000)} 秒后再试`
      : `，还可尝试 ${status.remainingAttempts} 次`
    return { ok: false, code, message: `${message}${suffix}`, status }
  }

  /** 校验密码（不改解锁状态，供「验证后才能操作」的流程复用） */
  private checkPassword(stored: StoredLock, password: string): boolean {
    const salt = Buffer.from(stored.password.salt, 'base64')
    const expected = Buffer.from(stored.password.hash, 'base64')
    return safeEqual(scryptHash(password, salt), expected)
  }

  setup(password: string): AppLockActionResult {
    const existing = this.readStored()
    if (existing) {
      return { ok: false, code: 'already-configured', message: '已经设置过应用锁密码', status: this.buildStatus(existing) }
    }
    const validation = validateAppLockPassword(password)
    if (!validation.ok) {
      return { ok: false, code: 'weak-password', message: '密码不符合要求', status: this.buildStatus(null) }
    }
    const recoveryCode = generateRecoveryCode()
    const now = new Date().toISOString()
    const stored: StoredLock = {
      v: 1,
      password: this.hashSecret(password),
      recovery: this.hashSecret(normalizeRecoveryCode(recoveryCode)),
      createdAt: now,
      updatedAt: now,
      failures: 0,
      cooldownRound: 0,
      lockedUntil: 0,
      unlockDurationMinutes: APP_LOCK_DEFAULT_UNLOCK_MINUTES,
      lastUnlockAt: Date.now()
    }
    this.writeStored(stored)
    this.sessionUnlocked = true
    // 主口令进内存会话：从此刻起，密钥库同步/加密备份可用它做端到端加密
    this.sessionPassword = password
    // 免输期内允许从磁盘恢复（时长 0 时 persist 内部会直接跳过并删缓存）
    this.persistSessionPassword(password, stored)
    this.clearSkippedAutoPrompt()
    return { ok: true, status: this.buildStatus(stored), recoveryCode }
  }

  private hashSecret(secret: string): { salt: string; hash: string } {
    const salt = crypto.randomBytes(SALT_BYTES)
    return { salt: salt.toString('base64'), hash: scryptHash(secret, salt).toString('base64') }
  }

  unlock(password: string): AppLockActionResult {
    const stored = this.readStored()
    if (!stored) {
      this.sessionUnlocked = true
      return { ok: true, status: this.buildStatus(null) }
    }
    if (stored.lockedUntil > Date.now()) {
      const status = this.buildStatus(stored)
      return {
        ok: false,
        code: 'cooldown',
        message: `尝试次数过多，请 ${Math.ceil(status.cooldownMs / 1000)} 秒后再试`,
        status
      }
    }
    if (typeof password !== 'string' || !this.checkPassword(stored, password)) {
      return this.fail(stored, 'wrong-password', '密码不正确')
    }
    const next: StoredLock = {
      ...stored,
      failures: 0,
      cooldownRound: 0,
      lockedUntil: 0,
      lastUnlockAt: Date.now()
    }
    try {
      this.writeStored(next)
    } catch (error) {
      // 写盘失败不阻断解锁，本次会话仍然可用；重启后会重新要求输入
      console.warn('[app-lock] 记录解锁时间时写盘失败:', error)
    }
    this.sessionUnlocked = true
    this.sessionPassword = password
    this.persistSessionPassword(password, next)
    return { ok: true, status: this.buildStatus(next) }
  }

  lock(): AppLockStatus {
    this.sessionUnlocked = false
    // 手动锁定 = 数据不出门：口令既出内存也出磁盘，加密同步/备份随即暂停
    this.dropSessionPassword()
    const stored = this.readStored()
    if (stored) {
      // 手动锁定（或快捷键锁定）要立刻生效，所以把持久化的解锁时间一起清掉
      const next: StoredLock = { ...stored, lastUnlockAt: 0 }
      try {
        this.writeStored(next)
      } catch (error) {
        console.warn('[app-lock] 手动锁定时写盘失败:', error)
        return this.buildStatus({ ...next, unlockDurationMinutes: 0 })
      }
      return this.buildStatus(next)
    }
    return this.buildStatus(null)
  }

  /** 修改「输一次密码管多久」。0 = 每次启动都要输；默认一天。 */
  setUnlockDuration(minutes: number): AppLockActionResult {
    const stored = this.readStored()
    if (!stored) {
      return { ok: false, code: 'not-configured', message: '还没有设置应用锁密码', status: this.buildStatus(null) }
    }
    const normalized = Number(minutes)
    if (!Number.isFinite(normalized) || normalized < 0 || normalized > MAX_UNLOCK_MINUTES) {
      return { ok: false, code: 'unknown', message: '免输时长不在允许范围内', status: this.buildStatus(stored) }
    }
    const next: StoredLock = {
      ...stored,
      unlockDurationMinutes: Math.floor(normalized),
      // 从改设置的这一刻重新计时，避免「改短之后立刻过期」的割裂感
      lastUnlockAt: this.sessionUnlocked ? Date.now() : stored.lastUnlockAt,
      updatedAt: new Date().toISOString()
    }
    this.writeStored(next)
    // 时长改短要立刻收紧缓存有效期；改成 0 时 persist 会直接删掉缓存
    this.persistSessionPassword(this.sessionPassword, next)
    return { ok: true, status: this.buildStatus(next) }
  }

  changePassword(oldPassword: string, newPassword: string): AppLockActionResult {
    const stored = this.readStored()
    if (!stored) {
      return { ok: false, code: 'not-configured', message: '还没有设置应用锁密码', status: this.buildStatus(null) }
    }
    if (stored.lockedUntil > Date.now()) {
      const status = this.buildStatus(stored)
      return { ok: false, code: 'cooldown', message: `尝试次数过多，请 ${Math.ceil(status.cooldownMs / 1000)} 秒后再试`, status }
    }
    if (typeof oldPassword !== 'string' || !this.checkPassword(stored, oldPassword)) {
      return this.fail(stored, 'wrong-password', '原密码不正确')
    }
    const validation = validateAppLockPassword(newPassword)
    if (!validation.ok) {
      return { ok: false, code: 'weak-password', message: '新密码不符合要求', status: this.buildStatus(stored) }
    }
    const next: StoredLock = {
      ...stored,
      password: this.hashSecret(newPassword),
      updatedAt: new Date().toISOString(),
      failures: 0,
      cooldownRound: 0,
      lockedUntil: 0
    }
    this.writeStored(next)
    this.sessionUnlocked = true
    // 换成新主口令：本机数据用主密钥加密、不受影响；下次同步会用新口令
    // 重新封印上传覆盖云端。其他设备需改成同一新密码才能解密新数据。
    this.sessionPassword = newPassword
    // 缓存必须跟着换，否则重启后会拿着旧口令去解新包，只会得到 invalid
    this.persistSessionPassword(newPassword, next)
    return { ok: true, status: this.buildStatus(next) }
  }

  /**
   * 忘记密码：用恢复码换新密码。成功后恢复码立即作废并生成新的
   * （旧码对应的哈希已被覆盖），返回的新码必须让用户重新保存。
   */
  recover(recoveryCode: string, newPassword: string): AppLockActionResult {
    const stored = this.readStored()
    if (!stored) {
      return { ok: false, code: 'not-configured', message: '还没有设置应用锁密码', status: this.buildStatus(null) }
    }
    if (stored.lockedUntil > Date.now()) {
      const status = this.buildStatus(stored)
      return { ok: false, code: 'cooldown', message: `尝试次数过多，请 ${Math.ceil(status.cooldownMs / 1000)} 秒后再试`, status }
    }
    if (!stored.recovery.hash || !isValidRecoveryCode(recoveryCode)) {
      return this.fail(stored, 'invalid-recovery', '恢复码格式不正确')
    }
    const salt = Buffer.from(stored.recovery.salt, 'base64')
    const expected = Buffer.from(stored.recovery.hash, 'base64')
    const actual = scryptHash(normalizeRecoveryCode(recoveryCode), salt)
    if (!safeEqual(actual, expected)) {
      return this.fail(stored, 'invalid-recovery', '恢复码不正确')
    }
    const validation = validateAppLockPassword(newPassword)
    if (!validation.ok) {
      return { ok: false, code: 'weak-password', message: '新密码不符合要求', status: this.buildStatus(stored) }
    }
    const nextRecoveryCode = generateRecoveryCode()
    const next: StoredLock = {
      ...stored,
      password: this.hashSecret(newPassword),
      recovery: this.hashSecret(normalizeRecoveryCode(nextRecoveryCode)),
      updatedAt: new Date().toISOString(),
      failures: 0,
      cooldownRound: 0,
      lockedUntil: 0
    }
    this.writeStored(next)
    this.sessionUnlocked = true
    this.sessionPassword = newPassword
    this.persistSessionPassword(newPassword, next)
    return { ok: true, status: this.buildStatus(next), recoveryCode: nextRecoveryCode }
  }

  /** 重新生成恢复码（需要当前密码确认） */
  regenerateRecovery(password: string): AppLockActionResult {
    const stored = this.readStored()
    if (!stored) {
      return { ok: false, code: 'not-configured', message: '还没有设置应用锁密码', status: this.buildStatus(null) }
    }
    if (stored.lockedUntil > Date.now()) {
      const status = this.buildStatus(stored)
      return { ok: false, code: 'cooldown', message: `尝试次数过多，请 ${Math.ceil(status.cooldownMs / 1000)} 秒后再试`, status }
    }
    if (typeof password !== 'string' || !this.checkPassword(stored, password)) {
      return this.fail(stored, 'wrong-password', '密码不正确')
    }
    const recoveryCode = generateRecoveryCode()
    const next: StoredLock = {
      ...stored,
      recovery: this.hashSecret(normalizeRecoveryCode(recoveryCode)),
      updatedAt: new Date().toISOString(),
      failures: 0,
      cooldownRound: 0,
      lockedUntil: 0
    }
    this.writeStored(next)
    return { ok: true, status: this.buildStatus(next), recoveryCode }
  }

  /** 关闭应用锁（需要当前密码）。数据不动，只是不再拦。 */
  disable(password: string): AppLockActionResult {
    const stored = this.readStored()
    if (!stored) {
      return { ok: false, code: 'not-configured', message: '还没有设置应用锁密码', status: this.buildStatus(null) }
    }
    if (typeof password !== 'string' || !this.checkPassword(stored, password)) {
      return this.fail(stored, 'wrong-password', '密码不正确')
    }
    this.removeFile()
    // 记下来：用户是明确关掉锁的，不要下次一配模型又强制弹回去
    this.markSkippedAutoPrompt()
    this.sessionUnlocked = true
    // 关闭应用锁 = 移除主口令：密钥库端到端同步加密随之失效（无口令可派生）。
    // 要恢复加密同步，需重新设置应用锁密码。本机数据不受影响（用主密钥加密）。
    this.dropSessionPassword()
    return { ok: true, status: this.buildStatus(null) }
  }

  /**
   * 重置应用锁：忘密码且恢复码也丢了时的最后出路。
   * 调用方（渲染层）必须先清掉 AI 配置里的密钥与密钥库密钥值 ——
   * 否则「重置」等于零成本绕过密码。
   */
  reset(confirmText: string): AppLockActionResult {
    if (typeof confirmText !== 'string' || confirmText.trim().toUpperCase() !== 'RESET') {
      return { ok: false, code: 'confirm-mismatch', message: '确认词不正确', status: this.status() }
    }
    const existed = this.readStored() !== null
    this.removeFile()
    this.sessionUnlocked = true
    // 重置 = 清掉主口令：云端用旧口令封印的数据将无法解密（拿不到旧密码派生旧钥匙），
    // 需重新设密码后用新口令重新上传。本机密钥值已由渲染层在重置前清空。
    this.dropSessionPassword()
    return { ok: true, status: this.buildStatus(null) }
  }

  private removeFile(): void {
    try {
      fs.rmSync(this.filePath, { force: true })
    } catch (error) {
      throw new Error(`删除应用锁文件失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export const appLockService = new AppLockService()
