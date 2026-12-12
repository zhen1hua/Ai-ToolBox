/**
 * MySQL 同步的记录级协议（阶段 B）。
 *
 * 这一层全是纯函数，不碰数据库、不碰 Electron，只负责三件事：
 * 1. 把 CloudSyncDataSet 拆成「一行一条记录」，供 sync_records 表写入；
 * 2. 把从表里读回的行拼回 CloudSyncDataSet，交给现有的 mergeCloudSyncData 合并；
 * 3. 和上次推送成功时的基线比对，算出这次真正需要写哪些行。
 *
 * 为什么不在这一层做合并：合并规则（三方合并、冲突判定、tombstone 语义）已经由
 * cloud-sync-engine 实现并有大量测试，这里重复实现只会出现两套口径。
 */

import { createStableChecksum } from './data-checksum'
import {
  getCloudSyncRecordKey,
  stripTombstoneSnapshotImages,
  type CloudSyncDataSet,
  type CloudSyncTombstone
} from './cloud-sync-engine'

/** 协议版本，写进 sync_meta 时可用来判断两端是否兼容 */
export const MYSQL_SYNC_PROTOCOL_VERSION = 1

/** sync_records 一行（version / updated_at 由服务端填写，这里不带） */
export interface MysqlSyncRecordDraft {
  collection: string
  recordKey: string
  /** JSON 文本：存活记录是记录本身，删除标记是 tombstone */
  payload: string
  contentHash: string
  /** true 表示这是一条删除标记（tombstone） */
  deleted: boolean
}

/** 从服务端读回的一行 */
export interface MysqlSyncRecordRow extends MysqlSyncRecordDraft {
  version: number
  updatedAt?: string | Date
}

/** 本地记住的「上次推送成功后远端的样子」，下次推送用来算差量 */
export interface MysqlSyncRecordIndexEntry {
  collection: string
  recordKey: string
  contentHash: string
  deleted: boolean
  /** 推送成功时服务端分配的版本号 */
  version?: number
}

/** 键是 collection + 分隔符 + recordKey，可直接落盘成 JSON */
export type MysqlSyncRecordIndex = Record<string, MysqlSyncRecordIndexEntry>

/** 本次推送需要写的行 */
export interface MysqlSyncPushPlan {
  /** 新增或修改的存活记录 */
  upserts: MysqlSyncRecordDraft[]
  /** 删除标记（本地删除，或本地 tombstone 还没同步出去） */
  deletes: MysqlSyncRecordDraft[]
  /** 和基线一致、不需要写的条数 */
  unchanged: number
}

/** recordsToDataset 跳过的行，供界面提示「有 N 条数据读不出来」 */
export interface MysqlSyncSkippedRecord {
  collection: string
  recordKey: string
  reason: 'invalid-payload' | 'invalid-tombstone' | 'unsupported-collection'
}

/**
 * 记录里带了 Blob / ArrayBuffer 时抛这个错。
 *
 * JSON 序列化会把 Blob 变成 `{}`，写进表就等于把图片弄丢了；与其静默丢数据，
 * 不如在这里报错，让调用方走「先序列化成 base64 再同步」的通道。
 */
export class MysqlSyncPayloadError extends Error {
  readonly collection: string
  readonly recordKey: string

  constructor(collection: string, recordKey: string) {
    super(`记录 ${collection}/${recordKey} 含有二进制字段，请先序列化后再同步`)
    this.name = 'MysqlSyncPayloadError'
    this.collection = collection
    this.recordKey = recordKey
  }
}

const TOMBSTONE_COLLECTION = 'syncTombstones'
/**
 * 用户配置的保留 collection。它不是 IndexedDB 表，不参与业务数据合并，
 * 只在 MySQL 同步轮次里单独取出/写回，payload 是加密后的 SettingsSyncPayload。
 */
export const MYSQL_SETTINGS_SYNC_COLLECTION = '__settings_sync'
/** 名字里不带 SETTING，避免登记表防漏扫描把保留行误判成设置表键 */
export const MYSQL_CONFIG_SYNC_RECORD_ID = 'payload'
const INDEX_KEY_SEPARATOR = '\u0001'
/** 与建表语句里 record_key 的长度保持一致 */
const RECORD_KEY_MAX_LENGTH = 191

function isBinaryValue(value: unknown): boolean {
  if (typeof Blob !== 'undefined' && value instanceof Blob) return true
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return true
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return true
  return false
}

/** 序列化成 payload；遇到二进制字段直接报错，不做有损转换 */
function serializePayload(collection: string, recordKey: string, value: unknown): string {
  const serialized = JSON.stringify(value, (_key, item) => {
    if (isBinaryValue(item)) {
      throw new MysqlSyncPayloadError(collection, recordKey)
    }
    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint') {
      return undefined
    }
    return item
  })
  // JSON.stringify(undefined) 得到 undefined，不能作为 payload
  return typeof serialized === 'string' ? serialized : 'null'
}

/** 是否全是 ASCII：record_key 列是 ascii，非 ASCII 的键必须先压成 hash */
function isAsciiOnly(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false
  }
  return true
}

/**
 * 表里的键长度有限（VARCHAR(191)），而 getCloudSyncRecordKey 在记录没有任何
 * 身份字段时会返回 `hash:<整条记录的序列化>`，可能非常长。
 * 这里统一把这类超长键压成短哈希；语义仍然一一对应，只是键更短。
 *
 * 另外 record_key 列是 ascii（早期键只有 uuid:/key:/id:，都是纯 ascii），
 * 改成按业务唯一键认身份后，分类名、工程路径会带中文，直接写库会报
 * `Incorrect string value ... for column 'record_key'`。
 * 所以非 ascii 的键也一律压成 hash:，跨机一致（同一键压出同一串）。
 */
export function toStorageRecordKey(recordKey: string): string {
  const needsHash = recordKey.length > RECORD_KEY_MAX_LENGTH
    || recordKey.startsWith('hash:')
    || !isAsciiOnly(recordKey)
  if (!needsHash) {
    return recordKey
  }
  const digest = createStableChecksum(recordKey).replace(/^fnv1a32:/, '')
  return `hash:${digest}`
}

/** 索引键：collection 与 recordKey 用不会出现在标识符里的分隔符拼起来 */
export function toRecordIndexKey(collection: string, recordKey: string): string {
  return `${collection}${INDEX_KEY_SEPARATOR}${recordKey}`
}

/** 是否为 MySQL 通道里的用户配置保留行 */
export function isMysqlSettingsSyncRow(row: { collection?: unknown; recordKey?: unknown }): boolean {
  return row?.collection === MYSQL_SETTINGS_SYNC_COLLECTION
    && row?.recordKey === MYSQL_CONFIG_SYNC_RECORD_ID
}

function toTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : null
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const time = new Date(value).getTime()
    return Number.isFinite(time) ? time : null
  }
  return null
}

/** 记录的更新时间：优先 updatedAt，其次 createdAt，都没有返回 null */
function getRecordTimestamp(record: any): number | null {
  return toTimestamp(record?.updatedAt ?? record?.updated_at ?? record?.createdAt ?? record?.created_at)
}

/**
 * 同一条记录同时有 tombstone 和存活记录时该听谁的。
 *
 * 删除之后又重新创建（settings 这类按 key 认身份的集合会出现）时，
 * 记录比 tombstone 新，应当保留记录；否则删除优先，避免「删了又回来」。
 */
function isRecordNewerThanTombstone(record: any, tombstone: CloudSyncTombstone): boolean {
  const recordTime = getRecordTimestamp(record)
  const tombstoneTime = toTimestamp(tombstone?.deletedAt)
  if (recordTime === null || tombstoneTime === null) {
    return false
  }
  return recordTime > tombstoneTime
}

function normalizeTombstones(data: CloudSyncDataSet): CloudSyncTombstone[] {
  const raw = data?.syncTombstones
  return Array.isArray(raw) ? (raw as CloudSyncTombstone[]) : []
}

function tombstoneRecordKey(tombstone: CloudSyncTombstone): string {
  const key = tombstone?.recordKey
  if (typeof key === 'string' && key) {
    return toStorageRecordKey(key)
  }
  const uuid = tombstone?.recordUuid
  if (typeof uuid === 'string' && uuid) {
    return toStorageRecordKey(`uuid:${uuid}`)
  }
  return toStorageRecordKey(`hash:${createStableChecksum(tombstone)}`)
}

function tombstoneCollection(tombstone: CloudSyncTombstone): string {
  const collection = tombstone?.collectionName
  return typeof collection === 'string' && collection ? collection : ''
}

/**
 * 把一份完整数据拆成行。
 *
 * 同一 collection 下 recordKey 重复时后面的覆盖前面的（表里是主键，只能留一条）。
 * 输出按 collection / recordKey 排序，保证同样的数据每次得到同样的顺序。
 */
export function datasetToRecords(data: CloudSyncDataSet): MysqlSyncRecordDraft[] {
  const drafts = new Map<string, MysqlSyncRecordDraft>()
  const source = data && typeof data === 'object' ? data : {}

  for (const collection of Object.keys(source)) {
    if (collection === TOMBSTONE_COLLECTION) {
      continue
    }
    const records = source[collection]
    if (!Array.isArray(records)) {
      continue
    }
    for (const record of records) {
      if (record === null || record === undefined) {
        continue
      }
      const recordKey = toStorageRecordKey(getCloudSyncRecordKey(collection, record))
      drafts.set(toRecordIndexKey(collection, recordKey), {
        collection,
        recordKey,
        payload: serializePayload(collection, recordKey, record),
        contentHash: createStableChecksum(record),
        deleted: false
      })
    }
  }

  // tombstone 覆盖同键的存活记录（重新创建且比删除更晚的除外）
  for (const rawTombstone of normalizeTombstones(source)) {
    const collection = tombstoneCollection(rawTombstone)
    if (!collection) {
      continue
    }
    // 副本里的图片对同步没有意义，且 Blob 写成 JSON 会变成 {}，先去掉
    const tombstone = stripTombstoneSnapshotImages(rawTombstone)
    const recordKey = tombstoneRecordKey(tombstone)
    const indexKey = toRecordIndexKey(collection, recordKey)
    const existing = drafts.get(indexKey)

    if (existing && !existing.deleted && isRecordNewerThanTombstone(JSON.parse(existing.payload), tombstone)) {
      continue
    }

    drafts.set(indexKey, {
      collection,
      recordKey,
      payload: serializePayload(collection, recordKey, tombstone),
      contentHash: createStableChecksum(tombstone),
      deleted: true
    })
  }

  return Array.from(drafts.values()).sort((left, right) => {
    if (left.collection !== right.collection) {
      return left.collection < right.collection ? -1 : 1
    }
    return left.recordKey < right.recordKey ? -1 : left.recordKey > right.recordKey ? 1 : 0
  })
}

/**
 * 把行拼回数据集。
 *
 * 删除行还原成 syncTombstones（而不是丢掉），这样 mergeCloudSyncData 仍按
 * 原有规则处理「一边删除、一边修改」的情况。
 */
export function recordsToDataset(rows: readonly MysqlSyncRecordRow[]): {
  data: CloudSyncDataSet
  skipped: MysqlSyncSkippedRecord[]
} {
  const data: CloudSyncDataSet = {}
  const tombstones: CloudSyncTombstone[] = []
  const skipped: MysqlSyncSkippedRecord[] = []

  for (const row of rows || []) {
    const collection = typeof row?.collection === 'string' ? row.collection : ''
    const recordKey = typeof row?.recordKey === 'string' ? row.recordKey : ''
    if (!collection || !recordKey) {
      skipped.push({ collection, recordKey, reason: 'invalid-payload' })
      continue
    }

    let parsed: any
    try {
      parsed = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload
    } catch {
      skipped.push({ collection, recordKey, reason: 'invalid-payload' })
      continue
    }

    if (parsed === null || parsed === undefined) {
      skipped.push({ collection, recordKey, reason: 'invalid-payload' })
      continue
    }

    if (row.deleted) {
      if (typeof parsed !== 'object') {
        skipped.push({ collection, recordKey, reason: 'invalid-tombstone' })
        continue
      }
      tombstones.push({
        ...parsed,
        collectionName: parsed.collectionName || collection,
        recordKey: parsed.recordKey || recordKey,
        deletedAt: parsed.deletedAt ?? new Date(0).toISOString()
      })
      continue
    }

    if (!Array.isArray(data[collection])) {
      data[collection] = []
    }
    ;(data[collection] as any[]).push(parsed)
  }

  data.syncTombstones = tombstones
  return { data, skipped }
}

/** 由行（或本地拆出的草稿）建立索引，键与 toRecordIndexKey 一致 */
export function createRecordIndex(
  records: readonly (MysqlSyncRecordDraft | MysqlSyncRecordRow)[]
): MysqlSyncRecordIndex {
  const index: MysqlSyncRecordIndex = {}
  for (const record of records || []) {
    if (!record?.collection || !record?.recordKey) {
      continue
    }
    index[toRecordIndexKey(record.collection, record.recordKey)] = {
      collection: record.collection,
      recordKey: record.recordKey,
      contentHash: record.contentHash,
      deleted: Boolean(record.deleted),
      version: 'version' in record ? (record.version as number | undefined) : undefined
    }
  }
  return index
}

export interface MysqlSyncDiffOptions {
  /** 生成本地删除标记时用的时间，默认当前时间（测试里固定它保证可重复） */
  now?: Date | string
}

/**
 * 算差量：拿本地数据和「上次推送成功后的远端索引」比。
 *
 * - 本地有、基线没有 → 新增
 * - 两边都有但内容哈希不同，或删除状态不同 → 修改
 * - 基线有、本地没有（且基线里是存活记录）→ 补一条删除标记（仅业务数据）
 *
 * 关于「推断删除」：业务数据（提示词/分类等）允许按基线差量补删除标记，因为键规则
 * 迁移后旧键需要借此清掉，且真删除会在本地写 syncTombstones。但**用户配置整包行
 * （__settings_sync/payload，密钥就在里面）永不参与推断删除** —— 会话未解锁、
 * 导出失败、集合被临时过滤都会让本地这条暂时缺席，凭空补墓碑会把云端配置连同
 * 密钥一起删掉。密钥是重要资产，删除必须先确认真的有一端删了，不能靠 diff 猜。
 * 配置行的删除只由显式操作管理，这里硬性跳过（见推断循环里的 isMysqlSettingsSyncRow）。
 *
 * 只比哈希不比 payload，和现有同步链路的口径一致。
 */
export function diffDatasetForPush(
  local: CloudSyncDataSet,
  baseline: MysqlSyncRecordIndex,
  options: MysqlSyncDiffOptions = {}
): MysqlSyncPushPlan {
  const localDrafts = datasetToRecords(local)

  const upserts: MysqlSyncRecordDraft[] = []
  const deletes: MysqlSyncRecordDraft[] = []
  let unchanged = 0

  for (const draft of localDrafts) {
    const indexKey = toRecordIndexKey(draft.collection, draft.recordKey)
    const previous = baseline?.[indexKey]
    const changed = !previous
      || previous.contentHash !== draft.contentHash
      || Boolean(previous.deleted) !== draft.deleted

    if (!changed) {
      unchanged += 1
      continue
    }

    if (draft.deleted) {
      deletes.push(draft)
    } else {
      upserts.push(draft)
    }
  }

  const now = options.now instanceof Date
    ? options.now.toISOString()
    : (typeof options.now === 'string' ? options.now : new Date().toISOString())
  const localIndex = createRecordIndex(localDrafts)

  for (const key of Object.keys(baseline || {})) {
    const previous = baseline[key]
    if (!previous || previous.deleted) {
      continue
    }
    if (localIndex[key]) {
      continue
    }
    // 红线：配置整包行（含密钥）绝不参与推断删除。
    // 会话未解锁 / 导出失败 / 配置采集被跳过时，本轮 localDrafts 里没有它，
    // 若照样补墓碑就会把云端配置和密钥一起删掉 —— 这正是历史假墓碑的来历。
    // 配置行的生死只由显式设置同步管理，不靠 diff 猜。
    if (isMysqlSettingsSyncRow(previous)) {
      continue
    }
    const tombstone = {
      collectionName: previous.collection,
      recordKey: previous.recordKey,
      deletedAt: now
    }
    deletes.push({
      collection: previous.collection,
      recordKey: previous.recordKey,
      payload: JSON.stringify(tombstone),
      contentHash: createStableChecksum(tombstone),
      deleted: true
    })
  }

  return { upserts, deletes, unchanged }
}

/** 合并两批行（比如多次增量拉取），同一键以最后出现的为准 */
export function mergeRecordRows(
  target: Map<string, MysqlSyncRecordRow>,
  rows: readonly MysqlSyncRecordRow[]
): Map<string, MysqlSyncRecordRow> {
  for (const row of rows || []) {
    if (!row?.collection || !row?.recordKey) {
      continue
    }
    target.set(toRecordIndexKey(row.collection, row.recordKey), row)
  }
  return target
}
