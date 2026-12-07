import { describe, expect, it } from 'vitest'
import {
  BACKUP_GROUP_DEFINITIONS,
  filterDataByScope,
  fullBackupScope,
  getFieldsForScope,
  hasAnyGroup,
  inferScopeFromData,
  isBackupScope,
  scopeContainsApiKeys
} from '../../src/shared/backup-scope'

const sampleData = {
  categories: [{ id: 1, name: '分类A' }],
  prompts: [{ id: 1, title: '提示词A' }],
  promptVariables: [{ id: 1, name: '变量A' }],
  promptHistories: [{ id: 1, content: '历史A' }],
  aiConfigs: [{ id: 1, apiKey: 'sk-test' }],
  quickOptimizationConfigs: [{ id: 1 }],
  aiHistory: [{ id: 1 }],
  settings: [{ id: 1, key: 'theme' }],
  githubProjects: [{ id: 1, ownerRepo: 'a/b' }],
  githubCategories: [{ id: 1, name: '前端' }],
  installedSkills: [{ id: 1, slug: 'skill-a' }],
  skillStoreSources: [{ id: 1, type: 'official' }],
  agentProjects: [{ id: 1, path: 'D:/projects/a' }],
  specOrigins: [{ id: 1, diskPath: 'D:/specs/a' }],
  specLinks: [{ id: 1, originFileId: 1 }],
  syncTombstones: [{ id: 1 }]
}

describe('backup-scope 分组定义', () => {
  it('暴露 7 个业务组（agentProjects 已移出：本机磁盘快照不参与跨机备份），且不暴露同步标记与缓存表', () => {
    expect(BACKUP_GROUP_DEFINITIONS.map(g => g.id)).toEqual([
      'prompts', 'categories', 'aiConfigs', 'settings',
      'github', 'skills', 'specs'
    ])
    const allFields = BACKUP_GROUP_DEFINITIONS.flatMap(g => g.fields)
    expect(allFields).not.toContain('syncTombstones')
    expect(allFields).not.toContain('remoteStoreCache')
  })

  it('组内字段强绑定：提示词组含变量和历史，模型配置组含优化与生成历史', () => {
    expect(getFieldsForScope(['prompts'])).toEqual(['prompts', 'promptVariables', 'promptHistories'])
    expect(getFieldsForScope(['aiConfigs'])).toEqual(['aiConfigs', 'quickOptimizationConfigs', 'aiHistory'])
  })

  it('fullBackupScope 返回全部 7 组且不共享可变引用', () => {
    const first = fullBackupScope()
    expect(first).toEqual([
      'prompts', 'categories', 'aiConfigs', 'settings',
      'github', 'skills', 'specs'
    ])
    first.push('settings')
    expect(fullBackupScope()).toHaveLength(7)
  })

  it('新增业务组各自绑定字段', () => {
    expect(getFieldsForScope(['github'])).toEqual(['githubProjects', 'githubCategories'])
    expect(getFieldsForScope(['skills'])).toEqual(['installedSkills', 'skillStoreSources'])
    // agentProjects 已废弃：分组定义里没有它，展开不出任何字段
    expect(getFieldsForScope(['agentProjects'])).toEqual([])
    expect(getFieldsForScope(['specs'])).toEqual(['specOrigins', 'specLinks'])
  })

  it('aiConfigs 组标记为含明文密钥', () => {
    expect(scopeContainsApiKeys(['aiConfigs'])).toBe(true)
    expect(scopeContainsApiKeys(['prompts', 'categories'])).toBe(false)
    expect(scopeContainsApiKeys([])).toBe(false)
  })
})

describe('backup-scope 推断与校验', () => {
  it('从完整数据推断出全部 7 组（agentProjects 不再算备份组）', () => {
    expect(inferScopeFromData(sampleData)).toEqual([
      'prompts', 'categories', 'aiConfigs', 'settings',
      'github', 'skills', 'specs'
    ])
  })

  it('从部分数据推断出对应组，忽略未出现的组', () => {
    expect(inferScopeFromData({
      prompts: [],
      promptVariables: [],
      promptHistories: []
    })).toEqual(['prompts'])
    expect(inferScopeFromData({ aiConfigs: [], settings: [] })).toEqual(['aiConfigs', 'settings'])
  })

  it('只含 syncTombstones 的数据推断为空 scope', () => {
    expect(inferScopeFromData({ syncTombstones: [] })).toEqual([])
  })

  it('非对象或数组输入推断为空 scope', () => {
    expect(inferScopeFromData(null)).toEqual([])
    expect(inferScopeFromData([])).toEqual([])
    expect(inferScopeFromData('bad')).toEqual([])
  })

  it('字段存在但不是数组时不推断该组（避免把非法 JSON 当有效备份）', () => {
    expect(inferScopeFromData({ prompts: { bad: true } })).toEqual([])
  })

  it('isBackupScope 校验合法 scope 与非法输入', () => {
    expect(isBackupScope(['prompts', 'settings'])).toBe(true)
    expect(isBackupScope([])).toBe(true)
    expect(isBackupScope('prompts')).toBe(false)
    expect(isBackupScope(['prompts', 'unknown'])).toBe(false)
    expect(isBackupScope(['prompts', 'prompts'])).toBe(false)
    // 旧备份文件里可能还带 agentProjects，必须仍能读出来，否则整份备份作废
    expect(isBackupScope(['prompts', 'agentProjects'])).toBe(true)
    expect(hasAnyGroup([])).toBe(false)
    expect(hasAnyGroup(['prompts'])).toBe(true)
  })
})

describe('backup-scope 数据裁剪', () => {
  it('按 scope 只保留勾选组字段', () => {
    const filtered = filterDataByScope(sampleData, ['prompts'])
    expect(Object.keys(filtered)).toEqual(['prompts', 'promptVariables', 'promptHistories'])
  })

  it('多组裁剪合并字段且不重复', () => {
    const filtered = filterDataByScope(sampleData, ['categories', 'aiConfigs'])
    expect(Object.keys(filtered)).toEqual([
      'categories', 'aiConfigs', 'quickOptimizationConfigs', 'aiHistory'
    ])
  })

  it('裁剪不会把 syncTombstones 带进来', () => {
    const filtered = filterDataByScope(sampleData, fullBackupScope())
    expect('syncTombstones' in filtered).toBe(false)
  })

  it('空 scope 裁剪出空对象', () => {
    expect(filterDataByScope(sampleData, [])).toEqual({})
  })
})
