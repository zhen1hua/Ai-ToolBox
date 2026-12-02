/**
 * 项目 git 备份的类型定义。
 *
 * 备份引擎用 isomorphic-git 的双目录模式：dir 指向源项目（只读），
 * gitdir 指向备份目录里的裸仓库。历史完全以标准 git 格式存放，
 * 版本管理（时间线、diff）也是从同一个裸仓库往外读。
 */

/** 扫描器发现的一个候选项目。 */
export interface DiscoveredProject {
  /** 项目根目录的绝对路径（本机路径分隔符）。 */
  path: string
  /** 目录名，作为默认展示名。 */
  name: string
  /** 命中的项目标志文件/目录（package.json、.git 等）。 */
  markers: string[]
  /** 源项目自己是否已经是 git 仓库（有 .git 目录）。 */
  hasGit: boolean
}

/** 用户勾选启用备份的一个项目（落盘配置的一部分）。 */
export interface ProjectBackupTarget {
  /** 项目根目录绝对路径，作为唯一标识。 */
  path: string
  name: string
  enabled: boolean
  /** 可选：备份后额外推送的远端地址（HTTPS）。 */
  remoteUrl?: string
  /** 可选：远端访问令牌（明文存本机，与现有配置文件的安全级别一致）。 */
  remoteToken?: string
  /** 可选：该项目的自定义排除规则（.gitignore 语法文本，按行）。 */
  customRulesText?: string
  /** 上次自动（定时）备份的尝试时间（毫秒时间戳）；手动备份不更新。 */
  lastAutoBackupAt?: number
}

/** 一次备份的结果。 */
export interface BackupOutcome {
  /** committed = 有变更并提交；skipped = 无变更，未产生新提交。 */
  status: 'committed' | 'skipped'
  /** 本次提交的 commit id（仅 committed 时存在）。 */
  commitId?: string
  /** 提交说明。 */
  message?: string
  /** 本次变更统计。 */
  addedCount: number
  modifiedCount: number
  deletedCount: number
  /** 超过单文件大小上限被跳过的文件（相对路径）。 */
  skippedFiles: string[]
  /** 可选：提交后推送远端的结果（配置了 remoteUrl 时才存在）。 */
  pushResult?: { ok: boolean; error?: string }
}

/** 版本时间线上的一条记录（从备份裸仓库的 git log 读出）。 */
export interface BackupVersionEntry {
  commitId: string
  message: string
  /** Unix 时间戳（毫秒）。 */
  timestamp: number
  authorName: string
}

/** 定时策略：manual 只手动；interval 每 N 小时；daily 每天指定时刻。 */
export interface ProjectBackupSchedule {
  mode: 'manual' | 'interval' | 'daily'
  /** mode=interval 时生效。 */
  intervalHours: number
  /** mode=daily 时生效，"HH:mm"，本机时区。 */
  dailyTime: string
}

export interface ProjectBackupConfig {
  version: number
  /** 备份根目录，每个项目在里面占一个 `<项目名>.git` 裸仓库。 */
  backupRoot: string
  /** 扫描器要遍历的父目录。 */
  watchDirs: string[]
  projects: ProjectBackupTarget[]
  schedule: ProjectBackupSchedule
  /** 手动备份时是否用已配置的大模型生成中文 commit 信息（失败自动降级）。 */
  aiMessageEnabled: boolean
}
