/**
 * agency-agents 正文中文译文的构造逻辑（主进程 / 渲染进程共用纯逻辑，无副作用）
 *
 * 三条硬规则（产品决策 A 案）：
 * 1. 译文只是**只读派生视图**：只用于阅读与修改，喂 AI 与入库永远用英文原文；
 * 2. 上游原文本身是中文的不调翻译（由调用方按 sourceLanguage 判断）；
 * 3. 不得因翻译改变原意：按块逐段翻译、保留 Markdown 结构、代码与专有名词不译，
 *    并且对模型输出做一次结构化校验，不合格的块原样保留英文并标记，绝不猜测拼凑。
 */
import type { AgencyPromptDraft } from './agency-agents-agent';

/** 单块字符上限：兼顾上下文完整与输出长度（超长会被模型截断） */
export const TRANSLATE_CHUNK_MAX_CHARS = 3000;
/** 块太小会退化成碎片请求，低于此值尽量并入前一块 */
const TRANSLATE_CHUNK_MIN_CHARS = 200;

/**
 * 是否需要对草稿生成译文。
 * 中文源不翻译——上游原文就是中文，再走一遍模型只会引入改写风险。
 */
export function needsTranslation(draft: Pick<AgencyPromptDraft, 'sourceLanguage' | 'content'>): boolean {
  if (draft.sourceLanguage === 'zh') return false;
  return String(draft.content ?? '').trim().length > 0;
}

/**
 * 按段落切块。
 *
 * 切分规则：
 * - 只在行边界切，且优先切在空行（段落边界），不把一句话劈成两半；
 * - 代码围栏（```）内部不切，否则模型会看到半截代码；
 * - 各块 join('\n') 后与原文逐字一致，保证译文结构与原文段落一一对应。
 */
export function splitForTranslation(
  text: string,
  maxChars: number = TRANSLATE_CHUNK_MAX_CHARS
): string[] {
  const source = String(text ?? '');
  if (source.trim() === '') return [];
  if (source.length <= maxChars) return [source];

  const lines = source.split('\n');
  const chunks: string[] = [];
  let start = 0;
  let size = 0;
  let inFence = false;

  const pushUpTo = (end: number): void => {
    chunks.push(lines.slice(start, end).join('\n'));
    start = end;
    size = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) inFence = !inFence;
    size += line.length + 1;
    if (inFence) continue;
    // 段落边界：攒到六成上限就切，避免出现一堆过小的块
    if (line.trim() === '' && size >= Math.floor(maxChars * 0.6)) {
      pushUpTo(i + 1);
      continue;
    }
    // 兜底：整篇没有空行（紧凑列表）时按上限硬切
    if (size > maxChars * 2) pushUpTo(i + 1);
  }
  if (start < lines.length) chunks.push(lines.slice(start).join('\n'));

  // 末尾过短的块并入前一块，少发一次请求
  if (chunks.length > 1 && chunks[chunks.length - 1].length < TRANSLATE_CHUNK_MIN_CHARS) {
    const tail = chunks.pop() as string;
    chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n${tail}`;
  }
  return chunks;
}

/**
 * 单块翻译指令。
 * 明确要求「只输出译文」，并把代码/命令/专有名词排除在翻译之外；
 * 同时告知这是第几段，避免模型自行补上下文或总结全文。
 */
export function buildAgentTranslatePrompt(
  chunk: string,
  index: number,
  total: number
): string {
  return `你是技术文档译者。把下面这段 Markdown（AI 角色提示词的一部分）逐段翻译成简体中文。

必须遵守：
1. 逐句对应翻译，不增、不删、不概括、不总结，不添加任何解释、前言或后记；
2. 保留原有 Markdown 结构（标题层级、列表、表格、引用、代码围栏）与段落顺序；
3. 代码块、命令行、文件路径、URL、变量名、配置键名以及 React、API、LLM 这类通用技术名词保持原文，不翻译；
4. 不要输出原文，不要输出「以下是译文」「翻译如下」之类的说明；
5. 只输出译文本身，不要用代码围栏包裹整段输出。

这是全篇的第 ${index + 1}/${total} 段，只翻译这一段，不要补充上下文。

---
${chunk}`;
}

/** 模型偶尔会把整段输出包进 ```markdown 围栏，这里剥掉一层 */
export function stripOuterFence(text: string): string {
  const raw = String(text ?? '').trim();
  const m = raw.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n?```$/i);
  return m ? m[1] : raw;
}

/** 去掉模型常见的开场白，只留正文 */
export function stripTranslationPreamble(text: string): string {
  return String(text ?? '')
    .replace(/^\s*(以下是(这段|该段)?(译文|翻译)[^\n]*\n+)/, '')
    .replace(/^\s*(这是(这段|该段)?(译文|翻译)[^\n]*\n+)/, '')
    .replace(/^\s*译文[:：]\s*\n+/, '')
    .replace(/^\s*翻译如下[:：]?\s*\n+/, '')
    .trim();
}

/** CJK 占比：用来判断模型到底有没有翻译，而不是把英文原样吐回来 */
export function cjkRatio(text: string): number {
  const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (cjk === 0 && latin === 0) return 0;
  return cjk / (cjk + latin);
}

export interface TranslationCheck {
  ok: boolean;
  /** 清洗后的译文（去围栏、去开场白） */
  text: string;
  reason?: string;
}

/**
 * 校验单块译文是否可用。
 * 判据刻意保守：宁可保留英文原文并提示「这一段没译好」，也不接受
 * 把原文吐回来、或加了一堆解释的「假译文」——那会改变提示词的原意。
 */
export function checkTranslation(raw: string, source: string): TranslationCheck {
  const cleaned = stripTranslationPreamble(stripOuterFence(raw));
  if (!cleaned) return { ok: false, text: '', reason: '模型返回空内容' };

  const sourceRatio = cjkRatio(source);
  // 原文本身几乎没中文（正常英文源）：译文中文占比必须明显高于原文
  if (sourceRatio < 0.1 && cjkRatio(cleaned) < 0.2) {
    return { ok: false, text: cleaned, reason: '返回内容不像中文译文' };
  }

  // 长度比例：中文通常短于英文，但出现大段解释会显著变长
  const ratio = cleaned.length / Math.max(1, source.length);
  if (ratio > 1.6) {
    return { ok: false, text: cleaned, reason: '译文明显长于原文，疑似夹带解释' };
  }
  if (ratio < 0.05) {
    return { ok: false, text: cleaned, reason: '译文过短，疑似被截断' };
  }
  return { ok: true, text: cleaned };
}

export interface TranslationResult {
  /** 拼接后的译文；失败块的位置保留英文原文 */
  text: string;
  /** 未能通过校验的块序号（从 0 开始），供界面如实提示 */
  failedChunks: number[];
}

/**
 * 把逐块译文拼回全文。
 * 失败的块用英文原文占位：宁可让用户看到一段英文，也不能让译文缺段——
 * 缺段会让人误以为原文没有这部分内容。
 */
export function assembleTranslation(
  sources: readonly string[],
  translated: readonly (TranslationCheck | null)[]
): TranslationResult {
  const failedChunks: number[] = [];
  const parts = sources.map((source, index) => {
    const result = translated[index];
    if (result?.ok && result.text) return result.text;
    failedChunks.push(index);
    return source;
  });
  return { text: parts.join('\n'), failedChunks };
}

/** 给用户看的段数提示，例如「第 2/5 段」 */
export function formatTranslateProgress(index: number, total: number): string {
  return `第 ${index + 1}/${total} 段`;
}
