/**
 * 提示词来源注册表（主进程 / 渲染进程共用，纯数据与纯逻辑）
 *
 * 角色库不再只绑定 agency-agents 一个上游。每个来源有稳定 id、独立的分类维度、
 * 独立的清单缓存目录；某一来源抓取失败、被停用或被删除，都不影响其它来源。
 *
 * 来源定义分两类：
 * - 内置源（builtin）：随应用发布，可停用但不可删除，删除的只是它的缓存；
 * - 自定义源（custom）：用户在「来源管理」里增删，字段必须过同样的安全校验。
 *
 * 清单统一产出与 AgencyCatalog 同构的结构（commitSha / divisions / agents），
 * 这样下载、解析、译文、入库全链路都能原样复用，不必为每个来源重写一遍。
 */

/** 来源 id 只允许安全 slug：会用作缓存目录名与文件名的一部分 */
export const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

/** 来源类型决定用哪个抓取/解析适配器 */
export type SourceKind =
  | 'agency-agents'      // 现有源：divisions.json + git tree（两级目录）
  | 'fabric-patterns'    // data/patterns/<name>/system.md，分类由目录名前缀派生
  | 'awesome-prompts'    // prompts/<name>.{md,txt}，分类从 README 的 ### 分节解析
  | 'custom-tree';       // 自定义：git tree + 可配置路径前缀

/** 一个提示词来源的定义（注册表里的一条） */
export interface PromptSource {
  id: string;
  /** 界面显示名 */
  name: string;
  /** 来源说明（许可、内容特点） */
  description: string;
  /** 上游仓库 owner/repo */
  repo: string;
  /** 主页链接 */
  homeUrl: string;
  kind: SourceKind;
  /** 内置源不可删除，只能停用；自定义源可删 */
  builtin: boolean;
  /** 用户是否启用；停用的源不参与列表与刷新 */
  enabled: boolean;
  /** 自定义源的 git tree 路径过滤（custom-tree 用） */
  pathPrefix?: string;
}

/** 来源运行状态：给来源管理界面展示，不写进注册表 */
export interface PromptSourceStatus {
  id: string;
  enabled: boolean;
  /** 本地是否有缓存清单 */
  cached: boolean;
  /** 缓存里的条目数；未缓存为 0 */
  count: number;
  /** 上次抓取时间；未缓存为空串 */
  fetchedAt: string;
  /** 该来源最近一次错误；空串 = 健康 */
  error: string;
}

/** 内置来源定义。顺序即界面展示顺序 */
export const BUILTIN_SOURCES: readonly PromptSource[] = [
  {
    id: 'agency-agents',
    name: 'Agency Agents',
    description: 'MIT · 按职能划分的角色库，英文原文 + 中文译名',
    repo: 'msitarzewski/agency-agents',
    homeUrl: 'https://github.com/msitarzewski/agency-agents',
    kind: 'agency-agents',
    builtin: true,
    enabled: true,
  },
  {
    id: 'fabric',
    name: 'Fabric Patterns',
    description: 'MIT · 面向真实任务的模式库，每个模式一个 system.md',
    repo: 'danielmiessler/fabric',
    homeUrl: 'https://github.com/danielmiessler/fabric',
    kind: 'fabric-patterns',
    builtin: true,
    enabled: true,
  },
  {
    id: 'awesome-prompts',
    name: 'Awesome Prompts',
    description: 'GPL-3.0 · 工程向即用提示词，按 22 个领域分类',
    repo: 'ai-boost/awesome-prompts',
    homeUrl: 'https://github.com/ai-boost/awesome-prompts',
    kind: 'awesome-prompts',
    builtin: true,
    enabled: true,
  },
  {
    // 出处：jnMetaCode/agency-agents-zh（https://github.com/jnMetaCode/agency-agents-zh），MIT。
    // 系上游 msitarzewski/agency-agents 的中文社区 fork，含 67 个中国本土原创角色。
    // 内容已是中文，无需预翻译；分类目录直接在仓库根下，pathPrefix 留空走根目录两级解析。
    // 实测（2026-12-17）：适配器经安全过滤后产出 320 篇 / 24 分类。
    id: 'agency-agents-zh',
    name: 'Agency Agents 中文版',
    description: 'MIT · agency-agents 中文社区版，320 篇角色含 67 个中国本土角色',
    repo: 'jnMetaCode/agency-agents-zh',
    homeUrl: 'https://github.com/jnMetaCode/agency-agents-zh',
    kind: 'custom-tree',
    builtin: true,
    enabled: true,
    pathPrefix: '',
  },
];

/** 校验自定义来源定义；返回 null 表示合法，否则返回给用户看的错误 */
export function validateCustomSource(raw: unknown): { error: string } | null {
  if (!raw || typeof raw !== 'object') return { error: '来源配置格式错误' };
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== 'string' || !SOURCE_ID_RE.test(s.id)) {
    return { error: '来源 id 只能用小写字母、数字和连字符，长度 2–40' };
  }
  if (BUILTIN_SOURCES.some((b) => b.id === s.id)) {
    return { error: '该 id 与内置来源冲突' };
  }
  // 仓库名禁止连续点：不能拼出 `..` 这类路径穿越片段进 URL
  const REPO_PART = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
  if (typeof s.repo !== 'string') return { error: '仓库必须是 owner/repo 格式' };
  const repoParts = s.repo.trim().split('/');
  if (
    repoParts.length !== 2
    || !repoParts.every((p) => REPO_PART.test(p) && !p.includes('..'))
  ) {
    return { error: '仓库必须是 owner/repo 格式' };
  }
  if (s.kind !== 'custom-tree') {
    return { error: '自定义来源暂只支持 git tree 类型' };
  }
  if (
    typeof s.pathPrefix !== 'string'
    || !/^[A-Za-z0-9_./-]{1,120}$/.test(s.pathPrefix.trim())
    || s.pathPrefix.includes('..')
  ) {
    return { error: '路径前缀只能是字母、数字、_ . / -，长度 1–120' };
  }
  return null;
}

/**
 * 合并内置源与用户自定义源：内置源始终存在（用户只能改 enabled），
 * 自定义源按 id 去重。注册表文件损坏时至少还能用内置源。
 */
export function mergeSources(
  custom: readonly PromptSource[] | null | undefined
): PromptSource[] {
  const out: PromptSource[] = BUILTIN_SOURCES.map((s) => ({ ...s }));
  if (!Array.isArray(custom)) return out;
  const builtinIds = new Set(BUILTIN_SOURCES.map((s) => s.id));
  const seen = new Set<string>();
  for (const raw of custom) {
    if (!raw || typeof raw !== 'object') continue;
    const s = raw as PromptSource;
    if (typeof s.id !== 'string' || builtinIds.has(s.id) || seen.has(s.id)) continue;
    if (validateCustomSource(s)) continue;
    seen.add(s.id);
    out.push({
      id: s.id,
      name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : s.id,
      description: typeof s.description === 'string' ? s.description : '',
      repo: s.repo.trim(),
      homeUrl: `https://github.com/${s.repo.trim()}`,
      kind: 'custom-tree',
      builtin: false,
      enabled: s.enabled !== false,
      pathPrefix: s.pathPrefix?.trim(),
    });
  }
  return out;
}

/** 从注册表里取内置源的启用状态覆盖；找不到时保持默认 */
export function applyEnabledOverrides(
  sources: readonly PromptSource[],
  overrides: Record<string, boolean> | null | undefined
): PromptSource[] {
  if (!overrides || typeof overrides !== 'object') return sources.map((s) => ({ ...s }));
  return sources.map((s) => ({
    ...s,
    enabled: typeof overrides[s.id] === 'boolean' ? overrides[s.id] : s.enabled,
  }));
}
