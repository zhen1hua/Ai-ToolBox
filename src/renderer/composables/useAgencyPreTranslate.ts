/**
 * 角色库标题/简介的后台预翻译（渲染层）
 *
 * 为什么要有它：上游中文名表只覆盖约三分之一，剩下的角色如果只在打开预览时
 * 才翻译，列表永远是中英混排。这里在空闲时把「官方未收录」的角色逐个翻成中文，
 * 每翻完一条就落盘（主进程按 blob SHA 存），下次进页面直接读索引，不再重复花钱。
 *
 * 简介补齐走同一队列：官方中文简介没有、AI 也没补过的角色，在翻标题的同一次
 * 请求里补一句简介；原文有 frontmatter 简介就翻译它，没有（Fabric / awesome-prompts）
 * 就让主进程取正文首段摘录、模型据此提炼——不编造原文没有的东西。
 *
 * 标题已经翻好、只缺简介的条目走单独的「只补简介」请求（buildAgentDescriptionPrompt）：
 * 不重生成标题，已有标题绝不会被改写。这类条目最容易变成「每次进页面都重翻一遍」，
 * 所以补不出来（素材读不到 / 原文既无简介也无摘录）时直接落跳过标记，不空发请求。
 *
 * 后台语义：队列按来源常驻在模块级注册表里，不跟页面实例同生共死——
 * - 切到其它页面 / 窗口最小化不取消、不暂停，回来看到的是继续后的进度；
 * - 切来源时旧来源的队列继续按自己的清单快照跑完并写回旧来源目录，
 *   新来源另起一条队列，互不串台；
 * - 单轮预算用尽或连续失败停下后，重新进页面不自动从头再翻，等用户点「继续 / 重试」。
 *
 * 约束：
 * - 每个来源内严格串行 + 每条之间留间隔，避免同时打几十个请求把模型接口打满；
 * - 只用 setTimeout 起步，用户正在滚动/点击时让路；
 * - 连续失败立即停（多半是没配模型或额度用尽），不空转 168 次；
 * - 打开预览时暂停：正文翻译优先级更高，不和它抢带宽；离开页面自动放开；
 * - 按批推进：每批最多 PRE_TRANSLATE_BUDGET 条，一批翻完歇一下自动接着下一批，
 *   直到本轮全部翻完（不再停在批次边界等用户点「继续」）；每批之间留一点间隔，
 *   既让界面刷新，也避免一整串请求毫无间断地打满模型接口；
 * - 绑定来源：每条保存都带队列所属 sourceId，落盘目录由它决定。
 */
import { computed, getCurrentInstance, onUnmounted, ref, shallowRef, type Ref } from 'vue';
import type { AgencyAgentView } from '@shared/agency-agents-names';
import {
  buildAgentDescriptionPrompt,
  buildAgentMetaTranslatePrompt,
  isTranslationSkippedFresh,
  parseAgentMetaTranslation,
  type AgencyTranslationIndex,
  type AgencyTranslationRecord,
} from '@shared/agency-agents-translation';
import { cjkRatio } from '@shared/agency-agents-translate';
import { getAgencyAIModel } from '~/lib/services/agency-ai';
import { streamGeneration } from '~/lib/utils/ai-request';

/** 每条之间的间隔：给模型限速，也让界面有机会响应滚动 */
export const PRE_TRANSLATE_GAP_MS = 500;
/** 连续失败到几次就停：正常网络抖动不该让整个队列空跑 */
export const PRE_TRANSLATE_MAX_FAILURES = 3;
/**
 * 每批条数：一批最多翻多少条，翻满歇一下就接着下一批。
 * 分批只是为了把连续请求切成一串可控的段落（每批之间留间隔、让界面刷新），
 * 不再在批次边界停下等用户点「继续」——用户要的是「一批批往下翻，直到全部翻完」。
 * 0 表示不分批。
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
   * 当前清单所属来源 id。
   * 队列按来源独立注册、保存固定写到该来源目录，不依赖主进程的「当前活动来源」。
   */
  getSourceId?: () => string;
  /**
   * 翻好一条就回调：调用方更新索引，列表立刻变中文。
   * 判为「无需翻译」时带 skippedAt 回调，让内存索引也记住，本轮之后不再排队。
   * 页面卸载或切来源后该回调自动解绑，不会污染别的来源的视图。
   */
  onTranslated: (
    contentHash: string,
    patch: { titleZh: string; descriptionZh: string; skippedAt?: string }
  ) => void;
  /**
   * 队列启动前从主进程重读到的该来源完整磁盘索引。
   * 页面索引可能因切源/加载竞态为空或仍是旧来源，用它覆盖后再排候选，
   * 避免把已翻过的条目当没翻过重翻，也让卡片立即显示落盘的译文。
   */
  onIndexLoaded?: (index: AgencyTranslationIndex) => void;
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
type PauseReason = 'dialog' | 'manual';

interface TranslatedPatch {
  titleZh: string;
  descriptionZh: string;
  skippedAt?: string;
}
type TranslatedListener = (contentHash: string, patch: TranslatedPatch) => void;

/** 译文落盘：带上队列所属来源，主进程据此把文件写进对应来源目录 */
async function persistTranslation(
  record: Partial<AgencyTranslationRecord> & { contentHash: string },
  sourceId: string
): Promise<void> {
  const agency = window.electronAPI?.agency;
  if (!agency?.saveTranslation) return;
  if (sourceId) await agency.saveTranslation({ record, sourceId });
  else await agency.saveTranslation({ record });
}

/**
 * 取原文素材（frontmatter 标题/简介、或正文摘录）。
 * IPC 不可用时按「没有素材」处理，不阻断标题翻译。
 * name 用于中文原文直采：上游本身就是中文的角色（如 agency-agents-zh）不该再送模型。
 */
async function readSourceSummary(
  agentId: string,
  sourceId: string
): Promise<{ ok: boolean; name: string; description: string; excerpt: string }> {
  const agency = window.electronAPI?.agency;
  if (!agency?.getAgentSourceSummary) return { ok: true, name: '', description: '', excerpt: '' };
  try {
    const res = await agency.getAgentSourceSummary(
      sourceId ? { agentId, sourceId } : { agentId }
    );
    return {
      ok: res?.ok !== false,
      name: String(res?.name ?? ''),
      description: String(res?.description ?? ''),
      excerpt: String(res?.excerpt ?? ''),
    };
  } catch {
    return { ok: false, name: '', description: '', excerpt: '' };
  }
}

interface RunInputs {
  candidates: readonly AgencyAgentView[];
  index: AgencyTranslationIndex;
  gapMs: number;
  /** 每批条数；0 = 不分批。批次只影响请求节奏，不影响「翻到全部完成」 */
  budget: number;
  /** true = 用户点了「继续 / 重试」：忽略上一轮的停因；false = 页面进入时的自动排队 */
  force: boolean;
}

/**
 * 单个来源的后台翻译队列。
 * 状态用 ref 存：页面重新挂载后仍读到同一份进行中的进度，而不是从 0 重来。
 */
function createTask(sourceId: string) {
  const isRunning = ref(false);
  const isPaused = ref(false);
  /** 本轮排队总数与已完成数，界面用来显示「后台翻译 12/30」 */
  const total = ref(0);
  const done = ref(0);
  /** 停止原因：失败、没模型；翻完或用户主动关闭时为空 */
  const stoppedReason = ref('');
  /** 停因分类，给页面做 i18n 用；空串表示没停 */
  const stopCode = ref<PreTranslateStopCode>('');
  /** 连续失败条数，页面拼进提示文案 */
  const stopFailures = ref(0);
  /**
   * 「本轮预算用完」的两个字段。
   * 改成按批自动推进后，队列不再停在批次边界，所以它们恒为 false / 0；
   * 保留是为了界面与测试的接口稳定（页面靠它们决定要不要显示「继续翻译」）。
   */
  const budgetReached = ref(false);
  const budgetRest = ref(0);
  const remaining = computed(() => Math.max(0, total.value - done.value));

  let stopped = true;
  /**
   * 运行令牌：stop/重开之后旧循环即使从 await 里醒来，
   * 也能凭它与当前令牌不等而认出自己已作废，绝不和新循环并跑或回写状态。
   */
  let runToken = 0;
  /** 暂停中的来源集合，空集合等于没暂停 */
  const pauseReasons = new Set<PauseReason>();
  /** 暂停等待者：resume/stop 立即唤醒，不靠轮询 */
  let pauseWaiters: (() => void)[] = [];
  /** 界面回调集合：页面卸载/切走后解绑，队列本身照常继续 */
  const listeners = new Set<TranslatedListener>();
  /**
   * 本轮已经处理过的角色（成功或失败都算）。
   * 不能只靠外部索引判断「翻过了」：调用方若不回写，同一角色会被无限重翻。
   */
  let handled = new Set<string>();
  /** 本轮清单快照：页面卸载后队列仍能靠它跑完，不依赖页面的响应式状态 */
  let candidates: AgencyAgentView[] = [];
  /** 本轮本地索引副本：随每条落盘更新，用于判断是否还需要翻 */
  let index: AgencyTranslationIndex = {};
  let gapMs = PRE_TRANSLATE_GAP_MS;
  let budget = PRE_TRANSLATE_BUDGET;

  function wakePauseWaiters(): void {
    const waiters = pauseWaiters;
    pauseWaiters = [];
    for (const wake of waiters) wake();
  }

  function pause(reason: PauseReason = 'dialog'): void {
    pauseReasons.add(reason);
    isPaused.value = true;
  }

  function resume(reason: PauseReason = 'dialog'): void {
    pauseReasons.delete(reason);
    isPaused.value = pauseReasons.size > 0;
    wakePauseWaiters();
  }

  function stop(): void {
    stopped = true;
    // 令牌自增：在途的那一轮就算已经过了检查，回来也认得出自己作废了
    runToken += 1;
    isRunning.value = false;
    pauseReasons.clear();
    isPaused.value = false;
    wakePauseWaiters();
  }

  /** 清掉停因/预算状态：新一轮开始前调用 */
  function resetNotices(): void {
    stoppedReason.value = '';
    stopCode.value = '';
    stopFailures.value = 0;
    budgetReached.value = false;
    budgetRest.value = 0;
  }

  /** 这条角色的译文索引项（键统一小写，兼容大小写不一致的旧数据） */
  function cachedOf(agent: AgencyAgentView) {
    return index[agent.blobSha] ?? index[String(agent.blobSha).toLowerCase()];
  }

  /** 还缺中文标题：官方无中文名、没有落盘译文、没被标记跳过、标题本身不是中文 */
  function needsTitle(agent: AgencyAgentView): boolean {
    if (agent.nameZh || agent.titleZhAuto) return false;
    const cached = cachedOf(agent);
    if (cached?.titleZh) return false;
    if (isTranslationSkippedFresh(cached?.skippedAt ?? '')) return false;
    if (alreadyChinese(agent.nameFromPath)) return false;
    return true;
  }

  /**
   * 还缺中文简介：官方中文简介、AI 补齐的简介都没有。
   * 官方只给了中文标题却没写简介的角色也要补——简介是针对所有角色的。
   */
  function needsDescription(agent: AgencyAgentView): boolean {
    if (agent.descriptionZh || agent.descriptionZhAuto) return false;
    const cached = cachedOf(agent);
    if (cached?.descriptionZh) return false;
    if (isTranslationSkippedFresh(cached?.skippedAt ?? '')) return false;
    return true;
  }

  /** 当前还需要处理的条目（缺标题或缺简介）；本轮已处理过的不再排 */
  function pendingCandidates(): AgencyAgentView[] {
    return candidates.filter((agent) => {
      if (handled.has(agent.blobSha)) return false;
      return needsTitle(agent) || needsDescription(agent);
    });
  }

  function applyLocal(contentHash: string, patch: TranslatedPatch): void {
    const previous = index[contentHash] ?? index[contentHash.toLowerCase()];
    const produced = Boolean(patch.titleZh || patch.descriptionZh);
    const skippedAt = patch.skippedAt !== undefined
      ? patch.skippedAt
      : (produced ? '' : (previous?.skippedAt ?? ''));
    index = {
      ...index,
      [contentHash]: {
        titleZh: patch.titleZh || previous?.titleZh || '',
        descriptionZh: patch.descriptionZh || previous?.descriptionZh || '',
        skippedAt,
      },
    };
  }

  function notify(contentHash: string, patch: TranslatedPatch): void {
    for (const listener of listeners) listener(contentHash, patch);
  }

  /**
   * 从队列里逐条翻；每条成功后立刻落盘并通知已绑定的界面。
   * @param myRun 本轮令牌：与 runToken 不等即表示已 stop/重开，旧循环必须静默退出
   */
  async function runQueue(myRun: number): Promise<void> {
    const aborted = (): boolean => stopped || myRun !== runToken;

    const ai = await getAgencyAIModel();
    if (aborted()) return;
    if (!ai) {
      stopCode.value = 'noModel';
      stoppedReason.value = '未配置 AI 模型，卡片暂不预翻译';
      isRunning.value = false;
      return;
    }

    let failures = 0;
    /** 本批已翻条数：到每批上限就歇一下接着下一批，不停在批次边界 */
    let batchDone = 0;
    for (;;) {
      while (pauseReasons.size > 0 && !aborted()) {
        await new Promise<void>((resolve) => { pauseWaiters.push(resolve); });
      }
      if (aborted()) return;

      const queue = pendingCandidates();
      // 每轮重算：本地索引随落盘更新；进度只增不减
      if (!queue.length) {
        resetNotices();
        isRunning.value = false;
        return;
      }

      // 一批翻满：歇一下自动接着下一批，而不是停下等用户点「继续」
      if (budget > 0 && batchDone >= budget) {
        batchDone = 0;
        const pauseMs = gapMs * 2;
        if (pauseMs > 0) await sleep(pauseMs);
        if (aborted()) return;
        continue;
      }

      // 进度按整轮累计：分批只是内部节奏，界面看到的是「已完成 / 本轮共多少条」
      total.value = Math.max(total.value, done.value + queue.length);

      const agent = queue[0];
      const wantTitle = needsTitle(agent);
      const wantDescription = needsDescription(agent);

      try {
        // 缺标题或缺简介时都要取原文素材：
        // - 原文有简介就翻译（或中文原文直采），没有就给摘录让模型提炼；
        // - frontmatter 的 name 也要拿——中文 fork 的标题本来就是中文，
        //   不取就无从判断，会白白送模型翻一遍（实测 320 条全排队）。
        let sourceName = '';
        let sourceDescription = '';
        let sourceExcerpt = '';
        let summaryFailed = false;
        if (wantTitle || wantDescription) {
          const summary = await readSourceSummary(agent.id, sourceId);
          if (aborted()) return;
          if (summary.ok) {
            sourceName = summary.name;
            sourceDescription = summary.description;
            sourceExcerpt = summary.excerpt;
          } else {
            summaryFailed = true;
          }
        }

        /**
         * 中文原文直采：frontmatter 里本来就是中文的标题/简介，直接拿来做中文值，
         * 对应字段不再送模型。中文源（agency-agents-zh）的 name/description 都是中文，
         * 两个字段都命中 → 一次请求都不发；英文源均不命中 → 行为逐字不变。
         *
         * 按字段独立判定很关键：英文名 + 中文简介时只翻标题，中文名 + 英文简介时只翻简介。
         */
        const nativeTitle = wantTitle && !summaryFailed && alreadyChinese(sourceName)
          ? sourceName.trim()
          : '';
        const nativeDescription = wantDescription && !summaryFailed && alreadyChinese(sourceDescription)
          ? sourceDescription.trim()
          : '';

        // 直采已满足的字段从「要模型做」里扣除；两个都满足就走下面的无请求分支
        const needTitle = wantTitle && !nativeTitle;
        const needDescription = wantDescription && !nativeDescription;

        // 两个字段都由原文直接满足：落盘、跳过模型
        if (wantTitle && wantDescription && !needTitle && !needDescription) {
          const translatedAt = new Date().toISOString();
          try {
            await persistTranslation(
              {
                contentHash: agent.blobSha,
                titleZh: nativeTitle,
                descriptionZh: nativeDescription,
                model: ai.model,
                translatedAt,
              },
              sourceId
            );
          } catch (e) {
            console.warn('[预翻译] 中文原文落盘失败', agent.nameFromPath, e instanceof Error ? e.message : e);
          }
          if (aborted()) return;
          const patch: TranslatedPatch = { titleZh: nativeTitle, descriptionZh: nativeDescription };
          applyLocal(agent.blobSha, patch);
          notify(agent.blobSha, patch);
          done.value += 1;
          failures = 0;
        } else {
        // 仅标题由原文满足（中文名 + 仍缺中文简介）：模型只补简介，标题沿用原文中文值，
        // 落盘时把 nativeTitle 合并进去，绝不覆盖。
        const attemptDescription = needDescription && !summaryFailed;
        /** 有没有可以据以提炼简介的素材（原文简介或正文摘录） */
        const hasDescriptionMaterial = Boolean(sourceDescription.trim() || sourceExcerpt.trim());

        /**
         * 只缺简介、又确实补不出来（素材读不到 / 原文既没简介也没摘录）：不发请求。
         *
         * 这里是最费钱的一条岔路：标题已经有了，若还按「标题 + 简介」发一次请求，
         * 模型会把标题重新生成一遍并覆盖旧值——用户看到的就是「昨天翻过的今天又翻」。
         * 改为只落一个带时间戳的跳过标记：7 天内不再为它排队，也不再花钱；
         * 上游补上素材后（标记过期）会自动再试。
         */
        if (!needTitle && (!attemptDescription || !hasDescriptionMaterial)) {
          const skippedAt = new Date().toISOString();
          console.warn(
            '[预翻译] 缺简介但补不出来，已跳过',
            JSON.stringify({
              name: agent.nameFromPath,
              reason: summaryFailed ? '原文素材读取失败' : '原文既没有简介也没有摘录',
              model: ai.model,
            })
          );
          try {
            await persistTranslation(
              {
                contentHash: agent.blobSha,
                // 中文名已直采到时不能丢：跳过的是简介，标题要留住
                ...(nativeTitle ? { titleZh: nativeTitle } : {}),
                skippedAt,
                model: ai.model,
                translatedAt: skippedAt,
              },
              sourceId
            );
          } catch (e) {
            console.warn(
              '[预翻译] 跳过标记落盘失败',
              agent.nameFromPath,
              e instanceof Error ? e.message : e
            );
          }
          if (aborted()) return;
          const patch: TranslatedPatch = { titleZh: nativeTitle, descriptionZh: '', skippedAt };
          applyLocal(agent.blobSha, patch);
          notify(agent.blobSha, patch);
          done.value += 1;
        } else {
          if (summaryFailed) {
            // 摘要读不到但标题还没翻：本次只翻标题，不白跑一趟；简介的缺欠由下面的
            // stillMissing 记成跳过标记，避免下次进来再为同一条发一次请求
            console.warn('[预翻译] 原文摘要读取失败，本次只翻标题', agent.nameFromPath, agent.id);
          }
          const res = await streamGeneration({
            config: ai.config as never,
            model: ai.model,
            // 标题已由原文中文直采到时走「只补简介」短请求：不重生成标题，中文名不会被改写
            prompt: needTitle
              ? buildAgentMetaTranslatePrompt(agent.nameFromPath, sourceDescription, sourceExcerpt)
              : buildAgentDescriptionPrompt(agent.nameFromPath, sourceDescription, sourceExcerpt),
            topic: '角色标题预翻译',
            shouldStop: () => aborted(),
          });
          if (aborted()) return;

          const rawText = res.generatedPrompt || '';
          const parsed = parseAgentMetaTranslation(rawText);
          // 标题与简介分别判定：标题被判「无需翻译」时，补出来的简介仍要落盘。
          // 只补简介的那次不采用模型给的标题——落盘传空串，由 mergeTranslationRecord
          // 保留已有标题，绝不改写。
          const titleZh = needTitle && parsed.ok ? parsed.titleZh : nativeTitle;
          const descriptionZh = parsed.descriptionZh || nativeDescription;
          const gotTitle = Boolean(titleZh);
          const gotDescription = Boolean(descriptionZh);

          if (gotTitle || gotDescription) {
            failures = 0;
            // 想要的那部分没产出（例如标题原样回吐、或摘录提炼不出简介）：
            // 记一个跳过标记，有效期内别再为它反复发请求；该标记由调用方显式传入，
            // 合并规则保证「显式传入优先」，不会因为同一次存了标题就被清掉。
            // 简介这一侧按「是否缺」判，而不是「这次有没有尝试」：素材读不到时
            // 根本没机会尝试，若不算缺，就会留下「缺简介又没标记」的记录，
            // 每次进页面都被重新排队（那正是重复花钱的入口）。
            const stillMissing = (needTitle && !gotTitle) || (needDescription && !gotDescription);
            const skippedAt = stillMissing ? new Date().toISOString() : '';
            try {
              await persistTranslation(
                {
                  contentHash: agent.blobSha,
                  titleZh,
                  descriptionZh,
                  model: ai.model,
                  translatedAt: new Date().toISOString(),
                  ...(skippedAt ? { skippedAt } : {}),
                },
                sourceId
              );
            } catch (e) {
              // 落盘失败仍先更新界面；下次打开会重新翻这一条，但要留痕以便排查
              console.warn('[预翻译] 译文落盘失败', agent.nameFromPath, e instanceof Error ? e.message : e);
            }
            if (aborted()) return;
            const patch: TranslatedPatch = {
              titleZh,
              descriptionZh,
              ...(skippedAt ? { skippedAt } : {}),
            };
            applyLocal(agent.blobSha, patch);
            notify(agent.blobSha, patch);
            done.value += 1;
          } else {
            // 生成成功但什么都没产出：多数是模型把 AI / Manager 这类缩写或术语
            // 原样吐回（标题里没有汉字），或摘录里提炼不出简介。这属于「无需翻译」，
            // 不是接口故障，不能计入连续失败而停掉整个队列——否则术语类型会误报成「翻译失败」。
            failures = 0;
            const skippedAt = new Date().toISOString();
            // 必须带原文与原因留痕：否则界面只有「连续失败」、日志全是「生成成功」，
            // 报障时无法定性是哪一类判定。
            console.warn(
              '[预翻译] 译文不合格已跳过',
              JSON.stringify({
                name: agent.nameFromPath,
                reason: parsed.reason || '标题与简介都为空',
                wantTitle: needTitle,
                wantDescription: needDescription,
                model: ai.model,
                raw: rawText.slice(0, 200),
              })
            );
            // 关键：把「这条试过了、模型坚持不翻」落盘。
            // 不落盘的话它永远不满足「已翻译」，每次打开角色库都会重新请求一遍
            // （实测同一条被翻了 8 次），用户看到的就是「每次打开都要翻译」。
            try {
              await persistTranslation(
                {
                  contentHash: agent.blobSha,
                  ...(nativeTitle ? { titleZh: nativeTitle } : {}),
                  ...(nativeDescription ? { descriptionZh: nativeDescription } : {}),
                  skippedAt,
                  model: ai.model,
                  translatedAt: skippedAt,
                },
                sourceId
              );
            } catch (e) {
              console.warn(
                '[预翻译] 跳过标记落盘失败',
                agent.nameFromPath,
                e instanceof Error ? e.message : e
              );
            }
            if (aborted()) return;
            const patch: TranslatedPatch = {
              titleZh: nativeTitle,
              descriptionZh: nativeDescription,
              skippedAt,
            };
            applyLocal(agent.blobSha, patch);
            notify(agent.blobSha, patch);
            // 保留英文原名，本轮继续
            done.value += 1;
          }
        }
        }
      } catch (e) {
        if (aborted()) return;
        failures += 1;
        // 请求层异常（网络/中断/接口报错）单独留痕，与「译文不合格」区分
        console.warn('[预翻译] 请求失败', agent.nameFromPath, e instanceof Error ? e.message : e);
      }

      // 不论成功失败都记下来：失败的那条不在本轮反复重试，交给下次
      handled.add(agent.blobSha);
      batchDone += 1;

      if (failures >= PRE_TRANSLATE_MAX_FAILURES) {
        stopCode.value = 'failures';
        stopFailures.value = failures;
        stoppedReason.value = `连续 ${failures} 条翻译失败，已暂停后台预翻译`;
        isRunning.value = false;
        return;
      }

      await sleep(gapMs);
      if (aborted()) return;
      // 翻完最后一条：下一轮会拿到空队列自然结束
    }
  }

  /**
   * 用新的页面快照开始（或续上）本来源的一轮队列。
   * 已在跑则什么都不做：重新进页面/切回来不能把进度清零重翻；
   * 上一轮因连续失败停下时，只有用户显式点「重试」(force) 才重开。
   * 一轮之内按批推进、自动续翻，直到待翻清单清空。
   */
  function begin(inputs: RunInputs): void {
    if (isRunning.value && !stopped) return;
    if (!inputs.force && (budgetReached.value || stopCode.value !== '')) return;

    candidates = inputs.candidates.map((agent) => ({ ...agent }));
    index = { ...inputs.index };
    gapMs = inputs.gapMs;
    budget = inputs.budget;

    const pending = pendingCandidates();
    if (!pending.length) {
      if (inputs.force) resetNotices();
      return;
    }

    resetNotices();
    stopped = false;
    runToken += 1;
    const myRun = runToken;
    handled = new Set<string>();
    done.value = 0;
    total.value = pending.length;
    // 不重置 paused：用户在弹窗里暂停、队列此时才启动的场景，暂停意图要保留
    isRunning.value = true;
    whenIdle(() => { void runQueue(myRun); });
  }

  return {
    sourceId,
    isRunning,
    isPaused,
    total,
    done,
    remaining,
    stoppedReason,
    stopCode,
    stopFailures,
    budgetReached,
    budgetRest,
    pause,
    resume,
    stop,
    resetNotices,
    begin,
    attachListener: (listener: TranslatedListener) => { listeners.add(listener); },
    detachListener: (listener: TranslatedListener) => { listeners.delete(listener); },
  };
}

type PreTranslateTask = ReturnType<typeof createTask>;

/** 来源 id → 后台队列。模块级常驻，页面卸载/切来源都不销毁 */
const tasks = new Map<string, PreTranslateTask>();

function getTask(sourceId: string): PreTranslateTask {
  let task = tasks.get(sourceId);
  if (!task) {
    task = createTask(sourceId);
    tasks.set(sourceId, task);
  }
  return task;
}

/** 关闭全局开关时把所有来源的队列都停下并清掉提示，后台不会继续花钱 */
function stopAllTasks(): void {
  for (const task of tasks.values()) {
    task.stop();
    task.resetNotices();
  }
}

/** 仅供单测：清空模块级队列状态，避免用例间互相污染（也会停掉旧循环） */
export function resetPreTranslateTasksForTest(): void {
  for (const task of tasks.values()) task.stop();
  tasks.clear();
}

export function useAgencyPreTranslate(options: PreTranslateOptions) {
  /** 用户开关：关掉后全局停止所有来源的队列，正在跑的立即停 */
  const enabled = ref(readEnabledPreference());
  /** 当前页面绑定的来源队列；切来源/卸载只解绑，不影响队列本体继续跑 */
  const current = shallowRef<PreTranslateTask | null>(null);
  /** 本页面是否按住了弹窗暂停：离开页面时只放掉自己按的那一个 */
  let dialogPaused = false;
  /** 启动令牌：切源/卸载后，尚未完成的启动准备（等索引）必须作废 */
  let bindToken = 0;

  const listener: TranslatedListener = (contentHash, patch) => {
    options.onTranslated(contentHash, patch);
  };

  function sourceIdNow(): string {
    return options.getSourceId?.() ?? '';
  }

  /** 解绑界面回调并放开本页面按的暂停；队列本身照常跑（后台语义） */
  function unbind(): void {
    const task = current.value;
    if (!task) return;
    task.detachListener(listener);
    if (dialogPaused) {
      task.resume('dialog');
      dialogPaused = false;
    }
    current.value = null;
  }

  function bind(task: PreTranslateTask): void {
    if (current.value === task) {
      task.attachListener(listener);
      return;
    }
    unbind();
    task.attachListener(listener);
    current.value = task;
  }

  function detach(): void {
    bindToken += 1;
    unbind();
  }

  /** 从主进程读该来源的完整磁盘译文索引；IPC 不可用或失败时退回页面内存索引 */
  async function readDiskIndex(sourceId: string): Promise<AgencyTranslationIndex | null> {
    const api = window.electronAPI?.agency;
    if (!api?.listTranslationIndex) return null;
    try {
      const loaded = await api.listTranslationIndex(sourceId ? { sourceId } : undefined);
      return loaded ?? {};
    } catch {
      return null;
    }
  }

  /**
   * 页面进入/来源刷新/点继续时排队：
   * 先重读磁盘索引校准页面视图，再复用同来源已有队列（在跑就直接续上原进度）。
   * 若没有 `listTranslationIndex`（纯逻辑测试），全程同步直接进入 start。
   */
  async function beginRun(force: boolean): Promise<void> {
    if (!enabled.value) return;
    const myToken = ++bindToken;
    const sourceId = sourceIdNow();
    const diskIndex = await readDiskIndex(sourceId);
    if (myToken !== bindToken || !enabled.value) return;
    if (diskIndex) options.onIndexLoaded?.(diskIndex);
    const task = getTask(sourceId);
    bind(task);
    task.begin({
      candidates: options.getCandidates(),
      index: diskIndex ?? options.getIndex(),
      gapMs: options.gapMs ?? PRE_TRANSLATE_GAP_MS,
      budget: options.budget ?? PRE_TRANSLATE_BUDGET,
      force,
    });
  }

  function start(): void {
    void beginRun(false);
  }

  /** 用户点「继续 / 重试」：忽略上轮预算用尽 / 停因，用最新快照重开一轮 */
  function runFresh(): void {
    void beginRun(true);
  }

  function pause(reason: PauseReason = 'dialog'): void {
    const task = current.value ?? getTask(sourceIdNow());
    if (reason === 'dialog') dialogPaused = true;
    task.pause(reason);
  }

  function resume(reason: PauseReason = 'dialog'): void {
    if (reason === 'dialog') dialogPaused = false;
    const task = current.value ?? tasks.get(sourceIdNow());
    task?.resume(reason);
  }

  function stop(): void {
    bindToken += 1;
    dialogPaused = false;
    const task = current.value ?? tasks.get(sourceIdNow());
    task?.stop();
  }

  /**
   * 用户拨开关。
   * 关闭要立刻停掉所有来源并清掉「失败」字样——那是用户的选择，不是出错；
   * 打开则为本来源重新排队，已经落盘的角色仍会被跳过。
   */
  function setEnabled(value: boolean): void {
    enabled.value = value;
    try {
      localStorage.setItem(PRE_TRANSLATE_ENABLED_KEY, value ? '1' : '0');
    } catch {
      // 存不住也不影响本次会话的开关效果
    }
    if (!value) {
      bindToken += 1;
      dialogPaused = false;
      stopAllTasks();
      return;
    }
    start();
  }

  /** 界面上的「重试」：清掉失败停因后重新排队（失败的会再试一次，已落盘的跳过） */
  function retry(): void {
    runFresh();
  }

  /** 预算用完后的「继续翻译」：语义与 retry 一致，单独暴露只是让两个按钮各自表达含义 */
  function continueBatch(): void {
    runFresh();
  }

  if (getCurrentInstance()) {
    // 离开页面只解绑界面、不取消队列：后台继续跑，回来还看得到进度
    onUnmounted(() => { detach(); });
  }

  const isRunning = computed(() => current.value?.isRunning.value ?? false);
  const isPaused = computed(() => current.value?.isPaused.value ?? false);
  const total = computed(() => current.value?.total.value ?? 0);
  const done = computed(() => current.value?.done.value ?? 0);
  const remaining = computed(() => current.value?.remaining.value ?? 0);
  const stoppedReason = computed(() => current.value?.stoppedReason.value ?? '');
  const stopCode = computed<PreTranslateStopCode>(() => current.value?.stopCode.value ?? '');
  const stopFailures = computed(() => current.value?.stopFailures.value ?? 0);
  const budgetReached = computed(() => current.value?.budgetReached.value ?? false);
  const budgetRest = computed(() => current.value?.budgetRest.value ?? 0);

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
    detach,
    setEnabled,
    retry,
    continueBatch,
  };
}
