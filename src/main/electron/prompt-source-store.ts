/**
 * 多来源注册表与按源缓存目录（主进程）
 *
 * 隔离策略：
 * - 注册表：userData/prompt-sources/sources.json（只存启用状态与自定义源定义）
 * - 每个来源的清单与译文：userData/prompt-sources/by-source/<id>/
 * - agency-agents 沿用原来的 userData/agency-agents/ 目录，既有译文缓存不丢
 *
 * 任何单源的目录读写失败都限定在该源内部；注册表读写用原子写，
 * 损坏时回落到内置源，绝不让一个来源的坏数据波及其它来源。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import {
  applyEnabledOverrides,
  mergeSources,
  validateCustomSource,
  type PromptSource,
  type PromptSourceStatus,
  SOURCE_ID_RE,
} from '@shared/prompt-sources';
import type { AgencyCatalog } from '@shared/agency-agents-catalog';
import {
  AGENCY_CATALOG_FILE,
  invalidateCatalogCache,
  readCatalog as readCachedCatalog,
  writeCatalog as writeCachedCatalog,
} from './agency-catalog-cache';
import { atomicWriteFile } from './fs-atomic';

/** 注册表文件名 */
export const SOURCES_FILE = 'sources.json';
/** 按源缓存根目录名 */
export const BY_SOURCE_DIR = 'by-source';
/**
 * 单源清单文件名：必须与 agency 链路读的文件同名。
 * 两者曾分别写 catalog.json / agency-agents-catalog.json，导致刷新后
 * 界面当时有数据（IPC 直接返回），切走标签重挂载再读磁盘就落空。
 */
export const SOURCE_CATALOG_FILE = AGENCY_CATALOG_FILE;
/** 早期多来源版本写下的旧文件名，读取时兼容，避免用户被迫重新刷新 */
const LEGACY_CATALOG_FILE = 'catalog.json';
/** 单源错误状态文件名 */
export const SOURCE_ERROR_FILE = 'error.json';

interface RegistryFile {
  version: 1;
  enabled: Record<string, boolean>;
  /** 当前活动来源 id；空/非法时回落 agency-agents */
  active?: string;
  custom: PromptSource[];
}

export function promptSourcesDir(): string {
  return path.join(app.getPath('userData'), 'prompt-sources');
}

export function sourcesFilePath(dir = promptSourcesDir()): string {
  return path.join(dir, SOURCES_FILE);
}

export function bySourceDir(dir = promptSourcesDir()): string {
  return path.join(dir, BY_SOURCE_DIR);
}

/** 单源缓存目录：若来源是原生 agency-agents 则保持旧目录不动 */
export function sourceCacheDir(sourceId: string, dir = promptSourcesDir()): string {
  if (!SOURCE_ID_RE.test(sourceId)) {
    throw new Error('来源 id 不合法');
  }
  if (sourceId === 'agency-agents') {
    return path.join(app.getPath('userData'), 'agency-agents');
  }
  return path.join(bySourceDir(dir), sourceId);
}

export function sourceCatalogPath(sourceId: string, dir = promptSourcesDir()): string {
  return path.join(sourceCacheDir(sourceId, dir), SOURCE_CATALOG_FILE);
}

export function sourceErrorPath(sourceId: string, dir = promptSourcesDir()): string {
  return path.join(sourceCacheDir(sourceId, dir), SOURCE_ERROR_FILE);
}

function atomicWrite(target: string, content: string): Promise<void> {
  return atomicWriteFile(target, content, 'utf8');
}

/**
 * 注册表读改写串行队列。
 * 连续快速切源/改启用状态时，多个 IPC 并发执行「读 sources.json → 写回」，
 * 不排队会互相覆盖（最后一次写回的可能还是旧 active）。
 */
let registryChain: Promise<unknown> = Promise.resolve();
function withRegistryLock<T>(task: () => Promise<T>): Promise<T> {
  const run = registryChain.then(task, task);
  registryChain = run.then(() => undefined, () => undefined);
  return run;
}

/** 读注册表：文件缺失/损坏都回落内置源；enabled 只覆盖内置源的开关 */
export async function readSources(dir = promptSourcesDir()): Promise<PromptSource[]> {
  let raw = '';
  try {
    raw = await fsp.readFile(sourcesFilePath(dir), 'utf8');
  } catch {
    return mergeSources(null);
  }
  let parsed: Partial<RegistryFile>;
  try {
    parsed = JSON.parse(raw) as Partial<RegistryFile>;
  } catch {
    return mergeSources(null);
  }
  const enabled = parsed?.enabled && typeof parsed.enabled === 'object' ? parsed.enabled : null;
  return applyEnabledOverrides(
    mergeSources(Array.isArray(parsed?.custom) ? parsed.custom : null),
    enabled
  );
}

/** 读活动来源 id；无效/不存在的 id 一律回落内置第一个来源（一次读取，避免重复解析注册表） */
export async function readActiveSourceId(dir = promptSourcesDir()): Promise<string> {
  try {
    const raw = await fsp.readFile(sourcesFilePath(dir), 'utf8');
    const data = JSON.parse(raw) as Partial<RegistryFile>;
    if (typeof data?.active === 'string' && SOURCE_ID_RE.test(data.active)) {
      const enabled = data.enabled && typeof data.enabled === 'object' ? data.enabled : null;
      const sources = applyEnabledOverrides(
        mergeSources(Array.isArray(data.custom) ? data.custom : null),
        enabled
      );
      if (sources.some((s) => s.id === data.active)) return data.active;
    }
  } catch {
    // 注册表缺失/损坏：回落默认来源
  }
  return 'agency-agents';
}

/** 切换活动来源；目标必须存在于注册表且已启用 */
export function setActiveSourceId(
  sourceId: string,
  dir = promptSourcesDir()
): Promise<{ ok: boolean; error?: string }> {
  return withRegistryLock(async () => {
    const sources = await readSources(dir);
    const target = sources.find((s) => s.id === sourceId);
    if (!target) return { ok: false, error: '来源不存在' };
    if (!target.enabled) return { ok: false, error: '该来源已停用，请先启用' };
    const current = await readActiveSourceId(dir);
    if (current === sourceId) return { ok: true };
    const enabled: Record<string, boolean> = {};
    for (const s of sources) enabled[s.id] = s.id === sourceId ? true : s.enabled;
    const payload: RegistryFile = {
      version: 1,
      enabled,
      active: sourceId,
      custom: sources.filter((s) => !s.builtin),
    };
    await atomicWrite(sourcesFilePath(dir), JSON.stringify(payload, null, 2));
    return { ok: true };
  });
}

async function writeSourceEnabledUnlocked(
  sources: readonly PromptSource[],
  dir: string
): Promise<void> {
  const enabled: Record<string, boolean> = {};
  for (const s of sources) if (typeof s.enabled === 'boolean') enabled[s.id] = s.enabled;
  const custom = sources.filter((s) => !s.builtin);
  const active = await readActiveSourceId(dir);
  const payload: RegistryFile = { version: 1, enabled, active, custom };
  await atomicWrite(sourcesFilePath(dir), JSON.stringify(payload, null, 2));
}

/** 写启用状态：只保留布尔值，忽略脏字段；保留 active 字段 */
export function writeSourceEnabled(
  sources: readonly PromptSource[],
  dir = promptSourcesDir()
): Promise<void> {
  return withRegistryLock(() => writeSourceEnabledUnlocked(sources, dir));
}

/** 新增自定义来源：校验后写入，返回错误给用户而不是抛异常 */
export function addCustomSource(
  raw: unknown,
  dir = promptSourcesDir()
): Promise<{ ok: boolean; error?: string; sources?: PromptSource[] }> {
  const invalid = validateCustomSource(raw);
  if (invalid) return Promise.resolve({ ok: false, error: invalid.error });
  const input = raw as Record<string, unknown>;
  return withRegistryLock(async () => {
    const sources = await readSources(dir);
    if (sources.some((s) => s.id === input.id)) {
      return { ok: false, error: '来源 id 已存在' };
    }
    const next: PromptSource = {
      id: input.id as string,
      name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : String(input.id),
      description: typeof input.description === 'string' ? input.description : '',
      repo: String(input.repo).trim(),
      homeUrl: `https://github.com/${String(input.repo).trim()}`,
      kind: 'custom-tree',
      builtin: false,
      enabled: true,
      pathPrefix: String(input.pathPrefix).trim(),
    };
    const merged = [...sources, next];
    await writeSourceEnabledUnlocked(merged, dir);
    return { ok: true, sources: merged };
  });
}

/** 删除自定义来源：内置源拒绝删除（只能停用），缓存另由 clearSourceCache 处理 */
export function removeCustomSource(
  sourceId: string,
  dir = promptSourcesDir()
): Promise<{ ok: boolean; error?: string; sources?: PromptSource[] }> {
  return withRegistryLock(async () => {
    const sources = await readSources(dir);
    const target = sources.find((s) => s.id === sourceId);
    if (!target) return { ok: false, error: '来源不存在' };
    if (target.builtin) return { ok: false, error: '内置来源不能删除，只能停用' };
    const merged = sources.filter((s) => s.id !== sourceId);
    await writeSourceEnabledUnlocked(merged, dir);
    return { ok: true, sources: merged };
  });
}

/** 清单内容校验；损坏视为无缓存（等效清空，不波及别处） */
function parseCatalog(raw: string): AgencyCatalog | null {
  try {
    const data = JSON.parse(raw) as AgencyCatalog;
    if (!data || typeof data !== 'object' || typeof data.commitSha !== 'string' || !Array.isArray(data.agents)) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

/** 读单源缓存清单；兼容早期版本写下的 catalog.json；走内存缓存避免每次切源重新解析 */
export async function readSourceCatalog(
  sourceId: string,
  dir = promptSourcesDir()
): Promise<AgencyCatalog | null> {
  const sourceDir = sourceCacheDir(sourceId, dir);
  const cached = await readCachedCatalog(sourceDir);
  if (cached) return cached;
  try {
    const legacy = path.join(sourceDir, LEGACY_CATALOG_FILE);
    return parseCatalog(await fsp.readFile(legacy, 'utf8'));
  } catch {
    return null;
  }
}

/** 写单源缓存清单（原子写，失败只影响该源；同时更新清单内存缓存） */
export async function writeSourceCatalog(
  sourceId: string,
  catalog: AgencyCatalog,
  dir = promptSourcesDir()
): Promise<void> {
  await writeCachedCatalog(catalog, sourceCacheDir(sourceId, dir));
}

/** 记录/清除单源最近一次错误；状态单独一个文件，清单本身永远不被错误信息污染 */
export async function writeSourceError(
  sourceId: string,
  error: string,
  dir = promptSourcesDir()
): Promise<void> {
  await atomicWrite(sourceErrorPath(sourceId, dir), JSON.stringify({ error, at: new Date().toISOString() }));
}

export async function clearSourceError(sourceId: string, dir = promptSourcesDir()): Promise<void> {
  await fsp.rm(sourceErrorPath(sourceId, dir), { force: true });
}

async function readSourceError(sourceId: string, dir = promptSourcesDir()): Promise<string> {
  try {
    const raw = await fsp.readFile(sourceErrorPath(sourceId, dir), 'utf8');
    const data = JSON.parse(raw) as { error?: unknown };
    return typeof data?.error === 'string' ? data.error : '';
  } catch {
    return '';
  }
}

/** 清空单源缓存（清单 + 译文 + 错误），其它来源的目录完全不碰 */
export async function clearSourceCache(sourceId: string, dir = promptSourcesDir()): Promise<void> {
  const target = sourceCacheDir(sourceId, dir);
  invalidateCatalogCache(target);
  await fsp.rm(target, { recursive: true, force: true });
}

/** 汇总每个来源的运行状态，供来源管理界面展示 */
export async function listSourceStatuses(dir = promptSourcesDir()): Promise<PromptSourceStatus[]> {
  const sources = await readSources(dir);
  const out: PromptSourceStatus[] = [];
  for (const s of sources) {
    const catalog = await readSourceCatalog(s.id, dir);
    out.push({
      id: s.id,
      enabled: s.enabled,
      cached: catalog !== null,
      count: catalog?.agents.length ?? 0,
      fetchedAt: catalog?.fetchedAt ?? '',
      error: await readSourceError(s.id, dir),
    });
  }
  return out;
}
