/**
 * agency-agents 译文记录与「标题 + 简介」翻译（主进程 / 渲染进程共用纯逻辑）
 *
 * 定位：译文是**只给本地用户阅读的派生数据**，存在 userData 下的 runtime 缓存里，
 * 不进安装包、不进云同步、也绝不回写角色正文。喂 AI、入提示词库仍然用英文原文。
 *
 * 缓存键是上游正文的 blob SHA：正文没改就永远命中；上游一改 SHA 就变，
 * 旧译文自然失效，不需要用户手动清缓存。
 */
import { stripOuterFence } from './agency-agents-translate';

/** 是否含汉字；只判「有没有」不判占比，见 parseAgentMetaTranslation 的说明 */
function containsCjk(text: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text);
}

/** 单篇译文缓存（一个 contentHash 一个文件） */
export interface AgencyTranslationRecord {
  /** 上游正文 blob SHA，也是缓存键 */
  contentHash: string;
  /** 角色名中文；未译出时为空串 */
  titleZh: string;
  /** 角色简介中文；未译出时为空串 */
  descriptionZh: string;
  /** 正文中文；未译出（或译失败）时为空串 */
  contentZh: string;
  /** 正文里没通过校验的块序号；空数组表示整篇通过 */
  failedChunks: number[];
  /** 产出译文的模型，换模型后用户能看出译文来源 */
  model: string;
  translatedAt: string;
  /**
   * 标题被判「无需翻译」的时间（模型把 AI / Manager 这类词原样回吐）。
   * 空串表示没有跳过记录。
   *
   * 为什么要落这一笔：不记的话，这条永远不满足「已翻译」，每次打开角色库
   * 都会重新发一次请求（实测同一条被翻了 8 次），既烧额度又让用户觉得
   * 「每次打开都在翻译」。记下来后按 TRANSLATION_SKIP_RETRY_MS 过期，可自愈。
   */
  skippedAt: string;
}

/** 列表只需要标题/简介与跳过标记，避免一次读回几百篇正文 */
export type AgencyTranslationIndex = Record<
  string,
  Partial<Pick<AgencyTranslationRecord, 'titleZh' | 'descriptionZh' | 'skippedAt'>>
>;

/**
 * 「无需翻译」的条目多久后允许重试。
 * 太短等于每次打开都重烧额度；太长则换模型/改提示词后永远不自愈。
 */
export const TRANSLATION_SKIP_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

/** 这条跳过记录是否仍在有效期内（有效期内不再排队重翻） */
export function isTranslationSkippedFresh(skippedAt: string, now = Date.now()): boolean {
  const text = String(skippedAt ?? '');
  if (!text) return false;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return false;
  return now - at < TRANSLATION_SKIP_RETRY_MS;
}

/** 译文缓存占用；孤儿 = 当前清单里已找不到对应正文 blob 的译文 */
export interface AgencyTranslationCacheStats {
  count: number;
  bytes: number;
  orphanCount: number;
  orphanBytes: number;
}

/** 清理结果：删了几篇、回收多少字节 */
export interface AgencyTranslationCleanupResult {
  removed: number;
  bytes: number;
  /** 拒绝执行或失败时的原因；成功时为空 */
  error?: string;
}

/** 缓存键只接受 git SHA 形态，顺便挡掉以 hash 拼路径时的穿越风险 */
export function isTranslationHash(value: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(String(value ?? ''));
}

/** 空记录：字段齐全，便于下游不用到处判 undefined */
export function emptyTranslationRecord(contentHash: string): AgencyTranslationRecord {
  return {
    contentHash,
    titleZh: '',
    descriptionZh: '',
    contentZh: '',
    failedChunks: [],
    model: '',
    translatedAt: '',
    skippedAt: '',
  };
}

/**
 * 合并写入：**非空才覆盖**。
 *
 * 标题/简介与正文是分开的两次请求，可能先成功后失败；重试正文时不能把
 * 之前已经译好的标题清空，所以这里按字段增量合并，而不是整条替换。
 */
export function mergeTranslationRecord(
  previous: AgencyTranslationRecord | null,
  patch: Partial<AgencyTranslationRecord> & { contentHash: string }
): AgencyTranslationRecord {
  const base = previous && previous.contentHash === patch.contentHash
    ? previous
    : emptyTranslationRecord(patch.contentHash);

  const pick = (next: string | undefined, fallback: string): string => {
    const text = typeof next === 'string' ? next.trim() : '';
    return text || fallback;
  };

  return {
    contentHash: patch.contentHash,
    titleZh: pick(patch.titleZh, base.titleZh),
    descriptionZh: pick(patch.descriptionZh, base.descriptionZh),
    contentZh: pick(patch.contentZh, base.contentZh),
    // 正文整篇重译成功（failedChunks 为空）时把旧失败记录清掉
    failedChunks: patch.contentZh?.trim()
      ? (patch.failedChunks ?? [])
      : (patch.failedChunks ?? base.failedChunks),
    model: pick(patch.model, base.model),
    translatedAt: patch.translatedAt || base.translatedAt,
    // 显式传入的跳过标记优先（例如标题已译出、但简介仍没提炼出来）；
    // 否则只要这次真的译出了标题或简介，旧跳过标记就作废；两者都没有时沿用旧值
    skippedAt: patch.skippedAt !== undefined
      ? String(patch.skippedAt ?? '')
      : ((patch.titleZh?.trim() || patch.descriptionZh?.trim()) ? '' : base.skippedAt),
  };
}

/** 一条译文里是否已经有可展示的内容（决定要不要再发请求） */
export function hasTranslationContent(record: AgencyTranslationRecord | null): boolean {
  if (!record) return false;
  return Boolean(record.titleZh || record.descriptionZh || record.contentZh);
}

/**
 * 标题 + 简介的翻译指令。
 * 与正文分开请求的原因：标题要在弹窗打开时立刻显示，不能等几千字的正文译完。
 *
 * 简介有三种情况：
 * - 原文有简介（如 agency-agents 的 frontmatter）：逐句翻译，不增不删；
 * - 原文没有简介但给了摘录（如 Fabric / awesome-prompts）：让模型从摘录里提炼
 *   一两句中文简介——这是「原本缺失的简介用 AI 补齐」，不是凭空编造；
 * - 两者都没有：明确要求输出空串，避免模型自己发挥。
 */
export function buildAgentMetaTranslatePrompt(name: string, description: string, excerpt = ''): string {
  const desc = String(description ?? '').trim();
  const source = String(excerpt ?? '').trim();
  const nameLine = `名称：${String(name ?? '').trim()}`;
  if (!desc && source) {
    return `你是技术文档译者。把下面这个 AI 角色提示词的名称翻译成简体中文，并为其提炼一句中文简介。

必须遵守：
1. 只输出 JSON，形如 {"title":"...","description":"..."}，不要代码围栏、不要任何解释；
2. title 是角色名称，简短、术语保持原文（如 API、LLM、React、CSS 不翻译）；
3. 原文没有现成简介：请根据下面的原文摘录，用简体中文写一两句简介（不超过 60 字），只写摘录里明确体现的用途与能力，不编造摘录里没有的功能；
4. 摘录里看不出用途时，description 输出空字符串。

${nameLine}
原文摘录：
${source}`;
  }
  const descRule = desc
    ? '3. description 逐句对应翻译原文简介，不增、不删、不概括；'
    : '3. description 原样留空——原文没有任何可参考的简介，不要自行补写；';
  return `你是技术文档译者。把下面这个 AI 角色提示词的名称与简介翻译成简体中文。

必须遵守：
1. 只输出 JSON，形如 {"title":"...","description":"..."}，不要代码围栏、不要任何解释；
2. title 是角色名称，简短、术语保持原文（如 API、LLM、React、CSS 不翻译）；
${descRule}
4. 简介为空时，description 输出空字符串。

${nameLine}
简介：${desc || '（空）'}`;
}

/**
 * 只补简介的翻译指令。
 *
 * 为什么单列一条：标题已经翻好（或官方自带中文名）时，若仍发「标题 + 简介」的请求，
 * 模型会把标题重新生成一遍并覆盖旧值——既有被改写的风险，也白花一次标题的 token。
 * 实测「昨天翻过、今天又翻」正是这类重排队造成的：那些条目只缺简介，
 * 却因为同一条请求又要标题，看起来像整条重翻。
 *
 * 与 `buildAgentMetaTranslatePrompt` 的简介规则一致：有原文简介就逐句翻译，
 * 只有摘录就让模型从摘录里提炼，两者都没有则要求输出空串。
 */
export function buildAgentDescriptionPrompt(name: string, description: string, excerpt = ''): string {
  const desc = String(description ?? '').trim();
  const source = String(excerpt ?? '').trim();
  const nameLine = `名称：${String(name ?? '').trim()}`;
  if (!desc && source) {
    return `你是技术文档译者。为下面这个 AI 角色提示词补一句简体中文简介（标题已是中文，不需要再翻）。

必须遵守：
1. 只输出 JSON，形如 {"description":"..."}，不要代码围栏、不要任何解释；
2. 简介用简体中文写一两句（不超过 60 字），只写下面原文摘录里明确体现的用途与能力，不编造摘录里没有的功能；
3. 摘录里看不出用途时，description 输出空字符串。

${nameLine}
原文摘录：
${source}`;
  }
  return `你是技术文档译者。把下面这个 AI 角色提示词的简介翻译成简体中文（标题已是中文，不需要再翻）。

必须遵守：
1. 只输出 JSON，形如 {"description":"..."}，不要代码围栏、不要任何解释；
2. description 逐句对应翻译原文简介，不增、不删、不概括；
3. 原文没有简介时，description 输出空字符串。

${nameLine}
简介：${desc || '（空）'}`;
}

export interface AgentMetaTranslation {
  ok: boolean;
  titleZh: string;
  descriptionZh: string;
  reason?: string;
}

/**
 * 解析标题/简介译文。
 *
 * 判据和正文一致：宁可返回空、让界面继续显示英文原名，也不接受
 * 「标题没变、只是把英文抄回来」这种假译文——那会让用户以为已经翻译过了。
 */
export function parseAgentMetaTranslation(raw: string): AgentMetaTranslation {
  const cleaned = stripOuterFence(String(raw ?? ''));
  if (!cleaned) return { ok: false, titleZh: '', descriptionZh: '', reason: '模型返回空内容' };

  const jsonText = extractFirstJsonObject(cleaned);
  if (!jsonText) return { ok: false, titleZh: '', descriptionZh: '', reason: '返回内容不是 JSON' };

  let parsed: { title?: unknown; description?: unknown };
  try {
    parsed = JSON.parse(jsonText) as { title?: unknown; description?: unknown };
  } catch {
    return { ok: false, titleZh: '', descriptionZh: '', reason: 'JSON 解析失败' };
  }

  const titleZh = String(parsed.title ?? '').trim();
  const rawDescription = String(parsed.description ?? '').trim();
  // 简介先独立校验：标题被判「无需翻译」时，简介仍可能是有效的补齐结果，
  // 必须原样保留给调用方落盘，不能因为标题不合格连带丢掉。
  const descriptionZh = rawDescription && containsCjk(rawDescription) ? rawDescription : '';

  if (!titleZh) return { ok: false, titleZh: '', descriptionZh, reason: '标题为空' };
  // 判据是「标题里有没有中文」，而不是中文占比。
  // 占比判据会把 `WordPress 性能`、`SQL 优化师` 这类「英文品牌/术语 + 中文」的正确译文
  // 判成「不像中文」（2 个汉字 / 11 个字符 ≈ 0.18 < 0.2），既误杀又因不落盘导致每次重翻。
  if (!containsCjk(titleZh)) {
    return { ok: false, titleZh: '', descriptionZh, reason: '标题不含中文（疑似原样回吐）' };
  }
  return { ok: true, titleZh, descriptionZh };
}

/**
 * 从任意文本里找出第一个完整的花括号对象。
 * 模型常把 JSON 包在「好的，这是结果：」后面，直接 JSON.parse 会失败。
 */
export function extractFirstJsonObject(text: string): string | null {
  const source = String(text ?? '');
  const start = source.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}
