/**
 * agency-agents 清单的展示层分组逻辑（纯函数，无副作用）
 *
 * 上游 divisions.json 只给英文 label / Lucide 图标名 / 品牌色；中文部门名沿用
 * 「译文只是视图」的约定：这里是一张固定映射表，不调用翻译接口，也不改上游数据。
 * 未收录的部门回落上游英文 label，避免新增部门时界面出现空白。
 */
import type { AgencyAgentEntry, AgencyCatalog } from './agency-agents-catalog';

/**
 * 部门中文名。键与上游 divisions.json 的顶层目录名一一对应；
 * 新增部门时同步补一条，未收录则回落英文 label。
 */
export const DIVISION_LABELS_ZH: Readonly<Record<string, string>> = {
  academic: '学术研究',
  design: '设计',
  engineering: '工程',
  finance: '金融',
  'game-development': '游戏开发',
  gis: '地理信息',
  healthcare: '医疗健康',
  marketing: '市场营销',
  'paid-media': '付费媒体',
  product: '产品',
  'project-management': '项目管理',
  research: '研究',
  sales: '销售',
  security: '安全',
  'spatial-computing': '空间计算',
  specialized: '专项能力',
  support: '客户支持',
  testing: '测试',
};

/**
 * 其它来源的分类中文名。与 DIVISION_LABELS_ZH 分开：后者必须与上游
 * divisions.json 一一对应（有测试守着），新来源的分类不在这个契约里。
 */
export const EXTRA_DIVISION_LABELS_ZH: Readonly<Record<string, string>> = {
  // ---- Fabric Patterns：分类由 pattern 名前缀派生（见 prompt-source-adapters） ----
  extraction: '信息抽取',
  summarization: '内容摘要',
  analysis: '分析评估',
  writing: '写作表达',
  learning: '学习辅导',
  coding: '编程开发',
  productivity: '效率提升',
  creative: '创意生成',
  other: '其它',

  // ---- awesome-prompts：分类 id 由 README ### 分节标题转写 ----
  'ai-ml': 'AI 与机器学习',
  'coding-development': '编程与开发',
  'creative-role-play': '创意与角色扮演',
  'data-engineering': '数据工程',
  'devops-sre': 'DevOps 与 SRE',
  'healthcare-clinical': '医疗临床',
  'image-video-audio-generation': '图像、视频与音频生成',
  'industrial-automotive': '工业与汽车',
  'knowledge-documentation': '知识与文档',
  'learning-education': '学习与教育',
  'legacy-2023-era-kept-for-reference': '旧版条目（仅供参考）',
  'legal-compliance': '法律合规',
  'meta-prompt-engineering': '元提示工程',
  'product-strategy': '产品与战略',
  'productivity-tasks': '效率与任务',
  'research-analysis': '研究与分析',
  'safety-compliance': '安全合规',
  translation: '翻译',
  'writing-academic': '写作与学术',
  uncategorized: '未分类',

  // ---- agency-agents-zh：分类目录名与上游 divisions.json 大体一致，下列为它独有 ----
  company: '公司与高管',
  evals: '评测',
  examples: '示例',
  hr: '人力资源',
  integrations: '集成',
  legal: '法律',
  scripts: '脚本工具',
  strategy: '战略',
  'supply-chain': '供应链',
};

/** 一个部门及其下属角色；count 与 agents.length 恒等，便于列表直接渲染 */
export interface AgencyDivisionGroup<T extends AgencyAgentEntry = AgencyAgentEntry> {
  id: string;
  /** 上游英文 label，保留用于对照原文 */
  label: string;
  /** 中文名；无映射时等于 label */
  labelZh: string;
  /** 上游品牌色（hex），仅用于界面点缀 */
  color: string;
  /** 上游 Lucide 图标名，本项目不引入 Lucide，仅透传备用 */
  icon: string;
  count: number;
  agents: T[];
}

/** 部门中文名；先查上游部门表，再查其它来源分类表，都没有则回落英文 label */
export function divisionLabelZh(id: string, fallback?: string): string {
  return DIVISION_LABELS_ZH[id] ?? EXTRA_DIVISION_LABELS_ZH[id] ?? fallback ?? id;
}

/**
 * 按部门分组：顺序沿用清单里 divisions 的既有顺序（已按 id 排序），
 * 跳过没有任何角色的部门，避免侧栏出现空分组。
 *
 * 泛型是为了让调用方传入「补过中文名的视图条目」时仍保持原类型，
 * 分组本身不关心条目上的展示字段。
 */
export function groupAgentsByDivision<T extends AgencyAgentEntry = AgencyAgentEntry>(
  catalog: { divisions: AgencyCatalog['divisions']; agents: T[] } | null
): AgencyDivisionGroup<T>[] {
  if (!catalog) return [];
  const buckets = new Map<string, T[]>();
  for (const agent of catalog.agents) {
    const list = buckets.get(agent.division);
    if (list) list.push(agent);
    else buckets.set(agent.division, [agent]);
  }
  const groups: AgencyDivisionGroup<T>[] = [];
  for (const division of catalog.divisions) {
    const agents = buckets.get(division.id);
    if (!agents || agents.length === 0) continue;
    groups.push({
      id: division.id,
      label: division.label,
      labelZh: divisionLabelZh(division.id, division.label),
      color: division.color,
      icon: division.icon,
      count: agents.length,
      agents,
    });
  }
  return groups;
}

/** 搜索过滤：匹配稳定 id、文件名派生英文名与完整路径，大小写与首尾空格不敏感 */
export function filterAgents(agents: AgencyAgentEntry[], query: string): AgencyAgentEntry[] {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return agents;
  return agents.filter((agent) => (
    agent.id.toLowerCase().includes(keyword)
    || agent.nameFromPath.toLowerCase().includes(keyword)
    || agent.path.toLowerCase().includes(keyword)
  ));
}

/** 清单里的角色总数（未过滤） */
export function totalAgentCount(catalog: AgencyCatalog | null): number {
  return catalog?.agents.length ?? 0;
}

/** 上游文件大小的可读形式；用于列表里提示单篇体量，不参与任何上限判断 */
export function formatAgentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}
