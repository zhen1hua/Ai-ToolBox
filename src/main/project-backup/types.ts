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

/**
 * 备份去向。本地与 GitHub 可分别勾选：
 * - local：在备份根下留一份 git 仓库（版本时间线、diff 都基于它）
 * - github：把同一份仓库推到 GitHub（必须先有本地仓库，推送才有内容）
 */
export interface ProjectBackupTargets {
  local: boolean
  github: boolean
}

/** 用户勾选启用备份的一个项目（落盘配置的一部分）。 */
export interface ProjectBackupTarget {
  /** 项目根目录绝对路径，作为唯一标识。 */
  path: string
  /** 备份目录名；首次备份时由用户确认（同名项目自动加路径哈希后缀）。 */
  name: string
  /** 名字是否已由用户确认；false 时第一次备份前会要求起名。 */
  nameConfirmed?: boolean
  /** 总开关：关掉后定时备份与批量备份都会跳过这个项目，历史仍保留。 */
  enabled: boolean
  /** 本地 git 备份。 */
  localEnabled: boolean
  /** 推送到 GitHub。 */
  githubEnabled: boolean
  /** 自动创建/推送的仓库全名（owner/repo），创建成功后记住。 */
  githubRepo?: string
  /** 可选：固定远端地址（旧版配置或用户自己填的仓库，优先于自动建仓）。 */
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
  /** 可选：提交后推送远端的结果（配置了 remoteUrl 或勾了 GitHub 时才存在）。 */
  pushResult?: {
    ok: boolean
    error?: string
    repo?: string
    /** 因远端分叉被跳过的推送（本地备份已完成）。 */
    conflict?: boolean
    /** 被跳过时：远端比本地多的提交数。 */
    remoteAhead?: number
  }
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

/** GitHub 备份的全局凭据（设置页只填这一份）。 */
export interface ProjectGithubConfig {
  /** Personal access token（需要 repo 权限才能创建私有仓库并推送）。 */
  token?: string
  /** token 所属账号的 login，测试连接/首次建仓后缓存，用于拼仓库地址。 */
  login?: string
}

export interface ProjectBackupConfig {
  version: number
  /** 备份根目录，每个项目在里面占一个 `<项目名>/` 子目录，仓库放在 `<项目名>/repo.git`。 */
  backupRoot: string
  /** 扫描器要遍历的父目录。 */
  watchDirs: string[]
  projects: ProjectBackupTarget[]
  schedule: ProjectBackupSchedule
  /** 手动备份时是否用已配置的大模型生成中文 commit 信息（失败自动降级）。 */
  aiMessageEnabled: boolean
  /** GitHub 推送凭据（全局一份，勾了 GitHub 的项目共用）。 */
  github: ProjectGithubConfig
}
