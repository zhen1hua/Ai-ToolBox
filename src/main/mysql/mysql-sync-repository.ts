/**
 * MySQL 同步的读写层（阶段 C1）。
 *
 * 主进程负责真正碰数据库：
 * - pull：按全局递增 version 增量读行，读完把该设备的游标前移；
 * - push：在一个事务里把本批行写进去，同时原子地推进 sync_meta.cursor。
 *
 * version 由服务端分配而不是客户端本地生成，避免两台机器的版本号撞车。
 * 表名一律走 normalizeTablePrefix，不接受调用方拼好的字符串。
 */

import mysql from 'mysql2/promise';
import type { MysqlSyncRecordDraft, MysqlSyncRecordRow } from '../../shared/mysql-sync-protocol';
import type {
  MysqlAgentSnapshotInput,
  MysqlAgentSnapshotListResult,
  MysqlAgentSnapshotRow,
  MysqlAgentSnapshotWriteResult,
  MysqlSyncPullResult,
  MysqlSyncPushRequest,
  MysqlSyncPushResult,
  MysqlSyncErrorCode,
} from '../../shared/types/mysql-sync';
import { classifyMysqlError, normalizeTablePrefix, toErrorLike } from './mysql-errors';
import { buildConnectionOptions, withQueryTimeout, type MysqlConnectionSettings } from './mysql-client';

/** 单次拉取默认条数 / 上限 */
export const MYSQL_SYNC_PULL_DEFAULT_LIMIT = 500;
export const MYSQL_SYNC_PULL_MAX_LIMIT = 5000;

/**
 * 单条 INSERT 语句里最多写多少行。
 * 逐条插入在公网（约 30ms RTT）下推 600 条要 19 秒，合并成多行语句后能降到 1 秒级。
 */
export const MYSQL_SYNC_PUSH_BATCH_SIZE = 100;

interface ResolvedTables {
  meta: string
  devices: string
  records: string
  snapshots: string
}

function resolveTables(tablePrefix: string): ResolvedTables {
  const prefix = normalizeTablePrefix(tablePrefix);
  return {
    meta: `${prefix}sync_meta`,
    devices: `${prefix}sync_devices`,
    records: `${prefix}sync_records`,
    snapshots: `${prefix}agent_project_snapshots`,
  };
}

/** 表不存在：用户还没在设置里重新初始化，按「没有他机数据」处理即可 */
function isMissingTableError(error: unknown): boolean {
  const like = toErrorLike(error);
  const errno = Number(like.errno);
  return errno === 1146 || like.code === 'ER_NO_SUCH_TABLE';
}

function describeFailure(error: unknown): { success: false; error: string; errorCode: MysqlSyncErrorCode } {
  const { errorCode, message } = classifyMysqlError(error);
  return { success: false, error: message, errorCode };
}

function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit) || (limit as number) <= 0) return MYSQL_SYNC_PULL_DEFAULT_LIMIT;
  return Math.min(Math.floor(limit as number), MYSQL_SYNC_PULL_MAX_LIMIT);
}

/** MySQL 返回的 DATETIME 可能是字符串，统一转成 ISO；空值表示未删除 */
function toIsoString(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value) {
    const time = new Date(value);
    return Number.isNaN(time.getTime()) ? value : time.toISOString();
  }
  return undefined;
}

type ConnectionFactory = (options: mysql.ConnectionOptions) => Promise<mysql.Connection>;

interface RawRecordRow {
  collection: unknown
  record_key: unknown
  payload: unknown
  content_hash: unknown
  version: unknown
  updated_at: unknown
  deleted_at: unknown
}

interface RawSnapshotRow {
  device_id: unknown
  device_name: unknown
  scanned_at: unknown
  payload: unknown
}

function toRecordRow(row: RawRecordRow): MysqlSyncRecordRow | null {
  const collection = typeof row.collection === 'string' ? row.collection : '';
  const recordKey = typeof row.record_key === 'string' ? row.record_key : '';
  const version = Number(row.version);
  if (!collection || !recordKey || !Number.isFinite(version)) return null;

  return {
    collection,
    recordKey,
    payload: typeof row.payload === 'string' ? row.payload : '',
    contentHash: typeof row.content_hash === 'string' ? row.content_hash : '',
    version,
    updatedAt: toIsoString(row.updated_at),
    deleted: row.deleted_at !== null && row.deleted_at !== undefined,
  };
}

/** 待写入的一行，version 已由调用方按顺序分配好 */
interface PreparedRecord {
  collection: string
  recordKey: string
  payload: string
  contentHash: string
  version: number
  deleted: boolean
}

/**
 * 拼一条多行 INSERT。
 *
 * deleted_at 用 SQL 字面量而不是占位符：时间必须由服务端时钟生成，
 * 两台设备各自的本地时间戳会让「谁更新更晚」的判断失真。
 */
function buildPushStatement(table: string, rows: PreparedRecord[]): string {
  // 删除行的 deleted_at 取服务端当前时间，存活行写 NULL，所以逐行决定这段字面量
  const placeholders = rows
    .map(row => `(?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3), ${row.deleted ? 'CURRENT_TIMESTAMP(3)' : 'NULL'})`)
    .join(',\n  ');

  return `INSERT INTO \`${table}\`
             (workspace_id, collection, record_key, payload, content_hash, version, updated_at, deleted_at)
           VALUES
             ${placeholders}
             ON DUPLICATE KEY UPDATE
               payload = VALUES(payload),
               content_hash = VALUES(content_hash),
               version = VALUES(version),
               updated_at = CURRENT_TIMESTAMP(3),
               deleted_at = VALUES(deleted_at)`;
}

function buildPushParams(workspaceId: string, rows: PreparedRecord[]): unknown[] {
  const params: unknown[] = [];
  for (const row of rows) {
    params.push(workspaceId, row.collection, row.recordKey, row.payload, row.contentHash, row.version);
  }
  return params;
}

export interface MysqlSyncRepositoryOptions {
  /** 测试注入；默认 mysql2 的 createConnection */
  createConnection?: ConnectionFactory
}

export class MysqlSyncRepository {
  private readonly createConnection: ConnectionFactory;

  constructor(options: MysqlSyncRepositoryOptions = {}) {
    this.createConnection = options.createConnection
      || (async (connectionOptions: mysql.ConnectionOptions) =>
        // 默认工厂统一给连接套查询超时代理：pull/push/agent snapshot 所有查询自动带超时，
        // 避免某条 SQL 在服务器 hang 住时把整轮同步拖死。注入的测试工厂不受影响。
        withQueryTimeout(await mysql.createConnection(connectionOptions)));
  }

  /**
   * 增量拉取。
   *
   * 只按 version 排序取一页；游标取本批最大 version，没有数据时保持入参不变。
   * 读完把游标记到 sync_devices，仅作运维参考，真正的游标由调用方持久化。
   */
  async pullRecords(
    settings: MysqlConnectionSettings,
    tablePrefix: string,
    workspaceId: string,
    sinceVersion: number,
    limit?: number
  ): Promise<MysqlSyncPullResult> {
    const tables = resolveTables(tablePrefix);
    const pageSize = clampLimit(limit);
    const from = Number.isFinite(sinceVersion) && sinceVersion > 0 ? Math.floor(sinceVersion) : 0;

    let connection: mysql.Connection | null = null;
    try {
      connection = await this.createConnection(buildConnectionOptions(settings));
      const [rows] = await connection.query(
        `SELECT collection, record_key, payload, content_hash, version, updated_at, deleted_at
           FROM \`${tables.records}\`
          WHERE workspace_id = ? AND version > ?
          ORDER BY version ASC
          LIMIT ?`,
        [workspaceId, from, pageSize]
      );

      const list = Array.isArray(rows) ? (rows as RawRecordRow[]) : [];
      const records = list
        .map(toRecordRow)
        .filter((record): record is MysqlSyncRecordRow => record !== null);

      const cursor = records.length > 0 ? records[records.length - 1].version : from;

      return {
        success: true,
        records,
        cursor,
        hasMore: list.length >= pageSize,
      };
    } catch (error) {
      return describeFailure(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }

  /**
   * 批量写入。
   *
   * 事务内先锁住 sync_meta 行取当前游标，再按顺序给每条记录分配 version+1、+2……
   * 这样两台机器同时推送也不会出现相同 version。
   */
  async pushRecords(
    settings: MysqlConnectionSettings,
    tablePrefix: string,
    workspaceId: string,
    request: MysqlSyncPushRequest
  ): Promise<MysqlSyncPushResult> {
    const tables = resolveTables(tablePrefix);
    const all: MysqlSyncRecordDraft[] = [...(request.upserts || []), ...(request.deletes || [])];
    const deviceId = typeof request.deviceId === 'string' ? request.deviceId.trim() : '';

    if (!deviceId) {
      return { success: false, error: '缺少设备标识', errorCode: 'config' };
    }
    if (all.length === 0) {
      return { success: true, pushed: 0 };
    }

    let connection: mysql.Connection | null = null;
    let inTransaction = false;
    try {
      connection = await this.createConnection(buildConnectionOptions(settings));
      await connection.beginTransaction();
      inTransaction = true;

      await connection.query(
        `INSERT INTO \`${tables.meta}\` (workspace_id, \`cursor\`) VALUES (?, 0)
           ON DUPLICATE KEY UPDATE \`cursor\` = \`cursor\``,
        [workspaceId]
      );

      const [cursorRows] = await connection.query(
        `SELECT \`cursor\` FROM \`${tables.meta}\` WHERE workspace_id = ? FOR UPDATE`,
        [workspaceId]
      );
      const current = Number((cursorRows as { cursor?: unknown }[])[0]?.cursor);
      let cursor = Number.isFinite(current) ? current : 0;

      // 先把这一批整理好并分配好版本号，再按批合并成多行 INSERT
      const prepared: PreparedRecord[] = [];
      for (const record of all) {
        const collection = typeof record.collection === 'string' ? record.collection : '';
        const recordKey = typeof record.recordKey === 'string' ? record.recordKey : '';
        if (!collection || !recordKey) continue;

        cursor += 1;
        prepared.push({
          collection,
          recordKey,
          payload: typeof record.payload === 'string' ? record.payload : JSON.stringify(record.payload ?? null),
          contentHash: typeof record.contentHash === 'string' ? record.contentHash : '',
          version: cursor,
          deleted: record.deleted === true,
        });
      }

      for (let start = 0; start < prepared.length; start += MYSQL_SYNC_PUSH_BATCH_SIZE) {
        const batch = prepared.slice(start, start + MYSQL_SYNC_PUSH_BATCH_SIZE);
        // VALUES() 在 MySQL 8.0.20 起标为弃用但仍可用；换成别名写法会失去 MariaDB 兼容
        await connection.query(buildPushStatement(tables.records, batch), buildPushParams(workspaceId, batch));
      }

      await connection.query(
        `UPDATE \`${tables.meta}\` SET \`cursor\` = ? WHERE workspace_id = ?`,
        [cursor, workspaceId]
      );

      // 设备行只用来显示「谁在什么时候同步过」，游标以调用方持久化的为准
      await connection.query(
        `INSERT INTO \`${tables.devices}\` (workspace_id, device_id, device_name, last_cursor, last_seen_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP(3))
           ON DUPLICATE KEY UPDATE
             device_name = VALUES(device_name),
             last_cursor = GREATEST(last_cursor, VALUES(last_cursor)),
             last_seen_at = CURRENT_TIMESTAMP(3)`,
        [workspaceId, deviceId, request.deviceName || null, cursor]
      );

      await connection.commit();
      inTransaction = false;

      return { success: true, pushed: prepared.length, cursor };
    } catch (error) {
      if (connection && inTransaction) {
        await connection.rollback().catch(() => undefined);
      }
      return describeFailure(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }

  /**
   * 写入本机的项目快照（一台机一行，覆盖自己那份）。
   *
   * 先比 content_hash：内容没变就不写，避免每次扫描都产生一次远端写入。
   * 表不存在时返回 missingTable，调用方可提示「去设置里重新初始化」。
   */
  async upsertAgentProjectSnapshot(
    settings: MysqlConnectionSettings,
    tablePrefix: string,
    workspaceId: string,
    input: MysqlAgentSnapshotInput
  ): Promise<MysqlAgentSnapshotWriteResult> {
    const tables = resolveTables(tablePrefix);
    const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
    if (!deviceId) return { success: false, error: '缺少设备标识', errorCode: 'config' };
    if (!input.payload) return { success: false, error: '快照内容为空', errorCode: 'config' };

    const scannedAt = input.scannedAt ? new Date(input.scannedAt) : null;
    const scannedAtValue = scannedAt && !Number.isNaN(scannedAt.getTime()) ? scannedAt : null;

    let connection: mysql.Connection | null = null;
    try {
      connection = await this.createConnection(buildConnectionOptions(settings));

      const [existing] = await connection.query(
        `SELECT content_hash, device_name FROM \`${tables.snapshots}\` WHERE workspace_id = ? AND device_id = ?`,
        [workspaceId, deviceId]
      );
      const existingRow = Array.isArray(existing)
        ? (existing as { content_hash?: unknown; device_name?: unknown }[])[0]
        : undefined;
      const currentHash = existingRow?.content_hash;
      if (typeof currentHash === 'string' && currentHash === input.contentHash) {
        // 内容没变，但设备名可能变了（Windows 改了计算机名）。
        // 只更新名字，不重写 payload / scanned_at，否则他机一直显示旧主机名，
        // 直到哪天项目有增删导致哈希变化才跟着更新。
        const nextName = input.deviceName || null;
        const prevName =
          typeof existingRow?.device_name === 'string' && existingRow.device_name
            ? existingRow.device_name
            : null;
        if (nextName !== prevName) {
          await connection.query(
            `UPDATE \`${tables.snapshots}\` SET device_name = ? WHERE workspace_id = ? AND device_id = ?`,
            [nextName, workspaceId, deviceId]
          );
          return { success: true, written: true };
        }
        return { success: true, written: false, skipped: true };
      }

      await connection.query(
        `INSERT INTO \`${tables.snapshots}\`
           (workspace_id, device_id, device_name, scanned_at, payload, content_hash)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           device_name = VALUES(device_name),
           scanned_at = VALUES(scanned_at),
           payload = VALUES(payload),
           content_hash = VALUES(content_hash),
           updated_at = CURRENT_TIMESTAMP(3)`,
        [
          workspaceId,
          deviceId,
          input.deviceName || null,
          scannedAtValue,
          input.payload,
          input.contentHash,
        ]
      );
      return { success: true, written: true };
    } catch (error) {
      if (isMissingTableError(error)) {
        return {
          success: false,
          error: '快照表还没创建，请在设置里重新初始化数据表',
          errorCode: 'schema',
          missingTable: true,
        };
      }
      return describeFailure(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }

  /** 读取其它机器的快照；排除本机与历史遗留 ID。表不存在时按空列表返回。 */
  async listAgentProjectSnapshots(
    settings: MysqlConnectionSettings,
    tablePrefix: string,
    workspaceId: string,
    excludeDeviceIds: readonly string[] = []
  ): Promise<MysqlAgentSnapshotListResult> {
    const tables = resolveTables(tablePrefix);
    const excludes = (excludeDeviceIds || []).filter((id): id is string => typeof id === 'string' && !!id);
    const placeholders = excludes.map(() => '?').join(', ');
    const where = excludes.length
      ? `WHERE workspace_id = ? AND device_id NOT IN (${placeholders})`
      : 'WHERE workspace_id = ?';

    let connection: mysql.Connection | null = null;
    try {
      connection = await this.createConnection(buildConnectionOptions(settings));
      const [rows] = await connection.query(
        `SELECT device_id, device_name, scanned_at, payload FROM \`${tables.snapshots}\` ${where}`,
        [workspaceId, ...excludes]
      );

      const list = Array.isArray(rows) ? (rows as RawSnapshotRow[]) : [];
      const snapshots: MysqlAgentSnapshotRow[] = [];
      for (const row of list) {
        const deviceId = typeof row.device_id === 'string' ? row.device_id : '';
        if (!deviceId) continue;
        snapshots.push({
          deviceId,
          deviceName: typeof row.device_name === 'string' && row.device_name ? row.device_name : deviceId,
          scannedAt: toIsoString(row.scanned_at) ?? null,
          payload: typeof row.payload === 'string' ? row.payload : '',
        });
      }
      return { success: true, snapshots };
    } catch (error) {
      if (isMissingTableError(error)) {
        return { success: true, snapshots: [], missingTable: true };
      }
      return describeFailure(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }
}

export const mysqlSyncRepository = new MysqlSyncRepository();
