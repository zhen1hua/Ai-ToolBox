import { describe, expect, it } from 'vitest'
import {
  createBackupPayload,
  parseBackupPayload,
  unwrapBackupData
} from '../../src/shared/backup-integrity'

describe('backup-integrity', () => {
  const data = {
    categories: [{ id: 1, name: '分类A' }],
    prompts: [{ id: 1, title: '提示词A' }],
    aiConfigs: [],
    aiHistory: [],
    settings: []
  }

  it('为备份 payload 写入稳定 checksum 并可校验解包', () => {
    const payload = createBackupPayload({
      id: 'backup-1',
      name: 'backup-2026-06-12',
      description: '完整备份',
      createdAt: '2026-06-12T00:00:00.000Z',
      data
    })

    expect(payload.checksum).toMatch(/^fnv1a32:/)
    expect(parseBackupPayload(payload).data).toEqual(data)
    expect(unwrapBackupData(payload)).toEqual(data)
  })

  it('拒绝 checksum 与 data 不匹配的备份', () => {
    const payload = createBackupPayload({
      id: 'backup-1',
      name: 'backup-2026-06-12',
      createdAt: '2026-06-12T00:00:00.000Z',
      data
    })

    payload.data.prompts.push({ id: 2, title: '损坏写入' })

    expect(() => parseBackupPayload(payload)).toThrow('备份数据校验失败')
  })

  it('保留自动恢复快照元数据且不影响旧格式校验', () => {
    const payload = createBackupPayload({
      id: 'automatic-1',
      name: 'backup-automatic',
      createdAt: '2026-07-11T00:00:00.000Z',
      data,
      backupType: 'automatic',
      trigger: 'interval',
      deviceId: 'electron',
      dataChecksum: 'fnv1a32:test'
    })

    expect(parseBackupPayload(payload).payload).toMatchObject({
      backupType: 'automatic',
      trigger: 'interval',
      deviceId: 'electron',
      dataChecksum: 'fnv1a32:test'
    })
  })

  it('透传设备标识与同步序号，且旧备份无这两个字段时照常解析', () => {
    const synced = createBackupPayload({
      id: 'synced-1',
      name: 'backup-synced',
      createdAt: '2026-07-11T00:00:00.000Z',
      data,
      backupType: 'automatic',
      deviceId: 'device-A',
      syncCounter: 7
    })

    expect(parseBackupPayload(synced).payload).toMatchObject({
      deviceId: 'device-A',
      syncCounter: 7
    })

    const legacy = createBackupPayload({
      id: 'legacy',
      name: 'backup-legacy',
      createdAt: '2026-07-11T00:00:00.000Z',
      data
    })
    expect((parseBackupPayload(legacy).payload as any).syncCounter).toBeUndefined()
    expect(parseBackupPayload(legacy).data).toEqual(data)
  })

  it('兼容旧版本裸数据导入', () => {
    expect(unwrapBackupData(data)).toEqual(data)
  })

  it('兼容旧版本云备份 envelope', () => {
    const legacyPayload = {
      id: 'legacy-1',
      name: 'backup-legacy',
      createdAt: '2026-06-12T00:00:00.000Z',
      data
    }

    const parsed = parseBackupPayload(legacyPayload)
    expect(parsed.legacy).toBe(true)
    expect(parsed.data).toEqual(data)
  })

  it('写入并解析 scope 元数据', () => {
    const payload = createBackupPayload({
      id: 'backup-scope-1',
      name: 'backup-partial',
      createdAt: '2026-11-21T00:00:00.000Z',
      data: { prompts: [], aiConfigs: [] },
      scope: ['prompts', 'aiConfigs']
    })

    expect(parseBackupPayload(payload).payload.scope).toEqual(['prompts', 'aiConfigs'])
  })

  it('旧备份无 scope 时解析结果不含 scope', () => {
    const payload = createBackupPayload({
      id: 'backup-full-1',
      name: 'backup-full',
      createdAt: '2026-11-21T00:00:00.000Z',
      data
    })
    expect(parseBackupPayload(payload).payload.scope).toBeUndefined()
  })

  it('scope 结构非法时忽略 scope，不影响 data 解析', () => {
    const payload = createBackupPayload({
      id: 'backup-bad-scope',
      name: 'backup-bad',
      createdAt: '2026-11-21T00:00:00.000Z',
      data
    }) as any
    payload.scope = ['unknown-group', 'unknown-group']

    const parsed = parseBackupPayload(payload)
    expect(parsed.data).toEqual(data)
    expect((parsed.payload as any).scope).toBeUndefined()
  })
})
