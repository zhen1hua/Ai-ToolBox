import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { LanClipboardConfigStore } from '../../src/main/lan-clipboard/config'

let dir = ''
let configPath = ''

function createStore(): LanClipboardConfigStore {
  return new LanClipboardConfigStore({
    configPath,
    hostname: 'TEST-PC',
    generateId: () => 'test-device-id-0001',
    logger: (message) => void message
  })
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-cfg-'))
  configPath = path.join(dir, 'lan-clipboard-config.json')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('手机令牌落盘', () => {
  it('保存后重新加载能读回手机令牌（重启免重扫的基础）', async () => {
    const store = createStore()
    const base = await store.load()
    await store.save({
      ...base,
      webClients: [{ token: 'a'.repeat(64), label: '我的手机', createdAt: 1700000000000 }]
    })

    const reloaded = await createStore().load()
    expect(reloaded.webClients).toEqual([
      { token: 'a'.repeat(64), label: '我的手机', createdAt: 1700000000000 }
    ])
  })

  it('非法令牌（长度不对、非十六进制）在读取时被丢掉', async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        enabled: true,
        deviceId: 'test-device-id-0001',
        deviceName: 'TEST-PC',
        port: 43120,
        discoveryEnabled: true,
        peers: [],
        directory: [],
        webClients: [
          { token: 'not-hex', label: '坏令牌', createdAt: 1 },
          { token: 'b'.repeat(63), label: '短一位', createdAt: 1 },
          { token: 'c'.repeat(64), label: '正常', createdAt: 2 }
        ]
      }),
      'utf-8'
    )

    const config = await createStore().load()
    expect(config.webClients.map(c => c.label)).toEqual(['正常'])
  })

  it('缺 webClients 字段的老配置文件按空数组处理，不报错', async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        enabled: true,
        deviceId: 'test-device-id-0001',
        deviceName: 'TEST-PC',
        port: 43120,
        peers: [],
        directory: []
      }),
      'utf-8'
    )

    const config = await createStore().load()
    expect(config.webClients).toEqual([])
  })

  it('给渲染进程的配置快照不含任何令牌', async () => {
    const store = createStore()
    const base = await store.load()
    await store.save({
      ...base,
      webClients: [{ token: 'd'.repeat(64), label: '手机', createdAt: 1 }]
    })

    const snapshot = await createStore().loadSnapshot()
    expect(JSON.stringify(snapshot)).not.toContain('d'.repeat(64))
  })
})
