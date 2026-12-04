/**
 * 项目备份对渲染进程暴露的类型。数据结构本体在 main/project-backup/types.ts，
 * 这里只是给 window.electronAPI 声明用的视图层引用。
 */

import type { DiffLineRow, VersionDiffResult } from '../../main/project-backup/diff'
import type { PreviewChangesResult } from '../../main/project-backup/engine'
import type { ProjectBackupOverview, ProjectBackupResult } from '../../main/project-backup/service'
import type {
  BackupOutcome,
  BackupVersionEntry,
  DiscoveredProject,
  ProjectBackupSchedule,
  ProjectBackupTargets
} from '../../main/project-backup/types'

export type {
  DiffLineRow,
  VersionDiffResult,
  BackupOutcome,
  BackupVersionEntry,
  DiscoveredProject,
  PreviewChangesResult,
  ProjectBackupSchedule,
  ProjectBackupOverview,
  ProjectBackupResult,
  ProjectBackupTargets
}

export type { PrecheckResult, RepoCandidate } from '../../main/project-backup/precheck'
/** 远端更新检查结果（只读，不写本地 .git）。 */
export type { LocalFreshness } from '../../main/project-backup/service'
export type { RemoteStatus, RemoteStatusReason } from '../../main/project-backup/remote-status'

export interface ProjectBackupActionResult {
  success: boolean
  error?: string
}

/** 保存 GitHub Token 的结果（成功时带回账号名）。 */
export interface GithubTokenSaveResult {
  success: boolean
  login?: string
  error?: string
}

/** 测试 GitHub 连接的结果。 */
export interface GithubTestResult {
  ok: boolean
  login: string
  message?: string
}
