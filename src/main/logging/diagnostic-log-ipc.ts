/**
 * 诊断日志的 IPC：一键复制 + 手动清理。
 *
 * collect 把 userData/logs 下的日志文本合并、脱敏、截断后返回给渲染层，
 * 由渲染层写入剪贴板（复制动作必须发生在渲染层，剪贴板 API 在主进程更麻烦）。
 * clear 删除超过 7 天的日志；两者都失败静默、返回可读错误。
 */

import { BrowserWindow, ipcMain } from 'electron';
import type { DiagnosticLogEntry, DiagnosticLogLevel } from '../../shared/diagnostic-log';
import fs from 'fs';
import path from 'path';
import fsp from 'fs/promises';
import {
  DIAGNOSTIC_LOG_MAX_COLLECT_BYTES,
  DIAGNOSTIC_LOG_RETENTION_DAYS,
  parseDailyLogDate,
  sanitizeDiagnosticText
} from '../../shared/diagnostic-log';
import { appLogger, getDiagnosticLogDir } from './app-logger';

export interface DiagnosticLogCollectResult {
  ok: boolean
  /** 合并后的日志文本（已脱敏） */
  text?: string
  /** 纳入的文件名 */
  files?: string[]
  /** 文本字节数 */
  bytes?: number
  error?: string
}

export interface DiagnosticLogClearResult {
  ok: boolean
  removed?: number
  error?: string
}

/**
 * 读取并合并日志：按日期倒序（最新在前），总量超上限就截断。
 * 既收 app-YYYY-MM-DD.log（统一 logger），也收历史 import-error.log / install-relay.log。
 */
export async function collectDiagnosticLogs(dir = getDiagnosticLogDir()): Promise<DiagnosticLogCollectResult> {
  try {
    // 顺手清一次过期日志，复制出来的永远是 7 天内的
    await appLogger.cleanupOldLogs();

    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    const logFiles = names.filter(name => {
      if (!name.toLowerCase().endsWith('.log')) return false;
      const day = parseDailyLogDate(name);
      // 带日期的只留 7 天内；无日期的历史日志（import-error / install-relay）一并纳入
      return !Number.isFinite(day) || day > Date.now() - DIAGNOSTIC_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    });

    // 新日期在前，无日期的放最后
    logFiles.sort((a, b) => {
      const da = parseDailyLogDate(a);
      const db = parseDailyLogDate(b);
      if (!Number.isFinite(da) && !Number.isFinite(db)) return a.localeCompare(b);
      if (!Number.isFinite(da)) return 1;
      if (!Number.isFinite(db)) return -1;
      return db - da;
    });

    const chunks: string[] = [];
    const included: string[] = [];
    let bytes = 0;
    for (const name of logFiles) {
      let content = await fsp.readFile(path.join(dir, name), 'utf8').catch(() => '');
      if (!content.trim()) continue;
      // 最后一道防线：历史手写日志（import-error.log / install-relay.log）等未必经过统一
      // logger 的脱敏，复制到剪贴板前再整体脱敏一次，杜绝明文密钥被顺手贴出去。
      content = sanitizeDiagnosticText(content);
      const block = `\n===== ${name} =====\n${content.trimEnd()}\n`;
      const size = Buffer.byteLength(block, 'utf8');
      if (bytes + size > DIAGNOSTIC_LOG_MAX_COLLECT_BYTES) break;
      chunks.push(block);
      included.push(name);
      bytes += size;
    }

    const text = chunks.join('') ||
      `# 本机诊断日志\n生成时间：${new Date().toISOString()}\n（当前没有可复制的日志）`;
    return { ok: true, text, files: included, bytes: Buffer.byteLength(text, 'utf8') };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 手动清理：删除超过 7 天的 app-*.log，返回删除数 */
export async function clearDiagnosticLogs(): Promise<DiagnosticLogClearResult> {
  const removed = await appLogger.cleanupOldLogs();
  return { ok: true, removed };
}

export function registerDiagnosticLogIpcHandlers(): void {
  // 渲染层 console 兜底转发：只接收，不回包（preload 侧用 ipcRenderer.send）
  ipcMain.on('app:log-diagnostic', (
    _event,
    payload?: { level?: string; scope?: string; args?: unknown[] }
  ) => {
    if (!payload) return;
    const level = (['error', 'warn', 'info', 'debug'].includes(payload.level || '')
      ? payload.level
      : 'info') as DiagnosticLogLevel;
    appLogger.log(level, payload.scope || 'renderer', ...(payload.args || []));
  });

  // 实时流水框：每写一条就广播给所有窗口。窗口已销毁时静默跳过。
  appLogger.addSink((entry: DiagnosticLogEntry) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      try {
        win.webContents.send('app:diagnostic-log', entry);
      } catch {
        // 窗口正在关闭：忽略这一条
      }
    }
  });

  // 打开设置页时先补最近一段，避免流水框从空白开始
  ipcMain.handle('app:get-recent-diagnostic-logs', async (
    _event,
    limit?: number
  ): Promise<{ ok: boolean; entries: DiagnosticLogEntry[]; error?: string }> => {
    try {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 300, 500));
      return { ok: true, entries: appLogger.getRecent(safeLimit) };
    } catch (error) {
      return {
        ok: false,
        entries: [],
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  ipcMain.handle('app:collect-diagnostic-logs', async (): Promise<DiagnosticLogCollectResult> => {
    return await collectDiagnosticLogs();
  });

  ipcMain.handle('app:clear-diagnostic-logs', async (): Promise<DiagnosticLogClearResult> => {
    return await clearDiagnosticLogs();
  });

  ipcMain.handle('app:open-logs-dir', async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const { shell } = await import('electron');
      const dir = getDiagnosticLogDir();
      fs.mkdirSync(dir, { recursive: true });
      const err = await shell.openPath(dir);
      return err ? { success: false, error: err } : { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
