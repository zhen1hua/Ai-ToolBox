/**
 * MySQL 同步通道的类型定义（主进程与渲染进程共用）。
 *
 * 连接信息里的密码只在「保存」和「测试」时从渲染进程传到主进程；
 * 主进程用 Electron safeStorage 加密后落盘，读取配置时只返回 hasPassword 标记，不回传明文。
 */

/** 连接参数（不含密码） */
export interface MysqlSyncConnection {
  host: string
  port: number
  user: string
  database: string
  /** 是否启用 TLS；公网直连必须开启 */
  ssl: boolean
  /** 允许自签 / 私有 CA 证书（仅开发自建库时使用） */
  allowSelfSigned: boolean
}

/** 完整配置，读取时返回给渲染进程的形状 */
export interface MysqlSyncConfig extends MysqlSyncConnection {
  /** 同步空间：多台机器填同一个值才视为同一份数据 */
  workspaceId: string
  /** 表名前缀，默认 aigist_，避免与库里其它表冲突 */
  tablePrefix: string
  /** 是否启用这条同步通道 */
  enabled: boolean
}

/** 保存配置时的入参：密码可省略，省略时沿用已保存的密码 */
export interface MysqlSyncConfigInput extends MysqlSyncConfig {
  password?: string
}

/** 读取配置的结果 */
export interface MysqlSyncConfigSnapshot extends MysqlSyncConfig {
  /** 是否已经保存过密码（不返回明文） */
  hasPassword: boolean
}

/** 失败原因分类，用于界面给出可操作的提示 */
export type MysqlSyncErrorCode =
  | 'tls'
  | 'auth'
  | 'network'
  | 'database'
  | 'permission'
  | 'schema'
  | 'config'
  | 'unknown'

export interface MysqlSyncResult {
  success: boolean
  error?: string
  errorCode?: MysqlSyncErrorCode
}

export interface MysqlTestConnectionResult extends MysqlSyncResult {
  /** 连上时返回服务端版本，方便确认连的是哪个实例 */
  serverVersion?: string
}

export interface MysqlEnsureSchemaResult extends MysqlSyncResult {
  /** 确认存在的表名（不含库名前缀） */
  tables?: string[]
}

/** 默认配置：端口 3306、启用 TLS、表前缀 aigist_ */
export const DEFAULT_MYSQL_SYNC_CONFIG: Omit<MysqlSyncConfig, 'host' | 'user' | 'database' | 'workspaceId'> = {
  port: 3306,
  ssl: true,
  allowSelfSigned: false,
  tablePrefix: 'aigist_',
  enabled: true
}
