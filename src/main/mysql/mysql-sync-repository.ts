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
  MysqlSyncPullResult,
  MysqlSyncPushRequest,
  MysqlSyncPushResult,
  MysqlSyncErrorCode,
} from '../../shared/types/mysql-sync';
import { classifyMysqlError, normalizeTablePrefix } from './mysql-errors';
import { buildConnectionOptions, type MysqlConnectionSettings } from './mysql-client';

/** 单次拉取默认条数 / 上限 */
export const MYSQL_SYNC_PULL_DEFAULT_LIMIT = 500;
export const MYSQL_SYNC_PULL_MAX_LIMIT = 5000;

interface ResolvedTables {
  meta: string
  devices: string
  records: string
}

function resolveTables(tablePrefix: string): ResolvedTables {
  const prefix = normalizeTablePrefix(tablePrefix);
  return {
    meta: `${prefix}sync_meta`,
    devices: `${prefix}sync_devices`,
    records: `${prefix}sync_records`,
  };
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

export interface MysqlSyncRepositoryOptions {
  /** 测试注入；默认 mysql2 的 createConnection */
  createConnection?: ConnectionFactory
}

export class MysqlSyncRepository {
  private readonly createConnection: ConnectionFactory;

  constructor(options: MysqlSyncRepositoryOptions = {}) {
    this.createConnection = options.createConnection
      || ((connectionOptions: mysql.ConnectionOptions) => mysql.createConnection(connectionOptions));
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

      for (const record of all) {
        const collection = typeof record.collection === 'string' ? record.collection : '';
        const recordKey = typeof record.recordKey === 'string' ? record.recordKey : '';
        if (!collection || !recordKey) continue;

        cursor += 1;
        const payload = typeof record.payload === 'string' ? record.payload : JSON.stringify(record.payload ?? null);
        const contentHash = typeof record.contentHash === 'string' ? record.contentHash : '';

        // VALUES() 在 MySQL 8.0.20 起标为弃用但仍可用；换成别名写法会失去 MariaDB 兼容
        await connection.query(
          `INSERT INTO \`${tables.records}\`
             (workspace_id, collection, record_key, payload, content_hash, version, updated_at, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3), ${record.deleted ? 'CURRENT_TIMESTAMP(3)' : 'NULL'})
             ON DUPLICATE KEY UPDATE
               payload = VALUES(payload),
               content_hash = VALUES(content_hash),
               version = VALUES(version),
               updated_at = CURRENT_TIMESTAMP(3),
               deleted_at = VALUES(deleted_at)`,
          [workspaceId, collection, recordKey, payload, contentHash, cursor]
        );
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

      return { success: true, pushed: all.length, cursor };
    } catch (error) {
      if (connection && inTransaction) {
        await connection.rollback().catch(() => undefined);
      }
      return describeFailure(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }
}

export const mysqlSyncRepository = new MysqlSyncRepository();
