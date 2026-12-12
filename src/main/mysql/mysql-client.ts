/**
 * MySQL 连接与建表（阶段 A）。
 *
 * 只做三件事：按配置拼连接参数、测试连通性、创建同步用的三张表。
 * 记录级读写留给阶段 B/C，避免一次改动太大。
 *
 * 连接只存在于主进程；密码由配置存储解密后传进来，不经过渲染进程。
 */

import mysql from 'mysql2/promise';
import type {
  MysqlTestConnectionResult,
  MysqlEnsureSchemaResult,
  MysqlListDatabasesResult,
  MysqlSyncErrorCode,
} from '../../shared/types/mysql-sync';
import { classifyMysqlError, isUntrustedCertificateError, normalizeTablePrefix } from './mysql-errors';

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

/**
 * 连接超时：连不上的服务器 3 秒足够判定。
 *
 * 之前是 10 秒——那台 MySQL 不通时，「点同步/测试连接」要干等 10 秒才返回，
 * 多页拉取再叠加就是十几二十秒，用户体感就是「保存/同步一直转圈」。
 * 这里只管「建连」这一步；整轮同步的总超时由 mysql-sync.service 的 runOnce 兜底。
 */
const CONNECT_TIMEOUT_MS = 3_000;

/** 服务端自带的系统库，列库时过滤掉 */
const SYSTEM_DATABASES = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);

/** 把配置转成 mysql2 的连接参数；includeDatabase=false 时先不指定库，单独验认证 */
export function buildConnectionOptions(
  settings: MysqlConnectionSettings,
  options: { includeDatabase?: boolean } = {}
): mysql.ConnectionOptions {
  const connectionOptions: mysql.ConnectionOptions = {
    host: settings.host,
    port: settings.port,
    user: settings.user,
    password: settings.password,
    connectTimeout: CONNECT_TIMEOUT_MS,
    // 关掉多语句，避免拼接的 SQL 被当成多条执行
    multipleStatements: false,
  };

  if (options.includeDatabase !== false && settings.database) {
    connectionOptions.database = settings.database;
  }

  if (settings.ssl) {
    connectionOptions.ssl = settings.allowSelfSigned
      ? { rejectUnauthorized: false }
      : { rejectUnauthorized: true };
  }

  return connectionOptions;
}

/** 用反引号包裹标识符，库名里的反引号自己转义 */
function quoteIdentifier(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

/**
 * 读该账号能看到的库。
 *
 * 有些托管服务把 SHOW DATABASES 关掉了，这时返回 undefined，
 * 调用方跳过「库是否存在」的判断，而不是把整次连接判成失败。
 */
async function readVisibleDatabases(connection: mysql.Connection): Promise<string[] | undefined> {
  try {
    const [rows] = await connection.query('SHOW DATABASES');
    const names = (rows as Record<string, unknown>[])
      .map(row => Object.values(row)[0])
      .filter((name): name is string => typeof name === 'string')
      .filter(name => !SYSTEM_DATABASES.has(name.toLowerCase()));
    return names.sort((left, right) => left.localeCompare(right));
  } catch {
    return undefined;
  }
}

/**
 * 生成建表语句。
 *
 * 四张表：
 * - sync_meta     每个 workspace 一行，保存全局递增游标
 * - sync_devices  每台机器的已读游标与最后在线时间
 * - sync_records  记录级数据（payload 存 JSON 文本，deleted_at 作 tombstone）
 * - agent_project_snapshots 各机器的 Agent 项目扫描快照（只读汇总，不进合并）
 *
 * 表名前缀由调用方给出，这里只保留字母数字下划线，防止拼出非法标识符。
 */
export function buildSchemaStatements(tablePrefix: string): MysqlSchemaStatement[] {
  const prefix = normalizeTablePrefix(tablePrefix);
  const meta = `${prefix}sync_meta`;
  const devices = `${prefix}sync_devices`;
  const records = `${prefix}sync_records`;
  const snapshots = `${prefix}agent_project_snapshots`;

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
    {
      table: snapshots,
      description: '各设备的 Agent 项目扫描快照',
      sql: `CREATE TABLE IF NOT EXISTS \`${snapshots}\` (
  \`workspace_id\` VARCHAR(64) NOT NULL,
  \`device_id\` VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`device_name\` VARCHAR(128) NULL,
  \`scanned_at\` DATETIME(3) NULL,
  \`payload\` LONGTEXT NOT NULL,
  \`content_hash\` VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (\`workspace_id\`, \`device_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    },
  ];
}

/**
 * 单条查询的不活动超时。
 *
 * CONNECT_TIMEOUT_MS 只管「建连」这一步；连接建立后如果服务器 hang 住不回包，
 * mysql2 的 query 会永久挂起（mysql2 没有连接级默认查询超时，只能每条 query 传
 * { timeout })。这里统一兜一层：任何一条 SQL 超过这个时间没动静就报
 * "Query inactivity timeout"，避免单条查询把整轮同步拖死。
 */
export const QUERY_TIMEOUT_MS = 8_000;

/** 关闭连接的最长等待时间；超时后强制 destroy */
export const CLOSE_TIMEOUT_MS = 2_000;

/**
 * 安全关闭连接：正常走 end()；若 end() 挂起则超时后 destroy() 强制释放。
 *
 * mysql2 3.26.0 有上游缺陷（issue #4697）：查询超时后底层命令仍留在队列里，
 * end() 会永久挂起，导致界面一直转圈。实测 destroy() 能立即释放 socket，但
 * 它**不会**让 end() 的 Promise settle，所以竞速里必须主动 resolve 超时分支。
 */
export async function closeConnection(connection: mysql.Connection | null | undefined): Promise<void> {
  if (!connection) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      connection.end().catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          try {
            connection.destroy();
          } catch {
            // destroy 失败也要让关闭流程结束，不能把界面继续挂住
          } finally {
            resolve();
          }
        }, CLOSE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ConnectionFactory = (options: mysql.ConnectionOptions) => Promise<mysql.Connection>;

/**
 * 给连接套一层查询超时代理。
 *
 * mysql2 的 query/execute 把第二个参数当 params/options 透传到底层 command，
 * 底层认 options.timeout（见 mysql2 commands/query.js）。这里在连接外面包一层代理，
 * 拦截 query/execute 调用，把超时选项注入进去 —— 这样不用逐个改十几个调用点，
 * 所有查询自动带上超时。其余属性/方法原样透传，行为不变。
 */
export function withQueryTimeout<T extends mysql.Connection>(connection: T): T {
  const inject = (args: unknown[]): unknown[] => {
    const [sql, paramsOrOptions, ...rest] = args;
    // mysql2/promise 的 query/execute 只有 (query, params) 两个形参：第 3 个参数会被
    // 整个丢弃，{ timeout } 放在第 2 位又会被当成 SQL values。必须把 sql/values/timeout
    // 合并成单个 options 对象作为第 1 个参数，底层 createQuery 才会识别 timeout。
    // 调用方本来就用单对象形态 query({ sql, values }) 时原样透传，由调用方自己控制。
    if (sql !== null && typeof sql === 'object') return args;
    if (paramsOrOptions !== undefined && !Array.isArray(paramsOrOptions)) {
      // 非数组第二参数（如 named params）保留原形态，避免改变参数语义
      return [sql, { timeout: QUERY_TIMEOUT_MS, ...(paramsOrOptions as object) }, ...rest];
    }
    const options: Record<string, unknown> = { sql, timeout: QUERY_TIMEOUT_MS };
    if (paramsOrOptions !== undefined) options.values = paramsOrOptions;
    return [options, ...rest];
  };
  return new Proxy(connection, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'query' && prop !== 'execute') return value;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => value.apply(target, inject(args));
    }
  });
}

export interface MysqlSyncClientOptions {
  /** 测试注入；默认 mysql2 的 createConnection */
  createConnection?: ConnectionFactory
}

function defaultCreateConnection(options: mysql.ConnectionOptions): Promise<mysql.Connection> {
  return mysql.createConnection(options);
}

function describeError(error: unknown): MysqlTestConnectionResult {
  const { errorCode, message } = classifyMysqlError(error);
  return {
    success: false,
    error: message,
    errorCode,
    certificateUntrusted: isUntrustedCertificateError(error) || undefined,
  };
}

/** 建表失败的归类：权限不足单独提示，其它沿用连接错误的分类 */
function describeSchemaError(error: unknown): MysqlEnsureSchemaResult {
  const { errorCode, message } = classifyMysqlError(error);
  const code: MysqlSyncErrorCode = errorCode === 'unknown' ? 'schema' : errorCode;
  return {
    success: false,
    error: message,
    errorCode: code,
    certificateUntrusted: isUntrustedCertificateError(error) || undefined,
  };
}

export class MysqlSyncClient {
  private readonly createConnection: ConnectionFactory;

  constructor(options: MysqlSyncClientOptions = {}) {
    this.createConnection = options.createConnection || defaultCreateConnection;
  }

  /**
   * 测试连接。分四步走，为的是把「连不上」拆成能看懂的原因：
   * 1. 不带库名连一次 —— 只验主机 / 端口 / 账号 / 密码 / 证书；
   * 2. 读一次版本号，确认连的是哪个实例；
   * 3. 读出该账号能看到的库，若配置里的库名不在其中，明确报「库名不对」，
   *    而不是笼统说密码错（MySQL 对「库不存在」也常返回 1045，极易误导）；
   * 4. 最后 USE 一次，确认对这个库有权限。
   */
  async testConnection(settings: MysqlConnectionSettings): Promise<MysqlTestConnectionResult> {
    let connection: mysql.Connection | null = null;
    try {
      connection = withQueryTimeout(await this.createConnection(
        buildConnectionOptions(settings, { includeDatabase: false })
      ));
      const [rows] = await connection.query('SELECT VERSION() AS version');
      const list = rows as { version?: unknown }[];
      const version = list[0]?.version;
      const serverVersion = typeof version === 'string' ? version : undefined;

      const databases = await readVisibleDatabases(connection);
      const database = settings.database?.trim();

      if (!database) {
        return { success: true, serverVersion, databases };
      }

      if (databases && !databases.includes(database)) {
        return {
          success: false,
          serverVersion,
          databases,
          databaseMissing: true,
          errorCode: 'database',
          error: `账号可以登录，但里面没有名为「${database}」的库`,
        };
      }

      try {
        await connection.query(`USE ${quoteIdentifier(database)}`);
      } catch (error) {
        const { message } = classifyMysqlError(error);
        return {
          success: false,
          serverVersion,
          databases,
          errorCode: 'permission',
          error: `账号能登录，但没有「${database}」这个库的权限：${message}`,
        };
      }

      return { success: true, serverVersion, databases };
    } catch (error) {
      return describeError(error);
    } finally {
      await closeConnection(connection);
    }
  }

  /** 只列该账号可访问的库，用于「库名填错了」时给候选 */
  async listDatabases(settings: MysqlConnectionSettings): Promise<MysqlListDatabasesResult> {
    let connection: mysql.Connection | null = null;
    try {
      connection = withQueryTimeout(await this.createConnection(
        buildConnectionOptions(settings, { includeDatabase: false })
      ));
      const databases = await readVisibleDatabases(connection);
      if (!databases) {
        return { success: false, errorCode: 'permission', error: '该账号不允许查看数据库列表（SHOW DATABASES 被拒绝）' };
      }
      return { success: true, databases };
    } catch (error) {
      const { errorCode, message } = classifyMysqlError(error);
      return {
        success: false,
        error: message,
        errorCode,
        certificateUntrusted: isUntrustedCertificateError(error) || undefined,
      };
    } finally {
      await closeConnection(connection);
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
      connection = withQueryTimeout(await this.createConnection(buildConnectionOptions(settings)));
      for (const statement of statements) {
        await connection.query(statement.sql);
      }
      return { success: true, tables: statements.map(statement => statement.table) };
    } catch (error) {
      return describeSchemaError(error);
    } finally {
      await closeConnection(connection);
    }
  }
}

export const mysqlSyncClient = new MysqlSyncClient();
