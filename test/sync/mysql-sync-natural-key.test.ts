import { describe, expect, it } from 'vitest'
import { getCloudSyncRecordKey, mergeCloudSyncData } from '@shared/cloud-sync-engine'
import {
  datasetToRecords,
  createRecordIndex,
  diffDatasetForPush,
  toStorageRecordKey
} from '@shared/mysql-sync-protocol'

/**
 * 回归：两台机器各自导入同一个 GitHub 仓库（ownerRepo 相同、uuid 不同）时，
 * 记录键必须落在业务唯一键上，否则合并后会把两条都保留，
 * 写回 IndexedDB 时撞上 ownerRepo 唯一索引（githubProjects.ownerRepo）。
 */
describe('业务唯一键就是同步身份键', () => {
  it('githubProjects 用 ownerRepo 做键，而不是 uuid', () => {
    expect(getCloudSyncRecordKey('githubProjects', { uuid: 'u-1', ownerRepo: 'scrapy/scrapy' }))
      .toBe('ownerRepo:scrapy/scrapy')
  })

  it('githubCategories 用 name 做键', () => {
    expect(getCloudSyncRecordKey('githubCategories', { uuid: 'c-1', name: '工具' }))
      .toBe('name:工具')
  })

  it('agentProjects 用 path 做键', () => {
    expect(getCloudSyncRecordKey('agentProjects', { uuid: 'a-1', path: 'D:\\work\\demo' }))
      .toBe('path:D:\\work\\demo')
  })

  it('缺业务唯一键时退回 uuid', () => {
    expect(getCloudSyncRecordKey('githubProjects', { uuid: 'u-9' })).toBe('uuid:u-9')
  })

  it('两边 ownerRepo 相同、uuid 不同，合并后只剩一条且保留较新的', () => {
    const local = {
      githubProjects: [
        { id: 1, uuid: 'u-a', ownerRepo: 'scrapy/scrapy', stars: 1, updatedAt: '2026-12-01T00:00:00.000Z' }
      ]
    }
    const remote = {
      githubProjects: [
        { id: 1, uuid: 'u-b', ownerRepo: 'scrapy/scrapy', stars: 2, updatedAt: '2026-12-02T00:00:00.000Z' }
      ]
    }

    const result = mergeCloudSyncData(local, remote, {})

    expect(result.data.githubProjects).toHaveLength(1)
    expect(result.data.githubProjects[0].uuid).toBe('u-b')
    expect(result.data.githubProjects[0].stars).toBe(2)
  })

  it('拆成行之后也只有一条记录，键是 ownerRepo', () => {
    const merged = mergeCloudSyncData(
      { githubProjects: [{ id: 1, uuid: 'u-a', ownerRepo: 'scrapy/scrapy', updatedAt: '2026-12-01T00:00:00.000Z' }] },
      { githubProjects: [{ id: 1, uuid: 'u-b', ownerRepo: 'scrapy/scrapy', updatedAt: '2026-12-02T00:00:00.000Z' }] },
      {}
    )

    const rows = datasetToRecords(merged.data)
    expect(rows.map(row => `${row.collection}|${row.recordKey}`)).toEqual(['githubProjects|ownerRepo:scrapy/scrapy'])
  })

  it('键规则换过之后，旧 uuid 键的远端行会被一条删除标记清掉', () => {
    const data = {
      githubProjects: [{ id: 1, uuid: 'u-a', ownerRepo: 'scrapy/scrapy', updatedAt: '2026-12-02T00:00:00.000Z' }]
    }
    // 模拟历史推送留下的基线：键还是 uuid:u-a
    const baseline = createRecordIndex([
      {
        collection: 'githubProjects',
        recordKey: 'uuid:u-a',
        contentHash: 'fnv1a32:deadbeef',
        deleted: false
      }
    ])

    const plan = diffDatasetForPush(data, baseline)

    expect(plan.upserts.map(item => item.recordKey)).toEqual(['ownerRepo:scrapy/scrapy'])
    expect(plan.deletes.map(item => item.recordKey)).toEqual(['uuid:u-a'])
  })
})

/**
 * 回归：sync_records.record_key 是 ascii 列（原先 key 只有 uuid:/key:/id: 这类纯 ascii）。
 * 改成业务键认身份后，分类名、工程路径会带中文，直接写库报
 * `Incorrect string value ... for column 'record_key'`。
 * 存储层统一把非 ascii 的键压成 hash:，保持列类型不变、且跨机一致。
 */
function isAsciiOnly(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false
  }
  return true
}

describe('存储键必须是 ascii', () => {
  it('中文业务键被压成 hash:，长度不超过 191', () => {
    const stored = toStorageRecordKey('name:工具')
    expect(stored.startsWith('hash:')).toBe(true)
    expect(stored.length).toBeLessThanOrEqual(191)
    expect(isAsciiOnly(stored)).toBe(true)
  })

  it('同样的中文键每次压出同样的结果（跨机一致）', () => {
    const a = toStorageRecordKey('path:F://电商AI自动化//自动发布产品')
    const b = toStorageRecordKey('path:F://电商AI自动化//自动发布产品')
    expect(a).toBe(b)
  })

  it('不同的中文键不会撞在一起', () => {
    const keys = new Set([
      toStorageRecordKey('name:工具'),
      toStorageRecordKey('name:详情'),
      toStorageRecordKey('path:F://电商AI自动化//自动发布产品'),
      toStorageRecordKey('path:F://电商AI自动化//自动发布产品2')
    ])
    expect(keys.size).toBe(4)
  })

  it('纯 ascii 的键保持原样', () => {
    expect(toStorageRecordKey('ownerRepo:scrapy/scrapy')).toBe('ownerRepo:scrapy/scrapy')
    expect(toStorageRecordKey('uuid:3a40ddef-01ac-48b2')).toBe('uuid:3a40ddef-01ac-48b2')
  })

  it('中文分类拆成行之后键是纯 ascii', () => {
    const rows = datasetToRecords({ githubCategories: [{ id: 1, uuid: 'c-1', name: '工具' }] })
    expect(rows).toHaveLength(1)
    expect(isAsciiOnly(rows[0].recordKey)).toBe(true)
  })
})
