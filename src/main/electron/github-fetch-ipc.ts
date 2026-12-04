/**
 * GitHub 项目抓取 IPC（主进程）
 *
 * 只负责「取数据」，不落库：数据落库由渲染进程的 githubProjectService（IndexedDB）完成。
 * 依据源项目 GithubProjectsService 的行为移植：
 * - 优先走 api.github.com（未配置 token 也能用，配额较低）
 * - 若 API 被限流 / 不可用，自动回退到网页接口（github.com 搜索页 + 仓库页 HTML 解析）
 *
 * 无需 GitHub Token 即可使用。
 */
import { ipcMain, app } from 'electron';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseGithubDate } from '../../shared/github-date';
import { GITHUB_SEARCH_PAGE_SIZE, clampSearchPage } from '../../shared/github-pagination';
import type { GithubRefreshResult } from '../../shared/types/database';
import { APP_UA_PRODUCT, browserUserAgent } from './app-user-agent';

const GITHUB_API = 'https://api.github.com';
const GITHUB_WEB = 'https://github.com';
const README_EXCERPT_LIMIT = 400;
const FETCH_INTERVAL_MS = 250;
const REQUEST_TIMEOUT_MS = 20_000;

/** 与渲染进程共享的草稿结构（字段与 database.ts 的 GithubProject 对齐） */
export interface GithubDraft {
  ownerRepo: string;
  name: string;
  titleZh: string;
  url: string;
  description: string;
  summary: string;
  summarySource: 'ai' | 'github' | 'readme' | 'manual';
  tags: string[];
  stars: number;
  forks: number;
  license: string | null;
  language: string | null;
  topics: string[];
  archived: boolean;
  homepage: string | null;
  readmeExcerpt: string;
  hasSkill: boolean;
  /** GitHub 仓库最后一次代码推送时间（pushed_at）；未知为 null */
  pushedAt: Date | null;
  existing?: boolean;
  error?: string;
}

interface RepoInfo {
  ownerRepo: string;
  name: string;
  url: string;
  description: string;
  stars: number;
  forks: number;
  license: string | null;
  language: string | null;
  topics: string[];
  archived: boolean;
  homepage: string | null;
  pushedAt: Date | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function buildHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `${APP_UA_PRODUCT}-GithubProjects`,
  };
  if (token && token.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

/** 带超时的 fetch */
async function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 解析用户输入：支持完整 URL、owner/repo、git 地址 */
function parseRepoInput(input: string): { owner: string; repo: string; ownerRepo: string } | null {
  const text = input.trim().replace(/\.git$/i, '');
  if (!text) return null;

  const urlMatch = text.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+)/i);
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      ownerRepo: `${urlMatch[1]}/${urlMatch[2]}`.toLowerCase(),
    };
  }
  const shortMatch = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!shortMatch) return null;
  return {
    owner: shortMatch[1],
    repo: shortMatch[2],
    ownerRepo: `${shortMatch[1]}/${shortMatch[2]}`.toLowerCase(),
  };
}

/** README → 首段纯文本摘要 */
function stripReadme(readme: string): string {
  return readme
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        !(
          !line ||
          line.startsWith('<!--') ||
          /^!\[[^\]]*\]\([^)]*\)$/.test(line) ||
          /^\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)$/.test(line) ||
          /^<[^>]+>$/.test(line) ||
          /^#{1,6}\s*$/.test(line)
        )
    )
    .join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, README_EXCERPT_LIMIT);
}

// ─── API 通道 ───────────────────────────────────────────────────────────────

async function apiRepo(owner: string, repo: string, token?: string): Promise<RepoInfo> {
  const resp = await fetchWithTimeout(`${GITHUB_API}/repos/${owner}/${repo}`, {
    headers: buildHeaders(token),
  });
  if (resp.status === 404) throw new Error('仓库不存在或不可访问');
  if (resp.status === 403 || resp.status === 429) {
    throw new Error('API_RATE_LIMITED');
  }
  if (!resp.ok) throw new Error(`GitHub API 返回 ${resp.status}`);

  const data = (await resp.json()) as Record<string, unknown>;
  const topics = Array.isArray(data.topics) ? (data.topics as string[]) : [];
  const licenseObj = data.license as { spdx_id?: string; name?: string } | null;
  const fullName = String(data.full_name ?? `${owner}/${repo}`);

  return {
    ownerRepo: fullName.toLowerCase(),
    name: String(data.name ?? repo),
    url: String(data.html_url ?? `${GITHUB_WEB}/${fullName}`),
    description: String(data.description ?? '').trim(),
    stars: Number(data.stargazers_count ?? 0),
    forks: Number(data.forks_count ?? 0),
    license: licenseObj?.spdx_id ?? licenseObj?.name ?? null,
    language: (data.language as string | null) ?? null,
    topics: topics.slice(0, 12),
    archived: data.archived === true,
    homepage: (data.homepage as string | null) || null,
    pushedAt: parseGithubDate(data.pushed_at),
  };
}

async function apiReadme(owner: string, repo: string): Promise<string> {
  try {
    const resp = await fetchWithTimeout(`${GITHUB_API}/repos/${owner}/${repo}/readme`, {
      headers: buildHeaders(),
    });
    if (!resp.ok) return '';
    const data = (await resp.json()) as { content?: string };
    if (!data.content) return '';
    return Buffer.from(data.content, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

async function apiHasSkill(owner: string, repo: string): Promise<boolean> {
  try {
    const resp = await fetchWithTimeout(`${GITHUB_API}/repos/${owner}/${repo}/contents/`, {
      headers: buildHeaders(),
    });
    if (!resp.ok) return false;
    const data = (await resp.json()) as unknown;
    return Array.isArray(data)
      ? data.some((item) => String((item as { name?: string }).name ?? '').toUpperCase() === 'SKILL.MD')
      : false;
  } catch {
    return false;
  }
}

// ─── 网页接口回退（无需 token）───────────────────────────────────────────────

/** 从仓库 HTML 页面解析元数据（回退方案） */
async function webRepo(owner: string, repo: string): Promise<RepoInfo> {
  const url = `${GITHUB_WEB}/${owner}/${repo}`;
  const resp = await fetchWithTimeout(url, {
    headers: { 'User-Agent': browserUserAgent() },
  });
  if (resp.status === 404) throw new Error('仓库不存在或不可访问');
  if (!resp.ok) throw new Error(`GitHub 页面返回 ${resp.status}`);
  const html = await resp.text();

  const pick = (re: RegExp): string => {
    const m = html.match(re);
    return m ? m[1] : '';
  };

  const description =
    pick(/<meta\s+name="description"\s+content="([^"]*)"/i) ||
    pick(/<p class="f4 my-3">([\s\S]*?)<\/p>/i).replace(/<[^>]+>/g, '').trim();

  const stars = Number(pick(/id="repo-stars-counter-star"[^>]*title="([\d,]+)"/i).replace(/,/g, '')) || 0;
  const forks = Number(pick(/id="repo-network-counter"[^>]*title="([\d,]+)"/i).replace(/,/g, '')) || 0;

  const language = pick(/itemprop="programmingLanguage">([^<]+)</i).trim() || null;
  const topics = Array.from(html.matchAll(/data-octo-dimensions="topic:([^"]+)"/g)).map((m) => m[1]);

  return {
    ownerRepo: `${owner}/${repo}`.toLowerCase(),
    name: repo,
    url,
    description: description.replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim(),
    stars,
    forks,
    license: pick(/<a[^>]*href="[^"]*\/blob\/[^"]*LICENSE[^"]*"[^>]*>([^<]+)</i).trim() || null,
    language,
    topics: topics.slice(0, 12),
    archived: /This repository has been archived/i.test(html),
    homepage: null,
    // 网页回退：仓库页的 <relative-time datetime="..."> 第一个通常是最新 commit 时间
    pushedAt: parseGithubDate(pick(/<relative-time[^>]*\bdatetime="([^"]+)"/i)),
  };
}

/** 网页方式取 README（raw 通道） */
async function webReadme(owner: string, repo: string): Promise<string> {
  for (const branch of ['main', 'master']) {
    for (const file of ['README.md', 'readme.md', 'README.MD']) {
      try {
        const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${file}`;
        const resp = await fetchWithTimeout(raw);
        if (resp.ok) {
          const text = await resp.text();
          if (text && !text.startsWith('404:')) return text;
        }
      } catch {
        /* 继续尝试下一个 */
      }
    }
  }
  return '';
}

/** 网页方式检测 SKILL.md */
async function webHasSkill(owner: string, repo: string): Promise<boolean> {
  for (const branch of ['main', 'master']) {
    try {
      const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/SKILL.md`;
      const resp = await fetchWithTimeout(raw);
      if (resp.ok) return true;
    } catch {
      /* 继续 */
    }
  }
  return false;
}

// ─── 组合：单个仓库 → 草稿 ──────────────────────────────────────────────────

async function draftFromRepo(
  owner: string,
  repo: string,
  ownerRepo: string
): Promise<GithubDraft> {
  let info: RepoInfo;
  try {
    info = await apiRepo(owner, repo);
  } catch (error) {
    // API 限流或无权限时回退网页接口
    if (error instanceof Error && error.message === 'API_RATE_LIMITED') {
      info = await webRepo(owner, repo);
    } else {
      throw error;
    }
  }

  let readme = '';
  let hasSkill = false;
  try {
    readme = await apiReadme(owner, repo);
    hasSkill = await apiHasSkill(owner, repo);
    if (!readme) readme = await webReadme(owner, repo);
    if (!hasSkill) hasSkill = await webHasSkill(owner, repo);
  } catch {
    if (!readme) readme = await webReadme(owner, repo).catch(() => '');
  }

  const excerpt = stripReadme(readme);
  return {
    ownerRepo,
    name: info.name || repo,
    titleZh: '',
    url: info.url,
    description: info.description,
    summary: info.description || excerpt.slice(0, 120),
    summarySource: 'github',
    tags: info.topics.slice(0, 8),
    stars: info.stars,
    forks: info.forks,
    license: info.license,
    language: info.language,
    topics: info.topics,
    archived: info.archived,
    homepage: info.homepage,
    readmeExcerpt: excerpt,
    hasSkill,
    pushedAt: info.pushedAt,
    existing: false,
  };
}

function emptyDraft(ownerRepo: string, name: string, error?: string): GithubDraft {
  return {
    ownerRepo,
    name,
    titleZh: '',
    url: `${GITHUB_WEB}/${ownerRepo}`,
    description: '',
    summary: '',
    summarySource: 'github',
    tags: [],
    stars: 0,
    forks: 0,
    license: null,
    language: null,
    topics: [],
    archived: false,
    homepage: null,
    readmeExcerpt: '',
    hasSkill: false,
    pushedAt: null,
    existing: false,
    error,
  };
}

/** 批量按链接抓取 */
async function fetchDrafts(inputs: string[]): Promise<GithubDraft[]> {
  const parsed = inputs
    .map((item) => parseRepoInput(item))
    .filter((item): item is NonNullable<ReturnType<typeof parseRepoInput>> => Boolean(item));

  const unique = new Map(parsed.map((item) => [item.ownerRepo, item]));
  const drafts: GithubDraft[] = [];

  for (const repo of unique.values()) {
    try {
      drafts.push(await draftFromRepo(repo.owner, repo.repo, repo.ownerRepo));
    } catch (error) {
      drafts.push(
        emptyDraft(
          repo.ownerRepo,
          repo.repo,
          error instanceof Error ? error.message : String(error)
        )
      );
    }
    await sleep(FETCH_INTERVAL_MS);
  }
  return drafts;
}

// ─── 搜索（自然语言 → GitHub 搜索）─────────────────────────────────────────

/** 把自然语言条件转成 GitHub 搜索 q 参数（规则解析，无需 AI） */
function buildSearchQuery(text: string): string {
  const now = new Date();
  const toDate = (d: Date) => d.toISOString().slice(0, 10);
  const qualifiers: string[] = [];

  const thousand = text.match(/(?:至少|最少|超过|大于|不少于)?\s*(\d+(?:\.\d+)?)\s*[Kk千]\b/);
  const plain = text.match(
    /(?:至少|最少|超过|大于|不少于)?\s*(\d{3,})\s*(?:以上|多)?\s*(?:点赞|星|star|stars)?\b/i
  );
  if (thousand) {
    qualifiers.push(`stars:>=${Math.round(Number(thousand[1]) * 1000)}`);
  } else if (plain) {
    qualifiers.push(`stars:>=${Number(plain[1])}`);
  }

  if (/半年|6\s*个月/.test(text)) {
    const since = new Date(now);
    since.setMonth(since.getMonth() - 6);
    qualifiers.push(`pushed:>${toDate(since)}`);
  } else if (/一年|1\s*年|12\s*个月/.test(text)) {
    const since = new Date(now);
    since.setFullYear(since.getFullYear() - 1);
    qualifiers.push(`pushed:>${toDate(since)}`);
  } else {
    const months = text.match(/最近\s*(\d+)\s*个月/);
    if (months) {
      const since = new Date(now);
      since.setMonth(since.getMonth() - Number(months[1]));
      qualifiers.push(`pushed:>${toDate(since)}`);
    }
  }

  const language = text.match(/(?:用|编写|语言是?|language)\s*[:：]?\s*([A-Za-z+#]{2,})/i);
  if (language) qualifiers.push(`language:${language[1]}`);

  const cleaned = text
    .replace(/帮我(?:查|搜索|找|看看)(?:一下)?/g, ' ')
    .replace(/有没有/g, ' ')
    .replace(/开源(?:的|项目)?/g, ' ')
    .replace(/最近(?:半年|一年|\d+\s*个月)?/g, ' ')
    .replace(/有更新/g, ' ')
    .replace(/点赞(?:高|多)?/g, ' ')
    .replace(
      /(?:至少|最少|超过|大于|不少于)\s*\d+(?:\.\d+)?\s*[Kk千]?(?:以上|多)?\s*(?:点赞|星|star|stars)?/gi,
      ' '
    )
    .replace(/[，。、！？!?.,;；:：“”‘’（）()[\]【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return [cleaned, ...qualifiers].filter(Boolean).join(' ');
}

async function searchRepos(
  query: string,
  perPage = 100,
  token?: string,
  raw = false,
  page = 1
): Promise<{ query: string; totalCount: number; items: GithubDraft[]; page: number }> {
  const keyword = query.trim();
  if (!keyword) throw new Error('请输入搜索内容');

  // raw=true 时跳过规则解析（LLM 已生成标准 GitHub 查询串）
  const q = raw ? keyword : buildSearchQuery(keyword) || keyword;
  // GitHub Search API：单页最多 100 条，最多返回前 1000 条（10 页）
  const limit = Math.max(1, Math.min(Math.trunc(perPage) || GITHUB_SEARCH_PAGE_SIZE, GITHUB_SEARCH_PAGE_SIZE));
  const pageNo = clampSearchPage(page);

  let resp: Response;
  try {
    resp = await fetchWithTimeout(
      `${GITHUB_API}/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${limit}&page=${pageNo}`,
      { headers: buildHeaders(token) }
    );
  } catch (e) {
    throw new Error(`网络请求失败：${e instanceof Error ? e.message : String(e)}`);
  }

  if (resp.status === 422) throw new Error('搜索条件无法被 GitHub 识别，请换一种描述方式');
  if (resp.status === 403 || resp.status === 429) {
    // 未带 token 时搜索配额很低（10 次/分钟），提示稍后再试
    throw new Error('GitHub 搜索请求过于频繁（未使用 Token 时限制较严），请稍等片刻再试');
  }
  if (!resp.ok) throw new Error(`GitHub 搜索返回 ${resp.status}`);

  const data = (await resp.json()) as {
    total_count?: number;
    items?: Array<Record<string, unknown>>;
  };

  const items = (data.items ?? []).map((item): GithubDraft => {
    const fullName = String(item.full_name ?? '');
    const name = fullName.split('/')[1] ?? fullName;
    const topics = Array.isArray(item.topics) ? (item.topics as string[]) : [];
    const licenseObj = item.license as { spdx_id?: string; name?: string } | null;
    const description = String(item.description ?? '').trim();
    return {
      ownerRepo: fullName.toLowerCase(),
      name: item.name ? String(item.name) : name || fullName,
      titleZh: '',
      url: String(item.html_url ?? `${GITHUB_WEB}/${fullName}`),
      description,
      summary: description,
      summarySource: 'github',
      tags: topics.slice(0, 8),
      stars: Number(item.stargazers_count ?? 0),
      forks: Number(item.forks_count ?? 0),
      license: licenseObj?.spdx_id ?? licenseObj?.name ?? null,
      language: (item.language as string | null) ?? null,
      topics: topics.slice(0, 12),
      archived: item.archived === true,
      homepage: (item.homepage as string | null) || null,
      readmeExcerpt: '',
      hasSkill: false,
      pushedAt: parseGithubDate(item.pushed_at),
      existing: false,
    };
  });

  return {
    query: q,
    totalCount: Number(data.total_count ?? items.length),
    items,
    page: pageNo,
  };
}

/**
 * 一键更新：只刷新卡片上显示的元数据（GET /repos），不下载 README / SKILL.md / 项目内容。
 * - 逐条请求、逐条捕获错误：单个仓库 404/限流/网络失败不影响整批。
 * - 不做网页回退：回退需抓整页 HTML，违背「只更新元数据」的约束。
 * - token 可选：带 token 走 5000 次/小时配额，不带则 60 次/小时。
 */
async function refreshRepoMetadatas(
  inputs: string[],
  token?: string
): Promise<GithubRefreshResult[]> {
  const parsed = inputs
    .map((item) => parseRepoInput(item))
    .filter((item): item is NonNullable<ReturnType<typeof parseRepoInput>> => Boolean(item));

  const unique = new Map(parsed.map((item) => [item.ownerRepo, item]));
  const results: GithubRefreshResult[] = [];

  for (const repo of unique.values()) {
    try {
      const info = await apiRepo(repo.owner, repo.repo, token);
      results.push({
        ownerRepo: repo.ownerRepo,
        ok: true,
        data: {
          ownerRepo: info.ownerRepo,
          stars: info.stars,
          forks: info.forks,
          pushedAt: info.pushedAt,
          description: info.description,
          language: info.language,
          license: info.license,
          topics: info.topics,
          archived: info.archived,
          homepage: info.homepage,
        },
      });
    } catch (error) {
      results.push({
        ownerRepo: repo.ownerRepo,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await sleep(FETCH_INTERVAL_MS);
  }
  return results;
}

export function registerGithubFetchIpcHandlers(): void {
  ipcMain.handle('github:fetchDrafts', async (_e, payload?: { inputs?: unknown }) => {
    if (!payload || !Array.isArray(payload.inputs)) {
      throw new Error('需要提供 inputs 数组');
    }
    const inputs = payload.inputs
      .filter((item): item is string => typeof item === 'string')
      .slice(0, 50);
    if (inputs.length === 0) throw new Error('请粘贴至少一个 GitHub 链接');
    return fetchDrafts(inputs);
  });

  ipcMain.handle(
    'github:searchRepos',
    async (_e, payload?: { query?: unknown; perPage?: unknown; token?: unknown; raw?: unknown; page?: unknown }) => {
      if (!payload || typeof payload.query !== 'string') throw new Error('请输入搜索内容');
      const perPage = typeof payload.perPage === 'number' ? payload.perPage : undefined;
      const token = typeof payload.token === 'string' ? payload.token : undefined;
      const raw = payload.raw === true;
      const page = typeof payload.page === 'number' ? payload.page : undefined;
      return searchRepos(payload.query, perPage, token, raw, page);
    }
  );

  /** 一键更新：只刷新卡片元数据，不下载项目内容 */
  ipcMain.handle(
    'github:refreshRepos',
    async (_e, payload?: { inputs?: unknown; token?: unknown }) => {
      if (!payload || !Array.isArray(payload.inputs)) {
        throw new Error('需要提供 inputs 数组');
      }
      const inputs = payload.inputs
        .filter((item): item is string => typeof item === 'string')
        .slice(0, 50);
      if (inputs.length === 0) throw new Error('请提供至少一个 GitHub 仓库');
      const token = typeof payload.token === 'string' && payload.token.trim()
        ? payload.token.trim()
        : undefined;
      return refreshRepoMetadatas(inputs, token);
    }
  );

  /**
   * 读取随包分发的旧版（PromptHub）GitHub 数据，供一次性迁移
   * 资源位置：开发态 <root>/resources/legacy，打包后 process.resourcesPath/legacy
   */
  ipcMain.handle('github:readLegacyData', async () => {
    const candidates = [
      path.join(process.resourcesPath, 'legacy', 'legacy-github.json'),
      path.join(app.getAppPath(), 'resources', 'legacy', 'legacy-github.json'),
      path.join(__dirname, '..', '..', '..', 'resources', 'legacy', 'legacy-github.json'),
    ];
    for (const file of candidates) {
      try {
        const raw = await fsp.readFile(file, 'utf8');
        const parsed = JSON.parse(raw) as {
          categories?: Array<{ name?: string; sort?: number }>;
          projects?: unknown[];
        };
        return {
          file,
          categories: Array.isArray(parsed.categories) ? parsed.categories : [],
          projects: Array.isArray(parsed.projects) ? parsed.projects : [],
        };
      } catch {
        continue;
      }
    }
    throw new Error('未找到旧版数据文件（resources/legacy/legacy-github.json）');
  });
}
