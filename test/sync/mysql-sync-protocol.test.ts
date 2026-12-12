import { describe, expect, it } from 'vitest'
import {
  MYSQL_CONFIG_SYNC_RECORD_ID,
  MYSQL_SETTINGS_SYNC_COLLECTION,
  MysqlSyncPayloadError,
  createRecordIndex,
  datasetToRecords,
  diffDatasetForPush,
  mergeRecordRows,
  recordsToDataset,
  toRecordIndexKey,
  toStorageRecordKey,
  type MysqlSyncRecordRow
} from '@shared/mysql-sync-protocol'

const basePrompt = {
  uuid: 'p-1',
  id: 1,
  title: '第一条',
  content: 'hello',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

describe('mysql sync protocol / datasetToRecords', () => {
  it('把每条记录拆成一行，并带稳定的键与哈希', () => {
    const records = datasetToRecords({
      prompts: [basePrompt, { uuid: 'p-2', title: '第二条' }],
      categories: [{ uuid: 'c-1', name: '分类' }]
    })

    expect(records).toHaveLength(3)
    expect(records.map(record => `${record.collection}|${record.recordKey}`)).toEqual([
      'categories|uuid:c-1',
      'prompts|uuid:p-1',
      'prompts|uuid:p-2'
    ])
    expect(records.every(record => record.deleted === false)).toBe(true)
    expect(JSON.parse(records[1].payload)).toEqual(basePrompt)
    expect(records[1].contentHash).toMatch(/^fnv1a32:/)
  })

  it('同样的数据每次得到同样的结果与顺序', () => {
    const first = datasetToRecords({ prompts: [basePrompt, { uuid: 'p-2', title: 'x' }] })
    const second = datasetToRecords({ prompts: [{ uuid: 'p-2', title: 'x' }, basePrompt] })
    expect(second).toEqual(first)
  })

  it('同一记录键重复时保留最后一条', () => {
    const records = datasetToRecords({
      prompts: [{ uuid: 'p-1', title: '旧' }, { uuid: 'p-1', title: '新' }]
    })
    expect(records).toHaveLength(1)
    expect(JSON.parse(records[0].payload).title).toBe('新')
  })

  it('没有身份字段的超长键被压成短哈希，长度不超过 191', () => {
    const longValue = 'x'.repeat(500)
    const records = datasetToRecords({ prompts: [{ content: longValue, title: '无 id' }] })
    expect(records).toHaveLength(1)
    expect(records[0].recordKey.startsWith('hash:')).toBe(true)
    expect(records[0].recordKey.length).toBeLessThanOrEqual(191)
  })

  it('toStorageRecordKey 只压缩超长或 hash: 开头的键', () => {
    expect(toStorageRecordKey('uuid:abc')).toBe('uuid:abc')
    expect(toStorageRecordKey('hash:whatever')).toMatch(/^hash:[0-9a-f]{8}$/)
    expect(toStorageRecordKey(`uuid:${'a'.repeat(200)}`).length).toBeLessThanOrEqual(191)
  })

  it('tombstone 覆盖同键的存活记录', () => {
    const records = datasetToRecords({
      prompts: [{ uuid: 'p-1', title: '还在' }],
      syncTombstones: [
        {
          collectionName: 'prompts',
          recordKey: 'uuid:p-1',
          recordUuid: 'p-1',
          deletedAt: '2026-02-01T00:00:00.000Z'
        }
      ]
    })

    expect(records).toHaveLength(1)
    expect(records[0].deleted).toBe(true)
    expect(JSON.parse(records[0].payload).recordKey).toBe('uuid:p-1')
  })

  it('删除后重新创建、且记录比删除更晚时保留记录', () => {
    const records = datasetToRecords({
      prompts: [{ uuid: 'p-1', title: '重建', updatedAt: '2026-03-01T00:00:00.000Z' }],
      syncTombstones: [
        {
          collectionName: 'prompts',
          recordKey: 'uuid:p-1',
          deletedAt: '2026-02-01T00:00:00.000Z'
        }
      ]
    })

    expect(records).toHaveLength(1)
    expect(records[0].deleted).toBe(false)
  })

  it('tombstone 里没有 recordKey 时退回 recordUuid', () => {
    const records = datasetToRecords({
      syncTombstones: [
        { collectionName: 'prompts', recordUuid: 'p-9', deletedAt: '2026-02-01T00:00:00.000Z' }
      ]
    })
    expect(records[0].recordKey).toBe('uuid:p-9')
  })

  it('忽略非数组集合与空记录', () => {
    const records = datasetToRecords({
      prompts: [null, undefined, basePrompt] as any,
      settings: 'not-array' as any
    })
    expect(records).toHaveLength(1)
  })

  it('遇到 Blob 直接报错，不做有损序列化', () => {
    expect(() => datasetToRecords({
      prompts: [{ uuid: 'p-blob', imageBlobs: [new Blob(['x'])] }]
    })).toThrow(MysqlSyncPayloadError)
  })
})

describe('mysql sync protocol / recordsToDataset', () => {
  const rows: MysqlSyncRecordRow[] = [
    {
      collection: 'prompts',
      recordKey: 'uuid:p-1',
      payload: JSON.stringify(basePrompt),
      contentHash: 'fnv1a32:00000000',
      deleted: false,
      version: 5
    },
    {
      collection: 'prompts',
      recordKey: 'uuid:p-2',
      payload: JSON.stringify({
        collectionName: 'prompts',
        recordKey: 'uuid:p-2',
        deletedAt: '2026-02-01T00:00:00.000Z'
      }),
      contentHash: 'fnv1a32:11111111',
      deleted: true,
      version: 6
    }
  ]

  it('存活行还原成记录，删除行还原成 tombstone', () => {
    const { data, skipped } = recordsToDataset(rows)
    expect(skipped).toHaveLength(0)
    expect(data.prompts).toEqual([basePrompt])
    expect(data.syncTombstones).toEqual([
      {
        collectionName: 'prompts',
        recordKey: 'uuid:p-2',
        deletedAt: '2026-02-01T00:00:00.000Z'
      }
    ])
  })

  it('坏 JSON 不会让整批失败，只记录跳过项', () => {
    const { data, skipped } = recordsToDataset([
      ...rows,
      {
        collection: 'prompts',
        recordKey: 'uuid:broken',
        payload: '{not json',
        contentHash: 'fnv1a32:22222222',
        deleted: false,
        version: 7
      }
    ])
    expect(data.prompts).toEqual([basePrompt])
    expect(skipped).toEqual([
      { collection: 'prompts', recordKey: 'uuid:broken', reason: 'invalid-payload' }
    ])
  })

  it('删除行缺字段时补齐 collection 与 recordKey', () => {
    const { data } = recordsToDataset([
      {
        collection: 'categories',
        recordKey: 'uuid:c-1',
        payload: JSON.stringify({ deletedAt: '2026-02-01T00:00:00.000Z' }),
        contentHash: 'fnv1a32:33333333',
        deleted: true,
        version: 8
      }
    ])
    expect(data.syncTombstones).toEqual([
      {
        collectionName: 'categories',
        recordKey: 'uuid:c-1',
        deletedAt: '2026-02-01T00:00:00.000Z'
      }
    ])
  })

  it('往返一趟后数据语义不变', () => {
    const original = {
      prompts: [basePrompt, { uuid: 'p-2', title: '第二条', order: 2 }],
      categories: [{ uuid: 'c-1', name: '分类' }]
    }
    const restored = recordsToDataset(datasetToRecords(original) as MysqlSyncRecordRow[]).data
    expect(restored.prompts).toEqual(original.prompts)
    expect(restored.categories).toEqual(original.categories)
    expect(restored.syncTombstones).toEqual([])
  })
})

describe('mysql sync protocol / diffDatasetForPush', () => {
  it('基线为空时全部算新增', () => {
    const plan = diffDatasetForPush({ prompts: [basePrompt] }, {})
    expect(plan.upserts).toHaveLength(1)
    expect(plan.deletes).toHaveLength(0)
    expect(plan.unchanged).toBe(0)
  })

  it('内容一致的行不重复推送', () => {
    const local = { prompts: [basePrompt] }
    const baseline = createRecordIndex(datasetToRecords(local))
    const plan = diffDatasetForPush(local, baseline)
    expect(plan.upserts).toHaveLength(0)
    expect(plan.unchanged).toBe(1)
  })

  it('改了内容只推送改动的那条', () => {
    const baseline = createRecordIndex(datasetToRecords({
      prompts: [basePrompt, { uuid: 'p-2', title: '第二条' }]
    }))
    const plan = diffDatasetForPush({
      prompts: [basePrompt, { uuid: 'p-2', title: '改过了' }]
    }, baseline)
    expect(plan.upserts.map(record => record.recordKey)).toEqual(['uuid:p-2'])
    expect(plan.unchanged).toBe(1)
  })

  it('本地删除（tombstone）走删除行', () => {
    const baseline = createRecordIndex(datasetToRecords({ prompts: [basePrompt] }))
    const plan = diffDatasetForPush({
      prompts: [],
      syncTombstones: [
        { collectionName: 'prompts', recordKey: 'uuid:p-1', deletedAt: '2026-02-01T00:00:00.000Z' }
      ]
    }, baseline)
    expect(plan.upserts).toHaveLength(0)
    expect(plan.deletes).toHaveLength(1)
    expect(plan.deletes[0].deleted).toBe(true)
  })

  it('业务数据：本地没有记录也没有墓碑时仍补删除标记（键迁移需要）', () => {
    const baseline = createRecordIndex(datasetToRecords({ prompts: [basePrompt] }))
    const plan = diffDatasetForPush({}, baseline, { now: '2026-05-01T00:00:00.000Z' })
    expect(plan.deletes).toHaveLength(1)
    expect(JSON.parse(plan.deletes[0].payload).deletedAt).toBe('2026-05-01T00:00:00.000Z')
  })

  it('红线：配置整包行（含密钥）绝不参与推断删除', () => {
    // 会话未解锁 / 导出失败时，本轮本地采集不到配置行，基线里却还有它。
    // 若被推断成删除，就会把云端配置连同密钥一起删掉 —— 必须硬性跳过。
    const baseline = createRecordIndex([
      {
        collection: MYSQL_SETTINGS_SYNC_COLLECTION,
        recordKey: MYSQL_CONFIG_SYNC_RECORD_ID,
        payload: '{}',
        contentHash: 'fnv1a32:deadbeef',
        deleted: false
      }
    ])
    const plan = diffDatasetForPush({}, baseline, { now: '2026-05-01T00:00:00.000Z' })
    expect(plan.deletes).toHaveLength(0)
    expect(plan.upserts).toHaveLength(0)
  })

  it('显式墓碑（syncTombstones）产生删除标记', () => {
    const baseline = createRecordIndex(datasetToRecords({ prompts: [basePrompt] }))
    const plan = diffDatasetForPush({
      prompts: [],
      syncTombstones: [
        { collectionName: 'prompts', recordKey: 'uuid:p-1', deletedAt: '2026-05-01T00:00:00.000Z' }
      ]
    }, baseline, { now: '2026-05-01T00:00:00.000Z' })
    expect(plan.deletes).toHaveLength(1)
    expect(plan.deletes[0].deleted).toBe(true)
  })

  it('基线里已是删除态时不再重复推送删除', () => {
    const baseline = createRecordIndex([
      {
        collection: 'prompts',
        recordKey: 'uuid:p-1',
        payload: '{}',
        contentHash: 'fnv1a32:00000000',
        deleted: true
      }
    ])
    const plan = diffDatasetForPush({}, baseline)
    expect(plan.deletes).toHaveLength(0)
  })

  it('删除状态翻转（删除后重建）会当成一次修改', () => {
    const baseline = createRecordIndex([
      {
        collection: 'prompts',
        recordKey: 'uuid:p-1',
        payload: '{}',
        contentHash: 'fnv1a32:00000000',
        deleted: true
      }
    ])
    const plan = diffDatasetForPush({ prompts: [basePrompt] }, baseline)
    expect(plan.upserts).toHaveLength(1)
  })
})

describe('mysql sync protocol / 索引工具', () => {
  it('createRecordIndex 用 collection + recordKey 作键', () => {
    const index = createRecordIndex(datasetToRecords({ prompts: [basePrompt] }))
    expect(Object.keys(index)).toEqual([toRecordIndexKey('prompts', 'uuid:p-1')])
    expect(index[toRecordIndexKey('prompts', 'uuid:p-1')]).toMatchObject({
      collection: 'prompts',
      recordKey: 'uuid:p-1',
      deleted: false
    })
  })

  it('mergeRecordRows 同键后出现的覆盖先出现的', () => {
    const target = mergeRecordRows(new Map(), [
      { collection: 'prompts', recordKey: 'k', payload: '1', contentHash: 'a', deleted: false, version: 1 }
    ])
    mergeRecordRows(target, [
      { collection: 'prompts', recordKey: 'k', payload: '2', contentHash: 'b', deleted: false, version: 2 }
    ])
    expect(target.size).toBe(1)
    expect(target.get(toRecordIndexKey('prompts', 'k'))?.version).toBe(2)
  })
})
