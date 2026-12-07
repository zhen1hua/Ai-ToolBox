import { describe, it, expect } from 'vitest'
import {
  applyCloudSyncTombstones,
  mergeCloudSyncData,
  normalizeCloudSyncDataSet
} from '@shared/cloud-sync-engine'
import { recordsToDataset } from '@shared/mysql-sync-protocol'

const PROJECT_PATH = 'C:\\Users\\Administrator\\WorkBuddy\\2026-11-14-12-12-28'

function tombstone(deletedAt: string) {
  return {
    storeName: 'agentProjects',
    collectionName: 'agentProjects',
    recordKey: `path:${PROJECT_PATH}`,
    recordUuid: 'uuid-x',
    deletedAt,
    recordSnapshot: { path: PROJECT_PATH }
  }
}

describe('同步删除标记去重', () => {
  it('本机导出里同一条记录的两份删除标记，合并时不再抛「重复记录」', () => {
    const localData: any = {
      agentProjects: [],
      syncTombstones: [tombstone('2026-11-14T00:00:00.000Z'), tombstone('2026-11-20T00:00:00.000Z')]
    }

    const result = mergeCloudSyncData(localData, {}, {}, { prefer: 'newer' })

    expect(result.data.syncTombstones).toHaveLength(1)
    expect((result.data.syncTombstones as any[])[0].deletedAt).toBe('2026-11-20T00:00:00.000Z')
  })

  it('远端行还原出重复删除标记时同样可以合并', () => {
    const rows: any[] = [
      { collection: 'agentProjects', recordKey: `path:${PROJECT_PATH}`, payload: JSON.stringify(tombstone('2026-11-14T00:00:00.000Z')), deleted: true, updatedAt: '2026-11-14T00:00:00.000Z' },
      { collection: 'agentProjects', recordKey: `path:${PROJECT_PATH}`, payload: JSON.stringify(tombstone('2026-11-20T00:00:00.000Z')), deleted: true, updatedAt: '2026-11-20T00:00:00.000Z' }
    ]
    const { data: remoteData } = recordsToDataset(rows)
    expect((remoteData.syncTombstones as any[])).toHaveLength(2)

    const result = mergeCloudSyncData({ agentProjects: [], syncTombstones: [] } as any, remoteData, {}, { prefer: 'newer' })
    expect(result.data.syncTombstones).toHaveLength(1)
  })

  it('业务数据出现重复记录时仍然报错，不静默吞掉', () => {
    const duplicated: any = {
      prompts: [
        { id: 1, uuid: 'u1', title: 'A' },
        { id: 1, uuid: 'u1', title: 'B' }
      ],
      syncTombstones: []
    }

    expect(() => mergeCloudSyncData(duplicated, {}, {}, { prefer: 'newer' }))
      .toThrow(/同步数据包含重复记录: prompts/)
  })

  it('MySQL 同步入口的去重链路：导出数据经 applyCloudSyncTombstones 后只剩一条', () => {
    const exported: any = {
      agentProjects: [],
      syncTombstones: [tombstone('2026-11-14T00:00:00.000Z'), tombstone('2026-11-20T00:00:00.000Z')]
    }

    const localData = normalizeCloudSyncDataSet(applyCloudSyncTombstones(exported))

    expect(localData.syncTombstones).toHaveLength(1)
    expect(() => mergeCloudSyncData(localData, {}, {}, { prefer: 'newer' })).not.toThrow()
  })
})
