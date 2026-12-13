// @vitest-environment node

/**
 * 会话口令缓存：免输期内可读、过期即删、系统加密不可用时不落盘。
 *
 * safeStorage 用替身实现（`fake:` 前缀），断言的是「怎么存、什么时候读、
 * 什么时候删」这套生命周期，而不是操作系统钥匙串本身。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const safeState = vi.hoisted(() => ({ available: true }))

vi.mock('electron', () => ({
  app: { getPath: () => process.env.XIAOMA_TEST_DIR || '' },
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

import {
  SESSION_SECRET_FILE,
  clearSessionSecret,
  loadSessionSecret,
  saveSessionSecret
} from '../../src/main/security/session-secret-store'

const NOW = Date.UTC(2026, 11, 13, 10, 0, 0)
const PASSWORD = 'Sync-Pass-123'

let dir = ''

beforeEach(() => {
  safeState.available = true
  dir = mkdtempSync(join(tmpdir(), 'xiaoma-session-secret-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('会话口令缓存生命周期', () => {
  it('写入后能在免输期内读回口令', () => {
    const ok = saveSessionSecret(PASSWORD, NOW + 60 * 60_000, { dir, now: () => NOW })
    expect(ok).toBe(true)
    expect(existsSync(join(dir, SESSION_SECRET_FILE))).toBe(true)
    expect(loadSessionSecret({ dir, now: () => NOW + 59 * 60_000 })).toBe(PASSWORD)
  })

  it('到期后读不到，并顺手删掉文件', () => {
    saveSessionSecret(PASSWORD, NOW + 60_000, { dir, now: () => NOW })
    expect(loadSessionSecret({ dir, now: () => NOW + 60_000 })).toBeNull()
    expect(existsSync(join(dir, SESSION_SECRET_FILE))).toBe(false)
  })

  it('clear 之后读不到', () => {
    saveSessionSecret(PASSWORD, NOW + 60_000, { dir, now: () => NOW })
    clearSessionSecret(dir)
    expect(loadSessionSecret({ dir, now: () => NOW })).toBeNull()
  })

  it('系统加密不可用时拒绝落盘（不退回弱加密）', () => {
    safeState.available = false
    const ok = saveSessionSecret(PASSWORD, NOW + 60_000, { dir, now: () => NOW })
    expect(ok).toBe(false)
    expect(existsSync(join(dir, SESSION_SECRET_FILE))).toBe(false)
    expect(loadSessionSecret({ dir, now: () => NOW })).toBeNull()
  })

  it('已过期的口令不会写进磁盘', () => {
    const ok = saveSessionSecret(PASSWORD, NOW - 1, { dir, now: () => NOW })
    expect(ok).toBe(false)
    expect(existsSync(join(dir, SESSION_SECRET_FILE))).toBe(false)
  })

  it('密文被改坏时按未缓存处理，并删除坏文件', () => {
    const file = join(dir, SESSION_SECRET_FILE)
    writeFileSync(file, JSON.stringify({ v: 1, cipher: 'safeStorage', expiresAt: NOW + 60_000, data: 'ZZZ' }), 'utf8')
    expect(loadSessionSecret({ dir, now: () => NOW })).toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('文件内容不是合法 JSON 时也不抛错', () => {
    const file = join(dir, SESSION_SECRET_FILE)
    writeFileSync(file, 'not-json', 'utf8')
    expect(loadSessionSecret({ dir, now: () => NOW })).toBeNull()
    expect(existsSync(file)).toBe(false)
  })

  it('落盘内容里不出现口令明文', () => {
    saveSessionSecret(PASSWORD, NOW + 60_000, { dir, now: () => NOW })
    const raw = readFileSync(join(dir, SESSION_SECRET_FILE), 'utf8')
    expect(raw).not.toContain(PASSWORD)
  })
})
