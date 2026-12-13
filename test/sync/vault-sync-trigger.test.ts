// @vitest-environment node

/**
 * 「打开密钥库就拉一次」的限频器。
 * 反复切窗口不该反复压 SQL 后端，所以 30 秒内只跑一轮；解锁后的补偿同步用 force 跳过。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  VAULT_SYNC_MIN_INTERVAL_MS,
  requestVaultSync,
  resetVaultSyncThrottleForTest
} from '../../src/renderer/lib/services/vault-sync-trigger'

const T0 = 1_700_000_000_000

beforeEach(() => {
  resetVaultSyncThrottleForTest()
})

describe('requestVaultSync 限频', () => {
  it('限频窗口内重复触发只跑一次', async () => {
    let calls = 0
    const run = async () => { calls += 1 }

    await requestVaultSync({ now: T0, run })
    await requestVaultSync({ now: T0 + 10_000, run })
    expect(calls).toBe(1)

    await requestVaultSync({ now: T0 + VAULT_SYNC_MIN_INTERVAL_MS, run })
    expect(calls).toBe(2)
  })

  it('force 跳过限频', async () => {
    let calls = 0
    const run = async () => { calls += 1 }

    await requestVaultSync({ now: T0, run })
    await requestVaultSync({ now: T0 + 1, force: true, run })
    expect(calls).toBe(2)
  })

  it('并发触发复用同一轮，不叠加请求', async () => {
    let calls = 0
    let release: () => void = () => undefined
    const run = () => new Promise<void>(resolve => {
      calls += 1
      release = resolve
    })

    const first = requestVaultSync({ now: T0, run })
    const second = requestVaultSync({ now: T0, run })
    expect(calls).toBe(1)

    release()
    await Promise.all([first, second])
  })

  it('执行体抛错不会卡住后续轮次', async () => {
    const failing = async () => { throw new Error('boom') }
    await requestVaultSync({ now: T0, run: failing })

    let calls = 0
    const run = async () => { calls += 1 }
    await requestVaultSync({ now: T0 + VAULT_SYNC_MIN_INTERVAL_MS, run })
    expect(calls).toBe(1)
  })
})
