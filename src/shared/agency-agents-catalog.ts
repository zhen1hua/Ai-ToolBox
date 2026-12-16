/**
 * agency-agents 清单解析（主进程 / 渲染进程共用纯逻辑，无副作用）
 *
 * 上游项目：msitarzewski/agency-agents —— https://github.com/msitarzewski/agency-agents
 * License：MIT。此处只解析其公开的目录清单结构，不复制任何 agent 正文。
 *
 * 数据源是 GitHub 上游（Gitee 上的中文翻译版落后数月且不含英文原文，
 * 不能满足「英文原文喂 AI」的要求），因此所有下载 URL 都固定在 commitSha
 * 上，确保清单里的 blobSha 与正文逐字对应。
 */
import {
  AGENCY_AGENTS_REPO,
  AGENCY_AGENTS_RAW_BASE,
} from './agency-agents-source';

/** 一个部门（对应上游一个顶层目录） */
export interface AgencyDivision {
  id: string;
  label: string;
  icon: string;
  color: string;
}

/** 清单里的一条 agent（尚未下载正文） */
export interface AgencyAgentEntry {
  /** 稳定标识：division/role，去掉 .md 与部门前缀 */
  id: string;
  division: string;
  role: string;
  /** git tree 中的完整路径 */
  path: string;
  /** 正文 blob 的 SHA，用于精确拉取与更新比对 */
  blobSha: string;
  /** 上游文件字节数，下载前做 ≤64KB 上限判断 */
  size: number;
  /** 由文件名派生的英文显示名；真正的 name 要下载后读 frontmatter */
  nameFromPath: string;
  /** 固定到 commitSha 的 raw 下载地址 */
  sourceUrl: string;
}

/** 本地保存的清单（userData 缓存，不进安装包、不进云同步） */
export interface AgencyCatalog {
  /** 生成清单时的上游 commit SHA */
  commitSha: string;
  /**
   * 上游 /commits 接口的 ETag：下次检查更新带 If-None-Match，
   * 上游没变时返回 304——304 不消耗 GitHub 匿名配额（每 IP 每小时 60 次），
   * 走共享代理出口时经常被限流成 403，这个字段就是为省配额存在的。
   */
  commitEtag?: string;
  divisions: AgencyDivision[];
  agents: AgencyAgentEntry[];
  fetchedAt: string;
  /**
   * 这份清单属于哪个来源。仅 IPC 返回给渲染层时附带（方便译文按来源落盘），
   * 不写进缓存文件：目录本身就决定了来源，落盘再存一份只会产生不一致。
   */
  sourceId?: string;
}

interface RawTreeEntry {
  path?: unknown;
  type?: unknown;
  sha?: unknown;
  size?: unknown;
}

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]*$/;

/** 校验并解析 divisions.json；只接受安全 slug 的部门 id */
export function parseDivisions(raw: string): AgencyDivision[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('部门清单不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('部门清单格式错误');
  const bag = (parsed as Record<string, unknown>).divisions;
  if (!bag || typeof bag !== 'object' || Array.isArray(bag)) {
    throw new Error('部门清单缺少 divisions 对象');
  }
  const out: AgencyDivision[] = [];
  for (const [id, value] of Object.entries(bag as Record<string, unknown>)) {
    if (!SAFE_SEGMENT.test(id)) continue;
    if (!value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    out.push({
      id,
      label: String(v.label ?? id),
      icon: String(v.icon ?? ''),
      color: String(v.color ?? ''),
    });
  }
  if (out.length === 0) throw new Error('部门清单为空');
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** 文件名里保持大写的常见缩写，避免出现 "Ai"、"Api" 这类误写 */
const ACRONYMS = new Set([
  'ai', 'api', 'ats', 'aws', 'cli', 'cms', 'css', 'devops', 'gcp', 'gis', 'html',
  'http', 'https', 'ios', 'llm', 'ml', 'qa', 'saas', 'sdk', 'seo', 'sql', 'ui', 'ux',
]);

/**
 * 文件名派生英文显示名：academic-anthropologist → Academic Anthropologist
 *
 * 上游文件命名是 `<division>-<role>.md`，role 段本身已带部门前缀，
 * 所以 role 以 `${division}-` 开头时只取后半段，否则才补前缀——
 * 否则会出现「Engineering Engineering Code Reviewer」这种重复。
 */
export function nameFromPath(division: string, role: string): string {
  const prefix = `${division}-`;
  const base = role.startsWith(prefix) ? role.slice(prefix.length) : `${division}-${role}`;
  return base
    .split('-')
    .map((part) => {
      if (!part) return '';
      const lower = part.toLowerCase();
      if (ACRONYMS.has(lower)) return lower.toUpperCase();
      return part[0].toUpperCase() + part.slice(1);
    })
    .filter(Boolean)
    .join(' ');
}

/** 固定到 commitSha 的 raw 下载地址（保证 blobSha 与正文对应） */
export function rawAgentUrl(commitSha: string, agentPath: string): string {
  return `${AGENCY_AGENTS_RAW_BASE}/${commitSha}/${agentPath}`;
}

/**
 * 从 git tree 中筛出 agent 正文。
 * 只认「部门白名单/<文件>.md」这一层结构：
 * integrations/（转换产物）、strategy/（无 frontmatter）、examples/、scripts/
 * 以及根目录 README 等一律排除，避免把非 agent 文件当提示词导入。
 */
export function selectAgents(
  treeRaw: string,
  divisions: AgencyDivision[],
  commitSha: string
): AgencyAgentEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(treeRaw);
  } catch {
    throw new Error('Git tree 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Git tree 格式错误');
  const tree = (parsed as Record<string, unknown>).tree;
  if (!Array.isArray(tree)) throw new Error('Git tree 缺少 tree 数组');
  if ((parsed as Record<string, unknown>).truncated === true) {
    throw new Error('上游目录清单不完整（truncated），请稍后重试');
  }

  const allowed = new Set(divisions.map((d) => d.id));
  const out: AgencyAgentEntry[] = [];
  for (const item of tree as RawTreeEntry[]) {
    if (item?.type !== 'blob' || typeof item.path !== 'string') continue;
    const agentPath = item.path;
    if (agentPath.includes('..') || agentPath.startsWith('/')) continue;
    const parts = agentPath.split('/');
    if (parts.length !== 2) continue;
    const [division, file] = parts;
    if (!allowed.has(division) || !file.endsWith('.md')) continue;
    const role = file.slice(0, -3);
    if (!SAFE_SEGMENT.test(role) || typeof item.sha !== 'string') continue;

    const size = Number(item.size) || 0;
    out.push({
      id: `${division}/${role}`,
      division,
      role,
      path: agentPath,
      blobSha: item.sha,
      size,
      nameFromPath: nameFromPath(division, role),
      sourceUrl: rawAgentUrl(commitSha, agentPath),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** 组装完整清单；commitSha 用上游最新提交，size 为 0 的条目会被丢弃 */
export function buildCatalog(
  treeRaw: string,
  divisionsRaw: string,
  commitSha: string,
  fetchedAt: string = new Date().toISOString()
): AgencyCatalog {
  if (!/^[0-9a-f]{7,40}$/i.test(commitSha)) throw new Error('commit SHA 无效');
  const divisions = parseDivisions(divisionsRaw);
  const agents = selectAgents(treeRaw, divisions, commitSha).filter((a) => a.size > 0);
  if (agents.length === 0) throw new Error('清单中没有可用的 agent 正文');
  return { commitSha, divisions, agents, fetchedAt };
}

/** 本地清单是否落后于远端：SHA 不同即视为有更新（只提示，不自动覆盖） */
export function isCatalogStale(localSha: string | undefined, remoteSha: string): boolean {
  return !localSha || localSha !== remoteSha;
}

/** 上游仓库与清单接口地址，供主进程请求层使用 */
export function treeApiUrl(ref = 'main'): string {
  return `https://api.github.com/repos/${AGENCY_AGENTS_REPO}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
}

export function divisionsRawUrl(): string {
  return `${AGENCY_AGENTS_RAW_BASE}/main/divisions.json`;
}

/**
 * 中文名表地址。
 * 传入 commitSha 时固定在同一个提交上：清单里的文件名来自该提交，
 * 中文名表若取 main，上游一更新就可能对不上新文件名。
 */
export function zhNamesRawUrl(ref = 'main'): string {
  return `${AGENCY_AGENTS_RAW_BASE}/${ref}/scripts/i18n/agent-names-zh.json`;
}
