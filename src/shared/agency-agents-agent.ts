/**
 * agency-agents 单篇正文解析（主进程 / 渲染进程共用纯逻辑，无副作用）
 *
 * 上游项目：msitarzewski/agency-agents —— https://github.com/msitarzewski/agency-agents
 * License：MIT。仅解析其公开的 agent 正文结构，不复制代码、不回译正文。
 *
 * 三条硬规则（来自产品决策 A 案）：
 * 1. 权威正文 content 原样保留、原样喂 AI；译文只是派生展示字段，绝不回写 content。
 * 2. 上游本身是中文的提示词保持中文（sourceLanguage='zh'），不调翻译。
 * 3. 英文源默认不在此处翻译（contentZh 留空），翻译属于后续阶段的可选派生视图。
 */
import { AGENCY_AGENT_MAX_BYTES } from './agency-agents-source';
import { buildProvenanceTags } from './agency-agents-update';
import type { AgencyAgentEntry, AgencyCatalog } from './agency-agents-catalog';

/** frontmatter 里用到的字段；未出现的字段为空串 */
export interface AgentFrontmatter {
  name: string;
  description: string;
  color: string;
  emoji: string;
  vibe: string;
}

/** 中文名映射条目：上游 scripts/i18n/agent-names-zh.json 的 value 结构 */
export interface AgentZhName {
  name: string;
  description: string;
}

/** 中文名映射表：key 是 frontmatter 的英文 name（如 "Code Reviewer"） */
export type AgentZhNames = Record<string, AgentZhName>;

/** 解析后的单篇 agent */
export interface ParsedAgent {
  frontmatter: AgentFrontmatter;
  /** 权威正文：frontmatter 之后的原文，逐字保留，喂 AI 用这一段，绝不回译 */
  content: string;
  /** 源语言判定：中文源保持中文、不翻译；英文源才需要派生译文 */
  sourceLanguage: 'en' | 'zh';
  /** 中文显示名（查表得到，未命中为空串；属于展示层，不改 content） */
  nameZh: string;
  /** 中文描述（查表得到，未命中为空串） */
  descriptionZh: string;
  /** 内容哈希：直接用上游 git blob SHA（内容寻址），用于检测上游改动 */
  contentHash: string;
}

export interface AgentParseResult {
  ok: boolean;
  error?: string;
  agent?: ParsedAgent;
}

/** 入库用的提示词草稿字段；uuid / 时间戳 / 计数等由 service 层补齐 */
export interface AgencyPromptDraft {
  title: string;
  content: string;
  description: string;
  tags: string[];
  sourceUrl: string;
  sourceCommit: string;
  sourceLanguage: 'en' | 'zh';
  contentZh: string;
  contentHash: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/;
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[A-Za-z]/g;
/** CJK 占「CJK + 拉丁字母」的比例达到此值即判为中文源 */
const ZH_RATIO_THRESHOLD = 0.3;

/** 按 UTF-8 字节数计算体积（与 git tree 的 size 口径一致） */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * 源语言判定：只看正文，不把 frontmatter 的英文键名算进去。
 * 纯确定性规则，无外部依赖，便于单测覆盖中英混合边界。
 */
export function detectSourceLanguage(content: string): 'en' | 'zh' {
  const cjk = (content.match(CJK_RE) || []).length;
  const latin = (content.match(LATIN_RE) || []).length;
  if (cjk === 0) return 'en';
  if (latin === 0) return 'zh';
  return cjk / (cjk + latin) >= ZH_RATIO_THRESHOLD ? 'zh' : 'en';
}

/** 逐行解析简单 YAML frontmatter（沿用项目 skill-md-parser 的解析范式） */
export function parseAgentFrontmatter(raw: string): AgentFrontmatter {
  const out: AgentFrontmatter = {
    name: '',
    description: '',
    color: '',
    emoji: '',
    vibe: '',
  };
  for (const line of raw.split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim().replace(/^["']|["']$/g, '');
    if (key in out) {
      (out as unknown as Record<string, string>)[key] = value;
    }
  }
  return out;
}

/** 拆出 frontmatter 与权威正文；无 frontmatter 时整篇都是正文 */
export function splitAgentDocument(raw: string): { frontmatter: string; content: string } {
  const text = raw.replace(/^\uFEFF/, '');
  const match = text.match(FRONTMATTER_RE);
  if (!match) return { frontmatter: '', content: text };
  return { frontmatter: match[1], content: text.slice(match[0].length) };
}

/**
 * 解析单篇正文。任何超限时直接拒绝（不截断、不入库）。
 * entry 用于：缺 name 时兜底显示名、取 blobSha 作内容哈希、追溯来源。
 */
export function parseAgentDocument(
  raw: string,
  entry: AgencyAgentEntry,
  zhNames: AgentZhNames = {}
): AgentParseResult {
  if (utf8ByteLength(raw) > AGENCY_AGENT_MAX_BYTES) {
    return { ok: false, error: `正文超过 ${AGENCY_AGENT_MAX_BYTES} 字节上限，拒绝导入` };
  }
  if (!raw.trim()) {
    return { ok: false, error: '正文为空，拒绝导入' };
  }

  const { frontmatter: fmRaw, content } = splitAgentDocument(raw);
  const frontmatter = parseAgentFrontmatter(fmRaw);
  if (!frontmatter.name) {
    frontmatter.name = entry.nameFromPath;
  }
  if (!content.trim()) {
    return { ok: false, error: 'frontmatter 之后没有正文，拒绝导入' };
  }

  const sourceLanguage = detectSourceLanguage(content);
  const zh = zhNames[frontmatter.name];
  return {
    ok: true,
    agent: {
      frontmatter,
      // 权威正文逐字保留：不 trim、不改写、不回译，喂 AI 用这一段
      content,
      sourceLanguage,
      nameZh: zh?.name ?? '',
      descriptionZh: zh?.description ?? '',
      contentHash: entry.blobSha,
    },
  };
}

/**
 * 原文摘要（给「缺失简介用 AI 补齐」用）：
 * - name 是 frontmatter 里写好的标题；中文 fork 里它本身就是中文，
 *   预翻译据此跳过模型请求（详见 useAgencyPreTranslate 的中文原文直采）；
 * - description 是 frontmatter 里写好的简介，原文有就直接翻译它；
 * - excerpt 是原文没有简介时喂给模型的摘录，让模型据此提炼中文简介，避免凭空编造。
 */
export interface AgentSourceSummary {
  name: string;
  description: string;
  excerpt: string;
}

/** 摘录字符上限：够模型概括用途，又不至于把整篇正文塞进一次短请求 */
export const AGENT_SOURCE_EXCERPT_MAX_CHARS = 600;

/** 把 Markdown 正文压成一段纯文本摘录：去标题、代码块、注释、链接与强调符号 */
function buildSourceExcerpt(content: string, maxChars: number): string {
  const text = String(content ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s.*$/gm, ' ')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-=*_]{3,}\s*$/gm, ' ')
    .replace(/[*`~]+/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trim()}…`;
}

/**
 * 从原文（含 frontmatter）提取简介素材。
 * 有 frontmatter 简介就只给简介；没有才从正文首段摘录。
 */
export function extractAgentSourceSummary(
  raw: string,
  maxChars: number = AGENT_SOURCE_EXCERPT_MAX_CHARS
): AgentSourceSummary {
  const { frontmatter: fmRaw, content } = splitAgentDocument(raw);
  const frontmatter = parseAgentFrontmatter(fmRaw);
  const description = frontmatter.description.trim();
  return {
    name: frontmatter.name.trim(),
    description,
    excerpt: description ? '' : buildSourceExcerpt(content, maxChars),
  };
}

/**
 * 由解析结果构造入库草稿。
 * - 标题/描述取中文展示字段（未命中回落英文），只影响展示；
 * - content 永远是权威正文；
 * - 中文源 contentZh = content（零翻译），英文源留空待派生；
 * - contentSha 是入库正文的指纹（`csha:` 标签），不传就只记上游版本，
 *   那条记录只能判断「上游变了没」，判断不了「本机改过没」。
 */
export function buildPromptDraft(
  agent: ParsedAgent,
  entry: AgencyAgentEntry,
  catalog: AgencyCatalog,
  contentSha = '',
  /** 来源 id：多来源后写入提示词标签，便于按源追溯/筛选/清理；默认兼容旧调用 */
  sourceId = 'agency-agents'
): AgencyPromptDraft {
  return {
    title: agent.nameZh || agent.frontmatter.name,
    content: agent.content,
    description: agent.descriptionZh || agent.frontmatter.description,
    tags: [
      sourceId,
      ...buildProvenanceTags({
        division: entry.division,
        role: entry.role,
        upstreamSha: entry.blobSha,
        contentSha,
      }),
    ],
    sourceUrl: entry.sourceUrl,
    sourceCommit: catalog.commitSha,
    sourceLanguage: agent.sourceLanguage,
    contentZh: agent.sourceLanguage === 'zh' ? agent.content : '',
    contentHash: agent.contentHash,
  };
}
