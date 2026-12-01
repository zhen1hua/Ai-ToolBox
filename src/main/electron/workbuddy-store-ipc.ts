/**
 * WorkBuddy 官方技能商城 IPC（主进程）
 *
 * 依据源项目 workbuddy-official.ts 移植：
 * - 复用本机 wb-switch 登录态（~/.wb-switch/accounts.json）的 access_token + domain
 * - POST /skill/list        分页拉取技能目录（约 5.8 万条）
 * - POST /skill/download-url 取技能下载地址
 * - GET  下载并解压 skill zip → 本地技能目录
 *
 * 未登录时返回明确错误，不影响其它功能。
 */
import { ipcMain, app } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { getAgentTarget, type AgentTargetDef } from '../../shared/agent-targets';

/** promisify execFile：Everything es.exe 查询用 */
const execFileAsync = promisify(execFile);

const BASE_URL = 'https://www.workbuddy.cn/v2/operation-platform/market';
const REQUEST_TIMEOUT_MS = 20_000;

interface WbAccount {
  access_token?: string;
  domain?: string;
  expiresAt?: number;
  email?: string;
  nickname?: string;
}

interface WbSkillItem {
  skill_id: string;
  name: string;
  display_name_zh?: string;
  display_name_en?: string;
  description?: string;
  description_zh?: string;
  version?: string;
  icon?: string;
  lifecycle_status?: string;
  category?: string;
  categories?: string[];
  tags?: string[];
}

function accountsPath(): string {
  return path.join(os.homedir(), '.wb-switch', 'accounts.json');
}

/** 读取本机 wb-switch 登录态，优先取未过期的账号 */
function readActiveAccount(): WbAccount {
  let raw: string;
  try {
    raw = fs.readFileSync(accountsPath(), 'utf8');
  } catch {
    throw new Error('未检测到 WorkBuddy 登录态（~/.wb-switch/accounts.json 不存在），请先登录 WorkBuddy');
  }
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    throw new Error('WorkBuddy 登录态文件解析失败');
  }
  const accounts: WbAccount[] = Array.isArray(list) ? (list as WbAccount[]) : [];
  const now = Date.now();
  const usable = accounts.filter((a) => a.access_token && a.domain);
  if (usable.length === 0) {
    throw new Error('WorkBuddy 登录态为空，请在 WorkBuddy 中登录后重试');
  }
  const notExpired = usable.filter((a) => !a.expiresAt || a.expiresAt > now);
  return notExpired[0] ?? usable[0];
}

async function wbRequest<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
  const auth = readActiveAccount();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(`${BASE_URL}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.access_token}`,
        'X-Domain': String(auth.domain),
        'User-Agent': 'AI-Gist/1.0',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (resp.status === 401 || resp.status === 403) {
      throw new Error('WorkBuddy 登录态已失效，请重新登录 WorkBuddy 后再试');
    }
    if (!resp.ok) throw new Error(`WorkBuddy 商城返回 ${resp.status}`);
    const json = (await resp.json()) as { code?: number; msg?: string; data?: T };
    if (json.code !== 0 && json.code !== undefined) {
      throw new Error(json.msg || `WorkBuddy 商城错误码 ${json.code}`);
    }
    return (json.data ?? ({} as T)) as T;
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error('WorkBuddy 商城请求超时');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 分页拉取目录（可选按分类筛选，服务端支持 categories 数组） */
async function listSkills(
  pageNum: number,
  pageSize: number,
  categories?: string[]
): Promise<{
  total: number;
  skills: WbSkillItem[];
}> {
  // 服务端实测：分页参数名是 page（不是 pageNum，传 pageNum 会被忽略、恒返回第 1 页）；
  // pageSize 硬上限 20（传更大值实际仍返回 20 条）；total_count 封顶 10000。
  const size = Math.max(1, Math.min(Math.trunc(pageSize) || 20, 20));
  const page = Math.max(1, Math.trunc(pageNum) || 1);
  const body: Record<string, unknown> = { page, pageSize: size };
  const cats = (categories ?? []).filter((c) => typeof c === 'string' && c.trim() !== '');
  if (cats.length > 0) body.categories = cats;

  const data = await wbRequest<{ total_count?: number; skills?: WbSkillItem[] }>(
    '/skill/list',
    body
  );
  return {
    total: Number(data.total_count ?? 0),
    skills: Array.isArray(data.skills) ? data.skills : [],
  };
}

/** 分类计数缓存：当日首次拉取后落盘，当天不再重复计算 */
interface WbCategoryCountsCache {
  /** 缓存生成日期 YYYY-MM-DD（本地日期） */
  date: string;
  /** 官方分类 key -> 技能数量 */
  counts: Record<string, number>;
}

/** 分类计数缓存文件放在 ~/.wb-switch 下，与登录态同目录 */
function categoryCountsCachePath(): string {
  return path.join(os.homedir(), '.wb-switch', 'category-counts.json');
}

/** 本地日期 YYYY-MM-DD（不用 toISOString，避免 UTC 时区导致跨天判断偏差） */
function localDateKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 拉取商城各分类的技能数量。
 * - 当日缓存存在且日期匹配 -> 直接返回，零网络请求；
 * - 否则对每个分类发一次带 categories 过滤的轻量请求（pageSize=1）取 total_count，
 *   并发受限 + 失败项降级为 0，不阻塞主流程；
 * - 结果写入当日缓存。拉取失败但缓存存在时降级返回旧缓存。
 */
async function getCategoryCounts(categories: { key: string }[]): Promise<{
  counts: Record<string, number>;
  date: string;
  cached: boolean;
}> {
  const today = localDateKey();
  const cacheFile = categoryCountsCachePath();

  // 1) 读缓存，日期匹配即当日命中
  const cached = await readJsonFile<WbCategoryCountsCache>(cacheFile);
  if (cached && cached.date === today && cached.counts && typeof cached.counts === 'object') {
    return { counts: cached.counts, date: cached.date, cached: true };
  }

  // 2) 当日未命中：逐分类取 total_count（并发 3，避免打爆接口）
  const counts: Record<string, number> = {};
  const keys = categories.map((c) => c.key).filter((k) => typeof k === 'string' && k !== '');
  const queue = [...keys];
  let anySuccess = false;
  const worker = async () => {
    while (queue.length > 0) {
      const key = queue.shift()!;
      try {
        const r = await listSkills(1, 1, [key]);
        counts[key] = r.total;
        if (r.total > 0) anySuccess = true;
      } catch {
        counts[key] = 0; // 单项失败降级为 0，不影响其它分类
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, keys.length) }, () => worker()));

  // 3) 一个都没成功：降级返回旧缓存（若有），否则返回空计数
  if (!anySuccess && cached && cached.counts) {
    return { counts: cached.counts, date: cached.date, cached: true };
  }

  // 4) 写当日缓存（失败不影响返回）
  const result: WbCategoryCountsCache = { date: today, counts };
  try {
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
    await fsp.writeFile(cacheFile, JSON.stringify(result), 'utf8');
  } catch {
    /* 缓存写入失败：本次仍返回统计结果 */
  }
  return { counts, date: today, cached: false };
}

/** 取下载地址 */
async function getDownloadUrl(skillId: string): Promise<string> {
  const id = skillId.trim();
  if (!id) throw new Error('缺少技能 ID');
  const data = await wbRequest<{ url?: string; download_url?: string }>('/skill/download-url', {
    skill_id: id,
  });
  const url = data.url ?? data.download_url;
  if (!url) throw new Error('商城未返回下载地址');
  return url;
}

/** 极简 zip 解压：只处理 stored(0)/deflate(8)，逐条写入文件 */
async function extractZip(buffer: Buffer, targetDir: string): Promise<string[]> {
  await fsp.mkdir(targetDir, { recursive: true });
  const written: string[] = [];

  // 从尾部找 EOCD
  let eocd = -1;
  for (let i = buffer.length - 22; i >= 0 && i > buffer.length - 65558; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');

  const entries = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);

  for (let i = 0; i < entries; i++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compSize = buffer.readUInt32LE(offset + 20);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);

    // 目录条目跳过
    if (!name.endsWith('/')) {
      const localNameLen = buffer.readUInt16LE(localOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const raw = buffer.subarray(dataStart, dataStart + compSize);

      // 阻止路径穿越
      const outPath = path.join(targetDir, name);
      if (!outPath.startsWith(path.resolve(targetDir))) {
        offset += 46 + nameLen + extraLen + commentLen;
        continue;
      }

      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      if (method === 0) {
        await fsp.writeFile(outPath, raw);
      } else if (method === 8) {
        const zlib = await import('node:zlib');
        await fsp.writeFile(outPath, zlib.inflateRawSync(raw));
      }
      written.push(name);
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return written;
}

/** 下载并解压技能到指定目录 */
/**
 * 带断点续传的下载：先写 <id>.zip.part，中断后下次用 Range 续传
 * 返回本次从多少字节开始写入（>0 表示确实续传了）
 */
async function downloadWithResume(
  url: string,
  partFile: string
): Promise<{ bytes: number; resumedFrom: number }> {
  let start = 0;
  try {
    const st = await fsp.stat(partFile);
    if (st.size > 0) start = st.size;
  } catch {
    /* 无残留分片，从 0 开始 */
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300_000);
  try {
    const resp = await fetch(url, {
      headers: start > 0 ? { Range: `bytes=${start}-` } : {},
      signal: controller.signal,
    });
    if (!resp.ok && resp.status !== 206) throw new Error(`下载失败 HTTP ${resp.status}`);

    // 服务端忽略 Range（返回 200）时必须从头写，否则会拼接出坏包
    const resumedFrom = start > 0 && resp.status === 206 ? start : 0;
    await fsp.mkdir(path.dirname(partFile), { recursive: true });
    const fh = await fsp.open(partFile, resumedFrom > 0 ? 'a' : 'w');
    let written = resumedFrom;
    try {
      const reader = resp.body?.getReader();
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            await fh.write(Buffer.from(value));
            written += value.length;
          }
        }
      }
    } finally {
      await fh.close();
    }
    return { bytes: written, resumedFrom };
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw new Error('下载超时，可重试续传');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 计算 Buffer 的 SHA256（作 pkgHash 内容指纹） */
async function sha256Hex(buf: Buffer): Promise<string> {
  const crypto = await import('node:crypto');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 下载并解压技能。
 * @param categoryDir 官方分类目录名；传空则平铺到 targetRoot 根（单技能安装兜底）
 *   传值时落盘到 targetRoot/{categoryDir}/{skillId}，与本地库扫描结构一致。
 * 下载完成后计算 zip 内容 SHA256 作 pkgHash，连同 skillId/version/category 写入 _meta.json，
 * 供指纹去重索引读取。
 */
async function downloadSkill(
  skillId: string,
  targetRoot: string,
  categoryDir?: string,
  version?: string,
  categories?: string[]
): Promise<{ dir: string; files: string[]; resumedFrom: number; bytes: number; pkgHash: string }> {
  const safeId = skillId.replace(/[^\w.-]/g, '_');
  const safeCat = (categoryDir || '').replace(/[^\w.-]/g, '_');
  const targetDir = safeCat ? path.join(targetRoot, safeCat, safeId) : path.join(targetRoot, safeId);
  const cacheDir = path.join(targetRoot, '.downloads');
  const partFile = path.join(cacheDir, `${safeId}.zip.part`);

  const url = await getDownloadUrl(skillId);

  const attempt = async () => {
    const dl = await downloadWithResume(url, partFile);
    const buf = await fsp.readFile(partFile);
    const pkgHash = await sha256Hex(buf);
    const files = await extractZip(buf, targetDir);
    // 写 _meta.json（指纹 + 归属），失败不阻断
    try {
      await fsp.writeFile(
        path.join(targetDir, '_meta.json'),
        JSON.stringify(
          {
            skillId,
            name: skillId,
            version: version || '1.0.0',
            categories: categories || (safeCat ? [safeCat] : []),
            source: 'workbuddy-store',
            categoryDir: safeCat || null,
            pkgHash,
            downloadedAt: Date.now(),
          },
          null,
          2
        ),
        'utf8'
      );
    } catch {
      /* _meta 写失败不影响技能可用 */
    }
    return { dir: targetDir, files, resumedFrom: dl.resumedFrom, bytes: dl.bytes, pkgHash };
  };

  try {
    const res = await attempt();
    await fsp.rm(partFile, { force: true });
    return res;
  } catch (e) {
    // 续传分片可能已损坏：丢弃后重下一次
    await fsp.rm(partFile, { force: true }).catch(() => undefined);
    try {
      const res = await attempt();
      await fsp.rm(partFile, { force: true });
      return res;
    } catch {
      throw e;
    }
  }
}

/** 默认技能安装根目录（统一根 userData/skills 下的 workbuddy 子目录） */
function defaultSkillRoot(): string {
  return normalizeRoot();
}

// ─── 全量枚举 + 指纹去重（一键下载整个商店）─────────────────────────────────

/**
 * 分页枚举商城技能（可选按分类）。
 * 单页上限 100，自动翻页直到取满 total 或无增量；用于一键下载前拿到完整清单。
 */
async function enumerateAllSkills(categories?: string[]): Promise<WbSkillItem[]> {
  const size = 100;
  const all: WbSkillItem[] = [];
  const seen = new Set<string>();
  let page = 1;
  let total = Number.POSITIVE_INFINITY;
  while (all.length < total && page <= 1000) {
    const r = await listSkills(page, size, categories);
    total = r.total;
    let added = 0;
    for (const s of r.skills) {
      if (seen.has(s.skill_id)) continue;
      seen.add(s.skill_id);
      all.push(s);
      added++;
    }
    if (added === 0) break; // 无增量，防死循环
    page++;
  }
  return all;
}

/** 指纹键：skillId 归一化小写 */
function fpKey(skillId: string): string {
  return String(skillId || '').trim().toLowerCase();
}

/** 一个候选根目录下，某分类（或未分类）的技能 ID -> version 映射 */
async function scanRootFingerprints(
  root: string,
  index: Map<string, { version: string; pkgHash: string; dir: string }>
): Promise<void> {
  if (!(await pathExists(root))) return;
  // 复用本地库索引：它兼容 {root}/{分类}/{技能}、平铺、以及额外嵌套层级
  // （旧实现只看 root 的一层子目录，分类目录下没有 _meta.json，导致已下载技能全都识别不到，
  //  「一键下载」会重复下载整库）。
  let entries = await buildLocalIndex(root);
  if (entries.length === 0) {
    const wbRoot = path.join(root, 'workbuddy');
    if (await pathExists(wbRoot)) entries = await buildLocalIndex(wbRoot);
  }
  for (const entry of entries) {
    const id = txt(entry.skillId);
    if (!id) continue;
    const key = fpKey(id);
    if (index.has(key)) continue; // 保留首个命中
    index.set(key, {
      version: entry.version || '1.0.0',
      pkgHash: entry.pkgHash,
      dir: entry.dir,
    });
  }
}

/**
 * 构建跨目录指纹索引：扫描一组候选根目录（每个根含分类子目录 + 未分类平铺），
 * 返回 skillId -> { version, pkgHash, dir }。下载前据此判断「已下载即跳过」。
 */
async function buildFingerprintIndex(roots: string[]): Promise<
  Map<string, { version: string; pkgHash: string; dir: string }>
> {
  const index = new Map<string, { version: string; pkgHash: string; dir: string }>();
  for (const root of roots) {
    if (!root) continue;
    await scanRootFingerprints(root, index);
  }
  return index;
}

/**
 * 一键下载：枚举商城（全部分类或指定分类）全部技能，按官方分类落盘到 rootDir，
 * 下载前用指纹索引跳过已下载（同 skillId 且同 version / 同 pkgHash）。
 * 进度通过 workbuddy:batchProgress 推送，completed 含 skipped。
 */
async function installAllSkills(
  e: Electron.IpcMainInvokeEvent,
  opts: { rootDir: string; category?: string; concurrency?: number }
): Promise<{
  total: number;
  ok: number;
  skipped: number;
  failed: Array<{ skillId: string; error: string }>;
  done: Array<{ skillId: string; dir: string; files: number }>;
}> {
  const root = opts.rootDir;
  const category = (opts.category || '').trim();
  const concurrency = Math.max(1, Math.min(Number(opts.concurrency) || 2, 4));

  // 1) 枚举清单
  const skills = await enumerateAllSkills(category ? [category] : undefined);
  if (skills.length === 0) {
    return { total: 0, ok: 0, skipped: 0, failed: [], done: [] };
  }

  // 2) 指纹索引：覆盖下载根目录 + 本地库根（跨目录去重）
  const localRoot = normalizeRoot();
  const index = await buildFingerprintIndex([root, localRoot]);

  const done: Array<{ skillId: string; dir: string; files: number }> = [];
  const failed: Array<{ skillId: string; error: string }> = [];
  let skipped = 0;
  let cursor = 0;

  const report = (skillId: string, status: 'ok' | 'skip' | 'fail', error?: string) => {
    if (e.sender.isDestroyed()) return;
    e.sender.send('workbuddy:batchProgress', {
      completed: done.length + skipped + failed.length,
      total: skills.length,
      skillId,
      ok: status !== 'fail',
      error,
      skipped: status === 'skip',
    });
  };

  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= skills.length) return;
      const s = skills[i];
      const id = s.skill_id;
      // 分类目录：优先 item.category，缺失回退到传入的 category
      const cat = (s.category || category || '').trim();
      try {
        const key = fpKey(id);
        const hit = index.get(key);
        if (hit && (hit.pkgHash || hit.version === (s.version || '1.0.0'))) {
          skipped++;
          report(id, 'skip');
          continue;
        }
        const r = await downloadSkill(id, root, cat, s.version, s.categories);
        done.push({ skillId: id, dir: r.dir, files: r.files.length });
        index.set(key, { version: s.version || '1.0.0', pkgHash: r.pkgHash, dir: r.dir });
        report(id, 'ok');
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        failed.push({ skillId: id, error });
        report(id, 'fail', error);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, skills.length) }, worker));
  return { total: skills.length, ok: done.length, skipped, failed, done };
}

// ─── 本地已下载技能库（索引式对接，不复制文件）────────────────────────────────

interface LocalSkillIndexEntry {
  /** 技能安装目录（绝对路径） */
  dir: string;
  /** 技能相对 root 的目录名 */
  folder: string;
  /** 一级分类目录名（如 business-operations） */
  categoryDir: string;
  skillId: string;
  name: string;
  version: string;
  categories: string[];
  author: string;
  description: string;
  tags: string[];
  displayNameEn: string;
  pluginName: string;
  license: string;
  homepage: string;
  pkgHash: string;
  downloadedAt: number;
  hasSkillMd: boolean;
  mtimeMs: number;
}

/** 索引缓存：进程内复用，避免重复扫描 4 万目录 */
let localIndexCache: {
  root: string;
  builtAt: number;
  entries: LocalSkillIndexEntry[];
} | null = null;

/**
 * 盘符自愈：配置里的盘符被改名/卸载时（例如 H: 改成 Z:），
 * 在其它盘符下寻找同名相对路径。仅当原路径不存在时才探测，开销可忽略。
 */
export function healDrivePath(input: string): string {
  if (!input) return input;
  try {
    if (fs.existsSync(input)) return input;
  } catch {
    return input;
  }
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(input);
  if (!m) return input;
  const rest = m[2];
  const origin = m[1].toUpperCase();
  // 从 C: 开始：A:/B: 是软驱盘符，探测可能卡顿
  for (let i = 67; i <= 90; i += 1) {
    const letter = String.fromCharCode(i);
    if (letter === origin) continue;
    const candidate = `${letter}:\\${rest}`;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 该盘符不可访问，继续 */
    }
  }
  return input;
}

/** 统一根目录（未拼接 workbuddy 子目录），已做盘符自愈 */
function resolveUnifiedRoot(raw?: string): string {
  const configured = raw && raw.trim() ? raw.trim() : path.join(app.getPath('userData'), 'skills');
  return healDrivePath(configured);
}

function normalizeRoot(raw?: string): string {
  // raw = 统一根目录（所有 Agent 共用）；WorkBuddy 技能放在其下的 workbuddy 子目录。
  // 默认落在应用数据目录（相对路径，不写死盘符）。
  const unified = resolveUnifiedRoot(raw);
  const wbRoot = path.join(unified, 'workbuddy');
  try {
    if (fs.existsSync(wbRoot)) return wbRoot;
    // 用户可能直接把「workbuddy 目录」本身填了进来：此时直接扫描该目录，
    // 由 buildLocalIndex 的多层遍历兼容 {root}/skill/{分类}/{技能} 结构。
    if (path.basename(unified).toLowerCase() === 'workbuddy' && fs.existsSync(unified)) {
      return unified;
    }
  } catch {
    /* 忽略，按下行返回 */
  }
  return healDrivePath(wbRoot);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 单个技能目录解析（并发单元） */
async function readSkillEntry(
  dir: string,
  folder: string,
  cat: string
): Promise<LocalSkillIndexEntry | null> {
  try {
    const meta = await readJsonFile<{
      skillId?: unknown;
      name?: unknown;
      version?: unknown;
      categories?: unknown;
      source?: unknown;
      downloadedAt?: unknown;
      pkgHash?: unknown;
    }>(path.join(dir, '_meta.json'));

    const plugin = await readJsonFile<{
      name?: unknown;
      display_name?: unknown;
      display_name_en?: unknown;
      description?: unknown;
      description_zh?: unknown;
      author?: unknown;
      license?: unknown;
      homepage?: unknown;
      version?: unknown;
      tags?: unknown;
    }>(path.join(dir, '.codebuddy-plugin', 'plugin.json'));

    if (!meta && !plugin) return null;

    const hasSkillMd = await pathExists(path.join(dir, 'SKILL.md'));

    return {
      dir,
      folder,
      categoryDir: cat,
      skillId: txt(meta?.skillId),
      name: txt(plugin?.display_name) || txt(meta?.name) || folder,
      version: txt(meta?.version) || txt(plugin?.version) || '1.0.0',
      categories: strList(meta?.categories, cat ? [cat] : []),
      author: txt(plugin?.author),
      description: txt(plugin?.description_zh) || txt(plugin?.description),
      tags: strList(plugin?.tags, []),
      displayNameEn: txt(plugin?.display_name_en),
      pluginName: txt(plugin?.name),
      license: txt(plugin?.license),
      homepage: txt(plugin?.homepage),
      pkgHash: txt(meta?.pkgHash),
      downloadedAt: typeof meta?.downloadedAt === 'number' ? meta.downloadedAt : 0,
      hasSkillMd,
      mtimeMs: 0,
    };
  } catch {
    return null;
  }
}

/** 安全转字符串：插件元数据里存在非字符串值（数字/对象/数组） */
function txt(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/** 安全字符串数组：过滤非字符串项，元素为单值时收成数组 */
function strList(v: unknown, fallback: string[]): string[] {
  if (Array.isArray(v)) {
    const list = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    return list.length ? list : fallback;
  }
  if (typeof v === 'string' && v.trim()) return [v];
  return fallback;
}

/** 并发池：4 万目录串行太慢，用固定并发数摊平 IO 等待 */
async function runPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: size }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Everything(es.exe) 快速枚举本地技能目录（含 _meta.json 的目录）。
 *
 * 技能库可能含数万目录，fsp.readdir 两层遍历需 20-40s；Everything 基于 NTFS 索引秒级返回。
 * 返回候选技能目录绝对路径数组；Everything 不可用（未装/未运行/查询失败）返回 null，上层回退 readdir。
 */
async function enumerateSkillDirsViaEverything(root: string): Promise<string[] | null> {
  // es.exe 路径与 skill-store-ipc.ts 一致：打包后 resources/agent-scanner/bin/es.exe
  const esExe = process.env.AGENT_SCANNER_ES
    || path.join(process.resourcesPath ?? '', 'agent-scanner', 'bin', 'es.exe');
  if (!fs.existsSync(esExe)) return null;
  try {
    // -n 0 不限数量；-p 按路径前缀过滤到 root；查询 root 下所有 _meta.json
    const { stdout } = await execFileAsync(
      esExe,
      ['-n', '0', '-p', root, '_meta.json'],
      { timeout: 15_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }
    );
    const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const dirs = new Set<string>();
    const rootLow = root.toLowerCase();
    for (const line of lines) {
      const dir = path.dirname(line);
      if (dir.toLowerCase().startsWith(rootLow)) dirs.add(dir);
    }
    return Array.from(dirs);
  } catch {
    return null; // Everything 未运行 / 超时 / 索引不可用 → 回退 readdir
  }
}

/** 扫描本地技能库根目录，构建索引（并发） */
async function buildLocalIndex(root: string): Promise<LocalSkillIndexEntry[]> {
  const entries: LocalSkillIndexEntry[] = [];
  const seenDir = new Set<string>();
  const push = (e: LocalSkillIndexEntry | null) => {
    if (!e) return;
    const key = e.dir.toLowerCase();
    if (seenDir.has(key)) return;
    seenDir.add(key);
    entries.push(e);
  };
  if (!(await pathExists(root))) return entries;

  const rootLow = root.toLowerCase();
  /** 由技能目录路径推断分类：取父目录名；父目录就是 root 则为空（平铺技能） */
  const catOf = (dir: string): string => {
    const parent = path.dirname(dir);
    if (parent.toLowerCase() === rootLow) return '';
    const name = path.basename(parent);
    return name.toLowerCase() === rootLow ? '' : name;
  };

  // 优先走 Everything(es.exe)：秒级枚举所有含 _meta.json 的技能目录，跳过全盘 readdir。
  // Everything 不可用（未装/未运行/查询失败）时回退下面的目录遍历。
  const esDirs = await enumerateSkillDirsViaEverything(root);
  // 只有 Everything 真的返回了候选目录(length>0)才走快路径；
  // 返回 null(不可用) 或空数组(服务没运行/索引空) 都必须回退，否则扫不到任何技能。
  if (esDirs && esDirs.length > 0) {
    const dirs = esDirs.map((dir) => ({
      folder: path.basename(dir),
      dir,
      cat: catOf(dir),
    }));
    const part = await runPool(dirs, 48, (d) => readSkillEntry(d.dir, d.folder, d.cat));
    for (const p of part) push(p);
    return entries;
  }

  let categoryDirs: string[] = [];
  try {
    categoryDirs = await fsp
      .readdir(root, { withFileTypes: true })
      .then((list) => list.filter((d) => d.isDirectory()).map((d) => d.name));
  } catch {
    return entries;
  }

  // 标准两层结构：{root}/{分类}/{技能}
  for (const cat of categoryDirs) {
    const catPath = path.join(root, cat);
    let skillDirs: string[] = [];
    try {
      skillDirs = await fsp
        .readdir(catPath, { withFileTypes: true })
        .then((list) => list.filter((d) => d.isDirectory()).map((d) => d.name));
    } catch {
      continue;
    }
    if (skillDirs.length === 0) continue;

    const dirs = skillDirs.map((folder) => ({ folder, dir: path.join(catPath, folder) }));
    const part = await runPool(dirs, 48, (d) => readSkillEntry(d.dir, d.folder, cat));
    for (const p of part) push(p);
  }

  // 平铺技能：{root}/{技能}（单技能安装无分类）
  const flatDirs = categoryDirs
    .filter((name) => name !== '.downloads')
    .map((folder) => ({ folder, dir: path.join(root, folder) }));
  const flatPart = await runPool(flatDirs, 48, (d) => readSkillEntry(d.dir, d.folder, ''));
  for (const p of flatPart) push(p);

  // 兜底：上面固定层级全部落空时，可能存在额外嵌套（如 {root}/skill/{分类}/{技能}，
  // 或用户手工整理过的目录）。此时按层遍历（限深 5 层）定位真正的技能目录。
  if (entries.length > 0) return entries;

  const SKIP_DIRS = new Set([
    'node_modules',
    '.git',
    '.downloads',
    '.codebuddy-plugin',
    'assets',
    'references',
    'scripts',
    'examples',
    'templates',
    'licenses',
    'bin',
    'dist',
    'build',
  ]);

  let frontier: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const visited = new Set<string>([rootLow]);
  const candidates: Array<{ dir: string; cat: string }> = [];

  type Scanned = {
    node: { dir: string; depth: number };
    dirs: string[];
    isSkill: boolean;
  };

  // 网络盘 / 共享盘上 readdir 单目录开销很大（几万次会跑几分钟），
  // 因此只在浅层做 readdir 定位「分类目录」，分类层以下的子目录直接作为技能候选，
  // 由 readSkillEntry 读取 _meta.json / plugin.json 判定，避免逐目录枚举。
  while (frontier.length > 0) {
    const level = frontier;
    frontier = [];
    const scanned = await runPool<{ dir: string; depth: number }, Scanned>(level, 24, async (node) => {
      let list: import('node:fs').Dirent[] = [];
      try {
        list = await fsp.readdir(node.dir, { withFileTypes: true });
      } catch {
        return { node, dirs: [], isSkill: false };
      }
      const isSkill = list.some(
        (d) =>
          !d.isDirectory() &&
          (d.name === '_meta.json' || d.name === 'SKILL.md' || d.name === 'skill.md')
      );
      const dirs = list
        .filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name.toLowerCase()))
        .map((d) => path.join(node.dir, d.name));
      return { node, dirs, isSkill };
    });

    for (const r of scanned) {
      if (r.isSkill) {
        candidates.push({ dir: r.node.dir, cat: catOf(r.node.dir) });
        continue;
      }
      if (r.node.depth >= 2) {
        // 已到分类层：子目录视为技能候选（不再往下 readdir）
        for (const d of r.dirs) {
          const key = d.toLowerCase();
          if (visited.has(key)) continue;
          visited.add(key);
          candidates.push({ dir: d, cat: catOf(d) });
        }
        continue;
      }
      for (const d of r.dirs) {
        const key = d.toLowerCase();
        if (visited.has(key)) continue;
        visited.add(key);
        frontier.push({ dir: d, depth: r.node.depth + 1 });
      }
    }
  }

  // 统一并发读取候选（几万个目录时串行 await 会直接卡死）
  // 网络盘单文件读延迟约 150-200ms，串行/低并发会让 4 万目录扫上十几分钟，
  // 这里用较高并发摊平延迟（首轮完成后会落盘缓存，后续秒开）。
  const firstPass = await runPool(candidates, 96, (c) =>
    readSkillEntry(c.dir, path.basename(c.dir), c.cat)
  );
  const misses: Array<{ dir: string; cat: string; depth: number }> = [];
  firstPass.forEach((entry, i) => {
    if (entry) {
      push(entry);
      return;
    }
    misses.push({ ...candidates[i], depth: 3 });
  });

  // 少量「候选但不是技能」的目录可能是更深一层的容器（如 分类/子分类/技能）：
  // 仅对这些失败项再下探一层，数量通常很少，不会拖慢整体扫描。
  if (misses.length > 0 && misses.length <= 3000) {
    const deeper = await runPool(misses, 24, async (m) => {
      let list: import('node:fs').Dirent[] = [];
      try {
        list = await fsp.readdir(m.dir, { withFileTypes: true });
      } catch {
        return [] as Array<{ dir: string; cat: string }>;
      }
      return list
        .filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name.toLowerCase()))
        .map((d) => ({ dir: path.join(m.dir, d.name), cat: path.basename(m.dir) }));
    });
    const flat = deeper.flat();
    const secondPass = await runPool(flat, 48, (c) =>
      readSkillEntry(c.dir, path.basename(c.dir), c.cat)
    );
    for (const p3 of secondPass) push(p3);
  }

  return entries;
}

/** 索引缓存文件（落盘，避免每次启动重扫 4 万目录）
 *  v3：buildLocalIndex 新增平铺技能(root/{skillId})扫描，旧 v2 缓存缺平铺项，需失效重建。 */
const INDEX_CACHE_VERSION = 3;

function indexCacheFile(): string {
  try {
    return path.join(app.getPath('userData'), 'workbuddy-local-index.json');
  } catch {
    return path.join(os.tmpdir(), 'workbuddy-local-index.json');
  }
}

async function readDiskIndex(root: string): Promise<typeof localIndexCache> {
  const data = await readJsonFile<{
    version?: number;
    root?: string;
    builtAt?: number;
    entries?: LocalSkillIndexEntry[];
  }>(indexCacheFile());
  if (!data || data.version !== INDEX_CACHE_VERSION) return null;
  if (data.root !== root) return null;
  if (!Array.isArray(data.entries) || data.entries.length === 0) return null;
  return { root, builtAt: data.builtAt ?? 0, entries: data.entries };
}

async function writeDiskIndex(cache: NonNullable<typeof localIndexCache>): Promise<void> {
  try {
    await fsp.mkdir(path.dirname(indexCacheFile()), { recursive: true });
    await fsp.writeFile(
      indexCacheFile(),
      JSON.stringify({
        version: INDEX_CACHE_VERSION,
        root: cache.root,
        builtAt: cache.builtAt,
        entries: cache.entries,
      }),
      'utf8'
    );
  } catch {
    /* 缓存写入失败不影响主流程 */
  }
}

async function getLocalIndex(root: string, force = false): Promise<LocalSkillIndexEntry[]> {
  // force=true 必须绕过内存缓存，否则「重新扫描/同步更新」拿不到磁盘最新状态
  if (!force && localIndexCache && localIndexCache.root === root) return localIndexCache.entries;

  if (!force) {
    const disk = await readDiskIndex(root);
    if (disk) {
      localIndexCache = disk;
      return disk.entries;
    }
  }

  const entries = await buildLocalIndex(root);
  localIndexCache = { root, builtAt: Date.now(), entries };
  await writeDiskIndex(localIndexCache);
  return entries;
}

/** 只读已就绪的索引（内存 → 磁盘），不触发全量扫描 */
async function peekLocalIndex(root: string): Promise<LocalSkillIndexEntry[] | null> {
  if (localIndexCache && localIndexCache.root === root) return localIndexCache.entries;
  const disk = await readDiskIndex(root);
  if (disk) {
    localIndexCache = disk;
    return disk.entries;
  }
  return null;
}

/** 在主进程里对索引做搜索 + 分页（数据量 4 万级，进程内过滤足够快） */
function filterAndPage(
  entries: LocalSkillIndexEntry[],
  opts: { query?: string; category?: string; page?: number; pageSize?: number }
): { total: number; skills: LocalSkillIndexEntry[] } {
  const q = (opts.query || '').trim().toLowerCase();
  const cat = (opts.category || '').trim().toLowerCase();
  let filtered = entries;
  if (q) {
    filtered = filtered.filter((s) => {
      const tags = Array.isArray(s.tags) ? s.tags : [];
      return (
        txt(s.name).toLowerCase().includes(q) ||
        txt(s.displayNameEn).toLowerCase().includes(q) ||
        txt(s.pluginName).toLowerCase().includes(q) ||
        txt(s.description).toLowerCase().includes(q) ||
        txt(s.skillId).toLowerCase().includes(q) ||
        tags.some((t) => txt(t).toLowerCase().includes(q))
      );
    });
  }
  if (cat) {
    filtered = filtered.filter(
      (s) =>
        txt(s.categoryDir).toLowerCase() === cat ||
        (Array.isArray(s.categories) ? s.categories : []).some((c) => txt(c).toLowerCase() === cat)
    );
  }
  const total = filtered.length;
  const pageSize = Math.max(1, Math.min(Math.trunc(opts.pageSize ?? 0) || 60, 500));
  const page = Math.max(1, Math.trunc(opts.page ?? 0) || 1);
  const start = (page - 1) * pageSize;
  const skills = filtered.slice(start, start + pageSize);
  return { total, skills };
}

/** 本地库分类聚合 */
function aggregateCategories(entries: LocalSkillIndexEntry[]): Array<{
  category: string;
  count: number;
}> {
  const map = new Map<string, number>();
  for (const e of entries) {
    map.set(e.categoryDir, (map.get(e.categoryDir) || 0) + 1);
  }
  return Array.from(map.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);
}

/** AI 适配用的最小配置 */
interface AdaptAIConfig {
  apiUrl?: string;
  apiKey?: string;
  model?: string;
}

/**
 * 调 OpenAI 兼容接口，把 WorkBuddy 技能正文（SKILL.md）按目标 Agent 规范改写。
 * 返回改写后的 Markdown；失败抛错由调用方决定是否回退原文。
 */
async function adaptSkillContent(
  original: string,
  skillName: string,
  target: AgentTargetDef,
  ai: AdaptAIConfig
): Promise<string> {
  const apiKey = (ai.apiKey || '').trim();
  const base = (ai.apiUrl || '').trim().replace(/\/+$/, '');
  const model = (ai.model || '').trim();
  if (!base || !apiKey || !model) throw new Error('未配置 AI 模型，无法适配');

  const endpoint = base.endsWith('/chat/completions') ? base : `${base}/v1/chat/completions`;
  const system =
    '你是技能格式适配器。把给定的技能正文改写成目标 Agent 平台要求的格式，' +
    '严格保持技能的原意、能力与步骤不变，只调整结构、字段与措辞。只输出改写后的完整 Markdown，不要任何解释。';
  const user =
    `目标平台：${target.label}\n格式要求：${target.adaptHint}\n\n` +
    `技能名：${skillName}\n\n原始技能正文：\n\n${original}`;

  const body = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: 0.2,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120_000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`AI 接口返回 ${resp.status}`);
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = json.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('AI 未返回内容');
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 把已下载的 WorkBuddy 技能目录复制到目标 Agent 子目录，并（按需）用 AI 改写入口文件。
 * 返回目标目录、是否做了 AI 适配、入口文件名。
 */
async function installToAgent(
  sourceDir: string,
  unifiedRoot: string,
  categoryDir: string,
  skillId: string,
  target: AgentTargetDef,
  ai: AdaptAIConfig
): Promise<{ dir: string; adapted: boolean; entryFile: string; warning?: string }> {
  const safeId = skillId.replace(/[^\w.-]/g, '_');
  const safeCat = (categoryDir || '').replace(/[^\w.-]/g, '_');
  const agentRoot = path.join(unifiedRoot, target.dir);
  const targetDir = safeCat ? path.join(agentRoot, safeCat, safeId) : path.join(agentRoot, safeId);

  // 复制全部文件（跳过 _meta.json 与分片缓存）
  await fsp.mkdir(targetDir, { recursive: true });
  const entries = await fsp.readdir(sourceDir, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === '_meta.json' || e.name === '.downloads') continue;
    const src = path.join(sourceDir, e.name);
    const dst = path.join(targetDir, e.name);
    if (e.isDirectory()) await fsp.cp(src, dst, { recursive: true });
    else await fsp.copyFile(src, dst);
  }

  let adapted = false;
  let warning: string | undefined;
  const entryFile = target.entryFile;
  // WorkBuddy 原生格式：入口就是 SKILL.md，已随复制到位，无需改写
  if (!target.needsAdapt) {
    return { dir: targetDir, adapted: false, entryFile: 'SKILL.md' };
  }

  // 读源 SKILL.md，AI 改写后写成目标入口文件
  const sourceEntry = path.join(sourceDir, 'SKILL.md');
  const original = (await pathExists(sourceEntry))
    ? await fsp.readFile(sourceEntry, 'utf8')
    : '';
  if (!original.trim()) {
    warning = '源技能缺少 SKILL.md，已原样复制未做适配';
    return { dir: targetDir, adapted: false, entryFile, warning };
  }
  try {
    const adaptedMd = await adaptSkillContent(original, skillId, target, ai);
    await fsp.writeFile(path.join(targetDir, entryFile), adaptedMd, 'utf8');
    adapted = true;
    // 若目标入口名与 SKILL.md 不同（如 Codex 的 AGENTS.md），移除复制来的 SKILL.md 避免混淆
    if (entryFile !== 'SKILL.md') {
      await fsp.rm(path.join(targetDir, 'SKILL.md'), { force: true });
    }
  } catch (e) {
    warning = e instanceof Error ? e.message : 'AI 适配失败，已原样复制';
  }
  return { dir: targetDir, adapted, entryFile, warning };
}

export function registerWorkbuddyStoreIpcHandlers(): void {
  ipcMain.handle(
    'workbuddy:listSkills',
    async (_e, payload?: { pageNum?: number; pageSize?: number; categories?: string[] }) => {
      const cats = Array.isArray(payload?.categories) ? payload!.categories! : undefined;
      return listSkills(payload?.pageNum ?? 1, payload?.pageSize ?? 50, cats);
    }
  );

  /**
   * 商城分类数量统计（当日缓存）。
   * payload.keys 为官方分类 key 数组；当日已缓存则零请求直接返回。
   */
  ipcMain.handle(
    'workbuddy:categoryCounts',
    async (_e, payload?: { keys?: unknown }) => {
      const keys = Array.isArray(payload?.keys)
        ? (payload!.keys as unknown[])
            .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
            .slice(0, 100)
        : [];
      return getCategoryCounts(keys.map((key) => ({ key })));
    }
  );

  ipcMain.handle('workbuddy:downloadUrl', async (_e, skillId: string) => {
    if (typeof skillId !== 'string') throw new Error('缺少技能 ID');
    return getDownloadUrl(skillId);
  });

  ipcMain.handle(
    'workbuddy:install',
    async (_e, payload?: { skillId?: string; rootDir?: string; categoryDir?: string; version?: string; categories?: string[] }) => {
      if (!payload?.skillId) throw new Error('缺少技能 ID');
      const root = normalizeRoot(payload.rootDir);
      return downloadSkill(payload.skillId, root, payload.categoryDir, payload.version, payload.categories);
    }
  );

  /**
   * 适配安装：把技能下载后，按目标 Agent 的规范用 AI 改写正文，落到 {统一根}/{agentDir}/ 下。
   * 目标为 WorkBuddy 时等价于普通安装（不 AI 改写）。AI 失败时回退为原样复制，并在返回里带 warning。
   */
  ipcMain.handle(
    'workbuddy:adaptInstall',
    async (
      _e,
      payload?: {
        skillId?: string;
        rootDir?: string;
        categoryDir?: string;
        version?: string;
        categories?: string[];
        agentId?: string;
        ai?: AdaptAIConfig;
      }
    ) => {
      if (!payload?.skillId) throw new Error('缺少技能 ID');
      const target = getAgentTarget(payload.agentId);
      const unifiedRoot = payload.rootDir && payload.rootDir.trim()
        ? payload.rootDir.trim()
        : path.join(app.getPath('userData'), 'skills');
      const categoryDir = payload.categoryDir || payload.categories?.[0] || '';
      // 目标为 WorkBuddy 原生格式：直接按普通安装落盘到 workbuddy 子目录
      if (!target.needsAdapt) {
        const root = normalizeRoot(payload.rootDir);
        const dl = await downloadSkill(payload.skillId, root, payload.categoryDir, payload.version, payload.categories);
        return { dir: dl.dir, adapted: false, entryFile: 'SKILL.md', warning: undefined as string | undefined };
      }
      // 其它 Agent：先下载到 workbuddy 子目录作源，再复制 + AI 改写到目标 Agent 子目录
      const wbRoot = normalizeRoot(payload.rootDir);
      const source = await downloadSkill(payload.skillId, wbRoot, payload.categoryDir, payload.version, payload.categories);
      const res = await installToAgent(source.dir, unifiedRoot, categoryDir, payload.skillId, target, payload.ai || {});
      return res;
    }
  );

  /** 枚举商城技能全量清单（可选按分类），供一键下载前展示数量/确认 */
  ipcMain.handle(
    'workbuddy:enumerateAll',
    async (_e, payload?: { categories?: string[] }) => {
      const cats = Array.isArray(payload?.categories)
        ? (payload!.categories as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        : undefined;
      const skills = await enumerateAllSkills(cats);
      return { total: skills.length, skills };
    }
  );

  /** 构建指纹索引（调试/前端展示已下载数量用） */
  ipcMain.handle(
    'workbuddy:fingerprintIndex',
    async (_e, payload?: { roots?: string[] }) => {
      const roots = Array.isArray(payload?.roots) && payload!.roots!.length
        ? (payload!.roots as string[])
        : [normalizeRoot()];
      const index = await buildFingerprintIndex(roots);
      return { count: index.size };
    }
  );

  /**
   * 一键下载整个商店（或指定分类）到自定义目录。
   * 必须显式传 rootDir（设置页配置），按官方分类分目录落盘，指纹去重跨目录跳过已下载。
   */
  ipcMain.handle(
    'workbuddy:installAll',
    async (e, payload?: { rootDir?: string; category?: string; concurrency?: number }) => {
      const unified = payload?.rootDir;
      if (!unified || !unified.trim()) throw new Error('请先在设置中配置技能根目录');
      return installAllSkills(e, {
        rootDir: normalizeRoot(unified),
        category: payload?.category,
        concurrency: payload?.concurrency,
      });
    }
  );

  /** 批量下载（顺序 + 并发 2，逐条返回结果，支持断点续传） */
  ipcMain.handle(
    'workbuddy:batchInstall',
    async (
      e,
      payload?: { skillIds?: unknown; rootDir?: string; concurrency?: number }
    ) => {
      const ids = Array.isArray(payload?.skillIds)
        ? (payload!.skillIds as unknown[])
            .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
            .slice(0, 500)
        : [];
      if (ids.length === 0) throw new Error('请至少选择一个技能');
      const root = normalizeRoot(payload?.rootDir);
      const concurrency = Math.max(1, Math.min(Number(payload?.concurrency) || 2, 4));

      // 指纹去重：批量前建索引，同 skillId 同版本/同 pkgHash 跳过
      const index = await buildFingerprintIndex([root, normalizeRoot()]);

      const done: Array<{ skillId: string; dir: string; files: number; resumedFrom: number }> = [];
      const failed: Array<{ skillId: string; error: string }> = [];
      const skipped: string[] = [];
      let cursor = 0;

      /** 每条结束都推一次，前端据此画真实进度条（并发下计数仍按完成条数走） */
      const report = (skillId: string, ok: boolean, error?: string) => {
        if (e.sender.isDestroyed()) return;
        e.sender.send('workbuddy:batchProgress', {
          completed: done.length + failed.length,
          total: ids.length,
          skillId,
          ok,
          error,
        });
      };

      const worker = async () => {
        while (true) {
          const i = cursor++;
          if (i >= ids.length) return;
          const id = ids[i];
          try {
            const hit = index.get(fpKey(id));
            if (hit && hit.pkgHash) {
              skipped.push(id);
              report(id, true);
              continue;
            }
            const r = await downloadSkill(id, root);
            index.set(fpKey(id), { version: '', pkgHash: r.pkgHash, dir: r.dir });
            done.push({ skillId: id, dir: r.dir, files: r.files.length, resumedFrom: r.resumedFrom });
            report(id, true);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            failed.push({ skillId: id, error });
            report(id, false, error);
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
      return { total: ids.length, ok: done.length, skipped: skipped.length, failed, done };
    }
  );

  /** 清理未完成的分片缓存 */
  ipcMain.handle('workbuddy:clearPartials', async (_e, payload?: { rootDir?: string }) => {
    const root = payload?.rootDir || defaultSkillRoot();
    const dir = path.join(root, '.downloads');
    let removed = 0;
    try {
      const files = await fsp.readdir(dir);
      for (const f of files) {
        if (f.endsWith('.part')) {
          await fsp.rm(path.join(dir, f), { force: true });
          removed++;
        }
      }
    } catch {
      /* 目录不存在即无残留 */
    }
    return { removed };
  });

  ipcMain.handle('workbuddy:authStatus', async () => {
    try {
      const account = readActiveAccount();
      const expired = Boolean(account.expiresAt && account.expiresAt <= Date.now());
      return {
        ok: !expired,
        email: account.email ?? '',
        nickname: account.nickname ?? '',
        domain: account.domain ?? '',
        expiresAt: account.expiresAt ?? null,
      };
    } catch (e) {
      return {
        ok: false,
        email: '',
        nickname: '',
        domain: '',
        expiresAt: null,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  });

  ipcMain.handle('workbuddy:defaultRoot', async () => defaultSkillRoot());

  // ── 本地已下载技能库（索引式）────────────────────────────────────────────
  ipcMain.handle(
    'workbuddy:localScan',
    async (_e, payload?: { root?: string; force?: boolean }) => {
      const configured = payload?.root?.trim() || '';
      const root = normalizeRoot(payload?.root);
      const force = payload?.force === true;
      const t0 = Date.now();
      const entries = await getLocalIndex(root, force);
      return {
        root,
        unifiedRoot: resolveUnifiedRoot(payload?.root),
        configuredRoot: configured,
        rootExists: await pathExists(root),
        total: entries.length,
        builtAt: localIndexCache?.builtAt ?? Date.now(),
        elapsedMs: Date.now() - t0,
      };
    }
  );

  ipcMain.handle(
    'workbuddy:localList',
    async (
      _e,
      payload?: {
        root?: string;
        query?: string;
        category?: string;
        page?: number;
        pageSize?: number;
      }
    ) => {
      const root = normalizeRoot(payload?.root);
      const entries = await peekLocalIndex(root);
      if (!entries) {
        return { root, initialized: false, total: 0, page: 1, skills: [] };
      }
      const { total, skills } = filterAndPage(entries, {
        query: payload?.query,
        category: payload?.category,
        page: payload?.page,
        pageSize: payload?.pageSize,
      });
      return {
        root,
        initialized: true,
        total,
        page: Math.max(1, Math.trunc(payload?.page ?? 0) || 1),
        skills,
      };
    }
  );

  /** 索引状态：是否存在可用的落盘索引（不触发扫描） */
  ipcMain.handle('workbuddy:localStatus', async (_e, payload?: { root?: string }) => {
    const configured = payload?.root?.trim() || '';
    const root = normalizeRoot(payload?.root);
    const exists = await pathExists(root);
    const entries = await peekLocalIndex(root);
    return {
      root,
      unifiedRoot: resolveUnifiedRoot(payload?.root),
      configuredRoot: configured,
      rootExists: exists,
      initialized: Boolean(entries),
      total: entries?.length ?? 0,
      builtAt: localIndexCache?.builtAt ?? 0,
    };
  });

  ipcMain.handle('workbuddy:localCategories', async (_e, payload?: { root?: string }) => {
    const root = normalizeRoot(payload?.root);
    const entries = await peekLocalIndex(root);
    if (!entries) return { root, initialized: false, categories: [] };
    return { root, initialized: true, categories: aggregateCategories(entries) };
  });

  ipcMain.handle('workbuddy:localDetail', async (_e, dir: string) => {
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('缺少技能目录');
    const skillMdPath = path.join(dir, 'SKILL.md');
    let content = '';
    if (await pathExists(skillMdPath)) {
      content = await fsp.readFile(skillMdPath, 'utf8');
    }
    const meta = await readJsonFile<Record<string, unknown>>(path.join(dir, '_meta.json'));
    const plugin = await readJsonFile<Record<string, unknown>>(
      path.join(dir, '.codebuddy-plugin', 'plugin.json')
    );
    let files: string[] = [];
    try {
      files = await fsp.readdir(dir);
    } catch {
      /* ignore */
    }
    return { dir, content, meta, plugin, files };
  });
}
