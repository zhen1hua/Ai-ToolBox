/**
 * 新来源的清单解析（纯逻辑，可单测）
 *
 * 两个来源都产出与 AgencyCatalog 同构的结构，直接复用下游的下载/解析/入库：
 * - Fabric：git tree 里 data/patterns/<slug>/system.md；分类从 slug 前缀词派生
 * - awesome-prompts：git tree 里 prompts/<name>.{md,txt}；分类从 README 的 ### 分节表格解析
 *
 * 安全边界：与现有 selectAgents 一致——路径必须安全、只取 blob、大小必须 > 0；
 * 单条解析失败跳过，不影响其余条目，更不影响其它来源。
 */
import type { AgencyAgentEntry, AgencyCatalog, AgencyDivision } from './agency-agents-catalog';

interface RawTreeEntry {
  path?: unknown;
  type?: unknown;
  sha?: unknown;
  size?: unknown;
}

const SAFE_SLUG = /^[a-z0-9][a-z0-9_-]*$/;
const SAFE_DIVISION = /^[a-z0-9][a-z0-9-]*$/;

function parseTree(treeRaw: string): RawTreeEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(treeRaw);
  } catch {
    throw new Error('Git tree 不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Git tree 格式错误');
  const bag = parsed as Record<string, unknown>;
  if (!Array.isArray(bag.tree)) throw new Error('Git tree 缺少 tree 数组');
  if (bag.truncated === true) throw new Error('上游目录清单不完整（truncated）');
  return bag.tree as RawTreeEntry[];
}

/** 下划线/连字符文件名转英文显示名：analyze_bill → Analyze Bill */
export function nameFromSlug(slug: string): string {
  return slug
    .split(/[_-]/)
    .filter(Boolean)
    .map((part) => {
      const upper = ['ai', 'api', 'llm', 'qa', 'seo', 'ui', 'ux'];
      return upper.includes(part.toLowerCase())
        ? part.toUpperCase()
        : part[0].toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/** raw 下载地址：固定到 commitSha，保证 blobSha 与正文逐字对应 */
function rawUrl(repo: string, commitSha: string, path: string): string {
  return `https://raw.githubusercontent.com/${repo}/${commitSha}/${path}`;
}

function makeEntry(
  repo: string,
  commitSha: string,
  division: string,
  path: string,
  slug: string,
  item: RawTreeEntry
): AgencyAgentEntry | null {
  if (!SAFE_DIVISION.test(division) || !SAFE_SLUG.test(slug)) return null;
  if (typeof item.sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(item.sha)) return null;
  const size = Number(item.size) || 0;
  if (size <= 0) return null;
  return {
    id: `${division}/${slug}`,
    division,
    role: slug,
    path,
    blobSha: item.sha,
    size,
    nameFromPath: nameFromSlug(slug),
    sourceUrl: rawUrl(repo, commitSha, path),
  };
}

/**
 * Fabric 分类：按 pattern 名前缀词归类（纯本地映射，不请求网络）。
 * 没有匹配前缀的归入「other」；分类数固定，避免 267 个目录变成 267 个分类。
 */
const FABRIC_CATEGORY_RULES: readonly { id: string; label: string; prefixes: readonly string[] }[] = [
  // create_ 是 Fabric 最大前缀（60+ 篇）：按后缀语义二次分流到写作/创意/代码，
  // 其余常见动作词（extract/summarize/explain/improve）直接给专门分类。
  { id: 'extraction', label: 'Extraction', prefixes: ['extract', 'capture', 'convert', 'clean', 'label', 'enrich', 'export', 'get'] },
  { id: 'summarization', label: 'Summarization', prefixes: ['summar', 'tldr', 'digest', 'distill'] },
  { id: 'analysis', label: 'Analysis', prefixes: ['analy', 'review', 'critique', 'check', 'diagnos', 'compare', 'evaluate', 'fact', 'detect', 'audit', 'judge', 'rate', 'identify', 'predict', 'recommend', 'lens', 'find', 'greybeard'] },
  { id: 'writing', label: 'Writing', prefixes: ['write', 'rewrit', 'draft', 'blog', 'essay', 'story', 'email', 'humanize', 'chinese', 'md', 'official', 'dialog'] },
  { id: 'learning', label: 'Learning', prefixes: ['explain', 'learn', 'teach', 'quiz', 'study', 'tutor', 'question', 'flashcard', 'answer', 'ask', 'provide', 'apply'] },
  { id: 'coding', label: 'Coding & Dev', prefixes: ['code', 'debug', 'refactor', 'test', 'git', 'sql', 'api', 'architect', 'software', 'program', 'regex', 'python', 'fix', 'model'] },
  { id: 'productivity', label: 'Productivity', prefixes: ['plan', 'task', 'meeting', 'agenda', 'goal', 'schedul', 'organize', 'prioriti', 'decide', 'decision', 'prepare', 'eisenhower', 'concall', 'agility', 'heal'] },
  { id: 'creative', label: 'Creative', prefixes: ['brainstorm', 'idea', 'creative', 'imagine', 'roleplay', 'game', 'character', 'generate', 'improve', 'refine', 'suggest'] },
  { id: 'security', label: 'Safety & Security', prefixes: ['security', 'threat', 'vulnerab', 'privacy', 'safety', 'redteam', 'attack', 'raw'] },
];

export function fabricCategoryOf(slug: string): string {
  const lower = slug.toLowerCase();
  // create_<主题>：Fabric 最大的一族，按主题词再分流，避免 60 篇全挤进 other
  if (lower.startsWith('create_')) {
    const topic = lower.slice('create_'.length);
    if (/writ|essay|blog|story|email|tweet|copy|content|text|script|poem/.test(topic)) return 'writing';
    if (/idea|brain|imagin|game|character|roleplay|image|video|art/.test(topic)) return 'creative';
    if (/code|soft|api|sql|regex|script|program|debug/.test(topic)) return 'coding';
    if (/plan|task|goal|meeting|schedul|decision|frame|strategy/.test(topic)) return 'productivity';
    if (/summar|digest|extract|report/.test(topic)) return 'summarization';
  }
  for (const rule of FABRIC_CATEGORY_RULES) {
    if (rule.prefixes.some((p) => lower.startsWith(p))) return rule.id;
  }
  return 'other';
}

const FABRIC_DIVISIONS: AgencyDivision[] = [
  ...FABRIC_CATEGORY_RULES.map((r) => ({ id: r.id, label: r.label, icon: '', color: '' })),
  { id: 'other', label: 'Other Patterns', icon: '', color: '' },
];

/** Fabric：data/patterns/<slug>/system.md → 清单 */
export function buildFabricCatalog(
  treeRaw: string,
  repo: string,
  commitSha: string,
  fetchedAt: string = new Date().toISOString()
): AgencyCatalog {
  const tree = parseTree(treeRaw);
  const agents: AgencyAgentEntry[] = [];
  for (const item of tree) {
    if (item?.type !== 'blob' || typeof item.path !== 'string') continue;
    const match = item.path.match(/^data\/patterns\/([^/]+)\/system\.md$/);
    if (!match) continue;
    const slug = match[1];
    if (!SAFE_SLUG.test(slug)) continue;
    const entry = makeEntry(repo, commitSha, fabricCategoryOf(slug), item.path, slug, item);
    if (entry) agents.push(entry);
  }
  if (agents.length === 0) throw new Error('Fabric 清单中没有可用的 pattern');
  agents.sort((a, b) => a.id.localeCompare(b.id));
  return { commitSha, divisions: FABRIC_DIVISIONS, agents, fetchedAt };
}

/**
 * awesome-prompts：解析 README 的「### 分类」到 prompts 文件的映射。
 * 只认 `## Prompts` 到 `## Frameworks` 之间的分节，避免把后面的
 * Framework/Papers 章节算进来。
 */
export function parseAwesomeCategories(readmeRaw: string): Map<string, string> {
  const result = new Map<string, string>();
  let inPrompts = false;
  let current = '';
  const linkRe = /\/prompts\/([A-Za-z0-9_.+-]+\.(?:md|txt))/gi;
  for (const line of readmeRaw.split(/\r?\n/)) {
    if (/^##\s+Prompts\s*$/i.test(line)) { inPrompts = true; continue; }
    if (inPrompts && /^##\s+/.test(line)) break;
    if (!inPrompts) continue;
    const h3 = line.match(/^###\s+(.+?)\s*$/);
    if (h3) { current = h3[1].trim(); continue; }
    if (!current) continue;
    for (const match of line.matchAll(linkRe)) {
      const file = match[1];
      const slug = file.replace(/\.(md|txt)$/i, '');
      if (SAFE_SLUG.test(slug) && !result.has(slug)) result.set(slug, current);
    }
  }
  return result;
}

/** slug 转安全分类 id：Coding & Development → coding-development */
function categoryId(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'other';
}

/** awesome-prompts：tree + README 分类 → 清单 */
export function buildAwesomeCatalog(
  treeRaw: string,
  readmeRaw: string,
  repo: string,
  commitSha: string,
  fetchedAt: string = new Date().toISOString()
): AgencyCatalog {
  const categories = parseAwesomeCategories(readmeRaw);
  const tree = parseTree(treeRaw);
  const agents: AgencyAgentEntry[] = [];
  const divisions = new Map<string, AgencyDivision>();
  for (const item of tree) {
    if (item?.type !== 'blob' || typeof item.path !== 'string') continue;
    const match = item.path.match(/^prompts\/([^/]+\.(?:md|txt))$/i);
    if (!match) continue;
    const slug = match[1].replace(/\.(md|txt)$/i, '');
    if (!SAFE_SLUG.test(slug)) continue;
    const label = categories.get(slug) ?? 'Uncategorized';
    const division = categoryId(label);
    if (!divisions.has(division)) {
      divisions.set(division, { id: division, label, icon: '', color: '' });
    }
    const entry = makeEntry(repo, commitSha, division, item.path, slug, item);
    if (entry) agents.push(entry);
  }
  if (agents.length === 0) throw new Error('awesome-prompts 清单中没有可用条目');
  agents.sort((a, b) => a.id.localeCompare(b.id));
  const sortedDivisions = [...divisions.values()].sort((a, b) => a.label.localeCompare(b.label));
  return { commitSha, divisions: sortedDivisions, agents, fetchedAt };
}

/**
 * 自定义 tree 源：按 pathPrefix 下的两级目录 —— <prefix>/<division>/<role>.md
 *
 * pathPrefix 为空时按「仓库根目录两级」解析 —— <division>/<role>.md。
 * agency-agents-zh 这类源的分类目录直接位于根下，没有统一前缀，走这条分支。
 * 两分支都要求恰好两级 .md，更浅/更深的一律跳过，安全边界不变。
 */
export function buildCustomTreeCatalog(
  treeRaw: string,
  repo: string,
  commitSha: string,
  pathPrefix: string,
  fetchedAt: string = new Date().toISOString()
): AgencyCatalog {
  const tree = parseTree(treeRaw);
  const prefix = pathPrefix.replace(/^\/+|\/+$/g, '');
  const agents: AgencyAgentEntry[] = [];
  const divisions = new Map<string, AgencyDivision>();
  for (const item of tree) {
    if (item?.type !== 'blob' || typeof item.path !== 'string') continue;
    // 空前缀 = 根目录两级：整条路径参与切分；非空前缀：先剥掉前缀再切分。
    const rest = prefix ? (item.path.startsWith(`${prefix}/`) ? item.path.slice(prefix.length + 1) : '') : item.path;
    if (!rest) continue;
    const parts = rest.split('/');
    if (parts.length !== 2 || !parts[1].endsWith('.md')) continue;
    const division = parts[0];
    const slug = parts[1].slice(0, -3);
    if (!SAFE_DIVISION.test(division) || !SAFE_SLUG.test(slug)) continue;
    if (!divisions.has(division)) {
      divisions.set(division, { id: division, label: nameFromSlug(division), icon: '', color: '' });
    }
    const entry = makeEntry(repo, commitSha, division, item.path, slug, item);
    if (entry) agents.push(entry);
  }
  if (agents.length === 0) throw new Error('自定义来源清单为空，请检查路径前缀');
  agents.sort((a, b) => a.id.localeCompare(b.id));
  return {
    commitSha,
    divisions: [...divisions.values()].sort((a, b) => a.id.localeCompare(b.id)),
    agents,
    fetchedAt,
  };
}
