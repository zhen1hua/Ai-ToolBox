/**
 * 项目备份的 IPC（主进程）。
 *
 * 全部是渲染进程主动拉的请求-响应模式：备份动作的进度暂不推送，
 * 备份完成由前端重新拉 overview（第三批定时备份时再考虑主动推送）。
 */

import { BrowserWindow, ipcMain } from 'electron'

import type { ProjectBackupActionResult } from '../../shared/types/project-backup'
import { ProjectBackupScheduler } from '../project-backup/scheduler'
import { projectBackupService } from '../project-backup/service'

function ok(): ProjectBackupActionResult {
  return { success: true }
}

function failure(error: unknown): ProjectBackupActionResult {
  return { success: false, error: error instanceof Error ? error.message : String(error) }
}

async function handle<T>(fn: () => Promise<T>): Promise<T | ProjectBackupActionResult> {
  try {
    return await fn()
  } catch (error) {
    return failure(error)
  }
}

export function registerProjectBackupIpcHandlers(): void {
  ipcMain.handle('project-backup:get-overview', async () =>
    handle(() => projectBackupService.getOverview())
  )

  ipcMain.handle('project-backup:scan', async (_event, watchDirs?: unknown) =>
    handle(() => projectBackupService.scan(Array.isArray(watchDirs) ? (watchDirs as string[]) : undefined))
  )

  ipcMain.handle('project-backup:set-backup-root', async (_event, root: unknown) =>
    handle(async () => {
      // 空串是合法值：表示不在本机留副本，只把 git 推到 GitHub。
      if (typeof root !== 'string') throw new Error('备份位置无效')
      await projectBackupService.setBackupRoot(root)
      return ok()
    })
  )

  ipcMain.handle('project-backup:set-watch-dirs', async (_event, dirs: unknown) =>
    handle(async () => {
      if (!Array.isArray(dirs) || dirs.some((d) => typeof d !== 'string')) throw new Error('扫描目录列表无效')
      await projectBackupService.setWatchDirs(dirs as string[])
      return ok()
    })
  )

  ipcMain.handle('project-backup:set-schedule', async (_event, schedule: unknown) =>
    handle(async () => {
      const s = (schedule ?? {}) as Record<string, unknown>
      const mode = s.mode === 'interval' || s.mode === 'daily' ? s.mode : 'manual'
      const intervalHours = Number.isFinite(Number(s.intervalHours)) ? Math.max(1, Math.floor(Number(s.intervalHours))) : 6
      const dailyTime = typeof s.dailyTime === 'string' && /^\d{2}:\d{2}$/.test(s.dailyTime) ? s.dailyTime : '12:00'
      await projectBackupService.setSchedule({ mode, intervalHours, dailyTime })
      return ok()
    })
  )

  ipcMain.handle('project-backup:add-project', async (_event, projectPath: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || projectPath === '') throw new Error('项目路径无效')
      await projectBackupService.addProject(projectPath)
      return ok()
    })
  )

  ipcMain.handle('project-backup:remove-project', async (_event, projectPath: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || projectPath === '') throw new Error('项目路径无效')
      await projectBackupService.removeProject(projectPath)
      return ok()
    })
  )

  ipcMain.handle('project-backup:set-enabled', async (_event, projectPath: unknown, enabled: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || typeof enabled !== 'boolean') throw new Error('参数无效')
      await projectBackupService.setProjectEnabled(projectPath, enabled)
      return ok()
    })
  )

  // 两个备份去向（本地 / GitHub）。都关掉等于该项目不再备份。
  ipcMain.handle('project-backup:set-targets', async (_event, projectPath: unknown, targets: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || projectPath === '') throw new Error('项目路径无效')
      const value = (targets ?? {}) as Record<string, unknown>
      await projectBackupService.setTargets(projectPath, {
        local: value.local === true,
        github: value.github === true
      })
      return ok()
    })
  )

  ipcMain.handle('project-backup:rename-project', async (_event, projectPath: unknown, name: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || typeof name !== 'string') throw new Error('参数无效')
      await projectBackupService.renameProject(projectPath, name)
      return ok()
    })
  )

  // 批量起名（首次备份弹窗一次填完，避免逐个项目写配置）
  ipcMain.handle('project-backup:rename-many', async (_event, items: unknown) =>
    handle(async () => {
      if (!Array.isArray(items)) throw new Error('参数无效')
      const list = items
        .map((item) => item as Record<string, unknown>)
        .filter((item) => typeof item.path === 'string' && typeof item.name === 'string')
        .map((item) => ({ path: item.path as string, name: item.name as string }))
      return projectBackupService.renameMany(list)
    })
  )

  // 批量备份前准备：加入未加入的项目 + 统一设置去向（只写一次配置）
  ipcMain.handle('project-backup:prepare-batch', async (_event, projectPaths: unknown, targets: unknown) =>
    handle(async () => {
      if (!Array.isArray(projectPaths) || projectPaths.some((p) => typeof p !== 'string')) {
        throw new Error('项目列表无效')
      }
      const value = (targets ?? {}) as Record<string, unknown>
      return projectBackupService.prepareBatch(projectPaths as string[], {
        local: value.local === true,
        github: value.github === true
      })
    })
  )

  ipcMain.handle('project-backup:precheck', async (_event, projectPath: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || projectPath === '') throw new Error('项目路径无效')
      return projectBackupService.precheck(projectPath)
    })
  )

  ipcMain.handle(
    'project-backup:bind-repo',
    async (_event, projectPath: unknown, fullName: unknown) =>
      handle(async () => {
        if (typeof projectPath !== 'string' || projectPath === '') throw new Error('项目路径无效')
        if (typeof fullName !== 'string' || fullName === '') throw new Error('仓库名无效')
        await projectBackupService.bindGithubRepo(projectPath, fullName)
        return ok()
      })
  )

  ipcMain.handle('project-backup:set-github-token', async (_event, token: unknown) =>
    handle(async () => {
      if (typeof token !== 'string') throw new Error('Token 无效')
      const result = await projectBackupService.setGithubToken(token)
      return { success: true, login: result.login }
    })
  )

  ipcMain.handle('project-backup:test-github', async () =>
    handle(() => projectBackupService.testGithub())
  )

  ipcMain.handle('project-backup:backup-many', async (_event, projectPaths: unknown) =>
    handle(async () => {
      if (!Array.isArray(projectPaths) || projectPaths.some((p) => typeof p !== 'string')) {
        throw new Error('项目列表无效')
      }
      return projectBackupService.backupMany(projectPaths as string[])
    })
  )

  ipcMain.handle('project-backup:set-custom-rules', async (_event, projectPath: unknown, rulesText: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || typeof rulesText !== 'string') throw new Error('参数无效')
      await projectBackupService.setCustomRules(projectPath, rulesText)
      return ok()
    })
  )

  ipcMain.handle('project-backup:backup-now', async (_event, projectPath: unknown, message?: unknown) =>
    handle(() =>
      projectBackupService.backupNow(
        typeof projectPath === 'string' ? projectPath : '',
        typeof message === 'string' && message !== '' ? message : undefined
      )
    )
  )

  ipcMain.handle('project-backup:list-versions', async (_event, projectPath: unknown, depth?: unknown) =>
    handle(() =>
      projectBackupService.listVersions(
        typeof projectPath === 'string' ? projectPath : '',
        typeof depth === 'number' ? depth : 100
      )
    )
  )

  ipcMain.handle('project-backup:diff-versions', async (_event, projectPath: unknown, from: unknown, to: unknown) =>
    handle(() => {
      if (typeof from !== 'string' || typeof to !== 'string') throw new Error('版本参数无效')
      return projectBackupService.diffVersions(projectPath as string, from, to)
    })
  )

  ipcMain.handle('project-backup:preview-changes', async (_event, projectPath: unknown) =>
    handle(() => projectBackupService.previewChanges(typeof projectPath === 'string' ? projectPath : ''))
  )

  ipcMain.handle('project-backup:set-remote', async (_event, projectPath: unknown, url: unknown, token?: unknown) =>
    handle(async () => {
      if (typeof projectPath !== 'string' || projectPath === '') throw new Error('参数无效')
      if (url !== null && typeof url !== 'string') throw new Error('远端地址无效')
      await projectBackupService.setRemote(
        projectPath,
        typeof url === 'string' ? url.trim() : '',
        typeof token === 'string' ? token.trim() : undefined
      )
      return ok()
    })
  )

  ipcMain.handle('project-backup:set-ai-enabled', async (_event, enabled: unknown) =>
    handle(async () => {
      if (typeof enabled !== 'boolean') throw new Error('参数无效')
      await projectBackupService.setAiMessageEnabled(enabled)
      return ok()
    })
  )

  ipcMain.handle('project-backup:diff-file', async (_event, projectPath: unknown, from: unknown, to: unknown, filepath: unknown) =>
    handle(() => {
      if (typeof from !== 'string' || typeof to !== 'string' || typeof filepath !== 'string') {
        throw new Error('参数无效')
      }
      return projectBackupService.diffFile(projectPath as string, from, to, filepath)
    })
  )

  // 只读检查远端更新：走 GitHub API，不动本地 .git 的 refs。
  ipcMain.handle('project-backup:check-remote', async (_event, projectPaths: unknown, force?: unknown) =>
    handle(() => {
      const list = Array.isArray(projectPaths)
        ? (projectPaths as unknown[]).filter((p): p is string => typeof p === 'string' && p !== '')
        : undefined
      return projectBackupService.checkRemoteUpdates(list, { force: force === true })
    })
  )

  // 定时备份调度器：注册 IPC 时启动，每分钟对表。schedule 改动在下一个心跳生效。
  const scheduler = new ProjectBackupScheduler(projectBackupService, {
    onAutoBackup: (event) => {
      // 备份中心窗口若开着，推送一条事件让前端刷新 overview。
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send('project-backup:auto-backup', event)
        }
      }
    }
  })
  scheduler.start()
}
