/**
 * 角色正文的中文译文视图（渲染层）
 *
 * 只读派生：译文只用于阅读与修改，**从不写回草稿、也从不进入提示词库**，
 * 喂 AI 与入库永远用英文原文。译文只缓存在内存（按 blobSha），不落盘、不进云同步。
 *
 * 中文源不调模型：上游原文就是中文，再翻一遍只会引入改写风险。
 */
import { ref } from 'vue';
import type { AgencyPromptDraft } from '@shared/agency-agents-agent';
import {
  assembleTranslation,
  buildAgentTranslatePrompt,
  checkTranslation,
  formatTranslateProgress,
  needsTranslation,
  splitForTranslation,
  type TranslationCheck,
} from '@shared/agency-agents-translate';
import { api } from '~/lib/api';
import { streamGeneration } from '~/lib/utils/ai-request';

/** 默认 AI 配置：与 GitHub 智能检索共用「用户首选的模型」 */
async function getAIModel(): Promise<{ config: unknown; model: string } | null> {
  try {
    const cfg = await api.aiConfigs.getPreferred.query();
    if (!cfg) return null;
    const models = Array.isArray(cfg.models) ? cfg.models : [];
    const model = cfg.defaultModel || cfg.customModel || models[0] || '';
    if (!model) return null;
    return { config: cfg, model };
  } catch {
    return null;
  }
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

export function useAgencyTranslation() {
  const contentZh = ref('');
  const isTranslating = ref(false);
  const progressLabel = ref('');
  const translateError = ref('');
  /** 未通过校验的段序号：界面如实标出，不假装全文都译好了 */
  const failedChunks = ref<number[]>([]);
  /** 是否已有可展示的译文（含流式中间态） */
  const hasTranslation = ref(false);

  /** 会话级缓存：同一篇（blobSha）不重复付费翻译 */
  const cache = new Map<string, { text: string; failed: number[] }>();
  /** 串号令牌：关闭弹窗 / 换角色后，在途结果直接丢弃 */
  let token = 0;
  let stopped = false;

  function reset(): void {
    token += 1;
    stopped = true;
    contentZh.value = '';
    isTranslating.value = false;
    progressLabel.value = '';
    translateError.value = '';
    failedChunks.value = [];
    hasTranslation.value = false;
  }

  /**
   * 生成译文。逐块串行请求：单块失败不中断整篇，
   * 失败块由 assembleTranslation 保留英文原文并在界面上标注。
   */
  async function translate(draft: AgencyPromptDraft | null): Promise<void> {
    if (!draft) return;
    if (!needsTranslation(draft)) {
      translateError.value = '上游原文就是中文，无需翻译';
      return;
    }

    const cached = cache.get(draft.contentHash);
    if (cached) {
      contentZh.value = cached.text;
      failedChunks.value = cached.failed;
      hasTranslation.value = true;
      translateError.value = '';
      return;
    }

    const ai = await getAIModel();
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
      // 只有整篇都成功才缓存，避免把半成品当成结果反复复用
      if (assembled.failedChunks.length === 0) {
        cache.set(draft.contentHash, { text: assembled.text, failed: assembled.failedChunks });
      }
    } finally {
      if (myToken === token) {
        isTranslating.value = false;
        progressLabel.value = '';
      }
    }
  }

  return {
    contentZh,
    isTranslating,
    progressLabel,
    translateError,
    failedChunks,
    hasTranslation,
    translate,
    reset,
  };
}
