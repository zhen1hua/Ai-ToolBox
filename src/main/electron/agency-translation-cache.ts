/**
 * agency-agents 译文缓存（userData 落盘）
 *
 * 与清单缓存同目录（userData/agency-agents/translations/），同样是 runtime 派生产物：
 * 不进安装包、不进云同步，随卸载清理。
 *
 * 为什么一篇一个文件：
 * - 键是上游 blob SHA，天然按内容寻址：正文没改就命中，改了自动失效，不必手动清缓存；
 * - 逐篇原子写，译完一条落一条，进程中途退出最多丢当前这一篇，不会毁掉整张表；
 * - 列表只需要标题/简介，索引单独读一遍即可，不必把几百篇正文都载进内存。
 *
 * 索引映射（translations-index.json）：
 * - 列表只需要 hash → 标题/简介/跳过标记；以前每次打开角色库/切换来源都把
 *   几百个小文件逐个读一遍，切一次卡一次。现在落一份索引文件并在内存缓存，
 *   写译文时同步增量更新；下次启动/切源直接读一份小 JSON 即可。
 * - 索引文件放在来源目录根下（与 translations/ 同级），不污染译文目录；
 *   索引比译文目录旧（例如外部删过文件）时自动回退为扫描重建，保证不会漏条目。
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import {
  isTranslationHash,
  mergeTranslationRecord,
  type AgencyTranslationIndex,
  type AgencyTranslationRecord,
} from '@shared/agency-agents-translation';
import { agencyCacheDir } from './agency-catalog-cache';
import { atomicWriteFile } from './fs-atomic';

/** 译文子目录名（与清单文件同父目录） */
export const AGENCY_TRANSLATIONS_DIR = 'translations';
/** 译文索引映射文件名（放在来源缓存目录根下） */
export const TRANSLATION_INDEX_FILE = 'translations-index.json';

const INDEX_VERSION = 1;

/** 译文目录；可注入，便于单测 */
export function translationsDir(dir?: string): string {
  return path.join(dir ?? agencyCacheDir(), AGENCY_TRANSLATIONS_DIR);
}

/** 索引文件路径；dir 为来源缓存目录（与 translationsDir 的 dir 同义） */
export function translationIndexFilePath(dir?: string): string {
  return path.join(dir ?? agencyCacheDir(), TRANSLATION_INDEX_FILE);
}

/** 单篇译文文件路径；hash 非法时抛错，避免拼出目录穿越路径 */
export function translationFilePath(contentHash: string, dir?: string): string {
  if (!isTranslationHash(contentHash)) {
    throw new Error('译文缓存键不是合法的 git SHA');
  }
  return path.join(translationsDir(dir), `${contentHash.toLowerCase()}.json`);
}

/** 读单篇译文；文件不存在或损坏一律返回 null，让调用方重新翻译 */
export async function readTranslation(
  contentHash: string,
  dir?: string
): Promise<AgencyTranslationRecord | null> {
  if (!isTranslationHash(contentHash)) return null;
  const hash = contentHash.toLowerCase();
  try {
    const raw = await fsp.readFile(translationFilePath(hash, dir), 'utf8');
    const data = JSON.parse(raw) as AgencyTranslationRecord | null;
    if (!data || typeof data !== 'object') return null;
    if (String(data.contentHash ?? '').toLowerCase() !== hash) return null;
    return {
      contentHash: hash,
      titleZh: typeof data.titleZh === 'string' ? data.titleZh : '',
      descriptionZh: typeof data.descriptionZh === 'string' ? data.descriptionZh : '',
      contentZh: typeof data.contentZh === 'string' ? data.contentZh : '',
      failedChunks: Array.isArray(data.failedChunks) ? data.failedChunks.filter(Number.isInteger) : [],
      model: typeof data.model === 'string' ? data.model : '',
      translatedAt: typeof data.translatedAt === 'string' ? data.translatedAt : '',
      skippedAt: typeof data.skippedAt === 'string' ? data.skippedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * 按前缀读译文：提示词库里的记录只存了 blob 前 12 位锚点（`blob:` 标签），拿不到完整 40 位 SHA。
 * 文件名以该前缀开头即命中。12 位前缀的碰撞概率可忽略，最坏后果只是显示了一篇
 * 邻近版本的译文，不会写坏任何数据，所以不做进一步确认。
 */
export async function readTranslationByPrefix(
  prefix: string,
  dir?: string
): Promise<AgencyTranslationRecord | null> {
  const sha = String(prefix ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return null;
  let files: string[];
  try {
    files = await fsp.readdir(translationsDir(dir));
  } catch {
    return null;
  }
  const hit = files.find((file) => file.endsWith('.json') && file.slice(0, -'.json'.length).startsWith(sha));
  if (!hit) return null;
  return readTranslation(hit.slice(0, -'.json'.length), dir);
}

// ─── 索引缓存与持久化 ──────────────────────────────────────────────────────

interface PersistedIndex {
  version: number;
  entries: AgencyTranslationIndex;
}

const indexCache = new Map<string, AgencyTranslationIndex>();
const dirLocks = new Map<string, Promise<void>>();

/** 仅供单测：清空译文索引内存缓存 */
export function resetTranslationIndexCacheForTest(): void {
  indexCache.clear();
}

/** 清掉某个来源目录的译文索引内存缓存（清空来源缓存时调用） */
export function invalidateTranslationIndexCache(dir?: string): void {
  if (!dir) {
    indexCache.clear();
    return;
  }
  indexCache.delete(path.resolve(dir));
}

function baseDir(dir?: string): string {
  return dir ?? agencyCacheDir();
}

function cacheKey(dir?: string): string {
  return path.resolve(baseDir(dir));
}

function cloneIndex(index: AgencyTranslationIndex): AgencyTranslationIndex {
  const out: AgencyTranslationIndex = {};
  for (const [hash, entry] of Object.entries(index)) out[hash] = { ...entry };
  return out;
}

function toIndexEntry(record: AgencyTranslationRecord): AgencyTranslationIndex[string] | null {
  if (!record.titleZh && !record.descriptionZh && !record.skippedAt) return null;
  return {
    titleZh: record.titleZh,
    descriptionZh: record.descriptionZh,
    skippedAt: record.skippedAt,
  };
}

function sanitizeEntries(raw: unknown): AgencyTranslationIndex | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: AgencyTranslationIndex = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isTranslationHash(key) || !value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    out[key.toLowerCase()] = {
      titleZh: typeof v.titleZh === 'string' ? v.titleZh : '',
      descriptionZh: typeof v.descriptionZh === 'string' ? v.descriptionZh : '',
      skippedAt: typeof v.skippedAt === 'string' ? v.skippedAt : '',
    };
  }
  return out;
}

async function loadPersistedIndex(
  dir?: string
): Promise<{ mtimeMs: number; entries: AgencyTranslationIndex } | null> {
  const file = translationIndexFilePath(dir);
  try {
    const stat = await fsp.stat(file);
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as Partial<PersistedIndex> | null;
    if (!parsed || parsed.version !== INDEX_VERSION) return null;
    const entries = sanitizeEntries(parsed.entries);
    if (!entries) return null;
    return { mtimeMs: stat.mtimeMs, entries };
  } catch {
    return null;
  }
}

async function persistIndex(dir: string | undefined, index: AgencyTranslationIndex): Promise<void> {
  try {
    const payload: PersistedIndex = { version: INDEX_VERSION, entries: index };
    await atomicWriteFile(translationIndexFilePath(dir), JSON.stringify(payload), 'utf8');
  } catch {
    // 索引只是加速缓存：写失败不影响译文本身，下次会回退扫描重建
  }
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: count }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

async function scanTranslationIndex(dir?: string): Promise<AgencyTranslationIndex> {
  const target = translationsDir(dir);
  let files: string[];
  try {
    files = await fsp.readdir(target);
  } catch {
    return {};
  }
  const hashes: string[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const hash = file.slice(0, -'.json'.length);
    if (isTranslationHash(hash)) hashes.push(hash.toLowerCase());
  }
  const records = await mapLimit(hashes, 16, (hash) => readTranslation(hash, dir));
  const index: AgencyTranslationIndex = {};
  for (let i = 0; i < hashes.length; i += 1) {
    const record = records[i];
    if (!record) continue;
    // 只有「跳过标记」的记录也必须进索引：前端靠它判断这条已经试过、别再排队。
    // 漏掉的话，被判无需翻译的条目每次打开角色库都会重发一次请求。
    const entry = toIndexEntry(record);
    if (entry) index[hashes[i]] = entry;
  }
  return index;
}

/**
 * 读标题/简介索引，供列表把所有卡片一次性铺成中文。
 * 优先命中内存/持久化索引；索引缺失或比译文目录旧时扫描目录重建并回写。
 * 单个文件损坏只跳过它，不影响其余译文。
 */
export async function readTranslationIndex(dir?: string): Promise<AgencyTranslationIndex> {
  const key = cacheKey(dir);
  const memo = indexCache.get(key);
  if (memo) return cloneIndex(memo);

  const target = translationsDir(dir);
  let dirStat: { mtimeMs: number };
  try {
    dirStat = await fsp.stat(target);
  } catch {
    const empty: AgencyTranslationIndex = {};
    indexCache.set(key, empty);
    return {};
  }

  const persisted = await loadPersistedIndex(dir);
  if (persisted && persisted.mtimeMs >= dirStat.mtimeMs) {
    indexCache.set(key, persisted.entries);
    return cloneIndex(persisted.entries);
  }

  const index = await scanTranslationIndex(dir);
  indexCache.set(key, index);
  await persistIndex(dir, index);
  return cloneIndex(index);
}

// ─── 写入 ──────────────────────────────────────────────────────────────────

/** 同一来源目录的写入串行执行：避免并发保存时索引读改写互相覆盖 */
async function withDirLock<T>(dir: string | undefined, task: () => Promise<T>): Promise<T> {
  const key = cacheKey(dir);
  const previous = dirLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  dirLocks.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (dirLocks.get(key) === tail) dirLocks.delete(key);
  }
}

function sameContent(a: AgencyTranslationRecord, b: AgencyTranslationRecord): boolean {
  return (
    a.titleZh === b.titleZh &&
    a.descriptionZh === b.descriptionZh &&
    a.contentZh === b.contentZh &&
    a.skippedAt === b.skippedAt &&
    a.model === b.model &&
    a.failedChunks.length === b.failedChunks.length &&
    a.failedChunks.every((chunk, index) => chunk === b.failedChunks[index])
  );
}

/**
 * 写入译文（增量合并后原子写）。
 * 标题/简介与正文是两次独立请求，这里读旧再合并，避免后一次把前一次的字段清空。
 * 内容没变时不重写文件（检查更新/重复保存不产生无谓的磁盘修改）。
 */
export async function saveTranslation(
  patch: Partial<AgencyTranslationRecord> & { contentHash: string },
  dir?: string
): Promise<AgencyTranslationRecord> {
  if (!isTranslationHash(patch.contentHash)) {
    throw new Error('译文缓存键不是合法的 git SHA');
  }
  // 统一小写：文件名、记录里的键、合并比对都用同一形态，避免大小写不同被判成两篇
  const hash = patch.contentHash.toLowerCase();
  return withDirLock(dir, async () => {
    const previous = await readTranslation(hash, dir);
    const merged = mergeTranslationRecord(previous, { ...patch, contentHash: hash });
    if (previous && sameContent(previous, merged)) return previous;

    const currentIndex = await readTranslationIndex(dir);
    await fsp.mkdir(translationsDir(dir), { recursive: true });
    const file = translationFilePath(hash, dir);
    await atomicWriteFile(file, JSON.stringify(merged), 'utf8');

    const entry = toIndexEntry(merged);
    if (entry) currentIndex[hash] = entry;
    else delete currentIndex[hash];
    indexCache.set(cacheKey(dir), currentIndex);
    await persistIndex(dir, currentIndex);
    return merged;
  });
}

/** 清空全部译文（供「清除缓存」或清理数据时调用） */
export async function clearTranslations(dir?: string): Promise<void> {
  indexCache.delete(cacheKey(dir));
  await fsp.rm(translationsDir(dir), { recursive: true, force: true });
  await fsp.rm(translationIndexFilePath(dir), { force: true }).catch(() => undefined);
}

/** 译文缓存占用情况；孤儿 = 当前清单里已不存在该 blob 的译文 */
export interface TranslationCacheStats {
  /** 磁盘上的译文篇数 */
  count: number;
  /** 译文目录总字节数 */
  bytes: number;
  /** 当前清单里已找不到对应角色的篇数（上游删了或内容改过） */
  orphanCount: number;
  /** 孤儿译文占用字节数 */
  orphanBytes: number;
}

interface CachedFile {
  hash: string;
  bytes: number;
}

/**
 * 列出译文文件及大小。
 * 只认 `<40位hex>.json`，其余（临时文件、损坏名）不统计也不删——
 * 清理接口的职责是回收孤儿译文，不是打扫别人的垃圾。
 */
async function listCachedFiles(dir?: string): Promise<CachedFile[]> {
  const target = translationsDir(dir);
  let files: string[];
  try {
    files = await fsp.readdir(target);
  } catch {
    return [];
  }
  const out: CachedFile[] = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const hash = file.slice(0, -'.json'.length);
    if (!isTranslationHash(hash)) continue;
    try {
      const stat = await fsp.stat(path.join(target, file));
      out.push({ hash: hash.toLowerCase(), bytes: stat.size });
    } catch {
      // 并发删除：跳过即可
    }
  }
  return out;
}

/**
 * 统计译文缓存。
 *
 * `keepHashes` 为空表示「不知道当前清单」——此时孤儿数按 0 报，
 * 避免在清单没加载出来时把整目录都标成过期、诱使用户一键删光。
 */
export async function inspectTranslations(
  keepHashes: readonly string[],
  dir?: string
): Promise<TranslationCacheStats> {
  const files = await listCachedFiles(dir);
  const keep = new Set(keepHashes.map((h) => String(h).toLowerCase()));
  let orphanCount = 0;
  let orphanBytes = 0;
  let bytes = 0;
  for (const file of files) {
    bytes += file.bytes;
    if (keep.size > 0 && !keep.has(file.hash)) {
      orphanCount += 1;
      orphanBytes += file.bytes;
    }
  }
  return { count: files.length, bytes, orphanCount, orphanBytes };
}

/**
 * 删除当前清单之外的译文（孤儿回收）。
 *
 * 护栏：`keepHashes` 为空时直接抛错。调用方拿不到清单就意味着无法判断谁过期，
 * 这时候「回收」等价于「全删」，必须在上一层的空清单分支就拦住。
 */
export async function pruneTranslations(
  keepHashes: readonly string[],
  dir?: string
): Promise<{ removed: number; bytes: number }> {
  if (keepHashes.length === 0) {
    throw new Error('没有当前清单，无法判断哪些译文已经过期');
  }
  const keep = new Set(keepHashes.map((h) => String(h).toLowerCase()));
  const files = await listCachedFiles(dir);
  const currentIndex = await readTranslationIndex(dir);
  let removed = 0;
  let bytes = 0;
  let indexChanged = false;
  for (const file of files) {
    if (keep.has(file.hash)) continue;
    try {
      await fsp.rm(translationFilePath(file.hash, dir), { force: true });
      removed += 1;
      bytes += file.bytes;
      if (file.hash in currentIndex) {
        delete currentIndex[file.hash];
        indexChanged = true;
      }
    } catch {
      // 单篇删不掉不影响其余，统计按实际删掉的算
    }
  }
  if (indexChanged) {
    indexCache.set(cacheKey(dir), currentIndex);
    await persistIndex(dir, currentIndex);
  }
  return { removed, bytes };
}

/** 清空全部译文并回报删了多少（界面要显示结果，不能静默） */
export async function clearTranslationsReport(
  dir?: string
): Promise<{ removed: number; bytes: number }> {
  const files = await listCachedFiles(dir);
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  await clearTranslations(dir);
  return { removed: files.length, bytes };
}
