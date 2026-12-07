/**
 * WorkBuddy 官方技能商城 IPC（主进程）
 *
 * 依据源项目 workbuddy-official.ts 移植：
 * - 复用本机配套软件（WorkBuddy Shift / 旧版 wb-switch）登录态的 access_token + domain
 *   新版写 ~/.workbuddy-shift/accounts.json，旧版写 ~/.wb-switch/accounts.json，两处都读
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
import { WB_CATEGORIES, wbCategoryLabel } from '../../shared/wb-categories';
import {
  enumerateBucket,
  WB_ENUMERATE_DEFAULTS,
  type WbBucketResult,
  type WbEnumerateConfig,
  type WbSkillItem,
} from './wb-store-enumerate';
import { appUserAgent } from './app-user-agent';
import { machineId } from './machine-id';
import {
  canReuseEntry,
  isCompleteLocalIndex,
  needsStartupRebuild,
  replaceLocalIndexFile,
} from './local-index-refresh';

/** promisify execFile：Everything es.exe 查询用 */
const execFileAsync = promisify(execFile);

const BASE_URL = 'https://www.workbuddy.cn/v2/operation-platform/market';
const REQUEST_TIMEOUT_MS = 20_000;

interface WbAccount {
  id?: string;
  uid?: string;
  access_token?: string;
  refresh_token?: string;
  domain?: string;
  expiresAt?: number;
  email?: string | null;
  nickname?: string;
  /** 配套软件标记：refresh token 已被服务端吊销，需要重新登录 */
  needs_relogin?: boolean;
  needs_relogin_reason?: string;
  enterpriseName?: string | null;
  refreshedAt?: number;
}

// WbSkillItem 类型已迁移到 ./wb-store-enumerate（顶部 import type），字段保持一致

/** 推给渲染层的账号信息 */
export interface WbAccountInfo {
  id: string;
  uid: string;
  nickname: string;
  email: string;
  domain: string;
  enterpriseName: string;
  expiresAt: number | null;
  expired: boolean;
  /** refresh token 已被吊销，需要重新登录 */
  needsRelogin: boolean;
  reason: string;
  /** 本次运行中被服务端拒过 */
  rejected: boolean;
  /** 现在能不能直接用 */
  healthy: boolean;
  /** 是否为当前使用中的账号 */
  active: boolean;
}

// ─── 请求限流（避免高频触发风控）────────────────────────────────────────────

export type WbRatePreset = 'safe' | 'balanced' | 'fast';

interface PacerConfig {
  /** 同时进行的请求数 */
  concurrency: number;
  /** 相邻两次请求的最小间隔（毫秒）：决定长期速率 */
  minIntervalMs: number;
  /** 任意 60 秒窗口内的请求上限（硬顶） */
  perMinute: number;
}

/**
 * 三档速率：
 * - safe     约 2.5 请求/秒（风控敏感 / 多人共用出口 IP 时用）
 * - balanced 约 5 请求/秒（默认）
 * - fast     约 10 请求/秒（原来没有节流时的水平）
 */
const RATE_PRESETS: Record<WbRatePreset, PacerConfig> = {
  safe: { concurrency: 2, minIntervalMs: 400, perMinute: 140 },
  balanced: { concurrency: 4, minIntervalMs: 200, perMinute: 280 },
  fast: { concurrency: 6, minIntervalMs: 90, perMinute: 520 },
};

/** 不节流：只给自动化测试用，界面不提供这一档 */
const UNLIMITED_RATE: PacerConfig = {
  concurrency: 64,
  minIntervalMs: 0,
  perMinute: Number.MAX_SAFE_INTEGER,
};

function normalizePreset(preset?: string | null): WbRatePreset {
  return preset === 'safe' || preset === 'fast' ? preset : 'balanced';
}

/**
 * 令牌桶 + 滑动窗口限流器。
 * - acquire() 拿到「发一次请求」的许可，用完必须 release()
 * - penalize() 在收到 429/风控时把间隔加倍（上限 5s），并计入累计次数
 * - 成功请求会让惩罚间隔缓慢回落，避免一次抖动永久变慢
 */
class RatePacer {
  private config: PacerConfig;
  private active = 0;
  private lastStart = 0;
  private penaltyMs = 0;
  private window: number[] = [];
  private waiting: (() => void)[] = [];
  private timer: NodeJS.Timeout | null = null;
  /** 累计被限流（429/风控）次数，供界面提示 */
  throttleCount = 0;

  getPenaltyMs(): number {
    return this.penaltyMs;
  }

  constructor(config: PacerConfig) {
    this.config = config;
  }

  setPreset(preset: WbRatePreset): void {
    // 已生效的惩罚保留：刚从 429 里缓过来就切档容易再撞一次
    this.setConfig(RATE_PRESETS[preset]);
  }

  setConfig(config: PacerConfig): void {
    this.config = config;
    this.pump();
  }

  penalize(retryAfterMs?: number): number {
    this.throttleCount += 1;
    const extra = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : 0;
    this.penaltyMs = Math.min(5000, Math.max(this.penaltyMs * 2, 600) + extra);
    return this.penaltyMs;
  }

  /** 每次成功请求轻微减刑，最低回到 0 */
  reward(): void {
    if (this.penaltyMs > 0) this.penaltyMs = Math.max(0, Math.round(this.penaltyMs * 0.85) - 10);
  }

  private pump(): void {
    if (this.timer) return;
    this.timer = null;
    while (this.waiting.length > 0 && this.active < this.config.concurrency) {
      const now = Date.now();
      while (this.window.length > 0 && now - this.window[0] > 60_000) this.window.shift();
      if (this.window.length >= this.config.perMinute) {
        const wait = Math.max(50, 60_000 - (now - this.window[0]) + 20);
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, wait);
        return;
      }
      const gap = this.config.minIntervalMs + this.penaltyMs - (now - this.lastStart);
      if (gap > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, gap);
        return;
      }
      const next = this.waiting.shift();
      if (!next) return;
      this.active += 1;
      this.lastStart = now;
      this.window.push(now);
      next();
    }
  }

  async acquire(): Promise<() => void> {
    await new Promise<void>((resolve) => {
      this.waiting.push(resolve);
      this.pump();
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.pump();
    };
  }
}

/** 商城接口与下载共用同一个限流器：整体出站速率才是风控看的指标 */
const pacer = new RatePacer(RATE_PRESETS.balanced);

/** 切档（installAll / batchInstall 调用前设置；'unlimited' 仅供测试） */
export function applyRatePreset(preset?: string | null): void {
  if (preset === 'unlimited') {
    pacer.setConfig(UNLIMITED_RATE);
    return;
  }
  pacer.setPreset(normalizePreset(preset));
}

/** 拿一次出站请求配额（下载/接口共用；测试用同一入口观察节流效果） */
export function acquireOutboundSlot(): Promise<() => void> {
  return pacer.acquire();
}

/** 记录一次被限流（内部遇 429 时调用；也供诊断/测试用），返回下一次的惩罚间隔 */
export function noteThrottled(retryAfterMs?: number): number {
  return pacer.penalize(retryAfterMs);
}

/** 当前限流状态：惩罚间隔与累计被限流次数 */
export function pacerSnapshot(): { penaltyMs: number; throttleCount: number } {
  return { penaltyMs: pacer.getPenaltyMs(), throttleCount: pacer.throttleCount };
}

/** 解析 Retry-After（秒数或 HTTP 日期），解析不出返回 undefined */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const sec = Number(value);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(60_000, sec * 1000);
  const when = Date.parse(value);
  if (!Number.isNaN(when)) return Math.max(0, Math.min(60_000, when - Date.now()));
  return undefined;
}



/**
 * 用户主目录：走 Electron 的 home，便于测试替换。
 * （不用 os.homedir()——它在进程启动时就把值缓存住了，改环境变量无效）
 */
function homeDir(): string {
  try {
    return app.getPath('home');
  } catch {
    return os.homedir();
  }
}

function accountsPath(): string {
  return path.join(wbStateDir(), 'accounts.json');
}

/**
 * 配套软件状态目录（按优先级）：新版 WorkBuddy Shift → 旧版 wb-switch。
 * 2026-12 起配套软件改名 WorkBuddy Shift，数据目录也从 ~/.wb-switch 迁到
 * ~/.workbuddy-shift；旧目录可能还在（旧版残留），所以两处都要认。
 */
const WB_STATE_DIR_NAMES = ['.workbuddy-shift', '.wb-switch'] as const;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 当前生效的状态目录：优先新版；都不存在时返回新版路径（写入时会自动创建） */
function wbStateDir(): string {
  for (const name of WB_STATE_DIR_NAMES) {
    const dir = path.join(homeDir(), name);
    if (isDir(dir)) return dir;
  }
  return path.join(homeDir(), WB_STATE_DIR_NAMES[0]);
}

/**
 * 状态目录候选（按优先级）。
 * 读账号时逐个尝试，不以「目录是否存在」预筛——目录在、文件被删的情况下
 * 也应该继续看下一个候选。
 */
function wbStateDirs(): string[] {
  return WB_STATE_DIR_NAMES.map((name) => path.join(homeDir(), name));
}

/** 登录态缺失时的提示路径（两个候选都列出来，用户按提示能直接找到） */
function accountsHint(): string {
  return WB_STATE_DIR_NAMES.map((name) => `~/${name}/accounts.json`).join(' 或 ');
}

/** 账号偏好：本机选过的账号优先用（存在 userData，不污染配套软件自己的数据） */
function preferredAccountFile(): string {
  return path.join(app.getPath('userData'), 'workbuddy-account.json');
}

function accountKey(a: WbAccount): string {
  return a.uid || a.id || `${a.nickname || ''}@${a.domain || ''}`;
}

function accountLabel(a: WbAccount): string {
  return a.nickname || a.email || a.uid?.slice(0, 8) || '未命名账号';
}

/**
 * 运行期被服务端 401/403 拒绝过的账号。
 * 每次读 accounts.json 都比对 mtime：用户重新登录后文件会变，缓存自动失效。
 */
const rejectedAccounts = new Set<string>();
let accountsMtimeMs = 0;
/** 运行期确认可用的账号（选过账号后也清零） */
let runtimePreferredId = '';

/** 账号新鲜度：token 刷新时间优先，其次过期时间（用于两处目录合并时择优） */
function accountFreshness(a: WbAccount): number {
  return Math.max(a.refreshedAt ?? 0, a.expiresAt ?? 0);
}

/**
 * 读取登录态：新版 ~/.workbuddy-shift 与旧版 ~/.wb-switch 都读，按 uid 合并。
 *
 * 为什么不能只读一个目录：
 * - 只读新目录 → 用户还没升级配套软件时商城直接不可用；
 * - 只读旧目录 → 新软件刷新后的 token 拿不到，旧 token 到期后整页报失效；
 * - 两处都有同一账号时取「更新」的那条，避免用到旧目录里已被刷新的过期 token。
 */
function readAccounts(): WbAccount[] {
  const dirs = wbStateDirs();

  let mtime = 0;
  let readAny = false;
  let parseFailed = false;
  const merged = new Map<string, WbAccount>();
  const order: string[] = [];

  for (const dir of dirs) {
    const file = path.join(dir, 'accounts.json');
    let raw: string;
    try {
      mtime = Math.max(mtime, fs.statSync(file).mtimeMs);
      raw = fs.readFileSync(file, 'utf8');
      readAny = true;
    } catch {
      continue;
    }
    let list: unknown;
    try {
      list = JSON.parse(raw);
    } catch {
      parseFailed = true;
      continue;
    }
    const arr = Array.isArray(list)
      ? list
      : Array.isArray((list as { accounts?: unknown })?.accounts)
        ? ((list as { accounts: unknown[] }).accounts as unknown[])
        : [];
    for (const item of arr as WbAccount[]) {
      if (!item || typeof item !== 'object') continue;
      const key = accountKey(item);
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, item);
        order.push(key);
      } else if (accountFreshness(item) > accountFreshness(prev)) {
        merged.set(key, item);
      }
    }
  }

  if (!readAny) {
    throw new Error(`未检测到 WorkBuddy 登录态（${accountsHint()} 不存在），请先登录 WorkBuddy`);
  }
  if (merged.size === 0 && parseFailed) {
    throw new Error('WorkBuddy 登录态文件解析失败');
  }
  if (mtime !== accountsMtimeMs) {
    accountsMtimeMs = mtime;
    rejectedAccounts.clear();
  }
  return order.map((key) => merged.get(key)!);
}

function readPreferredId(): string {
  try {
    const data = JSON.parse(fs.readFileSync(preferredAccountFile(), 'utf8')) as { id?: string };
    return typeof data?.id === 'string' ? data.id : '';
  } catch {
    return '';
  }
}

function writePreferredId(id: string): void {
  try {
    fs.mkdirSync(path.dirname(preferredAccountFile()), { recursive: true });
    fs.writeFileSync(preferredAccountFile(), JSON.stringify({ id }, null, 2), 'utf8');
  } catch {
    /* 偏好写失败不影响本次使用 */
  }
}

/**
 * 账号是否还能直接用：
 * - 没有 token / domain 的忽略；
 * - needs_relogin = true（refresh token 已被吊销）跳过——这类账号请求必定 401；
 * - 已过期跳过；
 * - 本次运行中被拒过也跳过。
 */
function isAccountHealthy(a: WbAccount): boolean {
  if (!a.access_token || !a.domain) return false;
  if (a.needs_relogin) return false;
  if (a.expiresAt && a.expiresAt <= Date.now()) return false;
  if (rejectedAccounts.has(accountKey(a))) return false;
  return true;
}

/**
 * 候选账号顺序：偏好账号 → 其余可用账号 → 不健康的账号（兜底，服务端可能已恢复）。
 * 这样即使「当前登录的账号」被吊销，也能自动落到其它可用账号，不会整个商城都打不开。
 */
function orderedAccounts(): WbAccount[] {
  const all = readAccounts().filter((a) => a.access_token && a.domain);
  if (all.length === 0) {
    throw new Error('WorkBuddy 登录态为空，请在 WorkBuddy 中登录后重试');
  }
  const preferred = readPreferredId() || runtimePreferredId;
  const healthy = all.filter(isAccountHealthy);
  const unhealthy = all.filter((a) => !isAccountHealthy(a));
  const putPreferredFirst = (list: WbAccount[]) => {
    if (!preferred) return list;
    const i = list.findIndex((a) => accountKey(a) === preferred);
    if (i <= 0) return list;
    return [list[i], ...list.slice(0, i), ...list.slice(i + 1)];
  };
  return [...putPreferredFirst(healthy), ...unhealthy];
}

/** 账号列表（供界面展示/切换） */
export function listAccounts(): WbAccountInfo[] {
  const preferred = readPreferredId() || runtimePreferredId;
  let all: WbAccount[];
  try {
    all = readAccounts();
  } catch {
    return [];
  }
  return all.map((a) => {
    const key = accountKey(a);
    const expired = Boolean(a.expiresAt && a.expiresAt <= Date.now());
    return {
      id: key,
      uid: a.uid || '',
      nickname: accountLabel(a),
      email: a.email || '',
      domain: a.domain || '',
      enterpriseName: a.enterpriseName || '',
      expiresAt: a.expiresAt ?? null,
      expired,
      needsRelogin: Boolean(a.needs_relogin),
      reason: a.needs_relogin_reason || '',
      rejected: rejectedAccounts.has(key),
      healthy: isAccountHealthy(a),
      active: key === preferred,
    };
  });
}

/** 切换账号：写入偏好并清掉运行期缓存，下一次请求就用它 */
export function setActiveAccount(id: string): { ok: boolean; error?: string } {
  const all = readAccounts();
  if (!all.some((a) => accountKey(a) === id)) {
    return { ok: false, error: '账号不存在，可能已在 WorkBuddy Shift 中删除' };
  }
  writePreferredId(id);
  rejectedAccounts.delete(id);
  runtimePreferredId = id;
  return { ok: true };
}

/** 单次请求结果：区分「这个账号的登录态坏了」和「业务/网络错误」 */
type WbAttempt<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'auth' }
  | { kind: 'error'; message: string };

/** 用指定账号发一次请求（含 429/5xx 的指数退避重试） */
async function wbRequestOnce<T>(
  endpoint: string,
  body: Record<string, unknown>,
  auth: WbAccount
): Promise<WbAttempt<T>> {
  const MAX_ATTEMPTS = 4;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const release = await pacer.acquire();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let retryAfterMs: number | undefined;
    try {
      const resp = await fetch(`${BASE_URL}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.access_token}`,
          'X-Domain': String(auth.domain),
          'User-Agent': appUserAgent(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (resp.status === 401 || resp.status === 403) {
        return { kind: 'auth' };
      }
      // 429 / 503：服务端限流，退避后重试（不换账号，换账号也一样限流）
      if (resp.status === 429 || resp.status === 503) {
        retryAfterMs = parseRetryAfter(resp.headers.get('retry-after'));
        pacer.penalize(retryAfterMs);
        if (attempt < MAX_ATTEMPTS) {
          const wait = retryAfterMs ?? Math.min(8000, 600 * 2 ** attempt);
          console.warn(`[WorkBuddy] 触发限流（HTTP ${resp.status}），${wait}ms 后重试`);
          await sleep(wait);
          continue;
        }
        return {
          kind: 'error',
          message:
            `商城限流（HTTP ${resp.status}）：可稍后重试，或在商店工具栏把「下载速率」调成「保守」`,
        };
      }
      if (resp.status >= 500) {
        pacer.penalize();
        if (attempt < MAX_ATTEMPTS) {
          await sleep(Math.min(8000, 500 * 2 ** attempt));
          continue;
        }
        return { kind: 'error', message: `WorkBuddy 商城返回 ${resp.status}` };
      }
      if (!resp.ok) return { kind: 'error', message: `WorkBuddy 商城返回 ${resp.status}` };

      const json = (await resp.json()) as { code?: number; msg?: string; data?: T };
      // 部分风控走 200 + 业务码，统一当限流处理
      if (json.code === 429 || json.code === 1302 || json.code === 1303) {
        pacer.penalize();
        if (attempt < MAX_ATTEMPTS) {
          await sleep(Math.min(8000, 600 * 2 ** attempt));
          continue;
        }
        return { kind: 'error', message: json.msg || '商城限流，请稍后再试' };
      }
      if (json.code !== 0 && json.code !== undefined) {
        return { kind: 'error', message: json.msg || `WorkBuddy 商城错误码 ${json.code}` };
      }
      pacer.reward();
      return { kind: 'ok', data: (json.data ?? ({} as T)) as T };
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        pacer.penalize();
        if (attempt < MAX_ATTEMPTS) continue;
        return { kind: 'error', message: 'WorkBuddy 商城请求超时' };
      }
      if (attempt < MAX_ATTEMPTS) {
        await sleep(Math.min(6000, 400 * 2 ** attempt));
        continue;
      }
      return { kind: 'error', message: e instanceof Error ? e.message : String(e) };
    } finally {
      clearTimeout(timer);
      release();
    }
  }
  return { kind: 'error', message: 'WorkBuddy 商城请求失败' };
}

/**
 * 商城接口调用：按候选账号顺序尝试，401/403 自动换下一个账号。
 * 一个账号登录态坏了不再导致整个商城不可用（本机常有多个切换账号）。
 */
async function wbRequest<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
  const accounts = orderedAccounts();
  const rejected: string[] = [];
  for (const auth of accounts) {
    const res = await wbRequestOnce<T>(endpoint, body, auth);
    if (res.kind === 'ok') {
      runtimePreferredId = accountKey(auth);
      return res.data;
    }
    if (res.kind === 'auth') {
      rejectedAccounts.add(accountKey(auth));
      rejected.push(accountLabel(auth));
      continue;
    }
    throw new Error(res.message);
  }
  throw new Error(
    `WorkBuddy 登录态已失效（${rejected.join('、') || '没有可用账号'}），` +
      `请在 WorkBuddy 中重新登录，或在商店工具栏切换账号`
  );
}

/** 分页拉取目录（可选按分类筛选 + 换序 + keyword 切片，服务端支持 categories/sort_by/keyword） */
async function listSkills(
  pageNum: number,
  pageSize: number,
  categories?: string[],
  sortBy?: string,
  keyword?: string
): Promise<{
  total: number;
  skills: WbSkillItem[];
}> {
  // 服务端实测：分页参数名是 page（不是 pageNum，传 pageNum 会被忽略、恒返回第 1 页）；
  // pageSize 硬上限 20（传更大值实际仍返回 20 条）；total_count 封顶 10000；
  // 页码上限 500，超出返回空数组。sort_by 支持 updated_at / use_count / score 换序。
  // keyword 为模糊全文匹配（名字+描述），返回真实总数（<10000 时可信），支持空格 AND。
  const size = Math.max(1, Math.min(Math.trunc(pageSize) || 20, 20));
  const page = Math.max(1, Math.trunc(pageNum) || 1);
  const body: Record<string, unknown> = { page, pageSize: size };
  const cats = (categories ?? []).filter((c) => typeof c === 'string' && c.trim() !== '');
  if (cats.length > 0) body.categories = cats;
  if (sortBy) body.sort_by = sortBy;
  const kw = (keyword ?? '').trim();
  if (kw !== '') body.keyword = kw;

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

/** 分类计数缓存文件放在配套软件状态目录下，与登录态同目录 */
function categoryCountsCachePath(): string {
  return path.join(wbStateDir(), 'category-counts.json');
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

// ─── 下载：真断点续传 + 字节级进度 ────────────────────────────────────────────

/** 可续传的临时失败（网络抖动/超时/服务端 5xx）：保留分片，下次用 Range 续传 */
class ResumableError extends Error {
  readonly resumable = true;
  constructor(message: string) {
    super(message);
    this.name = 'ResumableError';
  }
}

/** 分片已不可用（包体损坏/下载地址失效）：丢弃分片，换地址从 0 重下 */
class RestartError extends Error {
  readonly resumable = false;
  constructor(message: string) {
    super(message);
    this.name = 'RestartError';
  }
}

/** 被限流（429/风控）：保留分片，等待后重试，不当作坏包 */
class ThrottledError extends Error {
  readonly resumable = true;
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'ThrottledError';
    this.retryAfterMs = retryAfterMs;
  }
}

function isResumableError(e: unknown): boolean {
  return Boolean(
    e && typeof e === 'object' && (e as { resumable?: boolean }).resumable === true
  );
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 分片旁注：校验「本地分片」与「远端文件」仍是同一份，避免拼出坏包 */
interface PartMeta {
  url?: string;
  etag?: string;
  lastModified?: string;
  total?: number;
}

async function readPartMeta(file: string): Promise<PartMeta | null> {
  try {
    const data = JSON.parse(await fsp.readFile(file, 'utf8')) as PartMeta;
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

async function writePartMeta(file: string, meta: PartMeta): Promise<void> {
  try {
    await fsp.writeFile(file, JSON.stringify(meta), 'utf8');
  } catch {
    /* 旁注写失败只影响续传校验，不影响本次下载 */
  }
}

/** 清理分片 + 旁注 */
async function removePart(partFile: string): Promise<void> {
  await fsp.rm(partFile, { force: true }).catch(() => undefined);
  await fsp.rm(`${partFile}.json`, { force: true }).catch(() => undefined);
}

/** 单次下载的字节进度 */
export interface WbDownloadTick {
  /** 已写入字节（含续传起点） */
  received: number;
  /** 文件总字节；0 表示远端未告知 */
  total: number;
  /** 瞬时速度（字节/秒） */
  speed: number;
  /** 本次续传起点，>0 表示确实走了断点续传 */
  resumedFrom: number;
}

/** 推给渲染层的下载进度 */
export interface WbDownloadProgress extends WbDownloadTick {
  skillId: string;
  /** 展示名（主进程手里有清单，避免前端回退成 skill_xxx） */
  name?: string;
  /** 0-100；total 未知时为 -1 */
  percent: number;
  phase: 'downloading' | 'extracting';
}

/**
 * 带断点续传的下载：写 <id>.zip.part，中断后下次用 Range + If-Range 续传。
 * - 206 且 Content-Range 起点等于本地分片长度 → 追加写（真续传）；
 * - 200（服务端忽略 Range / 文件已变）或 416 → 丢弃分片从头写，避免拼坏包；
 * - 网络中断/超时/5xx → ResumableError（保留分片）；
 * - 401/403/404 等 → RestartError（需换下载地址后重下）。
 */
export async function downloadWithResume(
  url: string,
  partFile: string,
  hooks?: { onProgress?: (tick: WbDownloadTick) => void }
): Promise<{ bytes: number; resumedFrom: number; total: number }> {
  const metaFile = `${partFile}.json`;
  const meta = await readPartMeta(metaFile);

  let start = 0;
  try {
    const st = await fsp.stat(partFile);
    if (st.size > 0) start = Math.trunc(st.size);
  } catch {
    /* 无残留分片 */
  }
  // 旁注缺失说明分片来源不明（旧版本残留），保守从头写
  if (start > 0 && !meta) start = 0;

  const headers: Record<string, string> = {};
  if (start > 0) {
    headers.Range = `bytes=${start}-`;
    // If-Range 让服务端在文件已变更时直接回 200，省掉一次坏包
    const validator =
      meta?.etag && !meta.etag.startsWith('W/') ? meta.etag : meta?.lastModified;
    if (validator) headers['If-Range'] = validator;
  }

  let total = Number(meta?.total) > 0 ? Number(meta?.total) : 0;
  const emit = (received: number, speed: number, resumedFrom: number) => {
    hooks?.onProgress?.({ received, total, speed, resumedFrom });
  };

  // 先落一次旁注：即使进程被强杀（来不及写收尾信息），下次也能凭长度继续续传
  if (start > 0 || !meta) {
    await writePartMeta(metaFile, { url, etag: meta?.etag, lastModified: meta?.lastModified, total: total || undefined });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300_000);
  // 全局限流：与商城接口共用配额，避免高频拉包触发风控
  const release = await pacer.acquire();
  try {
    let resp: Awaited<ReturnType<typeof fetch>>;
    try {
      resp = await fetch(url, { headers, signal: controller.signal });
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        throw new ResumableError('下载超时，可重试续传');
      }
      throw new ResumableError(`网络中断：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      // 只限制「发起请求」的速率；响体读取不占配额，否则大包会把整个队列堵住
      release();
    }

    if (resp.status === 416) {
      // 分片长度已不小于远端文件：分片可能就是完整包
      if (start > 0 && total > 0 && start >= total) {
        emit(start, 0, start);
        return { bytes: start, resumedFrom: start, total };
      }
      throw new RestartError('分片与远端文件不一致（416），将重新下载');
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new RestartError('下载地址已失效，正在重新获取');
    }
    if (resp.status === 404) throw new RestartError('下载地址已失效（404）');
    if (resp.status === 429 || resp.status === 503) {
      const wait = parseRetryAfter(resp.headers.get('retry-after')) ?? 2000;
      pacer.penalize(wait);
      throw new ThrottledError(`下载被限流（HTTP ${resp.status}），稍后自动续传`, wait);
    }
    if (resp.status >= 500 || resp.status === 408) {
      throw new ResumableError(`下载失败 HTTP ${resp.status}（可重试续传）`);
    }
    if (!resp.ok && resp.status !== 206) {
      throw new RestartError(`下载失败 HTTP ${resp.status}`);
    }

    let resumedFrom = 0;
    if (resp.status === 206) {
      const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(resp.headers.get('content-range') || '');
      const rangeStart = m ? Number(m[1]) : start;
      const rangeTotal = m && m[3] !== '*' ? Number(m[3]) : 0;
      const prevTotal = total;
      // 只要远端给了总长度就记下来（即使本次没请求 Range，也方便算百分比）
      if (rangeTotal > 0) total = rangeTotal;
      if (start > 0 && rangeStart === start) {
        // 远端总长度和本地记录不一致 → 文件已更新，分片作废
        if (prevTotal > 0 && rangeTotal > 0 && rangeTotal !== prevTotal) {
          throw new RestartError('技能包已更新（长度变化），将重新下载');
        }
        resumedFrom = start;
      } else if (start > 0) {
        // 远端返回的区间不是从分片末尾开始：只能整包重下
        start = 0;
      }
    } else {
      const len = Number(resp.headers.get('content-length') || 0);
      if (len > 0) total = len;
    }

    const nextMeta: PartMeta = {
      url,
      etag: resp.headers.get('etag') || undefined,
      lastModified: resp.headers.get('last-modified') || undefined,
      total: total || undefined,
    };

    await fsp.mkdir(path.dirname(partFile), { recursive: true });
    const fh = await fsp.open(partFile, resumedFrom > 0 ? 'a' : 'w');
    let written = resumedFrom;
    let windowBytes = written;
    let windowStart = Date.now();
    let speed = 0;
    let lastTick = 0;
    try {
      const reader = resp.body?.getReader();
      if (!reader) throw new ResumableError('下载响应没有可读数据流');
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        await fh.write(Buffer.from(value));
        written += value.length;
        const now = Date.now();
        const elapsed = now - windowStart;
        if (elapsed >= 500) {
          speed = Math.round(((written - windowBytes) / elapsed) * 1000);
          windowBytes = written;
          windowStart = now;
        }
        // 节流：250ms 一条，避免 IPC 洪泛
        if (now - lastTick >= 250) {
          lastTick = now;
          emit(written, speed, resumedFrom);
        }
      }
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        throw new ResumableError('下载超时，可重试续传');
      }
      if (e instanceof ResumableError || e instanceof RestartError) throw e;
      throw new ResumableError(`读取下载数据失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      await fh.close().catch(() => undefined);
      // 无论成功失败都落旁注：下次可按 ETag 精确续传
      await writePartMeta(metaFile, nextMeta);
    }

    emit(written, 0, resumedFrom);
    return { bytes: written, resumedFrom, total: total || written };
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
 *
 * 重试策略（关键：断点续传要真的能用）：
 * - 网络中断/超时/5xx → 保留 .part，退避后 Range 续传（不重头下）；
 * - 包体损坏/地址失效 → 丢弃 .part，重新取下载地址后从 0 重下。
 */
async function downloadSkill(
  skillId: string,
  targetRoot: string,
  categoryDir?: string,
  version?: string,
  categories?: string[],
  hooks?: { onProgress?: (p: WbDownloadProgress) => void }
): Promise<{ dir: string; files: string[]; resumedFrom: number; bytes: number; pkgHash: string }> {
  const safeId = skillId.replace(/[^\w.-]/g, '_');
  const safeCat = (categoryDir || '').replace(/[^\w.-]/g, '_');
  // 与本地库同一棵树：库里已有 {root}/skill/{分类}/{技能} 这层时要沿用
  const base = await resolveSkillLayer(targetRoot);
  const targetDir = safeCat ? path.join(base, safeCat, safeId) : path.join(base, safeId);
  const cacheDir = path.join(base, '.downloads');
  const partFile = path.join(cacheDir, `${safeId}.zip.part`);

  const report = (tick: WbDownloadTick, phase: 'downloading' | 'extracting') => {
    if (!hooks?.onProgress) return;
    const percent =
      tick.total > 0 ? Math.min(100, Math.round((tick.received / tick.total) * 1000) / 10) : -1;
    hooks.onProgress({ skillId, ...tick, percent, phase });
  };

  let url = await getDownloadUrl(skillId);
  const MAX_ATTEMPTS = 4;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const dl = await downloadWithResume(url, partFile, {
        onProgress: (tick) => report(tick, 'downloading'),
      });
      report(
        { received: dl.bytes, total: dl.total || dl.bytes, speed: 0, resumedFrom: dl.resumedFrom },
        'extracting'
      );

      const buf = await fsp.readFile(partFile);
      const pkgHash = await sha256Hex(buf);
      let files: string[];
      try {
        files = await extractZip(buf, targetDir);
      } catch (e) {
        // 解压失败基本是包体损坏：分片不可再复用
        throw new RestartError(`技能包解压失败：${e instanceof Error ? e.message : String(e)}`);
      }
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
      await removePart(partFile);
      return { dir: targetDir, files, resumedFrom: dl.resumedFrom, bytes: dl.bytes, pkgHash };
    } catch (e) {
      lastError = e;
      // 被限流：保留分片，按 Retry-After / 惩罚间隔等一段时间再来（不丢进度）
      if (e instanceof ThrottledError) {
        if (attempt < MAX_ATTEMPTS) {
          await sleep(Math.max(e.retryAfterMs, 800 * attempt));
          continue;
        }
        throw e;
      }
      // 可续传：分片留着，退避后接着下
      if (isResumableError(e) && attempt < MAX_ATTEMPTS) {
        await sleep(400 * attempt);
        continue;
      }
      // 坏包/地址失效：丢弃分片，换下载地址后从 0 重下
      await removePart(partFile);
      if (attempt < MAX_ATTEMPTS) {
        try {
          url = await getDownloadUrl(skillId);
        } catch {
          /* 取地址失败就沿用旧地址再试一次 */
        }
        continue;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * 下载进度节流推送：同一技能每 250ms 最多一条，避免并发下载时 IPC 洪泛。
 * 阶段切换（解压）语义不同，始终推送。
 */
function createDownloadReporter(
  e: Electron.IpcMainInvokeEvent
): (p: WbDownloadProgress) => void {
  const lastAt = new Map<string, number>();
  return (p) => {
    if (e.sender.isDestroyed()) return;
    const now = Date.now();
    if (p.phase === 'downloading' && now - (lastAt.get(p.skillId) ?? 0) < 250) return;
    lastAt.set(p.skillId, now);
    e.sender.send('workbuddy:downloadProgress', p);
  };
}

/** 默认技能安装根目录（统一根 userData/skills 下的 workbuddy 子目录） */
function defaultSkillRoot(): string {
  return normalizeRoot();
}

// ─── 跨机共享下载状态 ─────────────────────────────────────────────────────────
//
// 所有协作状态都落在「技能根目录」下（通常是 Z 盘网络共享），而不是本机：
//   <root>/.downloads/<id>.zip.part(.json)  断点续传分片 + 校验旁注
//   <root>/.wb-sync/done.jsonl              已完成流水（追加写，实时落盘）
//   <root>/.wb-sync/claims/<id>.json        下载中占用声明（互斥，防两台机重复下）
//   <root>/.wb-sync/catalog.json            枚举清单（共享，避免每台机各枚举一遍）
//   <root>/.wb-sync/catalog.lock            枚举互斥锁
//
// 这样 A 机下到一半关掉，B 机打开会看到：已完成的不再下、分片还能续传、
// 正在被 A 机下载的跳过，不会两边同时写同一个包。

/** 共享状态目录 */
interface WbSyncPaths {
  /** <root>/.wb-sync */
  dir: string;
  /** 已完成流水 */
  done: string;
  /** 占用声明目录 */
  claims: string;
  /** 枚举清单 */
  catalog: string;
  /** 枚举锁 */
  lock: string;
}

export function syncPaths(root: string): WbSyncPaths {
  const dir = path.join(root, '.wb-sync');
  return {
    dir,
    done: path.join(dir, 'done.jsonl'),
    claims: path.join(dir, 'claims'),
    catalog: path.join(dir, 'catalog.json'),
    lock: path.join(dir, 'catalog.lock'),
  };
}

/** 占用声明有效期：超过即视为对方已异常退出，可接管 */
const CLAIM_TTL_MS = 15 * 60 * 1000;
/** 枚举锁有效期 */
const CATALOG_LOCK_TTL_MS = 30 * 60 * 1000;

// 本机标识抽到 machine-id.ts：Agent 项目跨机快照必须与商城共用同一个 ID，
// 否则「排除自己」失效，自己的数据会被当成别人的展示出来。

/** done.jsonl 的一行 */
interface WbDoneRecord {
  /** skillId */
  i: string;
  /** version */
  v?: string;
  /** pkgHash */
  h?: string;
  /** 落盘目录（相对 root，便于跨机路径不同） */
  d?: string;
  /** 完成该条的机器 */
  m?: string;
  /** 完成时间戳 */
  t?: number;
}

/**
 * 读取共享完成流水。文件可能被另一台机同时追加：
 * 只信任能完整解析的行，末行写一半时自然被丢弃。
 */
export async function readDoneLedger(root: string): Promise<Map<string, WbDoneRecord>> {
  const map = new Map<string, WbDoneRecord>();
  let raw: string;
  try {
    raw = await fsp.readFile(syncPaths(root).done, 'utf8');
  } catch {
    return map; // 还没人下过
  }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const rec = JSON.parse(s) as WbDoneRecord;
      if (rec && rec.i) map.set(fpKey(rec.i), rec);
    } catch {
      /* 半行（写入中）忽略 */
    }
  }
  return map;
}

/** 追加一条完成记录：立即落到共享盘，其它机器下次读取即可见 */
export async function appendDoneLedger(
  root: string,
  rec: WbDoneRecord,
  handle?: fsp.FileHandle | null
): Promise<void> {
  const line = `${JSON.stringify({ ...rec, m: rec.m || machineId(), t: rec.t || Date.now() })}\n`;
  const file = syncPaths(root).done;
  try {
    if (handle) {
      await handle.write(line);
      return;
    }
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.appendFile(file, line, 'utf8');
  } catch {
    /* 共享盘写失败不阻断下载：还有 _meta.json 指纹兜底 */
  }
}

/** 打开一个长期 appending 句柄，批量下载时避免每条都 open/close 网络文件 */
async function openDoneLedger(root: string): Promise<fsp.FileHandle | null> {
  try {
    const p = syncPaths(root);
    await fsp.mkdir(p.dir, { recursive: true });
    return await fsp.open(p.done, 'a');
  } catch {
    return null;
  }
}

function claimFile(root: string, skillId: string): string {
  const safe = String(skillId).replace(/[^\w.-]/g, '_');
  return path.join(syncPaths(root).claims, `${safe}.json`);
}

/**
 * 抢占某技能的下载权。
 * - 成功：返回 true，本次负责下载；
 * - 已被别的机器占用（未过期）：返回 false，跳过；
 * - 声明已过期（对方异常退出）：接管。
 */
export async function claimSkill(root: string, skillId: string): Promise<boolean> {
  const file = claimFile(root, skillId);
  const me = machineId();
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const fh = await fsp.open(file, 'wx'); // 独占创建 = 原子锁
    try {
      await fh.write(JSON.stringify({ m: me, t: Date.now(), h: os.hostname() }));
    } finally {
      await fh.close();
    }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return true; // 盘不可写时退化为不互斥，别卡住下载
  }
  // 已存在：判断是否过期
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const rec = JSON.parse(raw) as { m?: string; t?: number };
    const age = Date.now() - Number(rec?.t || 0);
    if (rec?.m === me) return true; // 本机上次残留，直接接管
    if (Number.isFinite(age) && age < CLAIM_TTL_MS) return false; // 对方还在下
    await fsp.writeFile(file, JSON.stringify({ m: me, t: Date.now(), h: os.hostname() }), 'utf8');
    return true;
  } catch {
    // 声明文件读不动（可能刚被删），按可下载处理
    return true;
  }
}

export async function releaseClaim(root: string, skillId: string): Promise<void> {
  await fsp.rm(claimFile(root, skillId), { force: true }).catch(() => undefined);
}

/** 共享进度概览：已下载条数 / 本机条数 / 正在被占用的条数 */
export interface WbSyncStats {
  /** 流水里已完成的技能数 */
  done: number;
  /** 其中本机完成的 */
  mine: number;
  /** 当前被占用的（正在下载） */
  claimed: number;
  /** 参与过的机器标识 */
  machines: string[];
  /** 共享状态目录 */
  dir: string;
}

export async function readSyncStats(root: string): Promise<WbSyncStats> {
  const ledger = await readDoneLedger(root);
  const me = machineId();
  let mine = 0;
  const machines = new Set<string>();
  for (const rec of ledger.values()) {
    if (rec.m) machines.add(rec.m);
    if (rec.m === me) mine++;
  }
  let claimed = 0;
  try {
    const files = await fsp.readdir(syncPaths(root).claims);
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const st = await fsp.stat(path.join(syncPaths(root).claims, f));
        if (Date.now() - st.mtimeMs < CLAIM_TTL_MS) claimed++;
      } catch {
        /* 文件刚被删 */
      }
    }
  } catch {
    /* 无占用目录 */
  }
  return { done: ledger.size, mine, claimed, machines: [...machines], dir: syncPaths(root).dir };
}

// ─── 全量枚举 + 指纹去重（一键下载整个商店）─────────────────────────────────
// 枚举核心（分片 + 换序 + keyword 切片补漏）已抽到 ./wb-store-enumerate（纯算法、可单测）。
// 服务端硬限制：单页 20 条、页码上限 500、单次查询 total_count 封顶 10000。
// 这里保留：缓存、跨机锁、进度上报与 IPC 编排。

/** 目录缓存（当日有效）：避免每次一键下载都花十几分钟重新枚举 */
interface WbCatalogCache {
  date: string;
  skills: WbSkillItem[];
  saturated: string[];
  /** 产出该缓存的机器 */
  machine?: string;
  /** 枚举完成时间 */
  builtAt?: number;
  /** true = 尚未枚举完的中间快照（中断/进行中落盘），下次可先用作部分清单 */
  partial?: boolean;
}

function catalogCachePath(root?: string): string {
  // 配置了技能根目录（通常是 Z 盘共享盘）就放共享位置，多台机共用一份清单
  if (root && root.trim()) return syncPaths(root.trim()).catalog;
  return path.join(wbStateDir(), 'skill-catalog.json');
}

/** 缓存可用性判定（纯函数，可单测）：仅当日、非空、非 partial 的完整缓存可用。 */
export function isUsableCatalogCache(
  data: WbCatalogCache | null,
  today = localDateKey()
): data is WbCatalogCache {
  if (!data || data.date !== today || !Array.isArray(data.skills) || data.skills.length === 0) {
    return false;
  }
  // 深度枚举动辄数小时，中途落盘的 partial 缓存不完整——必须重新枚举，
  // 否则会把半份清单当全量下载且无从告知用户。
  return data.partial !== true;
}

async function readCatalogCache(cacheFile: string): Promise<WbCatalogCache | null> {
  const data = await readJsonFile<WbCatalogCache>(cacheFile);
  return isUsableCatalogCache(data) ? data : null;
}

async function writeCatalogCache(cacheFile: string, entry: WbCatalogCache): Promise<void> {
  try {
    // 只缓存下载需要的字段：几万条全字段约 30MB+，裁剪后约 8MB
    const slim: WbSkillItem[] = entry.skills.map((s) => ({
      skill_id: s.skill_id,
      name: s.name,
      display_name_zh: s.display_name_zh,
      version: s.version,
      category: s.category,
      categories: s.categories,
    }));
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.tmp-${machineId()}`;
    await fsp.writeFile(
      tmp,
      JSON.stringify({
        date: entry.date,
        skills: slim,
        saturated: entry.saturated,
        machine: entry.machine,
        builtAt: entry.builtAt,
        partial: entry.partial ?? false,
      }),
      'utf8'
    );
    await fsp.rename(tmp, cacheFile); // 原子替换，避免别的机器读到半个文件
  } catch {
    /* 缓存写入失败不影响本次结果 */
  }
}

/**
 * 枚举锁：多台机同时点「一键下载」时，只让一台真的去枚举，
 * 其它机器等它把 catalog.json 写好直接复用。
 * 返回释放函数；拿不到锁时返回 null（调用方自行决定等还是硬枚举）。
 */
async function acquireCatalogLock(root: string): Promise<(() => Promise<void>) | null> {
  const p = syncPaths(root);
  const me = machineId();
  try {
    await fsp.mkdir(p.dir, { recursive: true });
    const fh = await fsp.open(p.lock, 'wx');
    try {
      await fh.write(JSON.stringify({ m: me, t: Date.now(), h: os.hostname() }));
    } finally {
      await fh.close();
    }
    return async () => {
      await fsp.rm(p.lock, { force: true }).catch(() => undefined);
    };
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
  }
  // 锁已存在：过期就接管
  try {
    const rec = JSON.parse(await fsp.readFile(p.lock, 'utf8')) as { m?: string; t?: number };
    if (rec?.m === me || Date.now() - Number(rec?.t || 0) > CATALOG_LOCK_TTL_MS) {
      await fsp.writeFile(p.lock, JSON.stringify({ m: me, t: Date.now(), h: os.hostname() }), 'utf8');
      return async () => {
        await fsp.rm(p.lock, { force: true }).catch(() => undefined);
      };
    }
  } catch {
    /* 读不动就当没锁 */
  }
  return null;
}

export interface WbCatalogResult {
  skills: WbSkillItem[];
  /** 撞到接口上限的分类（可能仍有未取到的技能） */
  saturated: string[];
  /** 是否命中当日缓存 */
  cached: boolean;
  /** 实际枚举耗时 */
  elapsedMs: number;
  /** true = 来自尚未枚举完的中间快照 */
  partial?: boolean;
}

/**
 * 枚举商城技能清单。
 *
 * 关键：不传分类时服务端 total_count 封顶 10000，翻页也到第 500 页为止，
 * 直接全量翻页永远只能拿到前 1 万条 —— 这就是「一键下载只下 1 万个、
 * 再点还是同一万个」的根因。
 *
 * 解法（两步）：
 * 1. 按 15 个官方分类逐个分片查询（各分片独立计数，互不挤占 10000 额度），
 *    每片再按 4 种排序换序取数去重合并；另有全局桶兜底（分类字段缺失的极端情况）；
 * 2. 仍顶到上限的分片（服务端有 6 个分类已超 1 万条），用 keyword 单字符切片补漏
 *    （字符集从语料动态收集，按新条目产出率优先续页，详见 ./wb-store-enumerate）。
 * 实测（2026-12-05）：分类计数之和已达 108,167 且 6 个分类顶到 10000，仅靠分片覆盖不了。
 */
export async function enumerateAllSkills(
  categories?: string[],
  opts?: {
    force?: boolean;
    /** 技能根目录：传入则清单缓存落在该盘的 .wb-sync 下，与其它电脑共用 */
    rootDir?: string;
    onProgress?: (done: number, total: number, label: string) => void;
    /** 枚举参数覆盖（测试/调优用；默认走 WB_ENUMERATE_DEFAULTS） */
    config?: Partial<WbEnumerateConfig>;
  }
): Promise<WbCatalogResult> {
  const t0 = Date.now();
  const isFullStore = !categories || categories.length === 0;
  const cacheFile = catalogCachePath(opts?.rootDir);

  // 全量枚举才有缓存价值（单分类枚举很快）
  if (isFullStore && !opts?.force) {
    const cached = await readCatalogCache(cacheFile);
    if (cached) {
      opts?.onProgress?.(cached.skills.length, cached.skills.length, '已使用今日目录缓存');
      return {
        skills: cached.skills,
        saturated: Array.isArray(cached.saturated) ? cached.saturated : [],
        cached: true,
        elapsedMs: Date.now() - t0,
        partial: cached.partial === true,
      };
    }
    // 共享盘上另一台机正在枚举：等它写完直接复用，避免重复打接口
    const root = opts?.rootDir?.trim();
    if (root) {
      const release = await acquireCatalogLock(root);
      if (!release) {
        const waited = await waitForPeerCatalog(cacheFile, opts?.onProgress);
        if (waited) {
          return {
            skills: waited.skills,
            saturated: Array.isArray(waited.saturated) ? waited.saturated : [],
            cached: true,
            elapsedMs: Date.now() - t0,
            partial: waited.partial === true,
          };
        }
      }
      return enumerateAndCache(categories, cacheFile, true, opts, release ?? undefined, t0);
    }
  }

  return enumerateAndCache(categories, cacheFile, isFullStore, opts, undefined, t0);
}

/** 等其它电脑把 catalog.json 写出来（最多等 5 分钟） */
async function waitForPeerCatalog(
  cacheFile: string,
  onProgress?: (done: number, total: number, label: string) => void
): Promise<WbCatalogCache | null> {
  const deadline = Date.now() + 5 * 60 * 1000;
  let tick = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    tick += 5;
    onProgress?.(0, 0, `等待其它电脑枚举目录…已等 ${tick} 秒`);
    const cached = await readCatalogCache(cacheFile);
    if (cached) return cached;
  }
  return null;
}

async function enumerateAndCache(
  categories: string[] | undefined,
  cacheFile: string,
  isFullStore: boolean,
  opts: {
    force?: boolean;
    rootDir?: string;
    onProgress?: (done: number, total: number, label: string) => void;
    config?: Partial<WbEnumerateConfig>;
  } | undefined,
  releaseLock: (() => Promise<void>) | undefined,
  t0: number
): Promise<WbCatalogResult> {
  const cfg: WbEnumerateConfig = { ...WB_ENUMERATE_DEFAULTS, ...opts?.config };
  const listFn = (args: {
    page: number;
    pageSize: number;
    categories?: string[];
    sortBy?: string;
    keyword?: string;
  }) => listSkills(args.page, args.pageSize, args.categories, args.sortBy, args.keyword);

  const buckets: { key: string; cats?: string[] }[] = isFullStore
    ? [
        ...WB_CATEGORIES.map((c) => ({ key: c.key, cats: [c.key] })),
        { key: '__all__', cats: undefined },
      ]
    : categories!.map((c) => ({ key: c, cats: [c] }));

  const totalBuckets = buckets.length;
  const merged = new Map<string, WbSkillItem>();
  const saturated: string[] = [];
  let finished = 0;
  let cursor = 0;
  // 4 个 worker 并发完成桶，写入必须串行：writeCatalogCache 内部用同一个
  // tmp 文件（cacheFile.tmp-machineId），并发写会互相覆盖且旧快照可能最后
  // rename 回来。用 Promise 链排队，最后 await 完整版。
  let cacheWriteChain: Promise<void> = Promise.resolve();

  /** 每完成一个桶就落盘当日缓存：中断/崩溃后至少保住已枚举的部分 */
  const flushCache = (partial: boolean) => {
    if (!isFullStore) return;
    const snapshot = [...merged.values()];
    const sat = [...saturated];
    cacheWriteChain = cacheWriteChain.then(() =>
      writeCatalogCache(cacheFile, {
        date: localDateKey(),
        skills: snapshot,
        saturated: sat,
        machine: machineId(),
        builtAt: Date.now(),
        partial,
      })
    );
  };

  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= totalBuckets) return;
      const b = buckets[i];
      const label = wbCategoryLabel(b.key) || b.key;
      try {
        const res = await enumerateBucket(listFn, b.cats, cfg, (sliceLabel) => {
          // 切片阶段进度：桶数不变，仅刷新 label，避免进度条长时间不动
          opts?.onProgress?.(finished, totalBuckets, `${label} · ${sliceLabel}`);
        });
        for (const s of res.skills) {
          if (!merged.has(s.skill_id)) merged.set(s.skill_id, s);
        }
        if (res.saturated) saturated.push(b.key);
        if (res.gaps.length > 0) {
          console.warn(
            `[WorkBuddy] 分类 ${b.key} 深度枚举完成，仍有 ${res.gaps.length} 个切片未能穷尽（接口上限/预算）`
          );
        }
        flushCache(finished + 1 < totalBuckets);
      } catch (e) {
        // 单个分类失败不影响其它分片
        console.warn(`[WorkBuddy] 分类 ${b.key} 枚举失败：`, e instanceof Error ? e.message : e);
      }
      finished++;
      opts?.onProgress?.(finished, totalBuckets, label);
    }
  };
  // 并发 4：换序 + 切片动辄上万次请求，实测全程约 10 分钟～数小时（视饱和分片数量）
  try {
    await Promise.all(Array.from({ length: Math.min(4, totalBuckets) }, () => worker()));
  } finally {
    await releaseLock?.();
  }

  const skills = [...merged.values()];
  if (isFullStore) {
    await cacheWriteChain; // 等所有中途快照写完，再写最终完整版
    await writeCatalogCache(cacheFile, {
      date: localDateKey(),
      skills,
      saturated,
      machine: machineId(),
      builtAt: Date.now(),
      partial: false,
    });
  }
  return { skills, saturated, cached: false, elapsedMs: Date.now() - t0 };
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
 * 进度通过 workbuddy:batchProgress（技能条数）+ workbuddy:downloadProgress（字节）推送。
 */
async function installAllSkills(
  e: Electron.IpcMainInvokeEvent,
  opts: { rootDir: string; category?: string; concurrency?: number; rate?: string }
): Promise<{
  total: number;
  ok: number;
  skipped: number;
  failed: { skillId: string; error: string }[];
  done: { skillId: string; dir: string; files: number }[];
  /** 撞到接口上限、可能仍未取全的分类 */
  saturated: string[];
  /** 是否复用了目录缓存 */
  cachedCatalog: boolean;
  /** 因别的电脑正在下载而跳过的条数 */
  busy: number;
  /** 本次因限流自动降速的次数 */
  throttled: number;
  /** 下载结束时的共享进度概览 */
  sync: WbSyncStats;
}> {
  const root = opts.rootDir;
  const category = (opts.category || '').trim();
  const concurrency = Math.max(1, Math.min(Number(opts.concurrency) || 2, 6));
  // 限流档位：风控敏感时切「保守」，整体出站速率由 pacer 统一控制
  applyRatePreset(opts.rate);
  pacer.throttleCount = 0;

  // 1) 枚举清单（全店：按 15 个分类分片 + 换序枚举后去重，突破单次 10000 上限）
  const catalog = await enumerateAllSkills(category ? [category] : undefined, {
    rootDir: root,
    onProgress: (done, total, label) => {
      if (e.sender.isDestroyed()) return;
      e.sender.send('workbuddy:catalogProgress', { done, total, label });
    },
  });
  const skills = catalog.skills;
  const emptySync = await readSyncStats(root);
  if (skills.length === 0) {
    return {
      total: 0,
      ok: 0,
      skipped: 0,
      failed: [] as { skillId: string; error: string }[],
      done: [] as { skillId: string; dir: string; files: number }[],
      saturated: [] as string[],
      cachedCatalog: catalog.cached,
      busy: 0,
      throttled: pacer.throttleCount,
      sync: emptySync,
    };
  }

  // 2) 共享完成流水（Z 盘，多台机共用）+ 指纹索引（覆盖下载根目录 + 本地库根）
  const ledger = await readDoneLedger(root);
  const localRoot = normalizeRoot();
  const index = await buildFingerprintIndex([root, localRoot]);
  const doneHandle = await openDoneLedger(root);

  const done: { skillId: string; dir: string; files: number }[] = [];
  const failed: { skillId: string; error: string }[] = [];
  let skipped = 0;
  let busy = 0;
  let cursor = 0;
  const reportTick = createDownloadReporter(e);

  const report = (
    skillId: string,
    status: 'ok' | 'skip' | 'fail' | 'busy',
    error?: string
  ) => {
    if (e.sender.isDestroyed()) return;
    e.sender.send('workbuddy:batchProgress', {
      completed: done.length + skipped + failed.length + busy,
      total: skills.length,
      skillId,
      ok: status !== 'fail',
      error,
      skipped: status === 'skip' || status === 'busy',
      busy: status === 'busy',
    });
  };

  /** 相对 root 的目录，写进流水便于别的机器定位 */
  const relDir = (abs: string) => {
    const r = path.relative(root, abs);
    return r && !r.startsWith('..') ? r.replace(/\\/g, '/') : abs;
  };

  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= skills.length) return;
      const s = skills[i];
      const id = s.skill_id;
      const ver = s.version || '1.0.0';
      // 分类目录：优先 item.category / categories[0]（官方接口里 category 常为空）
      const cat = (s.category || s.categories?.[0] || category || '').trim();
      try {
        const key = fpKey(id);
        // a) 共享流水命中 → 任意一台机下过就不再下
        const rec = ledger.get(key);
        if (rec && (rec.h || !rec.v || rec.v === ver)) {
          skipped++;
          report(id, 'skip');
          continue;
        }
        // b) 本地/共享盘已有实体（指纹索引）
        const hit = index.get(key);
        if (hit && (hit.pkgHash || hit.version === ver)) {
          skipped++;
          // 顺手补一条流水，别的机器下次直接跳过，不必再扫目录
          if (!rec) {
            await appendDoneLedger(
              root,
              { i: id, v: ver, h: hit.pkgHash, d: relDir(hit.dir) },
              doneHandle
            );
            ledger.set(key, { i: id, v: ver, h: hit.pkgHash });
          }
          report(id, 'skip');
          continue;
        }
        // c) 抢下载权：被别的电脑占着就跳过，避免两边重复下/写坏分片
        const claimed = await claimSkill(root, id);
        if (!claimed) {
          busy++;
          report(id, 'busy');
          continue;
        }
        try {
          const r = await downloadSkill(id, root, cat, s.version, s.categories, {
            onProgress: (p) => reportTick({ ...p, name: s.display_name_zh || s.name || id }),
          });
          done.push({ skillId: id, dir: r.dir, files: r.files.length });
          index.set(key, { version: ver, pkgHash: r.pkgHash, dir: r.dir });
          // 实时落盘：这台机下完一条，共享盘立刻能看到
          await appendDoneLedger(
            root,
            { i: id, v: ver, h: r.pkgHash, d: relDir(r.dir) },
            doneHandle
          );
          ledger.set(key, { i: id, v: ver, h: r.pkgHash });
          report(id, 'ok');
        } finally {
          await releaseClaim(root, id);
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        failed.push({ skillId: id, error });
        report(id, 'fail', error);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, skills.length) }, worker));
  } finally {
    await doneHandle?.close().catch(() => undefined);
  }
  return {
    total: skills.length,
    ok: done.length,
    skipped,
    failed,
    done,
    saturated: catalog.saturated,
    cachedCatalog: catalog.cached,
    busy,
    throttled: pacer.throttleCount,
    sync: await readSyncStats(root),
  };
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
  /** _meta.json 字节数（增量指纹的一半） */
  metaSize: number;
}

/** 索引缓存：进程内复用，避免重复扫描 4 万目录 */
interface LocalIndexCache {
  root: string;
  builtAt: number;
  entries: LocalSkillIndexEntry[];
}

let localIndexCache: LocalIndexCache | null = null;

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

/**
 * 技能落盘基准目录。
 * 用户库里常见多一层 {root}/skill/{分类}/{技能}，下载要与之一致，
 * 否则新下的技能会和已有 4 万条变成两棵树，本地库看起来「只多了一点」。
 * 没有这一层时直接用 root，行为不变。
 */
async function resolveSkillLayer(root: string): Promise<string> {
  const layered = path.join(root, 'skill');
  if (await pathExists(layered)) return layered;
  return root;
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
    const metaFile = path.join(dir, '_meta.json');
    // stat 一次同时拿「是否存在」+ 增量指纹（mtime/size），替代单独的 pathExists
    let metaStat: import('node:fs').Stats | null = null;
    try {
      metaStat = await fsp.stat(metaFile);
    } catch {
      metaStat = null;
    }
    const meta = metaStat
      ? await readJsonFile<{
          skillId?: unknown;
          name?: unknown;
          version?: unknown;
          categories?: unknown;
          source?: unknown;
          downloadedAt?: unknown;
          pkgHash?: unknown;
        }>(metaFile)
      : null;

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
      mtimeMs: metaStat ? metaStat.mtimeMs : 0,
      metaSize: metaStat ? metaStat.size : 0,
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
/**
 * 增量索引：若某目录的上次条目存在且 `_meta.json` 指纹（mtime+size）未变，
 * 复用上次解析结果，省掉该目录的 plugin.json 读取与 SKILL.md 探测。
 * `_meta.json` 由下载流程写入（含 pkgHash/版本），是技能内容变更最可靠的信号；
 * 仅有 SKILL.md 正文改动（_meta.json 不变）不会触发重读，可接受。
 * 指纹变化或无上次条目时返回 null，由调用方走完整 readSkillEntry。
 */
async function reuseIfUnchanged(
  dir: string,
  oldByDir: Map<string, LocalSkillIndexEntry> | null,
  cat: string
): Promise<LocalSkillIndexEntry | null> {
  if (!oldByDir || oldByDir.size === 0) return null;
  const prev = oldByDir.get(dir.toLowerCase());
  if (!prev) return null;
  let st: import('node:fs').Stats;
  try {
    st = await fsp.stat(path.join(dir, '_meta.json'));
  } catch {
    return null; // _meta.json 消失/不可访问，走完整读取让其自然判空
  }
  if (canReuseEntry(prev, { mtimeMs: st.mtimeMs, metaSize: st.size })) {
    return { ...prev, categoryDir: cat };
  }
  return null;
}

/** 并发解析候选目录，优先复用指纹未变的上次条目（增量核心） */
async function readEntriesWithReuse(
  dirs: { dir: string; folder: string; cat: string }[],
  oldByDir: Map<string, LocalSkillIndexEntry> | null,
  concurrency: number
): Promise<(LocalSkillIndexEntry | null)[]> {
  return runPool(dirs, concurrency, async (d) => {
    const reused = await reuseIfUnchanged(d.dir, oldByDir, d.cat);
    if (reused) return reused;
    return readSkillEntry(d.dir, d.folder, d.cat);
  });
}

async function buildLocalIndex(
  root: string,
  prevEntries?: LocalSkillIndexEntry[]
): Promise<LocalSkillIndexEntry[]> {
  const entries: LocalSkillIndexEntry[] = [];
  const seenDir = new Set<string>();
  const push = (e: LocalSkillIndexEntry | null) => {
    if (!e) return;
    const key = e.dir.toLowerCase();
    if (seenDir.has(key)) return;
    seenDir.add(key);
    entries.push(e);
  };
  // 增量索引：按目录建上次条目映射，供指纹未变时复用
  const oldByDir = new Map<string, LocalSkillIndexEntry>();
  if (Array.isArray(prevEntries)) {
    for (const prev of prevEntries) {
      if (prev && typeof prev.dir === 'string') oldByDir.set(prev.dir.toLowerCase(), prev);
    }
  }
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
    const part = await readEntriesWithReuse(dirs, oldByDir, 48);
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

    const dirs = skillDirs.map((folder) => ({
      folder,
      dir: path.join(catPath, folder),
      cat,
    }));
    const part = await readEntriesWithReuse(dirs, oldByDir, 48);
    for (const p of part) push(p);
  }

  // 平铺技能：{root}/{技能}（单技能安装无分类）
  const flatDirs = categoryDirs
    .filter((name) => name !== '.downloads')
    .map((folder) => ({ folder, dir: path.join(root, folder), cat: '' }));
  const flatPart = await readEntriesWithReuse(flatDirs, oldByDir, 48);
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

  let frontier: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  const visited = new Set<string>([rootLow]);
  const candidates: { dir: string; cat: string }[] = [];

  interface Scanned {
    node: { dir: string; depth: number };
    dirs: string[];
    isSkill: boolean;
  }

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
  // 走增量：指纹未变的目录复用上次条目。
  const firstPass = await readEntriesWithReuse(
    candidates.map((c) => ({ dir: c.dir, folder: path.basename(c.dir), cat: c.cat })),
    oldByDir,
    96
  );
  const misses: { dir: string; cat: string; depth: number }[] = [];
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
        return [] as { dir: string; cat: string }[];
      }
      return list
        .filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name.toLowerCase()))
        .map((d) => ({ dir: path.join(m.dir, d.name), cat: path.basename(m.dir) }));
    });
    const flat = deeper.flat();
    const secondPass = await readEntriesWithReuse(
      flat.map((c) => ({ dir: c.dir, folder: path.basename(c.dir), cat: c.cat })),
      oldByDir,
      48
    );
    for (const p3 of secondPass) push(p3);
  }

  return entries;
}

/** 索引缓存文件（落盘，避免每次启动重扫 4 万目录）
 *  缓存版本统一由 local-index-refresh.LOCAL_INDEX_VERSION 定义。 */

function indexCacheFile(): string {
  try {
    return path.join(app.getPath('userData'), 'workbuddy-local-index.json');
  } catch {
    return path.join(os.tmpdir(), 'workbuddy-local-index.json');
  }
}

type LocalIndexSnapshot = LocalIndexCache;

/** 读正式索引（root 必须匹配，否则视为无索引） */
async function readDiskIndex(root: string): Promise<LocalIndexSnapshot | null> {
  const data = await readJsonFile<{
    version?: number;
    root?: string;
    builtAt?: number;
    entries?: LocalSkillIndexEntry[];
  }>(indexCacheFile());
  if (!data || typeof data.root !== 'string') return null;
  if (!isCompleteLocalIndex<LocalSkillIndexEntry>(data, { root })) return null;
  return { root, builtAt: data.builtAt as number, entries: data.entries as LocalSkillIndexEntry[] };
}

/** 读正式索引（不校验 root，供启动时判断「上次索引」用） */
async function readAnyDiskIndex(): Promise<LocalIndexSnapshot | null> {
  const data = await readJsonFile<{
    version?: number;
    root?: string;
    builtAt?: number;
    entries?: LocalSkillIndexEntry[];
  }>(indexCacheFile());
  if (!data || typeof data.root !== 'string') return null;
  if (!isCompleteLocalIndex<LocalSkillIndexEntry>(data, { root: data.root })) return null;
  return {
    root: data.root,
    builtAt: data.builtAt as number,
    entries: data.entries as LocalSkillIndexEntry[],
  };
}

/**
 * 双缓冲写：所有写操作串行，避免「启动后台刷新」与「手动重新扫描」同时写
 * 同一个 staging 文件，旧快照最后覆盖完整版。
 */
let indexWriteChain: Promise<void> = Promise.resolve();

async function writeDiskIndex(cache: LocalIndexSnapshot): Promise<void> {
  indexWriteChain = indexWriteChain.catch(() => undefined).then(async () => {
    try {
      await fsp.mkdir(path.dirname(indexCacheFile()), { recursive: true });
      await replaceLocalIndexFile<LocalSkillIndexEntry>(indexCacheFile(), cache, {
        writeFile: (file, data, encoding) =>
          fsp.writeFile(file, data, { encoding: encoding as BufferEncoding }),
        rename: (from, to) => fsp.rename(from, to),
      });
    } catch (error) {
      // 写入失败不影响主流程，旧索引继续可用
      console.warn('[local-index] 索引落盘失败，保留上一次索引:', error);
    }
  });
  return indexWriteChain;
}

/** 所有「重建」任务串行：启动后台刷新与手动扫描互不踩踏 */
let indexBuildChain: Promise<unknown> = Promise.resolve();

function enqueueIndexBuild<T>(task: () => Promise<T>): Promise<T> {
  const run = indexBuildChain.then(task, task);
  indexBuildChain = run.then(() => undefined, () => undefined);
  return run;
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

  return enqueueIndexBuild(async () => {
    // 排队期间可能已被启动刷新/另一次扫描重建，重新确认再决定是否真扫
    if (!force) {
      const disk = await readDiskIndex(root);
      if (disk) {
        localIndexCache = disk;
        return disk.entries;
      }
    }
    const prev = await readDiskIndex(root);
    const entries = await buildLocalIndex(root, prev?.entries);
    const snapshot: LocalIndexSnapshot = { root, builtAt: Date.now(), entries };
    await writeDiskIndex(snapshot);
    if (!localIndexCache || localIndexCache.root === root) localIndexCache = snapshot;
    return entries;
  });
}

/**
 * 启动时后台刷新：沿用「上次索引」的 root 重建，当天已完成则不重复。
 * 全程不阻塞窗口；重建失败时旧索引原封不动。
 */
export async function refreshLocalIndexOnStartup(): Promise<void> {
  const last = await readAnyDiskIndex();
  if (!last) return; // 首次安装没有上次索引，交给首次进入页面时常规扫描
  if (!needsStartupRebuild(last, { now: Date.now(), root: last.root })) return;

  await enqueueIndexBuild(async () => {
    // 排队期间可能已被扫描重建，二次检查
    const latest = await readAnyDiskIndex();
    if (latest && !needsStartupRebuild(latest, { now: Date.now(), root: last.root })) {
      if (!localIndexCache) localIndexCache = latest;
      return;
    }
    const entries = await buildLocalIndex(last.root, last.entries);
    if (entries.length === 0) return; // 空结果不覆盖旧索引
    const snapshot: LocalIndexSnapshot = { root: last.root, builtAt: Date.now(), entries };
    await writeDiskIndex(snapshot);
    if (!localIndexCache || localIndexCache.root === last.root) localIndexCache = snapshot;
  });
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
function aggregateCategories(entries: LocalSkillIndexEntry[]): {
  category: string;
  count: number;
}[] {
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
      choices?: { message?: { content?: string } }[];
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
    async (_e, payload?: {
      pageNum?: number;
      pageSize?: number;
      categories?: string[];
      sortBy?: string;
      keyword?: string;
    }) => {
      const cats = Array.isArray(payload?.categories) ? payload!.categories! : undefined;
      const sortBy = typeof payload?.sortBy === 'string' && payload!.sortBy!.trim() !== ''
        ? payload!.sortBy!.trim()
        : undefined;
      const keyword = typeof payload?.keyword === 'string' && payload!.keyword!.trim() !== ''
        ? payload!.keyword!.trim()
        : undefined;
      return listSkills(payload?.pageNum ?? 1, payload?.pageSize ?? 50, cats, sortBy, keyword);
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
    async (e, payload?: { skillId?: string; rootDir?: string; categoryDir?: string; version?: string; categories?: string[] }) => {
      if (!payload?.skillId) throw new Error('缺少技能 ID');
      const root = normalizeRoot(payload.rootDir);
      return downloadSkill(payload.skillId, root, payload.categoryDir, payload.version, payload.categories, {
        onProgress: createDownloadReporter(e),
      });
    }
  );

  /**
   * 适配安装：把技能下载后，按目标 Agent 的规范用 AI 改写正文，落到 {统一根}/{agentDir}/ 下。
   * 目标为 WorkBuddy 时等价于普通安装（不 AI 改写）。AI 失败时回退为原样复制，并在返回里带 warning。
   */
  ipcMain.handle(
    'workbuddy:adaptInstall',
    async (
      e,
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
      const onProgress = createDownloadReporter(e);
      // 目标为 WorkBuddy 原生格式：直接按普通安装落盘到 workbuddy 子目录
      if (!target.needsAdapt) {
        const root = normalizeRoot(payload.rootDir);
        const dl = await downloadSkill(
          payload.skillId,
          root,
          payload.categoryDir,
          payload.version,
          payload.categories,
          { onProgress }
        );
        return { dir: dl.dir, adapted: false, entryFile: 'SKILL.md', warning: undefined as string | undefined };
      }
      // 其它 Agent：先下载到 workbuddy 子目录作源，再复制 + AI 改写到目标 Agent 子目录
      const wbRoot = normalizeRoot(payload.rootDir);
      const source = await downloadSkill(
        payload.skillId,
        wbRoot,
        payload.categoryDir,
        payload.version,
        payload.categories,
        { onProgress }
      );
      const res = await installToAgent(source.dir, unifiedRoot, categoryDir, payload.skillId, target, payload.ai || {});
      return res;
    }
  );

  /**
   * 枚举商城技能全量清单（可选按分类）。
   * 不传分类时按 15 个分类分片枚举后去重（突破单次 10000 上限），结果当日缓存。
   */
  ipcMain.handle(
    'workbuddy:enumerateAll',
    async (e, payload?: { categories?: string[]; force?: boolean; rootDir?: string }) => {
      const cats = Array.isArray(payload?.categories)
        ? (payload!.categories as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        : undefined;
      const rootDir = payload?.rootDir?.trim() ? normalizeRoot(payload.rootDir) : undefined;
      const catalog = await enumerateAllSkills(cats?.length ? cats : undefined, {
        force: payload?.force === true,
        rootDir,
        onProgress: (done, total, label) => {
          if (e.sender.isDestroyed()) return;
          e.sender.send('workbuddy:catalogProgress', { done, total, label });
        },
      });
      return {
        total: catalog.skills.length,
        skills: catalog.skills,
        saturated: catalog.saturated,
        cached: catalog.cached,
        elapsedMs: catalog.elapsedMs,
      };
    }
  );

  /** 读取共享下载进度（Z 盘 .wb-sync）：已完成/本机完成/正在被其它电脑下载 */
  ipcMain.handle('workbuddy:syncStats', async (_e, payload?: { rootDir?: string }) => {
    const root = payload?.rootDir?.trim() ? normalizeRoot(payload.rootDir) : defaultSkillRoot();
    return readSyncStats(root);
  });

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
    async (
      e,
      payload?: { rootDir?: string; category?: string; concurrency?: number; rate?: string }
    ) => {
      const unified = payload?.rootDir;
      if (!unified || !unified.trim()) throw new Error('请先在设置中配置技能根目录');
      return installAllSkills(e, {
        rootDir: normalizeRoot(unified),
        category: payload?.category,
        concurrency: payload?.concurrency,
        rate: payload?.rate,
      });
    }
  );

  /** 批量下载（顺序 + 并发 2，逐条返回结果，支持断点续传） */
  ipcMain.handle(
    'workbuddy:batchInstall',
    async (
      e,
      payload?: { skillIds?: unknown; rootDir?: string; concurrency?: number; rate?: string }
    ) => {
      const ids = Array.isArray(payload?.skillIds)
        ? (payload!.skillIds as unknown[])
            .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
            .slice(0, 500)
        : [];
      if (ids.length === 0) throw new Error('请至少选择一个技能');
      const root = normalizeRoot(payload?.rootDir);
      const concurrency = Math.max(1, Math.min(Number(payload?.concurrency) || 2, 6));
      applyRatePreset(payload?.rate);

      // 指纹去重：批量前建索引，同 skillId 同版本/同 pkgHash 跳过
      const index = await buildFingerprintIndex([root, normalizeRoot()]);
      // 共享流水 + 占用声明：多台电脑同时批量下载时同样不会重复下
      const ledger = await readDoneLedger(root);
      const doneHandle = await openDoneLedger(root);

      const done: { skillId: string; dir: string; files: number; resumedFrom: number }[] = [];
      const failed: { skillId: string; error: string }[] = [];
      const skipped: string[] = [];
      let cursor = 0;
      const reportTick = createDownloadReporter(e);

      /** 每条结束都推一次，前端据此画真实进度条（并发下计数仍按完成条数走） */
      const report = (skillId: string, ok: boolean, error?: string) => {
        if (e.sender.isDestroyed()) return;
        e.sender.send('workbuddy:batchProgress', {
          completed: done.length + failed.length + skipped.length,
          total: ids.length,
          skillId,
          ok,
          error,
          skipped: skipped.includes(skillId),
        });
      };

      const relDir = (abs: string) => {
        const r = path.relative(root, abs);
        return r && !r.startsWith('..') ? r.replace(/\\/g, '/') : abs;
      };

      const worker = async () => {
        while (true) {
          const i = cursor++;
          if (i >= ids.length) return;
          const id = ids[i];
          try {
            if (ledger.has(fpKey(id))) {
              skipped.push(id);
              report(id, true);
              continue;
            }
            const hit = index.get(fpKey(id));
            if (hit && hit.pkgHash) {
              skipped.push(id);
              report(id, true);
              continue;
            }
            if (!(await claimSkill(root, id))) {
              skipped.push(id); // 别的电脑正在下
              report(id, true);
              continue;
            }
            try {
              const r = await downloadSkill(id, root, undefined, undefined, undefined, {
                onProgress: reportTick,
              });
              index.set(fpKey(id), { version: '', pkgHash: r.pkgHash, dir: r.dir });
              done.push({ skillId: id, dir: r.dir, files: r.files.length, resumedFrom: r.resumedFrom });
              await appendDoneLedger(
                root,
                { i: id, v: '', h: r.pkgHash, d: relDir(r.dir) },
                doneHandle
              );
              ledger.set(fpKey(id), { i: id, h: r.pkgHash });
            } finally {
              await releaseClaim(root, id);
            }
            report(id, true);
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            failed.push({ skillId: id, error });
            report(id, false, error);
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
      } finally {
        await doneHandle?.close().catch(() => undefined);
      }
      return { total: ids.length, ok: done.length, skipped: skipped.length, failed, done };
    }
  );

  /** 清理未完成的分片缓存（含续传旁注） */
  ipcMain.handle('workbuddy:clearPartials', async (_e, payload?: { rootDir?: string }) => {
    const root = payload?.rootDir ? normalizeRoot(payload.rootDir) : defaultSkillRoot();
    // 分片可能落在 {root}/.downloads（无 skill 层）或 {root}/skill/.downloads（有 skill 层）
    const dirs = [path.join(root, '.downloads'), path.join(root, 'skill', '.downloads')];
    let removed = 0;
    for (const dir of dirs) {
      try {
        const files = await fsp.readdir(dir);
        for (const f of files) {
          // 分片本体 *.zip.part 及其旁注 *.zip.part.json 一并清理
          if (f.endsWith('.part') || f.endsWith('.part.json')) {
            await fsp.rm(path.join(dir, f), { force: true });
            if (f.endsWith('.part')) removed++;
          }
        }
      } catch {
        /* 目录不存在即无残留 */
      }
    }
    return { removed };
  });

  /**
   * 鉴权状态：给出「当前会用哪个账号」+ 本机共有几个可用账号。
   * 当前账号登录态坏了但还有别的可用账号时，ok 仍为 true，
   * 只在 warning 里说明「已自动跳过哪个账号」，不再整个商城报错。
   */
  ipcMain.handle('workbuddy:authStatus', async () => {
    try {
      const all = listAccounts();
      const usable = all.filter((a) => a.healthy);
      const bad = all.filter((a) => !a.healthy);
      const active = usable[0];
      if (!active) {
        const reason = bad.length
          ? `本机 ${bad.length} 个 WorkBuddy 账号登录态都已失效（${
              bad.find((b) => b.needsRelogin)?.reason || '需重新登录'
            }），请在 WorkBuddy 中重新登录后重试`
          : '';
        return {
          ok: false,
          email: '',
          nickname: '',
          domain: '',
          expiresAt: null,
          accountId: '',
          totalAccounts: all.length,
          usableAccounts: 0,
          error: reason || '未检测到可用的 WorkBuddy 登录态，请先登录 WorkBuddy',
        };
      }
      const skippedNote = bad.length
        ? `已自动跳过 ${bad.length} 个失效账号（${bad
            .slice(0, 2)
            .map((b) => b.nickname)
            .join('、')}${bad.length > 2 ? ' 等' : ''}）`
        : '';
      return {
        ok: true,
        email: active.email,
        nickname: active.nickname,
        domain: active.domain,
        expiresAt: active.expiresAt,
        accountId: active.id,
        totalAccounts: all.length,
        usableAccounts: usable.length,
        warning: skippedNote,
      };
    } catch (e) {
      return {
        ok: false,
        email: '',
        nickname: '',
        domain: '',
        expiresAt: null,
        accountId: '',
        totalAccounts: 0,
        usableAccounts: 0,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  });

  /** 本机账号清单（含健康状态），供商店页切换账号 */
  ipcMain.handle('workbuddy:accounts', async () => {
    try {
      return { accounts: listAccounts() };
    } catch (e) {
      return { accounts: [], error: e instanceof Error ? e.message : String(e) };
    }
  });

  /** 切换商城使用的账号（写本机偏好，不动配套软件的数据） */
  ipcMain.handle('workbuddy:setAccount', async (_e, payload?: { id?: string }) => {
    const id = typeof payload?.id === 'string' ? payload.id : '';
    if (!id) throw new Error('缺少账号 ID');
    const res = setActiveAccount(id);
    if (!res.ok) throw new Error(res.error || '切换账号失败');
    // 切换后立即验证：拿一次轻量请求确认真的能用
    try {
      const r = await listSkills(1, 1);
      return { ok: true, total: r.total };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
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
