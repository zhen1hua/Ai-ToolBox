/**
 * 主进程专用的备份加密实现（PBKDF2-SHA256 + AES-256-GCM，node:crypto 同步版）。
 *
 * 与 `@shared/backup-crypto`（WebCrypto 异步版）的密文格式完全一致：
 *   enc:v1: + base64(iv(12) | ciphertext | tag(16))
 * 外层 meta：PBKDF2 / SHA-256 / 迭代次数 / salt(base64)，两边可以互相解密。
 *
 * 为什么不直接用 shared 版：Electron 打包后的主进程里，WebCrypto 的异步 AES
 * 会走进 Node 的 CipherJob，在部分环境上解密失败（甚至加密路径）会命中
 * `crypto_cipher.h` 的 `Assertion failed: errors->Empty()` 断言，整个应用
 * 直接 abort（Node bug，见 nodejs/node#42919 一类问题）。设置同步在每次
 * 启动时都会封/解同步包，等于「开机即崩」。同步 node:crypto 不经过该代码
 * 路径，失败会以普通异常抛出，由调用方兜住。
 *
 * 渲染进程（本地备份、云端备份）仍用 shared 版：那边崩溃只影响渲染进程，
 * 且浏览器/移动端没有 node:crypto 可用。
 */
import {
  createCipheriv,
  createDecipheriv,
  pbkdf2Sync,
  randomBytes
} from 'node:crypto'
import {
  BACKUP_ENCRYPTION_VERSION,
  BackupDecryptError,
  ENCRYPTED_VALUE_PREFIX,
  countSensitiveValues,
  isEncryptedValue,
  isSensitiveBackupField,
  parseJsonContainerValue
} from '@shared/backup-crypto'
import type { BackupEncryptionMeta } from '@shared/backup-crypto'

const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const DEFAULT_PBKDF2_ITERATIONS = 210_000

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 与 shared 版一致：自带 encryption 元数据的嵌套加密包，外层必须整块跳过 */
function isNestedEncryptedPackage(value: unknown): boolean {
  if (!isRecord(value)) return false
  const meta = value.encryption
  if (!isRecord(meta)) return false
  return meta.version === BACKUP_ENCRYPTION_VERSION
    && typeof meta.salt === 'string' && meta.salt.length > 0
}

interface WalkTransformOptions {
  /** 命中即交给 transform 处理（加密：敏感字段的明文；解密：enc:v1: 密文） */
  match: (field: string, child: unknown) => boolean
  transform: (value: string) => string
}

/**
 * 与 shared 版 walkAndTransform 等价的同步实现：递归就地替换字符串值，
 * 并把设置表里 type=object/array 的 JSON 字符串容器解析后递归处理、再序列化回去。
 * 返回实际处理的字段数（用于 encryption.fieldCount 与恢复时的完整性校验）。
 */
function walkAndTransform(
  node: unknown,
  options: WalkTransformOptions,
  visited: WeakSet<object>
): number {
  if (Array.isArray(node)) {
    if (visited.has(node)) return 0
    visited.add(node)
    let count = 0
    for (const item of node) count += walkAndTransform(item, options, visited)
    return count
  }
  if (!isRecord(node) || visited.has(node)) return 0
  visited.add(node)

  let count = 0
  for (const [key, child] of Object.entries(node)) {
    if (options.match(key, child)) {
      node[key] = options.transform(child as string)
      count += 1
      continue
    }
    if (isNestedEncryptedPackage(child)) continue
    const container = parseJsonContainerValue(node, key, child)
    if (container !== undefined) {
      const inner = walkAndTransform(container, options, visited)
      if (inner > 0) {
        node[key] = JSON.stringify(container)
        count += inner
      }
      continue
    }
    count += walkAndTransform(child, options, visited)
  }
  return count
}

function cloneForEncryption<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value)
    } catch {
      /* 与 shared 版一致：克隆失败交给调用方按数据错误处理 */
    }
  }
  return JSON.parse(JSON.stringify(value)) as T
}

function deriveKey(password: string, salt: Buffer, iterations: number): Buffer {
  if (!password) throw new BackupDecryptError('password-required', '请先设置备份口令')
  return pbkdf2Sync(password, salt, iterations, KEY_BYTES, 'sha256')
}

export interface EncryptedBackupResult<T> {
  data: T
  encryption: BackupEncryptionMeta | undefined
  fieldCount: number
}

/** 主进程版 encryptBackupData：密文格式与 shared 版一致，可互相解密 */
export function encryptBackupDataMain<T>(
  data: T,
  password: string,
  options: { iterations?: number; shouldEncrypt?: (field: string) => boolean } = {}
): EncryptedBackupResult<T> {
  const total = countSensitiveValues(data, options.shouldEncrypt)
  if (total === 0) {
    return { data, encryption: undefined, fieldCount: 0 }
  }
  if (!password) throw new BackupDecryptError('password-required', '请先设置备份口令')

  const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS
  const salt = randomBytes(SALT_BYTES)
  const key = deriveKey(password, salt, iterations)
  const cloned = cloneForEncryption(data)

  const fieldCount = walkAndTransform(cloned, {
    match: (field, child) => isSensitiveBackupField(field, options.shouldEncrypt)
      && typeof child === 'string' && child.length > 0 && !isEncryptedValue(child),
    transform: (plain) => {
      const iv = randomBytes(IV_BYTES)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([
        cipher.update(plain, 'utf8'),
        cipher.final(),
        cipher.getAuthTag()
      ])
      return ENCRYPTED_VALUE_PREFIX + Buffer.concat([iv, ciphertext]).toString('base64')
    }
  }, new WeakSet())

  return {
    data: cloned,
    fieldCount,
    encryption: {
      version: BACKUP_ENCRYPTION_VERSION,
      algorithm: 'AES-256-GCM',
      kdf: 'PBKDF2',
      hash: 'SHA-256',
      iterations,
      salt: salt.toString('base64'),
      iv: '',
      fieldCount
    }
  }
}

/** 主进程版 decryptBackupData：口令错误抛 BackupDecryptError('wrong-password') */
export function decryptBackupDataMain<T>(
  data: T,
  password: string,
  encryption: BackupEncryptionMeta | undefined
): T {
  if (!encryption) return data
  if (encryption.version !== BACKUP_ENCRYPTION_VERSION) {
    throw new BackupDecryptError('unsupported-encryption', `不支持的备份加密版本: ${encryption.version}`)
  }
  if (!password) throw new BackupDecryptError('password-required', '这份备份已加密，请输入备份口令')
  if (encryption.algorithm !== 'AES-256-GCM' || encryption.kdf !== 'PBKDF2' || encryption.hash !== 'SHA-256') {
    throw new BackupDecryptError('unsupported-encryption', '备份使用了不支持的加密算法')
  }
  if (typeof encryption.salt !== 'string' || !encryption.salt
    || !Number.isFinite(encryption.iterations) || encryption.iterations <= 0) {
    throw new BackupDecryptError('corrupted', '备份的加密参数无效')
  }

  const cloned = cloneForEncryption(data)

  let key: Buffer
  try {
    key = deriveKey(password, Buffer.from(encryption.salt, 'base64'), encryption.iterations)
  } catch (error) {
    if (error instanceof BackupDecryptError) throw error
    throw new BackupDecryptError('wrong-password', error instanceof Error ? error.message : String(error))
  }

  const decryptedCount = walkAndTransform(cloned, {
    match: (_field, child) => isEncryptedValue(child),
    transform: (value) => {
      const raw = value.slice(ENCRYPTED_VALUE_PREFIX.length)
      try {
        const combined = Buffer.from(raw, 'base64')
        if (combined.length <= IV_BYTES + TAG_BYTES) throw new Error('密文长度无效')
        const iv = combined.subarray(0, IV_BYTES)
        const body = combined.subarray(IV_BYTES, combined.length - TAG_BYTES)
        const tag = combined.subarray(combined.length - TAG_BYTES)
        const decipher = createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
      } catch (error) {
        throw new BackupDecryptError('wrong-password', error instanceof Error ? error.message : String(error))
      }
    }
  }, new WeakSet())

  if (typeof encryption.fieldCount === 'number' && encryption.fieldCount !== decryptedCount) {
    throw new BackupDecryptError('corrupted', '备份里的加密字段数量与记录不一致')
  }
  return cloned
}
