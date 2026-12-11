/**
 * 密钥值加解密。
 *
 * 加密格式来自 veil：https://github.com/pioneerdinc/veil （MIT License）
 * veil 使用 AES-256-GCM、每次随机 nonce，落盘为 hex(nonce || ciphertext || tag)。
 * 这里用 Node 内置 crypto 实现同样的格式，因此密钥值将来可被原版 veil 识别。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const NONCE_BYTES = 12
const KEY_BYTES = 32

export function generateMasterKey(): string {
  return randomBytes(KEY_BYTES).toString('hex')
}

export function isValidMasterKey(key: unknown): key is string {
  return typeof key === 'string' && /^[0-9a-fA-F]{64}$/.test(key)
}

function keyBuffer(keyHex: string): Buffer {
  if (!isValidMasterKey(keyHex)) throw new Error('主密钥格式无效，需要 64 位十六进制字符')
  return Buffer.from(keyHex, 'hex')
}

/** 加密结果是不含前缀的十六进制字符串：nonce(12B) || ciphertext || authTag(16B) */
export function encryptSecretValue(plain: string, keyHex: string): string {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', keyBuffer(keyHex), nonce)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([nonce, encrypted, cipher.getAuthTag()]).toString('hex')
}

export function decryptSecretValue(payload: string, keyHex: string): string {
  if (typeof payload !== 'string') throw new Error('密文格式无效')
  const raw = Buffer.from(payload, 'hex')
  if (raw.length <= NONCE_BYTES + 16) throw new Error('密文已损坏或长度不足')
  const nonce = raw.subarray(0, NONCE_BYTES)
  const tag = raw.subarray(raw.length - 16)
  const ciphertext = raw.subarray(NONCE_BYTES, raw.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', keyBuffer(keyHex), nonce)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}
