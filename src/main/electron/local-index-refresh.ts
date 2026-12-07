/**
 * 本地技能库索引：启动刷新决策 + 双缓冲落盘（纯逻辑，可单测）
 *
 * 目标：
 * - 开机立刻用上一次的完整索引，不等全量扫描；
 * - 每个自然日只做一次完整索引，当天已完成就不重复；
 * - 新索引先写 staging，完整校验通过才原子替换正式文件；
 *   替换前（或中途崩溃）正式文件始终是上一次的完整索引。
 *
 * 本模块不依赖 electron / node:fs，文件 IO 通过参数注入，便于测试。
 */

export const LOCAL_INDEX_VERSION = 3;

/** 与 workbuddy-local-index.json 同构的落盘内容 */
export interface LocalIndexPayload<T = unknown> {
  version: number;
  root: string;
  builtAt: number;
  entries: T[];
}

/** 注入的文件 IO（测试可换成内存实现） */
export interface IndexFileIo {
  writeFile(file: string, data: string, encoding: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

/** staging 文件：与正式文件同目录、同扩展名，保证 rename 在同一分区内原子完成 */
export function stagingPathFor(activeFile: string): string {
  return activeFile.replace(/\.json$/i, '.next.json');
}

/** 按本机日历日比较（不能用 toISOString，UTC 会在跨时区把"当天"算错） */
export function isSameLocalDay(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

/**
 * 启动后台刷新是否需要重建。
 * - 没有可用索引：需要（由首次进入页面的常规扫描负责，启动不主动扫）
 * - 版本 / root 变更：需要
 * - 当天已完整构建：不需要（当天完成不重复）
 */
export function needsStartupRebuild<T>(
  payload: (Omit<LocalIndexPayload<T>, 'version'> & { version?: number }) | null,
  opts: { now: number; root: string }
): boolean {
  if (!payload) return false;
  // 进程内快照不带 version（读取磁盘时已校验过）；显式带旧版本号则必须重建
  if (payload.version !== undefined && payload.version !== LOCAL_INDEX_VERSION) return true;
  if (payload.root !== opts.root) return true;
  if (!Array.isArray(payload.entries) || payload.entries.length === 0) return true;
  return !isSameLocalDay(payload.builtAt, opts.now);
}

/** 磁盘内容是否是一份可作为"上一次索引"使用的完整快照 */
export function isCompleteLocalIndex<T>(
  value: unknown,
  opts: { root: string }
): value is LocalIndexPayload<T> {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<LocalIndexPayload<T>>;
  if (v.version !== LOCAL_INDEX_VERSION) return false;
  if (typeof v.root !== 'string' || v.root !== opts.root) return false;
  if (!Number.isFinite(v.builtAt) || (v.builtAt as number) <= 0) return false;
  if (!Array.isArray(v.entries) || v.entries.length === 0) return false;
  return true;
}

/** 序列化；先把完整内容算好，再交给 IO，避免边写边改 */
export function serializeLocalIndex<T>(
  payload: Omit<LocalIndexPayload<T>, 'version'>
): string {
  return JSON.stringify({
    version: LOCAL_INDEX_VERSION,
    root: payload.root,
    builtAt: payload.builtAt,
    entries: payload.entries,
  });
}

/**
 * 双缓冲替换：写 staging → 完整落盘 → rename 覆盖正式文件。
 * 任何一步失败都抛出错误且不碰正式文件，旧索引继续可用。
 */
export async function replaceLocalIndexFile<T>(
  activeFile: string,
  payload: Omit<LocalIndexPayload<T>, 'version'>,
  io: IndexFileIo
): Promise<void> {
  const staging = stagingPathFor(activeFile);
  const content = serializeLocalIndex(payload);
  await io.writeFile(staging, content, 'utf8');
  await io.rename(staging, activeFile);
}

/** 增量指纹：目录内 `_meta.json` 的修改时间 + 字节数。二者都不变即视为技能未变。 */
export interface MetaFingerprint {
  mtimeMs: number;
  metaSize: number;
}

/**
 * 判断某技能目录能否复用上次索引条目（增量索引核心判定，纯函数）。
 * prev 不存在、或指纹任一维度变化 → 返回 false（需重读该目录）。
 * 只用 `_meta.json` 做指纹：它由下载流程写入（含 pkgHash/版本），是内容变更最可靠的信号；
 * 仅有 SKILL.md 正文改动（_meta.json 不变）不触发重读，可接受。
 */
export function canReuseEntry<F extends MetaFingerprint>(
  prev: F | undefined,
  cur: MetaFingerprint
): boolean {
  if (!prev) return false;
  return prev.mtimeMs === cur.mtimeMs && prev.metaSize === cur.metaSize;
}
