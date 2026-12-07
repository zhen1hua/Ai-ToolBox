/**
 * 按业务组部分导入（replaceDataByScope / replaceAllData with scope）的行为测试。
 *
 * 用事务型 IndexedDB 替身，真的验证「只替换选中组、未选中组原样保留、失败回滚」。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseServiceManager } from '~/lib/services/database-manager.service'
import {
  createTransactionalIndexedDB,
  type StoreDefinition,
  type TransactionalIndexedDB
} from '../helpers/transactional-indexeddb'

const STORE_DEFINITIONS: Record<string, StoreDefinition> = {
  categories: { indexes: { name: { keyPath: 'name', unique: true }, uuid: { keyPath: 'uuid', unique: true } } },
  prompts: { indexes: { uuid: { keyPath: 'uuid', unique: true } } },
  promptVariables: { indexes: { uuid: { keyPath: 'uuid', unique: true } } },
  promptHistories: { indexes: { uuid: { keyPath: 'uuid', unique: true } } },
  ai_configs: { indexes: { configId: { keyPath: 'configId', unique: true }, uuid: { keyPath: 'uuid', unique: true } } },
  quick_optimization_configs: { indexes: { uuid: { keyPath: 'uuid', unique: true } } },
  ai_generation_history: { indexes: { historyId: { keyPath: 'historyId', unique: true }, uuid: { keyPath: 'uuid', unique: true } } },
  settings: { indexes: { key: { keyPath: 'key', unique: true } } },
  syncTombstones: { indexes: {} },
  githubProjects: { indexes: { uuid: { keyPath: 'uuid', unique: true }, ownerRepo: { keyPath: 'ownerRepo', unique: true } } },
  githubCategories: { indexes: { uuid: { keyPath: 'uuid', unique: true }, name: { keyPath: 'name', unique: true } } },
  installedSkills: { indexes: { uuid: { keyPath: 'uuid', unique: true } } },
  skillStoreSources: { indexes: { uuid: { keyPath: 'uuid', unique: true } } },
  agentProjects: { indexes: { uuid: { keyPath: 'uuid', unique: true }, path: { keyPath: 'path', unique: true } } },
  specOrigins: { indexes: { uuid: { keyPath: 'uuid', unique: true } } },
  specLinks: { indexes: { uuid: { keyPath: 'uuid', unique: true } } }
}

const T0 = '2026-07-11T00:00:00.000Z'

function emptyData() {
  return {
    categories: [], prompts: [], promptVariables: [], promptHistories: [],
    aiConfigs: [], quickOptimizationConfigs: [], aiHistory: [], settings: [], syncTombstones: []
  }
}

function record(store: string, overrides: Record<string, any> = {}) {
  const base: Record<string, any> = {
    categories: { id: 1, uuid: 'cat-1', name: 'Cat', createdAt: T0, updatedAt: T0 },
    prompts: { id: 1, uuid: 'prompt-1', title: 'P', content: 'c', createdAt: T0, updatedAt: T0 },
    promptVariables: { id: 1, uuid: 'var-1', name: 'v', promptId: 1, promptUuid: 'prompt-1', createdAt: T0, updatedAt: T0 },
    promptHistories: { id: 1, uuid: 'hist-1', promptId: 1, promptUuid: 'prompt-1', createdAt: T0, updatedAt: T0 },
    ai_configs: { id: 1, uuid: 'cfg-1', configId: 'cfg', name: 'Cfg', createdAt: T0, updatedAt: T0 },
    quick_optimization_configs: { id: 1, uuid: 'q-1', name: 'Q', createdAt: T0, updatedAt: T0 },
    ai_generation_history: { id: 1, uuid: 'g-1', historyId: 'g', createdAt: T0, updatedAt: T0 },
    settings: { id: 1, key: 'k', value: 'v', createdAt: T0, updatedAt: T0 },
    syncTombstones: { id: 1, storeName: 'prompts', recordUuid: 'gone', deletedAt: T0 }
  }
  return { ...base[store], ...overrides }
}

describe('DatabaseServiceManager 按组部分导入', () => {
  let manager: DatabaseServiceManager
  let indexedDb: TransactionalIndexedDB

  beforeEach(() => {
    ;(DatabaseServiceManager as any).instance = undefined
    manager = DatabaseServiceManager.getInstance()
    indexedDb = createTransactionalIndexedDB(STORE_DEFINITIONS)
    ;(manager.category as any).db = indexedDb.db
    vi.spyOn(manager, 'waitForInitialization').mockResolvedValue(undefined)
  })

  afterEach(() => {
    ;(DatabaseServiceManager as any).instance = undefined
  })

  it('只导入 aiConfigs 组：模型配置被替换，提示词/分类/设置原样保留', async () => {
    // 本机已有数据
    indexedDb.seed('prompts', [record('prompts', { uuid: 'local-prompt', title: 'Local' })])
    indexedDb.seed('categories', [record('categories', { uuid: 'local-cat', name: 'LocalCat' })])
    indexedDb.seed('settings', [record('settings', { key: 'local-key', value: 'local' })])
    indexedDb.seed('ai_configs', [record('ai_configs', { uuid: 'old-cfg', configId: 'old', name: 'Old' })])

    // 备份里只带 aiConfigs 组
    const backup = {
      ...emptyData(),
      aiConfigs: [record('ai_configs', { uuid: 'new-cfg', configId: 'new', name: 'New' })],
      quickOptimizationConfigs: [record('quick_optimization_configs', { uuid: 'new-q', name: 'NewQ' })],
      aiHistory: [record('ai_generation_history', { uuid: 'new-g', historyId: 'new-g' })]
    }

    const result = await manager.replaceAllData(backup, { scope: ['aiConfigs'] })
    expect(result.success).toBe(true)

    // 选中组被替换
    const cfgs = indexedDb.snapshot('ai_configs')
    expect(cfgs).toHaveLength(1)
    expect(cfgs[0].configId).toBe('new')
    expect(indexedDb.snapshot('quick_optimization_configs')).toHaveLength(1)
    expect(indexedDb.snapshot('ai_generation_history')).toHaveLength(1)

    // 未选中组完全没动
    expect(indexedDb.snapshot('prompts')[0].uuid).toBe('local-prompt')
    expect(indexedDb.snapshot('categories')[0].uuid).toBe('local-cat')
    expect(indexedDb.snapshot('settings')[0].value).toBe('local')
  })

  it('只导入 prompts 组：提示词及其变量/历史被替换，但 syncTombstones 未选中保留', async () => {
    indexedDb.seed('prompts', [record('prompts', { uuid: 'local-prompt' })])
    indexedDb.seed('syncTombstones', [record('syncTombstones', { uuid: 'keep-tomb', storeName: 'prompts', recordUuid: 'keep' })])

    const backup = {
      ...emptyData(),
      prompts: [record('prompts', { uuid: 'imported-prompt', title: 'Imported' })],
      promptVariables: [record('promptVariables', { uuid: 'imported-var', promptUuid: 'imported-prompt' })],
      promptHistories: [record('promptHistories', { uuid: 'imported-hist', promptUuid: 'imported-prompt' })]
    }

    const result = await manager.replaceAllData(backup, { scope: ['prompts'] })
    expect(result.success).toBe(true)

    const prompts = indexedDb.snapshot('prompts')
    expect(prompts).toHaveLength(1)
    expect(prompts[0].uuid).toBe('imported-prompt')
    expect(indexedDb.snapshot('promptVariables')).toHaveLength(1)
    expect(indexedDb.snapshot('promptHistories')).toHaveLength(1)

    // syncTombstones 不属于任何业务组，部分导入时不能被动
    expect(indexedDb.snapshot('syncTombstones')).toHaveLength(1)
    expect(indexedDb.snapshot('syncTombstones')[0].recordUuid).toBe('keep')
  })

  it('选中组写入失败时整体回滚：选中组恢复旧值，未选中组也不受影响', async () => {
    indexedDb.seed('prompts', [record('prompts', { uuid: 'local-prompt', title: 'Local' })])
    indexedDb.seed('categories', [record('categories', { uuid: 'local-cat', name: 'LocalCat' })])
    indexedDb.seed('ai_configs', [record('ai_configs', { uuid: 'old-cfg', configId: 'old', name: 'Old' })])

    const backup = {
      ...emptyData(),
      aiConfigs: [
        record('ai_configs', { uuid: 'cfg-a', configId: 'a', name: 'A' }),
        record('ai_configs', { uuid: 'cfg-b', configId: 'b', name: 'B' })
      ]
    }

    // 让 ai_configs 的第 2 次写入失败，触发整个事务回滚
    indexedDb.injectWriteFailure({ storeName: 'ai_configs', writeNumber: 2 })

    const result = await manager.replaceAllData(backup, { scope: ['aiConfigs'] })
    expect(result.success).toBe(false)

    // 回滚后选中组还是旧数据（只有一条 old）
    const cfgs = indexedDb.snapshot('ai_configs')
    expect(cfgs).toHaveLength(1)
    expect(cfgs[0].uuid).toBe('old-cfg')
    // 未选中组依然完好
    expect(indexedDb.snapshot('prompts')[0].uuid).toBe('local-prompt')
    expect(indexedDb.snapshot('categories')[0].uuid).toBe('local-cat')
  })

  it('不传 scope 时保持全量替换行为（原有语义不变）', async () => {
    indexedDb.seed('prompts', [record('prompts', { uuid: 'local-prompt' })])
    indexedDb.seed('categories', [record('categories', { uuid: 'local-cat' })])
    indexedDb.seed('syncTombstones', [record('syncTombstones', { recordUuid: 'old-tomb' })])

    const backup = {
      ...emptyData(),
      categories: [record('categories', { uuid: 'new-cat', name: 'NewCat' })]
    }

    const result = await manager.replaceAllData(backup)
    expect(result.success).toBe(true)

    // 全量替换会清空未提供的表
    expect(indexedDb.snapshot('prompts')).toHaveLength(0)
    expect(indexedDb.snapshot('categories')).toHaveLength(1)
    expect(indexedDb.snapshot('syncTombstones')).toHaveLength(0)
  })

  it('github 组：项目和分类被替换，未选中的提示词原样保留', async () => {
    indexedDb.seed('prompts', [record('prompts', { uuid: 'local-prompt' })])
    indexedDb.seed('githubProjects', [
      { id: 1, uuid: 'old-project', ownerRepo: 'old/repo', name: 'Old' }
    ])
    indexedDb.seed('githubCategories', [
      { id: 1, uuid: 'old-category', name: 'OldCat' }
    ])

    const backup = {
      ...emptyData(),
      githubProjects: [
        { id: 1, uuid: 'new-project', ownerRepo: 'new/repo', name: 'New' }
      ],
      githubCategories: [
        { id: 1, uuid: 'new-category', name: 'NewCat' }
      ]
    }

    const result = await manager.replaceAllData(backup, { scope: ['github'] })
    expect(result.success).toBe(true)

    const projects = indexedDb.snapshot('githubProjects')
    expect(projects).toHaveLength(1)
    expect(projects[0].ownerRepo).toBe('new/repo')
    expect(indexedDb.snapshot('githubCategories')[0].name).toBe('NewCat')
    expect(indexedDb.snapshot('prompts')[0].uuid).toBe('local-prompt')
  })

  it('全量导入会恢复新增业务表，但 agentProjects 保持本机不动（不跨机搬运）', async () => {
    indexedDb.seed('agentProjects', [
      { id: 1, uuid: 'old-agent', path: 'D:/old', name: 'Old' }
    ])

    const backup = {
      ...emptyData(),
      agentProjects: [
        { id: 1, uuid: 'new-agent', path: 'D:/new', name: 'New' }
      ],
      specOrigins: [
        { id: 1, uuid: 'origin-1', diskPath: 'D:/specs/a' }
      ],
      specLinks: [
        { id: 1, uuid: 'link-1', originFileId: 1, projectId: 1 }
      ],
      installedSkills: [
        { id: 1, uuid: 'skill-1', slug: 'a' }
      ],
      skillStoreSources: [
        { id: 1, uuid: 'source-1', type: 'official' }
      ]
    }

    const result = await manager.replaceAllData(backup)
    expect(result.success).toBe(true)
    // agentProjects 是本机磁盘快照：备份里的记录不该覆盖本机，本机原记录原样保留
    const agents = indexedDb.snapshot('agentProjects')
    expect(agents).toHaveLength(1)
    expect(agents[0].path).toBe('D:/old')
    expect(agents[0].uuid).toBe('old-agent')
    expect(indexedDb.snapshot('specOrigins')).toHaveLength(1)
    expect(indexedDb.snapshot('specLinks')).toHaveLength(1)
    expect(indexedDb.snapshot('installedSkills')).toHaveLength(1)
    expect(indexedDb.snapshot('skillStoreSources')).toHaveLength(1)
  })
})
