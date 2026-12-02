/**
 * 项目备份对渲染进程暴露的类型。数据结构本体在 main/project-backup/types.ts，
 * 这里只是给 window.electronAPI 声明用的视图层引用。
 */

import type { DiffLineRow, VersionDiffResult } from '../../main/project-backup/diff'
import type { PreviewChangesResult } from '../../main/project-backup/engine'
import type { BackupOutcome, BackupVersionEntry, DiscoveredProject, ProjectBackupSchedule } from '../../main/project-backup/types'
import type { ProjectBackupOverview } from '../../main/project-backup/service'

export type {
  DiffLineRow,
  VersionDiffResult,
  BackupOutcome,
  BackupVersionEntry,
  DiscoveredProject,
  PreviewChangesResult,
  ProjectBackupSchedule,
  ProjectBackupOverview
}

export interface ProjectBackupActionResult {
  success: boolean
  error?: string
}
