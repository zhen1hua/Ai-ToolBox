/**
 * 免输期内的同步口令缓存（可逆，靠系统加密保护）。
 *
 * 为什么需要它：应用锁的「输一次管多久」记在 app-lock.dat 的 lastUnlockAt 里，
 * 而加密同步（密钥库整包、含密钥的配置包）需要口令原文。口令原先只在内存里，
 * 于是「免输期内重启」会出现一个割裂状态 —— 界面显示已解锁，同步却因拿不到
 * 口令而暂停并要求再输一次，用户一天要输好几次。
 *
 * 这里把口令以系统加密（Windows DPAPI / safeStorage）存一份到
 * userData/app-lock-session.dat，只在免输期内可读；免输到期、手动锁定、
 * 关闭或重置应用锁时立即删除。
 *
 * 安全边界（如实记录，别再写回「口令绝不落盘」的说法）：
 * - 这是**可逆**密文：同一操作系统的同一账户下的程序可以解开它，等价于拿到
 *   同步口令（进而解开云端同步包）。
 * - 换机器、拷硬盘、换个系统账户都解不开（DPAPI 绑定当前账户）。
 * - 保护级别与 app-lock.dat 同级：两者都是 safeStorage 信封。
 * - 系统加密不可用时**不落盘**，也不退回机器密钥 —— 宁可让用户多输一次密码。
 * - 免输时长设为 0（每次启动都要输）时同样不落盘，行为回到纯内存。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { app } from 'electron'
import {
  getPasswordEncryptionUnavailableReason,
  resolveSafeStorage
} from '../cloud/storage-config-secrets'

export const SESSION_SECRET_FILE = 'app-lock-session.dat'

const ENVELOPE_VERSION = 1

interface StoredSessionSecret {
  v: 1
  cipher: 'safeStorage'
  /** 过期时刻（毫秒时间戳）；到点即不可用并被删除 */
  expiresAt: number
  /** 系统加密后的口令（base64） */
  data: string
}

/**
 * 加解密实现。生产固定走 safeStorage；测试注入替身，
 * 免得为了跑一个单元测试去依赖真实操作系统钥匙串。
 */
export interface SessionSecretCipher {
  /** 返回 null 表示系统加密不可用，调用方必须放弃落盘 */
  seal(payload: string): string | null
  open(data: string): string
}

export interface SessionSecretStoreOptions {
  /** 覆盖目录（测试用）；默认 userData */
  dir?: string
  cipher?: SessionSecretCipher
  now?: () => number
}

const safeStorageCipher: SessionSecretCipher = {
  seal(payload) {
    const store = resolveSafeStorage()
    const reason = getPasswordEncryptionUnavailableReason(store)
    if (reason || !store) {
      // 绝不退回机器密钥：会话口令是同步数据的钥匙，降级等于把强度拉平到「拷走就能解」
      console.warn('[app-lock] 会话口令未落盘：', reason || '系统加密不可用')
      return null
    }
    try {
      return store.encryptString(payload).toString('base64')
    } catch (error) {
      console.warn('[app-lock] 会话口令加密失败，未落盘:', error)
      return null
    }
  },
  open(data) {
    const store = resolveSafeStorage()
    if (!store) throw new Error('系统加密不可用')
    return store.decryptString(Buffer.from(data, 'base64'))
  }
}

function resolvePath(dir?: string): string {
  return path.join(dir ?? app.getPath('userData'), SESSION_SECRET_FILE)
}

/**
 * 写入（或刷新）会话口令。
 * 返回 false 表示没写进去 —— 系统加密不可用、口令为空、或已过期，都不算成功。
 * 调用方不需要区分：拿不到缓存时的行为就是「要求用户输入密码」。
 */
export function saveSessionSecret(
  password: string,
  expiresAt: number,
  options: SessionSecretStoreOptions = {}
): boolean {
  if (!password) return false
  const now = (options.now ?? Date.now)()
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    clearSessionSecret(options.dir)
    return false
  }
  const sealed = (options.cipher ?? safeStorageCipher).seal(password)
  if (!sealed) {
    clearSessionSecret(options.dir)
    return false
  }
  const envelope: StoredSessionSecret = {
    v: ENVELOPE_VERSION,
    cipher: 'safeStorage',
    expiresAt,
    data: sealed
  }
  const file = resolvePath(options.dir)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(envelope), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch (error) {
    console.warn('[app-lock] 会话口令写盘失败:', error)
    return false
  }
}

/** 读取会话口令；过期 / 损坏 / 解不开都返回 null，并顺手删掉坏文件 */
export function loadSessionSecret(options: SessionSecretStoreOptions = {}): string | null {
  const file = resolvePath(options.dir)
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }

  let envelope: StoredSessionSecret
  try {
    envelope = JSON.parse(raw) as StoredSessionSecret
  } catch {
    clearSessionSecret(options.dir)
    return null
  }
  if (
    !envelope
    || envelope.v !== ENVELOPE_VERSION
    || typeof envelope.data !== 'string'
    || typeof envelope.expiresAt !== 'number'
  ) {
    clearSessionSecret(options.dir)
    return null
  }

  const now = (options.now ?? Date.now)()
  if (envelope.expiresAt <= now) {
    clearSessionSecret(options.dir)
    return null
  }

  try {
    return (options.cipher ?? safeStorageCipher).open(envelope.data) || null
  } catch (error) {
    // 换了系统账户 / 钥匙串重建 / 密文被改：一律按「没有缓存」处理，不能让它卡住启动
    console.warn('[app-lock] 会话口令解不开，按未缓存处理:', error)
    clearSessionSecret(options.dir)
    return null
  }
}

/** 立即删除会话口令缓存；文件不存在也算成功 */
export function clearSessionSecret(dir?: string): void {
  try {
    fs.rmSync(resolvePath(dir), { force: true })
  } catch {
    /* 删不掉不影响主流程：过期判定仍会拦住它 */
  }
}
