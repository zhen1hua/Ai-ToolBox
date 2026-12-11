/**
 * safeStorage 落盘密钥的「双信封」封装（本机兜底）。
 *
 * 背景：safeStorage 在 Windows 上走 Chromium os_crypt（"v10" 密文），解密密钥存在
 * userData/Local State 里，由 DPAPI 包裹。一旦 Local State 丢失/重置（换机、数据目录
 * 变动、DPAPI 主密钥失效等），之前落盘的密文全部解不开——密钥库主密钥、MySQL 密码、
 * 备份口令会一起丢，且无法恢复（3.2.41 用户实例）。
 *
 * 方案：写入时同时封两份——
 *   ss = safeStorage 加密（正常路径，系统级保护）
 *   mk = 机器密钥 AES-256-GCM（兜底路径，key = scrypt(machineId + 固定盐)）
 * machineId 存在 ~/.xiaoma-guohe/machine-id.txt，与 userData / 系统密钥状态解耦，
 * Local State 重建后仍能算出同一把机器密钥。读取时先 ss、失败再 mk。
 *
 * 安全性权衡：机器密钥对本机同用户进程可推导，防「文件被拷走」，不防本机恶意进程；
 * 与 ss 的保护叠加后强度不低于旧方案（旧方案在钥匙丢失时是彻底丢失）。
 * 旧格式（裸 base64 safeStorage blob）仍可解，读出后由调用方在下次保存时升级成信封。
 */
import * as crypto from 'node:crypto'
import { safeStorage } from 'electron'
import { machineId } from '../electron/machine-id'

/** 与 cloud/storage-config-secrets 同形状的最小 safeStorage 接口（结构化兼容） */
interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  getSelectedStorageBackend?: () => string
}

/**
 * 独立解析 safeStorage（不复用 storage-config-secrets，避免与调用方形成循环依赖）。
 * electron mock 缺导出时按不可用处理，与 resolveSafeStorage 行为一致。
 */
function resolveStore(): SafeStorageLike | null {
  try {
    const store = safeStorage as unknown as SafeStorageLike | undefined
    return store && typeof store.isEncryptionAvailable === 'function' ? store : null
  } catch {
    return null
  }
}

const ENVELOPE_VERSION = 1
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const SCRYPT_COST = { N: 16384, r: 8, p: 1 } as const
const MACHINE_SALT = 'xiaoma-guohe/storage-resilient/v1'

interface Envelope {
  v: number
  /** safeStorage 加密的 base64（正常路径） */
  ss?: string
  /** 机器密钥加密的 base64(iv|ct|tag)（兜底路径） */
  mk?: string
}

function machineKey(): Buffer {
  const seed = machineId() || 'xiaoma-guohe-fallback'
  return crypto.scryptSync(seed, MACHINE_SALT, KEY_BYTES, SCRYPT_COST)
}

function machineEncrypt(plain: string): string {
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', machineKey(), iv)
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return Buffer.concat([iv, body]).toString('base64')
}

function machineDecrypt(blob: string): string {
  const raw = Buffer.from(blob, 'base64')
  if (raw.length <= IV_BYTES + TAG_BYTES) throw new Error('机器密钥信封内容不完整')
  const iv = raw.subarray(0, IV_BYTES)
  const tag = raw.subarray(raw.length - TAG_BYTES)
  const body = raw.subarray(IV_BYTES, raw.length - TAG_BYTES)
  const decipher = crypto.createDecipheriv('aes-256-gcm', machineKey(), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
}

function trySafeStorageDecrypt(blob: string, store: SafeStorageLike | null): string {
  if (!store) throw new Error('Electron safeStorage 不可用')
  return store.decryptString(Buffer.from(blob, 'base64'))
}

export function encryptSecretEnvelope(plain: string, store: SafeStorageLike | null = resolveStore()): string {
  const envelope: Envelope = { v: ENVELOPE_VERSION, mk: machineEncrypt(plain) }
  if (store) {
    try {
      if (store.isEncryptionAvailable()) {
        envelope.ss = store.encryptString(plain).toString('base64')
      }
    } catch {
      /* ss 封装失败不影响兜底路径 */
    }
  }
  return JSON.stringify(envelope)
}

export interface SecretEnvelopeResult {
  /** 解出的明文；两个信封都解不开时为 null */
  value: string | null
  /** 解开时走的路径 */
  via?: 'ss' | 'mk' | 'legacy'
  /** 都失败时的原因（用于界面提示重新填写） */
  reason?: string
}

/**
 * 解密：优先新信封（ss → mk），旧格式（裸 base64）直接走 safeStorage。
 * 任何一路失败都不抛异常，返回 null + 原因，由调用方决定怎么降级。
 */
export function decryptSecretEnvelope(payload: string, store: SafeStorageLike | null = resolveStore()): SecretEnvelopeResult {
  const text = typeof payload === 'string' ? payload.trim() : ''
  if (!text) return { value: null, reason: '内容为空' }

  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && (parsed as Envelope).v === ENVELOPE_VERSION) {
      const envelope = parsed as Envelope
      if (envelope.ss) {
        try {
          return { value: trySafeStorageDecrypt(envelope.ss, store), via: 'ss' }
        } catch (error) {
          // ss 解不开时继续走 mk，不在这里返回
          if (!envelope.mk) {
            return { value: null, reason: error instanceof Error ? error.message : String(error) }
          }
        }
      }
      if (envelope.mk) {
        try {
          return { value: machineDecrypt(envelope.mk), via: 'mk' }
        } catch (error) {
          return { value: null, reason: error instanceof Error ? error.message : String(error) }
        }
      }
      return { value: null, reason: '信封里没有任何可解的内容' }
    }
  } catch {
    /* 不是 JSON → 按旧格式处理 */
  }

  try {
    return { value: trySafeStorageDecrypt(text, store), via: 'legacy' }
  } catch (error) {
    return { value: null, reason: error instanceof Error ? error.message : String(error) }
  }
}
