/**
 * 统一诊断日志（主进程）。
 *
 * 作用：
 * - 提供唯一的日志入口 appLogger.log()：分级 + 统一格式 + 脱敏后落盘；
 * - 兜底捕获主进程 console.warn/error，让历史散落的调用点也自动进日志，
 *   无需改动 700+ 处 console.*（改它们风险大、收益低）；
 * - 内存环形缓冲保留最近若干条，便于即时排障；
 * - 按天分文件（app-YYYY-MM-DD.log），超过 7 天自动清理；
 * - 所有 IO 失败静默降级，绝不影响主流程。
 *
 * 日志只存本机 userData/logs，不上云、不参与同步。
 */

import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import fsp from 'fs/promises';
import {
  DIAGNOSTIC_LOG_RETENTION_DAYS,
  formatDiagnosticArgs,
  formatDiagnosticLine,
  parseDailyLogDate,
  type DiagnosticLogEntry,
  type DiagnosticLogLevel
} from '../../shared/diagnostic-log';

const BUFFER_LIMIT = 500;

/** 获取日志目录：userData/logs（与现有 import-error.log 同目录，便于一并复制） */
export function getDiagnosticLogDir(): string {
  return path.join(app.getPath('userData'), 'logs');
}

/** 实时日志订阅者：主进程每写一条就同步推给设置页的流水框 */
type DiagnosticLogSink = (entry: DiagnosticLogEntry) => void;

class AppLogger {
  private buffer: DiagnosticLogEntry[] = [];
  private sinks = new Set<DiagnosticLogSink>();
  private logDirOverride: string | null = null;
  private lastCleanupAt = 0;
  private consoleHooked = false;

  /** 测试注入目录；生产不调用，走 getDiagnosticLogDir() */
  setLogDir(dir: string | null): void {
    this.logDirOverride = dir;
  }

  private get dir(): string {
    return this.logDirOverride || getDiagnosticLogDir();
  }

  /** 统一入口：消息先脱敏/截断，再同步进内存缓冲、异步落盘 */
  log(level: DiagnosticLogLevel, scope: string, ...args: unknown[]): void {
    const entry: DiagnosticLogEntry = {
      at: new Date().toISOString(),
      level,
      scope,
      message: formatDiagnosticArgs(args)
    };
    this.buffer.push(entry);
    if (this.buffer.length > BUFFER_LIMIT) this.buffer.splice(0, this.buffer.length - BUFFER_LIMIT);

    // 落盘失败不影响主流程；同步写保证退出前不丢，量很小（仅 error/warn/info 关键事件）
    try {
      const dir = this.dir;
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `app-${new Date().toISOString().slice(0, 10)}.log`);
      fs.appendFileSync(file, `${formatDiagnosticLine(entry)}\n`, 'utf8');
    } catch {
      // 磁盘只读/满：静默降级，内存缓冲仍在
    }

    // 实时推送：设置页的流水框靠这个显示，单个订阅者异常不影响日志落盘
    for (const sink of this.sinks) {
      try {
        sink(entry);
      } catch {
        // 订阅者已销毁/窗口已关闭：忽略
      }
    }

    this.cleanupIfDue();
  }

  /** 订阅每一条新日志，返回取消订阅函数 */
  addSink(sink: DiagnosticLogSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  error(scope: string, ...args: unknown[]): void { this.log('error', scope, ...args); }
  warn(scope: string, ...args: unknown[]): void { this.log('warn', scope, ...args); }
  info(scope: string, ...args: unknown[]): void { this.log('info', scope, ...args); }
  debug(scope: string, ...args: unknown[]): void { this.log('debug', scope, ...args); }

  /** 取内存缓冲的副本（最近 N 条），用于即时排障 */
  getRecent(limit = 100): DiagnosticLogEntry[] {
    return this.buffer.slice(-Math.max(0, Math.min(limit, BUFFER_LIMIT)));
  }

  /**
   * 清理超过 7 天的 app-*.log。
   * import-error.log 无日期后缀，不在这里删（它是手写日志，各自管理）。
   */
  async cleanupOldLogs(now = Date.now()): Promise<number> {
    this.lastCleanupAt = now;
    const cutoff = now - DIAGNOSTIC_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let removed = 0;
    try {
      const dir = this.dir;
      const names = await fsp.readdir(dir);
      for (const name of names) {
        const day = parseDailyLogDate(name);
        if (!Number.isFinite(day) || day > cutoff) continue;
        try {
          await fsp.unlink(path.join(dir, name));
          removed += 1;
        } catch {
          // 单文件删不掉不影响其它
        }
      }
    } catch {
      // 目录不存在：无日志可清
    }
    return removed;
  }

  /** 每小时最多自动清理一次，避免每条日志都扫目录 */
  private cleanupIfDue(): void {
    const now = Date.now();
    if (now - this.lastCleanupAt < 60 * 60 * 1000) return;
    void this.cleanupOldLogs(now);
  }

  /**
   * 兜底捕获：把主进程 console.* 全部写入日志。
   * 保留原始 console 输出（终端/DevTools 仍可见），只在后面追加一次落盘。
   * 用闭包持有原始函数，避免与自身递归。
   *
   * 项目里已有 700+ 处 console 调用，逐个改成 appLogger 风险大、收益低；
   * 统一 hook 才能做到「项目内所有日志都进日志」，新代码继续写 console 也不会漏。
   */
  hookConsole(): void {
    if (this.consoleHooked) return;
    this.consoleHooked = true;
    const originalLog = console.log.bind(console);
    const originalInfo = console.info.bind(console);
    const originalDebug = console.debug.bind(console);
    const originalWarn = console.warn.bind(console);
    const originalError = console.error.bind(console);

    // 用箭头函数词法捕获 this，避免 self 别名（lint no-this-alias）
    console.log = (...args: unknown[]) => {
      originalLog(...args);
      this.log('info', 'main', ...args);
    };
    console.info = (...args: unknown[]) => {
      originalInfo(...args);
      this.log('info', 'main', ...args);
    };
    console.debug = (...args: unknown[]) => {
      originalDebug(...args);
      this.log('debug', 'main', ...args);
    };
    console.warn = (...args: unknown[]) => {
      originalWarn(...args);
      this.log('warn', 'main', ...args);
    };
    console.error = (...args: unknown[]) => {
      originalError(...args);
      this.log('error', 'main', ...args);
    };
  }
}

export const appLogger = new AppLogger();
