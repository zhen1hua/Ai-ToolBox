// @vitest-environment node

/**
 * 单条查询超时的回归测试。
 *
 * 必须用真实的 mysql2 PromiseConnection + BaseConnection.createQuery 解析参数：
 * 只断言代理传给 query() 的实参形状，无法发现「第 3 个参数被 promise 包装器丢掉」
 * 这类问题（此前 QUERY_TIMEOUT_MS 就因此完全没生效）。
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import mysql from 'mysql2/promise'
import { CLOSE_TIMEOUT_MS, closeConnection, QUERY_TIMEOUT_MS, withQueryTimeout } from '../../src/main/mysql/mysql-client'

const require = createRequire(import.meta.url)
// mysql2 的 package.json exports 不开放内部子路径，用绝对路径加载命令解析器
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const BaseConnection = require(path.join(projectRoot, 'node_modules/mysql2/lib/base/connection.js'))

interface CoreCall {
  method: 'query' | 'execute'
  args: unknown[]
}

function createProbe() {
  const calls: CoreCall[] = []
  const core = {
    config: { rowsAsArray: false, infileStreamFactory: null },
    query(...args: unknown[]) {
      calls.push({ method: 'query', args })
      const cb = args.find(arg => typeof arg === 'function')
      if (typeof cb === 'function') cb(null, [], [])
    },
    execute(...args: unknown[]) {
      calls.push({ method: 'execute', args })
      const cb = args.find(arg => typeof arg === 'function')
      if (typeof cb === 'function') cb(null, [], [])
    }
  }
  const connection = withQueryTimeout(new mysql.PromiseConnection(core as any) as any)
  const parseLast = () => {
    const call = calls[calls.length - 1]
    return {
      call,
      command: BaseConnection.createQuery(call.args[0], call.args[1], call.args[2], core.config)
    }
  }
  return { connection, calls, parseLast }
}

describe('withQueryTimeout', () => {
  it('无参数查询也带上游标超时', async () => {
    const probe = createProbe()

    await probe.connection.query('SELECT 1')

    const { command } = probe.parseLast()
    expect(command.sql).toBe('SELECT 1')
    expect(command.timeout).toBe(QUERY_TIMEOUT_MS)
  })

  it('带数组参数时超时与 values 同时落到底层 command', async () => {
    const probe = createProbe()

    await probe.connection.query('SELECT ?', [7])

    const { command } = probe.parseLast()
    expect(command.sql).toBe('SELECT ?')
    expect(command.values).toEqual([7])
    expect(command.timeout).toBe(QUERY_TIMEOUT_MS)
  })

  it('execute 同样识别注入的超时', async () => {
    const probe = createProbe()

    await probe.connection.execute('SELECT ?', [9])

    const { command } = probe.parseLast()
    expect(command.values).toEqual([9])
    expect(command.timeout).toBe(QUERY_TIMEOUT_MS)
  })

  it('调用方用单 options 对象时原样透传，显式 timeout 优先', async () => {
    const probe = createProbe()

    await probe.connection.query({ sql: 'SELECT ?', values: [3], timeout: 1234 })

    const { command } = probe.parseLast()
    expect(command.values).toEqual([3])
    expect(command.timeout).toBe(1234)
  })

  it('非 query/execute 的方法原样透传', async () => {
    const probe = createProbe()

    expect(typeof probe.connection.end).toBe('function')
    expect(probe.connection.end).toBe((probe.connection as any).end)
  })
})

describe('closeConnection', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('end() 正常返回时不触发 destroy，且不留下定时器', async () => {
    vi.useFakeTimers()
    const destroy = vi.fn()
    const connection = {
      end: vi.fn(async () => undefined),
      destroy,
    } as unknown as mysql.Connection

    await closeConnection(connection)

    expect(connection.end).toHaveBeenCalledTimes(1)
    expect(destroy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('end() 报错时吞掉错误，不触发 destroy', async () => {
    vi.useFakeTimers()
    const destroy = vi.fn()
    const connection = {
      end: vi.fn(async () => { throw new Error('end failed') }),
      destroy,
    } as unknown as mysql.Connection

    await expect(closeConnection(connection)).resolves.toBeUndefined()
    expect(destroy).not.toHaveBeenCalled()
  })

  it('end() 挂起时超时后强制 destroy 并返回', async () => {
    vi.useFakeTimers()
    const destroy = vi.fn()
    const core = {
      config: {},
      // 故意不回调，模拟 mysql2 超时后 end() 永久挂起
      end: () => undefined,
      // PromiseConnection.destroy() 会转发到 core.close()
      close: destroy,
    }
    const connection = new mysql.PromiseConnection(core as any) as unknown as mysql.Connection
    let settled = false

    const closing = closeConnection(connection).then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS + 1)
    await closing

    expect(settled).toBe(true)
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('空连接直接返回', async () => {
    await expect(closeConnection(null)).resolves.toBeUndefined()
    await expect(closeConnection(undefined)).resolves.toBeUndefined()
  })
})
