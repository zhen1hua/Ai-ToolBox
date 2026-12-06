/**
 * MySQL 同步通道的类型定义（主进程与渲染进程共用）。
 *
 * 连接信息里的密码只在「保存」和「测试」时从渲染进程传到主进程；
 * 主进程用 Electron safeStorage 加密后落盘，读取配置时只返回 hasPassword 标记，不回传明文。
 */

import type { MysqlSyncRecordDraft, MysqlSyncRecordRow } from '../mysql-sync-protocol'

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
  /** 表名前缀，默认 xiaoma_，避免与库里其它表冲突 */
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

/**
 * 设置同步专用：含明文密码的完整配置。
 * 仅用于「采集数据库配置 -> 用备份口令加密 -> 上传」，不供普通设置界面使用。
 * 调用方拿到后必须立即进入设置同步加密流程，不得写入日志或持久化到别处。
 */
export interface MysqlSyncConfigForSync extends MysqlSyncConfig {
  password: string | null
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
  /** 证书不被信任（自签名 / 私有 CA）：界面可以据此提示「接受自签名证书」 */
  certificateUntrusted?: boolean
}

export interface MysqlTestConnectionResult extends MysqlSyncResult {
  /** 连上时返回服务端版本，方便确认连的是哪个实例 */
  serverVersion?: string
  /** 该账号可访问的数据库列表（认证通过后顺手读出来，方便纠正库名） */
  databases?: string[]
  /** 认证已通过、只是配置里的库名不对 */
  databaseMissing?: boolean
}

/** 只列库、不校验库名的探测结果 */
export interface MysqlListDatabasesResult extends MysqlSyncResult {
  databases?: string[]
}

export interface MysqlEnsureSchemaResult extends MysqlSyncResult {
  /** 确认存在的表名（不含库名前缀） */
  tables?: string[]
}

/** 默认配置：端口 3306、启用 TLS、表前缀 xiaoma_ */
export const DEFAULT_MYSQL_SYNC_CONFIG: Omit<MysqlSyncConfig, 'host' | 'user' | 'database' | 'workspaceId'> = {
  port: 3306,
  ssl: true,
  allowSelfSigned: false,
  tablePrefix: 'xiaoma_',
  enabled: true
}

/** 一次增量拉取的入参；workspace 由主进程按已保存配置决定，渲染层传不了 */
export interface MysqlSyncPullRequest {
  /** 只取 version 大于它的行；首次传 0 */
  sinceVersion: number
  /** 单次上限，默认 500，最大 5000 */
  limit?: number
}

export interface MysqlSyncPullResult extends MysqlSyncResult {
  records?: MysqlSyncRecordRow[]
  /** 本批读完之后该设备应记住的游标（本批最大 version，没有新数据时等于入参） */
  cursor?: number
  /** 还有没读完的数据，调用方应继续拉 */
  hasMore?: boolean
}

export interface MysqlSyncPushRequest {
  deviceId: string
  deviceName?: string
  /** 新增或修改的存活记录 */
  upserts: MysqlSyncRecordDraft[]
  /** 删除标记 */
  deletes: MysqlSyncRecordDraft[]
}

export interface MysqlSyncPushResult extends MysqlSyncResult {
  /** 写入条数（upserts + deletes） */
  pushed?: number
  /** 写入后服务端的游标 */
  cursor?: number
}

// ─── 跨机 Agent 项目快照 ───────────────────────────────────────────────────
// 快照单独一张表，不进 sync_records：它是「某台机磁盘上有什么」的只读视图，
// 参与合并会被当成互相删除，也会把打不开的幽灵路径写回本机。

/** 写入一行的入参 */
export interface MysqlAgentSnapshotInput {
  deviceId: string
  deviceName?: string | null
  /** 扫描时间（ISO）；只用于展示 */
  scannedAt?: string | null
  /** 整份快照的 JSON 文本 */
  payload: string
  /** payload 的稳定指纹：与库里一致时不重写 */
  contentHash: string
}

/** 从库里读回的一行 */
export interface MysqlAgentSnapshotRow {
  deviceId: string
  deviceName: string
  scannedAt: string | null
  payload: string
}

export interface MysqlAgentSnapshotWriteResult extends MysqlSyncResult {
  /** 真的写入了一行 */
  written?: boolean
  /** 内容没变，跳过写入 */
  skipped?: boolean
  /** 表还没建（用户没在设置里重新初始化） */
  missingTable?: boolean
}

export interface MysqlAgentSnapshotListResult extends MysqlSyncResult {
  snapshots?: MysqlAgentSnapshotRow[]
  /** 表还没建，按「没有他机数据」处理即可 */
  missingTable?: boolean
}
