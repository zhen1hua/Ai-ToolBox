/**
 * 角色正文 / 标题的中文译文视图（渲染层）
 *
 * 只读派生：译文只用于阅读与修改，**从不写回草稿、也从不进入提示词库**，
 * 喂 AI 与入库永远用英文原文。
 *
 * 持久化：每篇的译文按上游 blob SHA 落在 userData 缓存里（主进程原子写）。
 * 正文没改 → SHA 不变 → 再次打开直接命中，不再花一次模型调用；
 * 上游改了 → SHA 变 → 旧译文自然失效，不需要手动清缓存。
 *
 * 中文源不调模型：上游原文就是中文，再翻一遍只会引入改写风险。
 */
import { ref } from 'vue';
import type { AgencyPromptDraft } from '@shared/agency-agents-agent';
import { SOURCE_ID_RE } from '@shared/prompt-sources';
import {
  assembleTranslation,
  buildAgentTranslatePrompt,
  checkTranslation,
  cjkRatio,
  formatTranslateProgress,
  needsTranslation,
  splitForTranslation,
  type TranslationCheck,
} from '@shared/agency-agents-translate';
import {
  buildAgentMetaTranslatePrompt,
  parseAgentMetaTranslation,
  type AgencyTranslationRecord,
} from '@shared/agency-agents-translation';
import { getAgencyAIModel } from '~/lib/services/agency-ai';
import { streamGeneration } from '~/lib/utils/ai-request';

/** 已经是中文的标题不再送模型：上游中文名表命中的就是这种情况 */
function isChineseText(text: string): boolean {
  return cjkRatio(String(text ?? '')) >= 0.2;
}

/** 流式过程中把「已完成块 + 当前段」拼起来展示，保证结构不跳 */
function previewText(
  chunks: string[],
  results: (TranslationCheck | null)[],
  currentIndex: number,
  partial: string
): string {
  const parts: string[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    if (i < currentIndex) {
      const done = results[i];
      parts.push(done?.ok && done.text ? done.text : chunks[i]);
    } else if (i === currentIndex) {
      parts.push(partial);
    }
  }
  return parts.join('\n');
}

/**
 * 草稿所属来源：入库草稿的 tags 首位就是来源 id（buildPromptDraft 写入）。
 * 拿不到或非法返回 undefined，主进程回落到活动来源目录。
 */
function sourceIdOfDraft(draft: AgencyPromptDraft): string | undefined {
  const tag = Array.isArray(draft.tags) ? draft.tags[0] : '';
  return typeof tag === 'string' && SOURCE_ID_RE.test(tag) ? tag : undefined;
}

/** 读落盘译文；主进程不可用时按「没有缓存」处理，不影响继续翻译 */
async function readCachedRecord(
  contentHash: string,
  sourceId?: string
): Promise<AgencyTranslationRecord | null> {
  const agency = window.electronAPI?.agency;
  if (!agency?.getTranslation || !contentHash) return null;
  try {
    return await agency.getTranslation(sourceId ? { contentHash, sourceId } : { contentHash });
  } catch {
    return null;
  }
}

/** 写落盘译文；失败只丢缓存，不影响本次阅读 */
async function saveRecord(
  contentHash: string,
  patch: Partial<AgencyTranslationRecord>,
  sourceId?: string
): Promise<void> {
  const agency = window.electronAPI?.agency;
  if (!agency?.saveTranslation || !contentHash) return;
  try {
    const record = { ...patch, contentHash };
    await agency.saveTranslation(sourceId ? { record, sourceId } : { record });
  } catch {
    // 落盘失败：本次仍用内存里的译文，下次打开再尝试
  }
}

export function useAgencyTranslation() {
  const contentZh = ref('');
  const titleZh = ref('');
  const descriptionZh = ref('');
  const isTranslating = ref(false);
  const isTranslatingMeta = ref(false);
  const progressLabel = ref('');
  const translateError = ref('');
  /** 未通过校验的段序号：界面如实标出，不假装全文都译好了 */
  const failedChunks = ref<number[]>([]);
  /** 是否已有可展示的译文（含流式中间态） */
  const hasTranslation = ref(false);

  /** 会话级缓存：同一篇（blobSha）不重复付费翻译；落盘缓存之外的第二道防线 */
  const cache = new Map<string, { text: string; failed: number[] }>();
  /** 串号令牌：关闭弹窗 / 换角色后，在途结果直接丢弃 */
  let token = 0;
  let stopped = false;

  function reset(): void {
    token += 1;
    stopped = true;
    contentZh.value = '';
    titleZh.value = '';
    descriptionZh.value = '';
    isTranslating.value = false;
    isTranslatingMeta.value = false;
    progressLabel.value = '';
    translateError.value = '';
    failedChunks.value = [];
    hasTranslation.value = false;
  }

  /** 把缓存记录铺到界面上；标题/简介先到，正文可以后补 */
  function applyRecord(record: AgencyTranslationRecord | null): void {
    if (!record) return;
    if (record.titleZh) titleZh.value = record.titleZh;
    if (record.descriptionZh) descriptionZh.value = record.descriptionZh;
    if (record.contentZh) {
      contentZh.value = record.contentZh;
      failedChunks.value = record.failedChunks;
      hasTranslation.value = true;
    }
  }

  /**
   * 翻译标题与简介（一次短请求）。
   *
   * 三档来源：上游官方中文名 > 后台预翻译（已落盘）> 现翻。
   * 标题已有中文时只补简介，标题本身是中文时也不送模型——避免白花一次调用。
   */
  async function translateMeta(draft: AgencyPromptDraft): Promise<void> {
    if (draft.sourceLanguage === 'zh') {
      titleZh.value = draft.title;
      descriptionZh.value = draft.description;
      return;
    }

    const sourceId = sourceIdOfDraft(draft);
    const hasSourceDescription = Boolean(draft.description.trim());
    const hasSourceText = hasSourceDescription || Boolean(draft.content.trim());
    const nameIsChinese = isChineseText(draft.title);
    const needTitle = !titleZh.value && !nameIsChinese;
    // 简介缺失：原文有简介就翻译；只有正文没有简介时，让模型从正文摘录提炼一句
    const needDescription = !descriptionZh.value && hasSourceText;
    if (!needTitle && !needDescription) return;

    const ai = await getAgencyAIModel();
    if (!ai) return;
    isTranslatingMeta.value = true;
    try {
      const res = await streamGeneration({
        config: ai.config as never,
        model: ai.model,
        prompt: buildAgentMetaTranslatePrompt(
          draft.title,
          draft.description,
          hasSourceDescription ? '' : draft.content
        ),
        topic: '角色标题中文译文',
        shouldStop: () => stopped,
      });
      const parsed = parseAgentMetaTranslation(res.generatedPrompt || '');

      // 只补缺的那一格：已有的官方/预翻译不被覆盖。
      // 标题被判「无需翻译」时简介仍可能是有效的补齐结果，两部分分开取用。
      const nextTitle = needTitle ? (parsed.ok ? parsed.titleZh : '') : '';
      const nextDescription = needDescription ? (parsed.descriptionZh || '') : '';
      if (nextTitle) titleZh.value = nextTitle;
      if (nextDescription) descriptionZh.value = nextDescription;
      if (!nextTitle && !nextDescription) return;
      await saveRecord(draft.contentHash, {
        titleZh: nextTitle,
        descriptionZh: nextDescription,
        model: ai.model,
        translatedAt: new Date().toISOString(),
      }, sourceId);
    } catch {
      // 标题翻不出来就继续显示英文原名，不打扰正文翻译
    } finally {
      isTranslatingMeta.value = false;
    }
  }

  /**
   * 打开预览时调用：先读落盘译文，缺什么补什么。
   * 标题（短请求）先发，正文随后；两者互不阻塞。
   */
  async function prepare(draft: AgencyPromptDraft | null): Promise<void> {
    if (!draft) return;
    token += 1;
    stopped = false;
    const myToken = token;

    translateError.value = '';
    failedChunks.value = [];
    hasTranslation.value = false;
    contentZh.value = '';
    titleZh.value = '';
    descriptionZh.value = '';

    const cachedRecord = await readCachedRecord(draft.contentHash, sourceIdOfDraft(draft));
    if (myToken !== token) return;
    applyRecord(cachedRecord);

    // 中文源不调模型；标题/简介直接取原文
    if (draft.sourceLanguage === 'zh') {
      titleZh.value = draft.title;
      descriptionZh.value = draft.description;
      return;
    }

    // 标题与正文并行：标题一两秒就能出，正文可能要几十秒
    void translateMeta(draft);
    if (!contentZh.value) void translate(draft);
  }

  /**
   * 生成正文译文。逐块串行请求：单块失败不中断整篇，
   * 失败块由 assembleTranslation 保留英文原文并在界面上标注。
   * 已落盘的整篇译文会直接复用；重试时忽略内存缓存强制重译。
   */
  async function translate(draft: AgencyPromptDraft | null, force = false): Promise<void> {
    if (!draft) return;
    if (!needsTranslation(draft)) {
      translateError.value = '上游原文就是中文，无需翻译';
      return;
    }
    const sourceId = sourceIdOfDraft(draft);

    if (!force) {
      const cached = cache.get(draft.contentHash);
      if (cached) {
        contentZh.value = cached.text;
        failedChunks.value = cached.failed;
        hasTranslation.value = true;
        translateError.value = '';
        return;
      }
      const record = await readCachedRecord(draft.contentHash, sourceId);
      if (record?.contentZh) {
        cache.set(draft.contentHash, { text: record.contentZh, failed: record.failedChunks });
        contentZh.value = record.contentZh;
        failedChunks.value = record.failedChunks;
        hasTranslation.value = true;
        translateError.value = '';
        return;
      }
    }

    const ai = await getAgencyAIModel();
    if (!ai) {
      translateError.value = '未配置 AI 模型：请先在「设置 → AI 模型」启用一个模型';
      return;
    }

    const myToken = ++token;
    stopped = false;
    const chunks = splitForTranslation(draft.content);
    const results: (TranslationCheck | null)[] = new Array(chunks.length).fill(null);

    isTranslating.value = true;
    translateError.value = '';
    failedChunks.value = [];
    hasTranslation.value = true;
    contentZh.value = '';

    // 连续失败即中止：模型不可用时每段会一直等到超时，
    // 4 段要等好几分钟才有反馈，用户只会以为界面卡死。
    let consecutiveFailures = 0;

    try {
      for (let i = 0; i < chunks.length; i += 1) {
        if (myToken !== token || stopped) return;
        progressLabel.value = formatTranslateProgress(i, chunks.length);
        try {
          const res = await streamGeneration({
            config: ai.config as never,
            model: ai.model,
            prompt: buildAgentTranslatePrompt(chunks[i], i, chunks.length),
            topic: '角色提示词中文译文',
            onPartial: (partial) => {
              if (myToken !== token || stopped) return;
              contentZh.value = previewText(chunks, results, i, partial);
            },
            shouldStop: () => myToken !== token || stopped,
          });
          if (myToken !== token || stopped) return;
          results[i] = checkTranslation(res.generatedPrompt || '', chunks[i]);
          contentZh.value = previewText(chunks, results, i + 1, '');
          consecutiveFailures = 0;
        } catch (e) {
          // 单段失败：留空占位，继续译后面的段落，最后统一用英文原文补位
          results[i] = null;
          consecutiveFailures += 1;
          if (consecutiveFailures >= 2) {
            const reason = e instanceof Error ? e.message : '翻译请求失败';
            translateError.value = `连续 ${consecutiveFailures} 段翻译失败，已中止：${reason}`;
            break;
          }
        }
      }
      if (myToken !== token || stopped) return;

      const assembled = assembleTranslation(chunks, results);
      contentZh.value = assembled.text;
      failedChunks.value = assembled.failedChunks;
      hasTranslation.value = true;
      // 只有整篇都成功才缓存与落盘，避免把半成品当成结果反复复用
      if (assembled.failedChunks.length === 0) {
        cache.set(draft.contentHash, { text: assembled.text, failed: assembled.failedChunks });
        await saveRecord(draft.contentHash, {
          contentZh: assembled.text,
          failedChunks: [],
          model: ai.model,
          translatedAt: new Date().toISOString(),
        }, sourceId);
      }
    } finally {
      if (myToken === token) {
        isTranslating.value = false;
        progressLabel.value = '';
      }
    }
  }

  /** 重试按钮：忽略缓存强制重译正文 */
  function retranslate(draft: AgencyPromptDraft | null): Promise<void> {
    return translate(draft, true);
  }

  return {
    contentZh,
    titleZh,
    descriptionZh,
    isTranslating,
    isTranslatingMeta,
    progressLabel,
    translateError,
    failedChunks,
    hasTranslation,
    prepare,
    translate,
    retranslate,
    reset,
  };
}
