// @vitest-environment node

/**
 * 云端备份加密往返（桌面主进程 + 真实 WebDAV HTTP）。
 *
 * 补的是上一轮只测到一半的地方：webdav 集成用例跑在 node 环境里，
 * `backupPasswordService.getPassword()` 返回 null，只走了「没有口令 → 摘掉凭据」的
 * 降级路径；「有口令 → 网盘上只有密文 → 恢复用同一口令解回来」这条主路径
 * 在集成层没有验证过。
 *
 * 这里用真实 HTTP（TestWebDAVServer）+ 真实 AES-256-GCM 走完整链路：
 * IPC handler → sealCloudBackupData → createBackupPayload → WebDAVProvider 上传
 * → 磁盘原文 → 读回 → decryptBackupDataMain → 渲染进程收到明文。
 * 顺带把「settings 行里夹带的凭据字段」也纳入检查（凭据规则按字段名生效，
 * 与数据来自哪张表无关）。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TestWebDAVServer } from '../helpers/webdav-server'
import { parseBackupPayload } from '../../src/shared/backup-integrity'
import { readBackupEncryption } from '../../src/shared/backup-crypto'

const electronMock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  /** restore 时传给渲染进程的脚本原文，用于检查「写进本机的是不是明文」 */
  scripts: [] as string[]
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) => {
      electronMock.handlers.set(channel, handler)
    }
  },
  BrowserWindow: {
    getAllWindows: () => (state.window ? [state.window] : [])
  },
  app: {
    getPath: () => process.env.TEMP || process.env.TMPDIR || '/'
  },
  // 测试里不需要真钥匙串：口令由 backupPasswordService 的 spy 直接给
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error('safeStorage 在测试环境不可用')
    },
    decryptString: () => {
      throw new Error('safeStorage 在测试环境不可用')
    }
  }
}))

const state: { window: any } = { window: null }

import { CloudBackupManager } from '../../src/main/cloud/cloud-backup-manager'
import { backupPasswordService } from '../../src/main/data/backup-password-service'

const PORT = 18769
const USERNAME = 'sealuser'
const PASSWORD = 'sealpass'
const ENCRYPTION_PASSWORD = 'desk-seal-password'
const API_KEY_SECRET = 'sk-live-desktop-seal-001'
const SETTINGS_SECRET = 'db-legacy-password-001'

let server: TestWebDAVServer
let restoreDir: string

function createBackupData() {
  return {
    categories: [{ id: 1, uuid: 'seal-category', name: '加密分类' }],
    prompts: [{ id: 1, uuid: 'seal-prompt', title: '加密提示词', content: '请用 {{tone}} 语气', categoryId: 1 }],
    promptVariables: [],
    promptHistories: [],
    aiConfigs: [{
      id: 1,
      uuid: 'seal-ai-config',
      name: 'Claude Sonnet',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      apiKey: API_KEY_SECRET,
      enabled: true
    }],
    quickOptimizationConfigs: [],
    aiHistory: [],
    settings: [
      { key: 'theme', value: 'dark', type: 'string', description: 'theme setting' },
      // 历史 / 导入数据里可能夹带凭据字段：凭据规则只看字段名，不看来自哪张表
      { key: 'legacy.db', value: '{"host":"10.0.0.5"}', type: 'object', description: '', password: SETTINGS_SECRET }
    ],
    syncTombstones: []
  }
}

function createManager(config: { id: string; name: string; url: string }, exportData: any) {
  state.window = {
    webContents: {
      executeJavaScript: vi.fn(async (script: string) => {
        if (script.includes('exportAllDataForBackup')) {
          return { success: true, data: exportData }
        }
        if (script.includes('replaceAllData')) {
          electronMock.scripts.push(script)
          return { success: true }
        }
        return { success: false, error: `未预期的脚本: ${script.slice(0, 40)}` }
      })
    }
  }

  const manager: any = new CloudBackupManager({} as any)
  manager.backupDir = restoreDir
  manager.storageConfigs.set(config.id, {
    id: config.id,
    name: config.name,
    type: 'webdav',
    enabled: true,
    url: config.url,
    username: USERNAME,
    password: PASSWORD,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  })
  return manager
}

const invoke = (channel: string, ...args: unknown[]) => {
  const handler = electronMock.handlers.get(channel)
  if (!handler) throw new Error(`缺少 IPC handler: ${channel}`)
  return handler({}, ...args)
}

async function readUploadedPayload(cloudPath: string) {
  const diskPath = path.join(server.rootDir, cloudPath)
  const raw = await fsp.readFile(diskPath, 'utf-8')
  return { raw, payload: JSON.parse(raw) }
}

describe('云备份加密往返（桌面主进程）', () => {
  beforeAll(async () => {
    server = new TestWebDAVServer({ port: PORT, username: USERNAME, password: PASSWORD })
    await server.start()
  })

  afterAll(async () => {
    await server.stop()
    await fsp.rm(restoreDir, { recursive: true, force: true }).catch(() => undefined)
  })

  beforeEach(async () => {
    electronMock.handlers.clear()
    electronMock.scripts.length = 0
    state.window = null
    restoreDir = path.join(os.tmpdir(), `xiaoma-cloud-restore-${Date.now()}`)
    vi.spyOn(backupPasswordService, 'getPassword')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('有口令时网盘上只有密文，恢复能还原 API Key 和 settings 里的密码', async () => {
    const getPassword = vi.mocked(backupPasswordService.getPassword)
    getPassword.mockResolvedValue(ENCRYPTION_PASSWORD)
    const exportData = createBackupData()
    const manager = createManager(
      { id: 'desk-seal', name: '桌面加密', url: server.baseUrl },
      exportData
    )

    const created = await invoke('cloud:create-backup', 'desk-seal', '加密集成测试')
    expect(created.success).toBe(true)
    expect(created.credentialsOmitted).toBeUndefined()

    const { raw, payload } = await readUploadedPayload(created.backupInfo.cloudPath)
    // 网盘原文：两个秘密一个都不能出现，且必须带着加密元数据
    expect(raw).not.toContain(API_KEY_SECRET)
    expect(raw).not.toContain(SETTINGS_SECRET)
    expect(raw).toContain('enc:v1:')
    const encryption = readBackupEncryption(payload)
    expect(encryption).toMatchObject({ version: 1, algorithm: 'AES-256-GCM', kdf: 'PBKDF2' })
    expect(encryption?.fieldCount).toBe(2)
    // 业务数据照常在：加密只换字段值，不能把提示词一起弄丢
    expect(payload.data.prompts[0].title).toBe('加密提示词')

    const restored = await invoke('cloud:restore-backup', 'desk-seal', created.backupInfo.id)
    expect(restored.success).toBe(true)
    expect(electronMock.scripts).toHaveLength(1)
    const restoreScript = electronMock.scripts[0]
    expect(restoreScript).toContain(API_KEY_SECRET)
    expect(restoreScript).toContain(SETTINGS_SECRET)
    expect(restoreScript).not.toContain('enc:v1:')

    // 本机备份目录里留的是云端原文（密文），不是解出来的明文
    const localFiles = await fsp.readdir(restoreDir)
    expect(localFiles).toHaveLength(1)
    const localRaw = await fsp.readFile(path.join(restoreDir, localFiles[0]), 'utf-8')
    expect(localRaw).not.toContain(API_KEY_SECRET)
    expect(localRaw).not.toContain(SETTINGS_SECRET)
  })

  it('恢复时口令不对报 wrong-password，且不动本机数据', async () => {
    const getPassword = vi.mocked(backupPasswordService.getPassword)
    getPassword.mockResolvedValue(ENCRYPTION_PASSWORD)
    const manager = createManager(
      { id: 'desk-seal-wrong', name: '桌面加密错误口令', url: server.baseUrl },
      createBackupData()
    )

    const created = await invoke('cloud:create-backup', 'desk-seal-wrong', '加密集成测试')
    expect(created.success).toBe(true)

    getPassword.mockResolvedValue('another-password')
    const restored = await invoke('cloud:restore-backup', 'desk-seal-wrong', created.backupInfo.id)

    expect(restored.success).toBe(false)
    expect(restored.code).toBe('wrong-password')
    expect(electronMock.scripts).toHaveLength(0)
  })

  it('没有口令时降级够用：凭据被摘掉、备份仍能恢复业务数据', async () => {
    const getPassword = vi.mocked(backupPasswordService.getPassword)
    getPassword.mockResolvedValue(null)
    const manager = createManager(
      { id: 'desk-strip', name: '桌面无口令', url: server.baseUrl },
      createBackupData()
    )

    const created = await invoke('cloud:create-backup', 'desk-strip', '无口令集成测试')
    expect(created.success).toBe(true)
    expect(created.credentialsOmitted).toBe(2)

    const { raw, payload } = await readUploadedPayload(created.backupInfo.cloudPath)
    expect(raw).not.toContain(API_KEY_SECRET)
    expect(raw).not.toContain(SETTINGS_SECRET)
    expect(readBackupEncryption(payload)).toBeUndefined()

    const parsed = parseBackupPayload(payload)
    const aiConfig = parsed.data.aiConfigs[0] as Record<string, unknown>
    expect(aiConfig).not.toHaveProperty('apiKey')
    const legacySetting = parsed.data.settings.find((row: any) => row.key === 'legacy.db')
    expect(legacySetting).not.toHaveProperty('password')
    // 非凭据字段原样保留
    expect(legacySetting).toMatchObject({ key: 'legacy.db', value: '{"host":"10.0.0.5"}' })

    const restored = await invoke('cloud:restore-backup', 'desk-strip', created.backupInfo.id)
    expect(restored.success).toBe(true)
    expect(electronMock.scripts[0]).toContain('加密提示词')
    expect(electronMock.scripts[0]).not.toContain(API_KEY_SECRET)
  })
})
