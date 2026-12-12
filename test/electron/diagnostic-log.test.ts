import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  shell: { openPath: vi.fn() }
}))

import { appLogger } from '@main/logging/app-logger'
import { collectDiagnosticLogs } from '@main/logging/diagnostic-log-ipc'

let dir: string
const previousDir = () => (appLogger as any).logDirOverride

describe('统一诊断日志', () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoma-guohe-diaglog-'))
    appLogger.setLogDir(dir)
    ;(appLogger as any).lastCleanupAt = Date.now()
  })

  afterEach(() => {
    appLogger.setLogDir(previousDir())
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('写日志落盘且脱敏密钥', () => {
    appLogger.error('mysql-sync', '连接失败 password=sup3rs3cretvalue')
    const file = path.join(dir, `app-${new Date().toISOString().slice(0, 10)}.log`)
    const content = fs.readFileSync(file, 'utf8')
    expect(content).toContain('[mysql-sync]')
    expect(content).toContain('[ERROR]')
    expect(content).not.toContain('sup3rs3cretvalue')
    expect(content).toContain('[已脱敏]')
  })

  it('内存缓冲保留最近日志', () => {
    appLogger.info('test', '第一条')
    appLogger.info('test', '第二条')
    const recent = appLogger.getRecent(10)
    expect(recent.at(-2)?.message).toBe('第一条')
    expect(recent.at(-1)?.message).toBe('第二条')
  })

  it('每条新日志实时推给订阅者，取消后不再推送', () => {
    const seen: string[] = []
    const unsubscribe = appLogger.addSink(entry => seen.push(entry.message))
    appLogger.info('test', '实时第一条')
    unsubscribe()
    appLogger.info('test', '取消后不应出现')

    expect(seen).toContain('实时第一条')
    expect(seen).not.toContain('取消后不应出现')
  })

  it('一键复制合并日志并包含历史 import-error.log', async () => {
    appLogger.warn('test', '同步暂停')
    fs.writeFileSync(path.join(dir, 'import-error.log'), '{"phase":"import","message":"boom"}\n', 'utf8')
    const result = await collectDiagnosticLogs(dir)
    expect(result.ok).toBe(true)
    expect(result.text).toContain('同步暂停')
    expect(result.text).toContain('import-error.log')
    expect(result.files).toContain('app-' + new Date().toISOString().slice(0, 10) + '.log')
  })

  it('复制时对历史日志二次脱敏，绝不把明文密钥贴出去', async () => {
    // 模拟旧代码写的未脱敏日志：含明文 password 与 sk- 密钥
    fs.writeFileSync(
      path.join(dir, 'import-error.log'),
      'message=connect with password=hunter2secret and api_key=sk-abcdefghijklmnopqrst\n',
      'utf8'
    )
    const result = await collectDiagnosticLogs(dir)
    expect(result.ok).toBe(true)
    expect(result.text).not.toContain('hunter2secret')
    expect(result.text).not.toContain('sk-abcdefghijklmnopqrst')
    expect(result.text).toContain('[已脱敏]')
  })

  it('清理 7 天前的日志，保留近期与无日期日志', async () => {
    const old = path.join(dir, 'app-2020-01-01.log')
    const recentName = `app-${new Date().toISOString().slice(0, 10)}.log`
    const recent = path.join(dir, recentName)
    const legacy = path.join(dir, 'import-error.log')
    fs.writeFileSync(old, 'old', 'utf8')
    fs.writeFileSync(recent, 'new', 'utf8')
    fs.writeFileSync(legacy, 'legacy', 'utf8')

    const removed = await appLogger.cleanupOldLogs()
    expect(removed).toBe(1)
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.existsSync(recent)).toBe(true)
    expect(fs.existsSync(legacy)).toBe(true)
  })

  it('空目录时一键复制仍返回可读文本', async () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoma-guohe-diaglog-empty-'))
    try {
      // 用新的空目录隔离；collect 内部会调用 appLogger.cleanupOldLogs（作用于 logDirOverride=dir），
      // 这里只验证 collect 本身对空目录的兜底文本
      const result = await collectDiagnosticLogs(emptyDir)
      expect(result.ok).toBe(true)
      expect(result.text).toContain('没有可复制的日志')
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true })
    }
  })
})
