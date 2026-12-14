/**
 * 角色库标题/简介的后台预翻译（渲染层）
 *
 * 为什么要有它：上游中文名表只覆盖约三分之一，剩下的角色如果只在打开预览时
 * 才翻译，列表永远是中英混排。这里在空闲时把「官方未收录」的角色逐个翻成中文，
 * 每翻完一条就落盘（主进程按 blob SHA 存），下次进页面直接读索引，不再重复花钱。
 *
 * 约束：
 * - 严格串行 + 每条之间留间隔，避免同时打几十个请求把模型接口打满；
 * - 只用 requestIdleCallback 起步，用户正在滚动/点击时让路；
 * - 连续失败立即停（多半是没配模型或额度用尽），不空转 168 次；
 * - 打开预览时暂停：正文翻译优先级更高，不和它抢带宽。
 */
import { computed, ref } from 'vue';
import type { AgencyAgentView } from '@shared/agency-agents-names';
import {
  buildAgentMetaTranslatePrompt,
  parseAgentMetaTranslation,
  type AgencyTranslationIndex,
} from '@shared/agency-agents-translation';
import { cjkRatio } from '@shared/agency-agents-translate';
import { getAgencyAIModel } from '~/lib/services/agency-ai';
import { streamGeneration } from '~/lib/utils/ai-request';

/** 每条之间的间隔：给模型限速，也让界面有机会响应滚动 */
export const PRE_TRANSLATE_GAP_MS = 500;
/** 连续失败到几次就停：正常网络抖动不该让整个队列空跑 */
export const PRE_TRANSLATE_MAX_FAILURES = 3;
/**
 * 开关的存储键。
 * 只存本机：花的是这台机器配的模型额度，没必要跟着云同步跑到别的设备上。
 */
export const PRE_TRANSLATE_ENABLED_KEY = 'agency.pretranslate.enabled';

/**
 * 默认开启。
 * 用户要的是「空闲时后台自动预翻译」，所以缺省按开处理；
 * 只有明确存过 '0' 才算关。
 */
function readEnabledPreference(): boolean {
  try {
    return localStorage.getItem(PRE_TRANSLATE_ENABLED_KEY) !== '0';
  } catch {
    // 存储不可用（隐私模式等）：按默认开启，仅本次会话有效
    return true;
  }
}

interface PreTranslateOptions {
  /** 当前所有角色视图；内部按「官方无中文名、也没有已落盘译文」筛排队 */
  getCandidates: () => readonly AgencyAgentView[];
  /** 已落盘的标题/简介索引，用来跳过已经翻过的 */
  getIndex: () => AgencyTranslationIndex;
  /** 翻好一条就回调：调用方更新索引，列表立刻变中文 */
  onTranslated: (contentHash: string, patch: { titleZh: string; descriptionZh: string }) => void;
  /** 每条之间的间隔；默认按线上节奏，测试传 0 */
  gapMs?: number;
}

/**
 * 让出一帧再开始。
 *
 * 不用 requestIdleCallback：窗口不在前台时浏览器会把它压到很低频甚至不调度，
 * 表现为「进度停在 0/168」而请求一个都没发。setTimeout 至少保证队列一定能启动，
 * 真正的限速由每条之间的间隔与串行执行负责。
 */
function whenIdle(fn: () => void): void {
  setTimeout(fn, 0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 标题本身已经是中文的不送模型（有些角色名上游就是中文） */
function alreadyChinese(text: string): boolean {
  return cjkRatio(String(text ?? '')) >= 0.2;
}

export function useAgencyPreTranslate(options: PreTranslateOptions) {
  const isRunning = ref(false);
  const isPaused = ref(false);
  /** 用户开关：关掉后不再排新队列，正在跑的立即停 */
  const enabled = ref(readEnabledPreference());
  /** 本轮排队总数与已完成数，界面用来显示「后台翻译 12/168」 */
  const total = ref(0);
  const done = ref(0);
  /** 停止原因：失败、没模型；翻完或用户主动关闭时为空 */
  const stoppedReason = ref('');

  let stopped = true;
  /** 暂停时置位，循环里等它恢复 */
  let paused = false;
  /**
   * 本轮已经处理过的角色（成功或失败都算）。
   * 不能只靠外部索引判断「翻过了」：调用方若不回写，同一角色会被无限重翻。
   */
  let handled = new Set<string>();

  const remaining = computed(() => Math.max(0, total.value - done.value));

  function pause(): void {
    paused = true;
    isPaused.value = true;
  }

  function resume(): void {
    paused = false;
    isPaused.value = false;
  }

  function stop(): void {
    stopped = true;
    isRunning.value = false;
    paused = false;
    isPaused.value = false;
  }

  /** 当前还需要翻的条目：官方无中文名、也没有落盘译文、标题不是中文、本轮没处理过 */
  function pendingCandidates(): AgencyAgentView[] {
    const index = options.getIndex();
    return options.getCandidates().filter((agent) => {
      if (handled.has(agent.blobSha)) return false;
      if (agent.nameZh) return false;
      if (index[agent.blobSha]?.titleZh) return false;
      if (alreadyChinese(agent.nameFromPath)) return false;
      return true;
    });
  }

  /** 从队列里逐条翻；每条成功后立刻落盘并通知调用方 */
  async function runQueue(): Promise<void> {
    const ai = await getAgencyAIModel();
    if (!ai) {
      stoppedReason.value = '未配置 AI 模型，卡片暂不预翻译';
      isRunning.value = false;
      return;
    }

    let failures = 0;
    for (;;) {
      while (paused && !stopped) await sleep(300);
      if (stopped) return;

      const queue = pendingCandidates();
      // 每轮重算：翻译过程中清单可能被刷新，索引也在变；进度只增不减
      if (!queue.length) {
        stoppedReason.value = '';
        isRunning.value = false;
        return;
      }
      total.value = Math.max(total.value, done.value + queue.length);

      const agent = queue[0];
      try {
        const res = await streamGeneration({
          config: ai.config as never,
          model: ai.model,
          prompt: buildAgentMetaTranslatePrompt(agent.nameFromPath, ''),
          topic: '角色标题预翻译',
          shouldStop: () => stopped,
        });
        if (stopped) return;

        const parsed = parseAgentMetaTranslation(res.generatedPrompt || '');
        if (parsed.ok && parsed.titleZh) {
          failures = 0;
          try {
            await window.electronAPI?.agency?.saveTranslation?.({
              record: {
                contentHash: agent.blobSha,
                titleZh: parsed.titleZh,
                descriptionZh: parsed.descriptionZh,
                model: ai.model,
                translatedAt: new Date().toISOString(),
              },
            });
          } catch {
            // 落盘失败仍先更新界面；下次打开会重新翻这一条
          }
          options.onTranslated(agent.blobSha, {
            titleZh: parsed.titleZh,
            descriptionZh: parsed.descriptionZh,
          });
          done.value += 1;
        } else {
          failures += 1;
          // 模型把英文抄回来之类：不算成功，但也不重试同一条，直接跳过
          done.value += 1;
        }
      } catch {
        if (stopped) return;
        failures += 1;
      }

      // 不论成功失败都记下来：失败的那条不在本轮反复重试，交给下次进页面
      handled.add(agent.blobSha);

      if (failures >= PRE_TRANSLATE_MAX_FAILURES) {
        stoppedReason.value = `连续 ${failures} 条翻译失败，已暂停后台预翻译`;
        isRunning.value = false;
        return;
      }

      await sleep(options.gapMs ?? PRE_TRANSLATE_GAP_MS);
      if (stopped) return;
      // 翻完最后一条：下一轮会拿到空队列自然结束
    }
  }

  /** 开始后台预翻译；已在跑、已关闭或不缺条目时什么都不做 */
  function start(): void {
    if (!enabled.value) return;
    if (isRunning.value && !stopped) return;
    if (!pendingCandidates().length) return;
    stopped = false;
    // 不重置 paused：用户在弹窗里暂停、队列此时才启动的场景，暂停意图要保留
    stoppedReason.value = '';
    handled = new Set<string>();
    done.value = 0;
    total.value = pendingCandidates().length;
    isRunning.value = true;
    whenIdle(() => { void runQueue(); });
  }

  /**
   * 用户拨开关。
   * 关闭要立刻停并清掉「失败」字样——那是用户的选择，不是出错；
   * 打开则重新排队，已经落盘的角色仍会被 pendingCandidates 跳过。
   */
  function setEnabled(value: boolean): void {
    enabled.value = value;
    try {
      localStorage.setItem(PRE_TRANSLATE_ENABLED_KEY, value ? '1' : '0');
    } catch {
      // 存不住也不影响本次会话的开关效果
    }
    if (!value) {
      stop();
      stoppedReason.value = '';
      return;
    }
    start();
  }

  /** 界面上的「重试」：清掉失败停因后重新排队（失败的会再试一次，已落盘的跳过） */
  function retry(): void {
    if (!enabled.value) return;
    stoppedReason.value = '';
    start();
  }

  return {
    isRunning,
    isPaused,
    enabled,
    total,
    done,
    remaining,
    stoppedReason,
    start,
    stop,
    pause,
    resume,
    setEnabled,
    retry,
  };
}
