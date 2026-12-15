/**
 * agency-agents 译文记录与「标题 + 简介」翻译（主进程 / 渲染进程共用纯逻辑）
 *
 * 定位：译文是**只给本地用户阅读的派生数据**，存在 userData 下的 runtime 缓存里，
 * 不进安装包、不进云同步、也绝不回写角色正文。喂 AI、入提示词库仍然用英文原文。
 *
 * 缓存键是上游正文的 blob SHA：正文没改就永远命中；上游一改 SHA 就变，
 * 旧译文自然失效，不需要用户手动清缓存。
 */
import { cjkRatio, stripOuterFence } from './agency-agents-translate';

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
}

/** 列表只需要标题/简介，避免一次读回几百篇正文 */
export type AgencyTranslationIndex = Record<string, Pick<AgencyTranslationRecord, 'titleZh' | 'descriptionZh'>>;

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
 */
export function buildAgentMetaTranslatePrompt(name: string, description: string): string {
  const desc = String(description ?? '').trim();
  return `你是技术文档译者。把下面这个 AI 角色提示词的名称与简介翻译成简体中文。

必须遵守：
1. 只输出 JSON，形如 {"title":"...","description":"..."}，不要代码围栏、不要任何解释；
2. title 是角色名称，简短、术语保持原文（如 API、LLM、React、CSS 不翻译）；
3. description 逐句对应翻译，不增、不删、不概括；
4. 简介为空时，description 输出空字符串。

名称：${String(name ?? '').trim()}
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
  const descriptionZh = String(parsed.description ?? '').trim();

  if (!titleZh) return { ok: false, titleZh: '', descriptionZh, reason: '标题为空' };
  // 标题必须真的有中文，否则等于没翻
  if (cjkRatio(titleZh) < 0.2) {
    return { ok: false, titleZh: '', descriptionZh, reason: '标题不像中文译文' };
  }
  // 简介允许为空（上游本来就没写），写了就必须是中文且不夹带解释
  if (descriptionZh && cjkRatio(descriptionZh) < 0.2) {
    return { ok: true, titleZh, descriptionZh: '', reason: '简介不像中文译文，已忽略' };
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
