import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { beforeEach, describe, expect, it } from 'vitest'

import { AgentProjectService } from '../../src/renderer/lib/services/agent-project.service'

/** 扫描结果条目（uuid 是占位空串，与真实调用保持一致）。 */
const scanned = (over: Record<string, unknown>) => ({
  uuid: '',
  name: 'proj',
  path: 'D:\\proj',
  tools: ['WorkBuddy'],
  size_bytes: 100,
  file_count: 10,
  is_complete: true,
  created: '2026-01-01 00:00:00',
  modified: '2026-01-02 00:00:00',
  git_origin: null,
  package_name: null,
  ...over
})

describe('扫描结果导入时的「搬家」匹配', () => {
  let service: AgentProjectService

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    globalThis.IDBKeyRange = IDBKeyRange
    service = new AgentProjectService()
  })

  it('git origin 相同则迁移旧记录，保留简介与 uuid', async () => {
    const old = await service.createProject(
      scanned({ path: 'D:\\ai-gist', name: 'ai-gist', intro: '手写的项目简介' })
    )
    await service.updateProject(old.id!, {
      git_origin: 'https://github.com/acme/alpha.git'
    })

    const result = await service.importScanResults([
      scanned({
        path: 'D:\\小马过河Ai-ToolBox',
        name: '小马过河Ai-ToolBox',
        git_origin: 'git@github.com:acme/alpha.git',
        package_name: 'xiaoma-guohe'
      })
    ])

    expect(result.migrated).toBe(1)
    const all = await service.listProjects()
    expect(all).toHaveLength(1)
    expect(all[0].id).toBe(old.id)
    expect(all[0].uuid).toBe(old.uuid)
    expect(all[0].path).toBe('D:\\小马过河Ai-ToolBox')
    expect(all[0].intro).toBe('手写的项目简介')
  })

  it('包名相同（origin 都没有）也能认亲', async () => {
    const old = await service.createProject(
      scanned({ path: 'E:\\old-place', name: 'old-place', package_name: 'alpha-pkg' })
    )

    const result = await service.importScanResults([
      scanned({ path: 'F:\\new-place', name: 'new-place', package_name: 'alpha-pkg' })
    ])

    expect(result.migrated).toBe(1)
    const all = await service.listProjects()
    expect(all).toHaveLength(1)
    expect(all[0].id).toBe(old.id)
  })

  it('同一批多个新项目不会抢同一条旧记录', async () => {
    await service.createProject(
      scanned({ path: 'D:\\old-alpha', name: 'alpha', package_name: 'shared-pkg' })
    )

    const result = await service.importScanResults([
      scanned({ path: 'D:\\a1', name: 'a1', package_name: 'shared-pkg' }),
      scanned({ path: 'D:\\a2', name: 'a2', package_name: 'shared-pkg' })
    ])

    expect(result.migrated).toBe(1)
    expect(await service.listProjects()).toHaveLength(2)
  })

  it('身份特征全不相同则新建，不误迁移', async () => {
    const old = await service.createProject(
      scanned({ path: 'D:\\other', name: 'other', package_name: 'other-pkg' })
    )

    const result = await service.importScanResults([
      scanned({ path: 'D:\\fresh', name: 'fresh', package_name: 'fresh-pkg' })
    ])

    expect(result.migrated).toBe(0)
    expect(await service.listProjects()).toHaveLength(2)
    const fresh = await service.findByPath('D:\\fresh')
    expect(fresh?.id).not.toBe(old.id)
  })

  it('再次扫描同一路径只更新，不会重复插入，也不写坏 uuid', async () => {
    await service.importScanResults([scanned({ path: 'D:\\same', size_bytes: 1 })])
    const first = await service.findByPath('D:\\same')

    const result = await service.importScanResults([scanned({ path: 'D:\\same', size_bytes: 2 })])

    expect(result.imported).toBe(1)
    const all = await service.listProjects()
    expect(all).toHaveLength(1)
    expect(all[0].size_bytes).toBe(2)
    expect(all[0].uuid).toBe(first?.uuid)
    expect(all[0].uuid).not.toBe('')
  })
})
