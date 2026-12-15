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
 * - 打开预览时暂停：正文翻译优先级更高，不和它抢带宽；
 * - 窗口不可见时暂停：用户看不见结果，继续跑只是白花额度；
 * - 单轮有预算上限：一次最多翻 PRE_TRANSLATE_BUDGET 条，翻满就停等用户点继续，
 *   避免刚打开应用就把整库 268 条一次性请求完。
 */
import { computed, getCurrentInstance, onMounted, onUnmounted, ref } from 'vue';
import type { AgencyAgentView } from '@shared/agency-agents-names';
import {
  buildAgentMetaTranslatePrompt,
  isTranslationSkippedFresh,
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
 * 单轮预算：一次最多翻多少条。
 * 268 个角色全翻一遍要 268 次请求，一进页面就全发出去等于替用户决定花多少钱；
 * 这里按轮切分，翻满就停，界面给出「还有 N 条」和「继续」，由用户决定要不要再花。
 */
export const PRE_TRANSLATE_BUDGET = 30;
/**
 * 开关的存储键。
 * 只存本机：花的是这台机器配的模型额度，没必要跟着云同步跑到别的设备上。
 */
export const PRE_TRANSLATE_ENABLED_KEY = 'agency.pretranslate.enabled';

/** 停因分类：文案交给页面按当前语言渲染，这里只给语义 */
export type PreTranslateStopCode = '' | 'noModel' | 'failures';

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
  /**
   * 翻好一条就回调：调用方更新索引，列表立刻变中文。
   * 判为「无需翻译」时带 skippedAt 回调，让内存索引也记住，本轮之后不再排队。
   */
  onTranslated: (
    contentHash: string,
    patch: { titleZh: string; descriptionZh: string; skippedAt?: string }
  ) => void;
  /** 每条之间的间隔；默认按线上节奏，测试传 0 */
  gapMs?: number;
  /** 单轮预算；默认 PRE_TRANSLATE_BUDGET，测试可调小 */
  budget?: number;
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

/** 暂停来源：同一个队列可能被多个来源同时按住，必须都放开才继续 */
type PauseReason = 'dialog' | 'hidden' | 'manual';

export function useAgencyPreTranslate(options: PreTranslateOptions) {
  const isRunning = ref(false);
  const isPaused = ref(false);
  /** 用户开关：关掉后不再排新队列，正在跑的立即停 */
  const enabled = ref(readEnabledPreference());
  /** 本轮排队总数与已完成数，界面用来显示「后台翻译 12/30」 */
  const total = ref(0);
  const done = ref(0);
  /** 停止原因：失败、没模型；翻完或用户主动关闭时为空 */
  const stoppedReason = ref('');
  /** 停因分类，给页面做 i18n 用；空串表示没停 */
  const stopCode = ref<PreTranslateStopCode>('');
  /** 连续失败条数，页面拼进提示文案 */
  const stopFailures = ref(0);
  /** 本轮预算是否已用完（不是出错，是正常的「下一批」） */
  const budgetReached = ref(false);
  /** 预算用完时还剩多少条没翻 */
  const budgetRest = ref(0);

  let stopped = true;
  /** 暂停中的来源集合，空集合等于没暂停 */
  const pauseReasons = new Set<PauseReason>();
  /**
   * 本轮已经处理过的角色（成功或失败都算）。
   * 不能只靠外部索引判断「翻过了」：调用方若不回写，同一角色会被无限重翻。
   */
  let handled = new Set<string>();

  const remaining = computed(() => Math.max(0, total.value - done.value));
  /** 实际生效的预算：外层传 0 或负数表示不限 */
  const budget = options.budget ?? PRE_TRANSLATE_BUDGET;

  function pause(reason: PauseReason = 'dialog'): void {
    pauseReasons.add(reason);
    isPaused.value = true;
  }

  function resume(reason: PauseReason = 'dialog'): void {
    pauseReasons.delete(reason);
    isPaused.value = pauseReasons.size > 0;
  }

  function stop(): void {
    stopped = true;
    isRunning.value = false;
    pauseReasons.clear();
    isPaused.value = false;
  }

  /** 清掉停因/预算状态：新一轮开始前调用 */
  function resetNotices(): void {
    stoppedReason.value = '';
    stopCode.value = '';
    stopFailures.value = 0;
    budgetReached.value = false;
    budgetRest.value = 0;
  }

  /**
   * 当前还需要翻的条目：官方无中文名、没有落盘译文、没被标记「无需翻译」、
   * 标题本身不是中文、本轮没处理过。
   */
  function pendingCandidates(): AgencyAgentView[] {
    const index = options.getIndex();
    return options.getCandidates().filter((agent) => {
      if (handled.has(agent.blobSha)) return false;
      if (agent.nameZh) return false;
      const cached = index[agent.blobSha];
      if (cached?.titleZh) return false;
      // 判定过「无需翻译」（模型坚持原样回吐英文）的条目在有效期内不再排队，
      // 否则每次打开角色库都会为它再发一次请求，用户看到的就是「每次都要翻译」。
      if (isTranslationSkippedFresh(cached?.skippedAt ?? '')) return false;
      if (alreadyChinese(agent.nameFromPath)) return false;
      return true;
    });
  }

  /** 本轮计划条数：待翻总数按预算裁剪；预算为 0 表示不限 */
  function planSize(pending: number): number {
    if (budget > 0 && pending > budget) return budget;
    return pending;
  }

  /** 从队列里逐条翻；每条成功后立刻落盘并通知调用方 */
  async function runQueue(): Promise<void> {
    const ai = await getAgencyAIModel();
    if (!ai) {
      stopCode.value = 'noModel';
      stoppedReason.value = '未配置 AI 模型，卡片暂不预翻译';
      isRunning.value = false;
      return;
    }

    let failures = 0;
    for (;;) {
      while (pauseReasons.size > 0 && !stopped) await sleep(300);
      if (stopped) return;

      const queue = pendingCandidates();
      // 每轮重算：翻译过程中清单可能被刷新，索引也在变；进度只增不减
      if (!queue.length) {
        resetNotices();
        isRunning.value = false;
        return;
      }

      // 预算用完：不是失败，只是这一轮不再花更多额度
      if (budget > 0 && done.value >= budget) {
        budgetRest.value = queue.length;
        budgetReached.value = true;
        isRunning.value = false;
        return;
      }

      // 进度上限不超过预算：否则「本轮 41 条」却只翻 30 条就停，进度条永远差一截
      const cap = budget > 0 ? budget : Number.POSITIVE_INFINITY;
      total.value = Math.max(total.value, Math.min(done.value + queue.length, cap));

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

        const rawText = res.generatedPrompt || '';
        const parsed = parseAgentMetaTranslation(rawText);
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
          } catch (e) {
            // 落盘失败仍先更新界面；下次打开会重新翻这一条，但要留痕以便排查
            console.warn('[预翻译] 译文落盘失败', agent.nameFromPath, e instanceof Error ? e.message : e);
          }
          options.onTranslated(agent.blobSha, {
            titleZh: parsed.titleZh,
            descriptionZh: parsed.descriptionZh,
          });
          done.value += 1;
        } else {
          // 生成成功但译文不合格：多数是模型把 AI / Manager 这类缩写或术语
          // 原样吐回（标题里没有汉字）。这属于「无需翻译」，不是接口故障，
          // 不能计入连续失败而停掉整个队列——否则几十条术语类型就会误报成「翻译失败」。
          failures = 0;
          const skippedAt = new Date().toISOString();
          // 必须带原文与原因留痕：否则界面只有「连续失败」、日志全是「生成成功」，
          // 报障时无法定性是哪一类判定。
          console.warn(
            '[预翻译] 译文不合格已跳过',
            JSON.stringify({
              name: agent.nameFromPath,
              reason: parsed.reason || '标题为空',
              model: ai.model,
              raw: rawText.slice(0, 200),
            })
          );
          // 关键：把「这条试过了、模型坚持不翻」落盘。
          // 不落盘的话它永远不满足「已翻译」，每次打开角色库都会重新请求一遍
          // （实测同一条被翻了 8 次），用户看到的就是「每次打开都要翻译」。
          try {
            await window.electronAPI?.agency?.saveTranslation?.({
              record: {
                contentHash: agent.blobSha,
                skippedAt,
                model: ai.model,
                translatedAt: skippedAt,
              },
            });
          } catch (e) {
            console.warn(
              '[预翻译] 跳过标记落盘失败',
              agent.nameFromPath,
              e instanceof Error ? e.message : e
            );
          }
          // 内存索引同步记上，本轮之后的「继续翻译」也不会再排它
          options.onTranslated(agent.blobSha, { titleZh: '', descriptionZh: '', skippedAt });
          // 保留英文原名，本轮继续
          done.value += 1;
        }
      } catch (e) {
        if (stopped) return;
        failures += 1;
        // 请求层异常（网络/中断/接口报错）单独留痕，与「译文不合格」区分
        console.warn('[预翻译] 请求失败', agent.nameFromPath, e instanceof Error ? e.message : e);
      }

      // 不论成功失败都记下来：失败的那条不在本轮反复重试，交给下次进页面
      handled.add(agent.blobSha);

      if (failures >= PRE_TRANSLATE_MAX_FAILURES) {
        stopCode.value = 'failures';
        stopFailures.value = failures;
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
    const pending = pendingCandidates();
    if (!pending.length) return;
    stopped = false;
    // 不重置 paused：用户在弹窗里暂停、队列此时才启动的场景，暂停意图要保留
    resetNotices();
    handled = new Set<string>();
    done.value = 0;
    total.value = planSize(pending.length);
    // 窗口本来就不可见：先按住，等可见再跑
    if (typeof document !== 'undefined' && document.hidden) pause('hidden');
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
      resetNotices();
      return;
    }
    start();
  }

  /** 界面上的「重试」：清掉失败停因后重新排队（失败的会再试一次，已落盘的跳过） */
  function retry(): void {
    if (!enabled.value) return;
    start();
  }

  /**
   * 预算用完后的「继续翻译」。
   * 语义与 retry 一致，单独暴露只是为了让界面上两个按钮各自表达自己的含义。
   */
  function continueBatch(): void {
    if (!enabled.value) return;
    start();
  }

  /**
   * 窗口可见性联动。
   * 只在有组件上下文时挂监听：这个 composable 也允许在纯逻辑测试里直接调用。
   */
  function handleVisibility(): void {
    if (document.hidden) pause('hidden');
    else resume('hidden');
  }

  if (getCurrentInstance()) {
    onMounted(() => document.addEventListener('visibilitychange', handleVisibility));
    onUnmounted(() => document.removeEventListener('visibilitychange', handleVisibility));
  }

  return {
    isRunning,
    isPaused,
    enabled,
    total,
    done,
    remaining,
    stoppedReason,
    stopCode,
    stopFailures,
    budgetReached,
    budgetRest,
    start,
    stop,
    pause,
    resume,
    setEnabled,
    retry,
    continueBatch,
  };
}
