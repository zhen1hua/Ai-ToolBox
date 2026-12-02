/**
 * MySQL 连接与建表（阶段 A）。
 *
 * 只做三件事：按配置拼连接参数、测试连通性、创建同步用的三张表。
 * 记录级读写留给阶段 B/C，避免一次改动太大。
 *
 * 连接只存在于主进程；密码由配置存储解密后传进来，不经过渲染进程。
 */

import mysql from 'mysql2/promise';
import type { MysqlTestConnectionResult, MysqlEnsureSchemaResult, MysqlSyncErrorCode } from '../../shared/types/mysql-sync';
import { classifyMysqlError, normalizeTablePrefix } from './mysql-errors';

/** 建立连接所需的完整参数（含明文密码） */
export interface MysqlConnectionSettings {
  host: string
  port: number
  user: string
  password: string
  database: string
  ssl: boolean
  allowSelfSigned: boolean
}

/** 建表语句：表名、SQL 与用途 */
export interface MysqlSchemaStatement {
  table: string
  sql: string
  description: string
}

const CONNECT_TIMEOUT_MS = 10_000;

/** 把配置转成 mysql2 的连接参数 */
export function buildConnectionOptions(
  settings: MysqlConnectionSettings
): mysql.ConnectionOptions {
  const options: mysql.ConnectionOptions = {
    host: settings.host,
    port: settings.port,
    user: settings.user,
    password: settings.password,
    database: settings.database,
    connectTimeout: CONNECT_TIMEOUT_MS,
    // 关掉多语句，避免拼接的 SQL 被当成多条执行
    multipleStatements: false,
  };

  if (settings.ssl) {
    options.ssl = settings.allowSelfSigned
      ? { rejectUnauthorized: false }
      : { rejectUnauthorized: true };
  }

  return options;
}

/**
 * 生成建表语句。
 *
 * 三张表：
 * - sync_meta     每个 workspace 一行，保存全局递增游标
 * - sync_devices  每台机器的已读游标与最后在线时间
 * - sync_records  记录级数据（payload 存 JSON 文本，deleted_at 作 tombstone）
 *
 * 表名前缀由调用方给出，这里只保留字母数字下划线，防止拼出非法标识符。
 */
export function buildSchemaStatements(tablePrefix: string): MysqlSchemaStatement[] {
  const prefix = normalizeTablePrefix(tablePrefix);
  const meta = `${prefix}sync_meta`;
  const devices = `${prefix}sync_devices`;
  const records = `${prefix}sync_records`;

  return [
    {
      table: meta,
      description: '同步空间游标',
      sql: `CREATE TABLE IF NOT EXISTS \`${meta}\` (
  \`workspace_id\` VARCHAR(64) NOT NULL,
  \`cursor\` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`workspace_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    },
    {
      table: devices,
      description: '各设备的已读进度',
      sql: `CREATE TABLE IF NOT EXISTS \`${devices}\` (
  \`workspace_id\` VARCHAR(64) NOT NULL,
  \`device_id\` VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`device_name\` VARCHAR(128) NULL,
  \`last_cursor\` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  \`last_seen_at\` DATETIME(3) NULL,
  \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`workspace_id\`, \`device_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    },
    {
      table: records,
      description: '记录级同步数据',
      sql: `CREATE TABLE IF NOT EXISTS \`${records}\` (
  \`workspace_id\` VARCHAR(64) NOT NULL,
  \`collection\` VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`record_key\` VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`payload\` LONGTEXT NOT NULL,
  \`content_hash\` VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`version\` BIGINT UNSIGNED NOT NULL,
  \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  \`deleted_at\` DATETIME(3) NULL,
  PRIMARY KEY (\`workspace_id\`, \`collection\`, \`record_key\`),
  KEY \`idx_version\` (\`workspace_id\`, \`version\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    },
  ];
}

type ConnectionFactory = (options: mysql.ConnectionOptions) => Promise<mysql.Connection>;

export interface MysqlSyncClientOptions {
  /** 测试注入；默认 mysql2 的 createConnection */
  createConnection?: ConnectionFactory
}

function defaultCreateConnection(options: mysql.ConnectionOptions): Promise<mysql.Connection> {
  return mysql.createConnection(options);
}

function describeError(error: unknown): MysqlTestConnectionResult {
  const { errorCode, message } = classifyMysqlError(error);
  return { success: false, error: message, errorCode };
}

/** 建表失败的归类：权限不足单独提示，其它沿用连接错误的分类 */
function describeSchemaError(error: unknown): MysqlEnsureSchemaResult {
  const { errorCode, message } = classifyMysqlError(error);
  const code: MysqlSyncErrorCode = errorCode === 'unknown' ? 'schema' : errorCode;
  return { success: false, error: message, errorCode: code };
}

export class MysqlSyncClient {
  private readonly createConnection: ConnectionFactory;

  constructor(options: MysqlSyncClientOptions = {}) {
    this.createConnection = options.createConnection || defaultCreateConnection;
  }

  /**
   * 测试连接：连上后读一次版本号。
   * 失败按 TLS / 认证 / 网络 / 库不存在分类，界面据此给不同提示。
   */
  async testConnection(settings: MysqlConnectionSettings): Promise<MysqlTestConnectionResult> {
    let connection: mysql.Connection | null = null;
    try {
      connection = await this.createConnection(buildConnectionOptions(settings));
      const [rows] = await connection.query('SELECT VERSION() AS version');
      const list = rows as { version?: unknown }[];
      const version = list[0]?.version;
      return {
        success: true,
        serverVersion: typeof version === 'string' ? version : undefined,
      };
    } catch (error) {
      return describeError(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }

  /**
   * 创建同步用的表。已存在的表不会改动，可以反复调用。
   *
   * 数据库账号需要有建表权限；建完之后可以收回，只保留 SELECT / INSERT / UPDATE。
   */
  async ensureSchema(
    settings: MysqlConnectionSettings,
    tablePrefix: string
  ): Promise<MysqlEnsureSchemaResult> {
    const statements = buildSchemaStatements(tablePrefix);
    let connection: mysql.Connection | null = null;
    try {
      connection = await this.createConnection(buildConnectionOptions(settings));
      for (const statement of statements) {
        await connection.query(statement.sql);
      }
      return { success: true, tables: statements.map(statement => statement.table) };
    } catch (error) {
      return describeSchemaError(error);
    } finally {
      await connection?.end().catch(() => undefined);
    }
  }
}

export const mysqlSyncClient = new MysqlSyncClient();
