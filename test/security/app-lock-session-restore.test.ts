// @vitest-environment node

/**
 * 应用锁 + 会话口令缓存：免输期内重启不该再要求输入密码。
 *
 * 这里用「同一个目录造两个 AppLockService 实例」模拟进程重启 ——
 * 第一个实例写盘，第二个实例只读磁盘，能验证恢复逻辑真的是从磁盘来的。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const safeState = vi.hoisted(() => ({ available: true }))

vi.mock('electron', () => ({
  app: { getPath: () => process.env.XIAOMA_TEST_DIR || '', getVersion: () => '0.0.0' },
  safeStorage: {
    isEncryptionAvailable: () => safeState.available,
    encryptString: (plain: string) => Buffer.from(`fake:${plain}`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith('fake:')) throw new Error('cipher broken')
      return text.slice('fake:'.length)
    },
    getSelectedStorageBackend: () => 'dpapi'
  }
}))

// 机器码会写 ~/.xiaoma-guohe/machine-id.txt，测试里不需要也绝不能污染真实用户目录
vi.mock('../../src/main/electron/machine-id', () => ({
  machineId: () => 'test-machine',
  machineName: () => 'test-machine'
}))

import { AppLockService } from '../../src/main/security/app-lock-service'
import { SESSION_SECRET_FILE } from '../../src/main/security/session-secret-store'

const PASSWORD = 'SyncPass123'
const NEW_PASSWORD = 'NewPass456'

let dir = ''
const sessionFile = () => join(dir, SESSION_SECRET_FILE)

beforeEach(() => {
  safeState.available = true
  dir = mkdtempSync(join(tmpdir(), 'xiaoma-app-lock-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** 第一次输密码（默认免输一天） */
function freshLock(): AppLockService {
  const service = new AppLockService(dir)
  const result = service.setup(PASSWORD)
  expect(result.ok).toBe(true)
  return service
}

describe('免输期内重启自动恢复同步口令', () => {
  it('重启后 unlockedForSync 为 true，且拿得到原口令', () => {
    freshLock()
    expect(existsSync(sessionFile())).toBe(true)

    // 模拟进程重启：新实例只有磁盘状态，没有内存会话
    const restarted = new AppLockService(dir)
    const status = restarted.status()

    expect(status.hasPassword).toBe(true)
    expect(status.unlocked).toBe(true)
    expect(status.unlockedForSync).toBe(true)
    expect(restarted.getSessionPassword()).toBe(PASSWORD)
  })

  it('免输时长设为 0 时不落盘，重启后要求重新输入', () => {
    const service = freshLock()
    service.setUnlockDuration(0)

    expect(existsSync(sessionFile())).toBe(false)

    const restarted = new AppLockService(dir)
    expect(restarted.status().unlocked).toBe(false)
    expect(restarted.status().unlockedForSync).toBe(false)
    expect(restarted.getSessionPassword()).toBeNull()
  })

  it('手动锁定后缓存被删除，重启也不会恢复', () => {
    const service = freshLock()
    service.lock()

    expect(existsSync(sessionFile())).toBe(false)

    const restarted = new AppLockService(dir)
    expect(restarted.status().unlocked).toBe(false)
    expect(restarted.status().unlockedForSync).toBe(false)
  })

  it('免输期已过时不再恢复（文件被清掉）', () => {
    const service = freshLock()
    service.setUnlockDuration(60) // 1 小时

    const afterExpiry = new AppLockService(dir, { now: () => Date.now() + 2 * 60 * 60_000 })
    const status = afterExpiry.status()

    // 界面按真实时间仍在 1 小时内 → 已解锁；但没有可用口令
    expect(status.unlocked).toBe(true)
    expect(status.unlockedForSync).toBe(false)
    expect(existsSync(sessionFile())).toBe(false)
  })

  it('改密码后重启恢复的是新口令', () => {
    const service = freshLock()
    const changed = service.changePassword(PASSWORD, NEW_PASSWORD)
    expect(changed.ok).toBe(true)

    const restarted = new AppLockService(dir)
    expect(restarted.getSessionPassword()).toBe(NEW_PASSWORD)
  })

  it('系统加密不可用时不落盘，行为回到「需要重新输入」', () => {
    safeState.available = false
    freshLock()

    expect(existsSync(sessionFile())).toBe(false)

    safeState.available = true
    const restarted = new AppLockService(dir)
    expect(restarted.status().unlockedForSync).toBe(false)
  })

  it('关闭应用锁时连带清掉缓存', () => {
    const service = freshLock()
    const disabled = service.disable(PASSWORD)
    expect(disabled.ok).toBe(true)
    expect(existsSync(sessionFile())).toBe(false)
    expect(service.getSessionPassword()).toBeNull()
  })
})
