/**
 * agency-agents 中文名合并（主进程 / 渲染进程共用纯逻辑，无副作用）
 *
 * 数据来源：上游 scripts/i18n/agent-names-zh.json，key 是 agent 的英文 name，
 * value 是 { name, description }。该表**并不完整**（当前 152 条 / 268 个角色），
 * 所以这里只做如实合并：命中就用中文显示，未命中保留英文，绝不拿英文硬凑中文。
 *
 * 匹配为什么要两档：
 * - 清单阶段没有 frontmatter，只有由文件名派生的 nameFromPath；
 * - 上游表里既有按 frontmatter name 的 key（"Anthropologist"），
 *   也有按「部门 + 角色」的 key（"Academic Anthropologist"），两档都要试；
 * - 宽松匹配只比字母数字，用来吸收 "macOS Spatial/Metal Engineer" 这类
 *   标点差异；同一归一化键对应多个不同中文名时视为歧义，宁可回落英文。
 */
import type { AgentZhName, AgentZhNames } from './agency-agents-agent';
import type { AgencyAgentEntry } from './agency-agents-catalog';
import type { AgencyTranslationIndex } from './agency-agents-translation';

/** 列表/卡片使用的视图条目：在清单条目上补几个只读展示字段 */
export interface AgencyAgentView extends AgencyAgentEntry {
  /** 中文显示名；上游表未收录时为空串 */
  nameZh: string;
  /** 中文描述；上游表未收录时为空串 */
  descriptionZh: string;
  /**
   * AI 预翻译的标题/简介（落盘缓存）。
   * 与上游中文名分开放：官方译名优先，且覆盖率统计只认官方表，
   * 否则「上游收录了多少」会被本机的机器翻译混进来。
   */
  titleZhAuto: string;
  descriptionZhAuto: string;
}

/** 卡片/弹窗显示用标题：官方中文名 > AI 预翻译 > 英文原名 */
export function displayAgentTitle(
  agent: Pick<AgencyAgentView, 'nameZh' | 'titleZhAuto' | 'nameFromPath'>
): string {
  return agent.nameZh || agent.titleZhAuto || agent.nameFromPath;
}

/** 显示用简介：官方中文描述 > AI 预翻译 > 空串（英文简介在清单里没有） */
export function displayAgentDescription(
  agent: Pick<AgencyAgentView, 'descriptionZh' | 'descriptionZhAuto'>
): string {
  return agent.descriptionZh || agent.descriptionZhAuto || '';
}

/** 归一化：只保留字母数字并转小写，用于吸收大小写与标点差异 */
export function normalizeAgentNameKey(name: string): string {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export interface AgentZhNameIndex {
  /** 精确键（小写原名） */
  exact: Map<string, AgentZhName>;
  /** 归一化键；歧义键不入表 */
  loose: Map<string, AgentZhName>;
}

/**
 * 建索引。
 * 同一归一化键下若出现**不同中文名**则视为歧义并丢弃该键；
 * 若只是重复收录（同一中文名），保留首个，不影响展示。
 */
export function buildAgentZhNameIndex(names: AgentZhNames): AgentZhNameIndex {
  const exact = new Map<string, AgentZhName>();
  const loose = new Map<string, AgentZhName>();
  const ambiguous = new Set<string>();

  for (const [rawKey, value] of Object.entries(names ?? {})) {
    if (!value || typeof value !== 'object') continue;
    const display: AgentZhName = {
      name: String(value.name ?? '').trim(),
      description: String(value.description ?? '').trim(),
    };
    if (!display.name) continue;

    const key = rawKey.trim();
    if (!key) continue;
    exact.set(key.toLowerCase(), display);

    const looseKey = normalizeAgentNameKey(key);
    if (!looseKey || ambiguous.has(looseKey)) continue;
    const existing = loose.get(looseKey);
    if (!existing) {
      loose.set(looseKey, display);
    } else if (existing.name !== display.name) {
      // 同键不同中文名：无法确定该用哪个，整键作废
      loose.delete(looseKey);
      ambiguous.add(looseKey);
    }
  }

  return { exact, loose };
}

/** 按派生英文名查中文名：先精确、再归一化，都未命中返回 null */
export function lookupAgentZhName(
  index: AgentZhNameIndex,
  nameFromPath: string
): AgentZhName | null {
  const key = String(nameFromPath ?? '').trim();
  if (!key) return null;
  const exactHit = index.exact.get(key.toLowerCase());
  if (exactHit) return exactHit;
  const looseKey = normalizeAgentNameKey(key);
  if (!looseKey) return null;
  return index.loose.get(looseKey) ?? null;
}

/**
 * 给清单条目补中文显示字段。
 * 返回新对象，不修改入参：清单缓存与云同步里的条目保持原样，
 * 中文名只是本机展示层的派生视图。
 *
 * translations 是本机落盘的 AI 译文索引（键为正文 blob SHA）：
 * 上游未收录中文名的角色翻过一次后就永久显示中文，官方的译名始终优先。
 */
export function mergeAgentZhNames(
  agents: readonly AgencyAgentEntry[],
  names: AgentZhNames,
  translations: AgencyTranslationIndex = {}
): AgencyAgentView[] {
  const index = buildAgentZhNameIndex(names);
  return agents.map((agent) => {
    const zh = lookupAgentZhName(index, agent.nameFromPath);
    const auto = translations[agent.blobSha.toLowerCase()] ?? translations[agent.blobSha];
    return {
      ...agent,
      nameZh: zh?.name ?? '',
      descriptionZh: zh?.description ?? '',
      // 官方译名已经有时不再挂机器译文，避免界面上出现两个中文名；
      // 简介分开判断：官方只有名字、没写简介时，AI 补齐的简介仍应显示
      titleZhAuto: zh?.name ? '' : (auto?.titleZh ?? ''),
      descriptionZhAuto: zh?.description ? '' : (auto?.descriptionZh ?? ''),
    };
  });
}

/**
 * 按界面分组顺序（divisions 顺序）稳定排序角色视图。
 * 后台预翻译与列表共用这个顺序：用户先看到的卡片先翻，
 * 不会出现「本轮已翻 30 条但当前屏幕全是英文」。
 */
export function orderAgentViewsByDivision(
  agents: readonly AgencyAgentView[],
  divisions: readonly { id: string }[]
): AgencyAgentView[] {
  if (divisions.length === 0) return agents.slice();
  const order = new Map(divisions.map((division, index) => [division.id, index]));
  return agents
    .map((agent, index) => ({ agent, index }))
    .sort((a, b) => {
      const ai = order.get(a.agent.division) ?? Number.MAX_SAFE_INTEGER;
      const bi = order.get(b.agent.division) ?? Number.MAX_SAFE_INTEGER;
      return ai - bi || a.index - b.index;
    })
    .map(({ agent }) => agent);
}

/** 搜索过滤：稳定 id、英文名、路径、中文名、中文描述、AI 译文都参与，大小写与首尾空格不敏感 */
export function filterAgentViews(agents: readonly AgencyAgentView[], query: string): AgencyAgentView[] {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return agents.slice();
  return agents.filter((agent) => (
    agent.id.toLowerCase().includes(keyword)
    || agent.nameFromPath.toLowerCase().includes(keyword)
    || agent.path.toLowerCase().includes(keyword)
    || agent.nameZh.toLowerCase().includes(keyword)
    || agent.descriptionZh.toLowerCase().includes(keyword)
    || agent.titleZhAuto.toLowerCase().includes(keyword)
    || agent.descriptionZhAuto.toLowerCase().includes(keyword)
  ));
}

/** 中文名覆盖率，仅用于界面如实说明「上游收录了多少」 */
export function zhNameCoverage(agents: readonly AgencyAgentView[]): number {
  if (agents.length === 0) return 0;
  return agents.filter((agent) => agent.nameZh !== '').length;
}
