/**
 * agency-agents 角色库的界面状态（渲染层）
 *
 * 清单数据只来自主进程的清单缓存（`agency:listCatalog`），这里不联网：
 * 缓存位置、更新检测与字节上限都在主进程，渲染层只负责分组与筛选。
 * 正文按需下载也走主进程（`agency:previewAgent` 只返回草稿）；入库写提示词库
 * 是渲染层唯一的持久化动作，且必须先经过用户预览确认。
 */
import { computed, ref } from 'vue';
import i18n from '~/i18n';
import { api } from '~/lib/api';
import type { AgencyAgentEntry, AgencyCatalog } from '@shared/agency-agents-catalog';
import type { AgencyPromptDraft, AgentZhNames } from '@shared/agency-agents-agent';
import { agencyRoleKey, roleKeyOfDraft } from '@shared/agency-agents-import';
import {
  describeBatchResult,
  planAgencyBatch,
  type AgencyBatchFailure,
  type AgencyBatchSkip,
} from '@shared/agency-agents-batch';
import {
  groupAgentsByDivision,
  totalAgentCount,
  type AgencyDivisionGroup,
} from '@shared/agency-agents-group';
import {
  filterAgentViews,
  mergeAgentZhNames,
  orderAgentViewsByDivision,
  zhNameCoverage,
  type AgencyAgentView,
} from '@shared/agency-agents-names';
import type { AgencyTranslationIndex } from '@shared/agency-agents-translation';
import {
  summarizeOverride,
  type AgencyOverrideIndex,
  type AgencyOverrideRecord,
} from '@shared/agency-agents-override';
import {
  evaluateAgencyUpdate,
  isUpstreamNewer,
  readProvenance,
  type AgencyUpdateStatus,
} from '@shared/agency-agents-update';

import {
  importAgencyDraft,
  importAgencyDrafts,
  listImportedRoles,
  overwriteAgencyPrompt,
  recordAgencyBaseline,
  type ImportedAgencyRole,
} from '~/lib/services/agency-import.service';

/**
 * 提示条文案走 i18n。
 * composable 不在组件上下文里，用全局实例；语言随界面切换。
 */
function t(key: string, named?: Record<string, unknown>): string {
  return (i18n.global.t as (k: string, n?: Record<string, unknown>) => string)(key, named ?? {});
}

/** 侧栏「全部」用固定值，避免和真实部门 id 冲突 */
export const AGENCY_ALL_DIVISIONS = 'all';

/**
 * 读设置页存的 GitHub 访问密钥（与 GitHub 项目搜索页同一把）。
 * 检查更新/刷新清单带上它，配额从匿名 60 次/小时提升到 5000 次/小时；
 * 未配置或读取失败返回空串，走匿名请求。
 */
async function readGithubToken(): Promise<string> {
  try {
    return (await api.settingValues.string.get.query({ key: 'github.token' })) || '';
  } catch {
    return '';
  }
}

export function useAgencyAgents() {
  const catalog = ref<AgencyCatalog | null>(null);
  const isLoading = ref(false);
  const isRefreshing = ref(false);
  const isChecking = ref(false);
  const error = ref('');
  const notice = ref('');

  // ─── 中文名（列表双语） ─────────────────────────────────────────────────────
  // 上游中文名表并不完整（当前约 37% 覆盖），命中就显示中文、未命中保留英文；
  // 合并结果只活在内存里，清单缓存与云同步中的数据保持原样。
  const zhNames = ref<AgentZhNames>({});

  // ─── 已落盘的 AI 译文索引（标题/简介） ─────────────────────────────────────
  // 按上游正文 blob SHA 索引，正文没改就一直命中；只读展示，不写回清单。
  const translationIndex = ref<AgencyTranslationIndex>({})
  /**
   * 当前清单所属的来源 id（由 listCatalog 附带返回）。
   * 译文读写一律带上它：切源瞬间在途请求仍写回旧来源目录，不会串到新来源。
   */
  const activeSourceId = ref('agency-agents')
  /** 译文索引是否仍在读取：没读到就开班会把已有译文当「没翻过」重翻一遍 */
  const translationIndexLoading = ref(false)
  /** 并发加载令牌：切源后旧请求的晚到响应直接丢弃，避免覆盖新来源状态 */
  let catalogToken = 0
  let zhNamesToken = 0
  let translationIndexToken = 0
  let overrideIndexToken = 0;

  /**
   * 清单条目 + 官方中文名 + 本机 AI 译文。
   * 按界面分组顺序（divisions 顺序）排列：后台预翻译与列表共用一个顺序，
   * 用户先看到的卡片先翻，不会出现「本轮已翻 30 条但当前屏幕全是英文」。
   */
  const agentViews = computed<AgencyAgentView[]>(() => orderAgentViewsByDivision(
    mergeAgentZhNames(catalog.value?.agents ?? [], zhNames.value, translationIndex.value),
    catalog.value?.divisions ?? []
  ));

  /** 上游收录了多少条中文名，用于界面如实说明覆盖情况 */
  const zhNameCount = computed(() => zhNameCoverage(agentViews.value));
  /** 中文名表是否拉取失败：区分「上游没收录」与「这次没拉到」 */
  const zhNamesFailed = ref(false);
  /** 拉取中：此时既不能显示 0/N（像没收录），也不能显示失败 */
  const zhNamesLoading = ref(false);

  const searchText = ref('');
  const activeDivision = ref<string>(AGENCY_ALL_DIVISIONS);

  /** 先按搜索词过滤，再按部门分组；计数随之更新，保证侧栏数字与卡片数一致 */
  const groups = computed<AgencyDivisionGroup<AgencyAgentView>[]>(() => {
    const cat = catalog.value;
    if (!cat) return [];
    // 分组用补过中文名的视图条目，侧栏与卡片共用同一份数据
    const all = groupAgentsByDivision({ divisions: cat.divisions, agents: agentViews.value });
    const keyword = searchText.value.trim();
    if (!keyword) return all;
    return all
      .map((group) => {
        const agents = filterAgentViews(group.agents, keyword);
        return { ...group, agents, count: agents.length };
      })
      .filter((group) => group.count > 0);
  });

  /** 当前选中的部门；选「全部」时等于全部分组，否则只留该部门，不做隐式回落 */
  const visibleGroups = computed<AgencyDivisionGroup<AgencyAgentView>[]>(() => {
    if (activeDivision.value === AGENCY_ALL_DIVISIONS) return groups.value;
    return groups.value.filter((group) => group.id === activeDivision.value);
  });

  const totalCount = computed(() => totalAgentCount(catalog.value));
  // 必须按「部门 + 关键词」都生效后的集合求和，否则选中部门后
  // 顶栏会写「匹配 268 / 共 268」，与右侧只列 10 张卡片互相矛盾。
  const filteredCount = computed(() =>
    visibleGroups.value.reduce((sum, group) => sum + group.count, 0)
  );
  const hasCatalog = computed(() => catalog.value !== null);
  // 「筛选」包含部门选择与关键词：任一生效都要显示「匹配 X / 共 Y」，
  // 否则选中部门后顶栏仍写「共 268 个角色」，与右侧只列 10 个相互矛盾。
  const isFiltering = computed(
    () => searchText.value.trim().length > 0 || activeDivision.value !== AGENCY_ALL_DIVISIONS
  );

  function setActiveDivision(id: string): void {
    activeDivision.value = id;
  }

  function clearFilters(): void {
    searchText.value = '';
    activeDivision.value = AGENCY_ALL_DIVISIONS;
  }

  // ─── 单篇预览与入库 ──────────────────────────────────────────────────────
  // 已导入角色的唯一数据源：键 → 本机状态（含上游版本锚点与正文指纹）。
  // 「是否已导入」由它派生，不再单独维护一个 Set——两份状态一旦漂移，
  // 就会出现「标着已导入、却判断不了版本」的卡片。
  const importedRoles = ref<Map<string, ImportedAgencyRole>>(new Map());
  const importedKeys = computed(() => new Set(importedRoles.value.keys()));
  const isPreviewOpen = ref(false);
  const previewEntry = ref<AgencyAgentEntry | null>(null);
  const previewDraft = ref<AgencyPromptDraft | null>(null);
  const isPreviewLoading = ref(false);
  const isImporting = ref(false);
  const previewError = ref('');
  const importError = ref('');
  /** 覆盖上游 / 记录基准共用的进行中标志：两者都会写同一条提示词，不能并发 */
  const isUpdating = ref(false);
  /** 覆盖或记录基准失败的原文，直接摆在弹窗里，不吞掉 */
  const updateError = ref('');
  /** 在途预览的令牌：关闭弹窗或改点别的角色后，旧请求的结果直接丢弃 */
  let previewToken = 0;

  // ─── 本地副本（就地编辑） ────────────────────────────────────────────────
  // 上游清单只读，用户改的是本机一份覆盖副本，按 agentId 落盘。
  // 索引只存摘要（版本号/时间/版本数），卡片角标看它；正文只在打开弹窗时读一条。
  const overrideIndex = ref<AgencyOverrideIndex>({});
  const previewOverride = ref<AgencyOverrideRecord | null>(null);
  const isOverrideLoading = ref(false);
  const isSavingOverride = ref(false);
  const isRestoringOverride = ref(false);
  const overrideError = ref('');
  const isOverrideHistoryOpen = ref(false);

  const previewRoleKey = computed(() => (
    previewEntry.value
      ? agencyRoleKey(previewEntry.value.division, previewEntry.value.role)
      : ''
  ));
  const isPreviewImported = computed(
    () => previewRoleKey.value !== '' && importedKeys.value.has(previewRoleKey.value)
  );

  /** 当前预览角色在本机的记录；未导入为 null */
  const previewImported = computed<ImportedAgencyRole | null>(() => (
    previewRoleKey.value ? importedRoles.value.get(previewRoleKey.value) ?? null : null
  ));

  /**
   * 版本判定：锚点、正文指纹、上游 blob 三者都来自本机实际存储与清单，缺项即 unknown。
   * 未导入的角色不参与提示，返回 unknown 让界面自行跳过。
   */
  function statusOf(
    agent: AgencyAgentEntry | null,
    imported: ImportedAgencyRole | null
  ): AgencyUpdateStatus {
    if (!agent || !imported) return 'unknown';
    return evaluateAgencyUpdate({
      importedUpstreamSha: imported.upstreamSha,
      importedContentSha: imported.contentSha,
      currentContentSha: imported.currentContentSha,
      upstreamSha: agent.blobSha,
    });
  }

  /** 某条角色的更新状态（卡片角标用） */
  function updateStatusOf(agent: AgencyAgentEntry): AgencyUpdateStatus {
    return statusOf(agent, importedRoles.value.get(agencyRoleKey(agent.division, agent.role)) ?? null);
  }

  /** 是否要提示「上游已更新」（卡片角标只在导入过且上游确实变了时出现） */
  function hasUpstreamUpdate(agent: AgencyAgentEntry): boolean {
    return isAgentImported(agent) && isUpstreamNewer(updateStatusOf(agent));
  }

  const previewUpdateStatus = computed<AgencyUpdateStatus>(() => (
    statusOf(previewEntry.value, previewImported.value)
  ));

  /** 当前预览角色的副本：版本号 0 表示没改过，正文为空 */
  const previewOverrideVersion = computed(() => previewOverride.value?.history[0]?.version ?? 0);
  const previewOverrideVersionCount = computed(() => previewOverride.value?.history.length ?? 0);
  const previewOverrideSavedAt = computed(() => previewOverride.value?.updatedAt ?? '');
  const previewOverrideContent = computed(() => previewOverride.value?.content ?? '');

  function isAgentImported(agent: AgencyAgentEntry): boolean {
    return importedKeys.value.has(agencyRoleKey(agent.division, agent.role));
  }

  /** 读已导入角色索引；失败只意味着没有「已导入」标记，不阻断浏览与导入 */
  async function loadImported(): Promise<void> {
    try {
      importedRoles.value = await listImportedRoles();
    } catch {
      importedRoles.value = new Map();
    }
  }

  /**
   * 入库成功后立刻写进本机状态：卡片的「已导入」与版本提示都不用等重新读库。
   * 刚写进去的正文就是草稿正文，所以当前指纹直接复用入库指纹。
   */
  function rememberImported(key: string, draft: AgencyPromptDraft, promptId?: number): void {
    const provenance = readProvenance(draft.tags);
    const next = new Map(importedRoles.value);
    next.set(key, {
      promptId,
      title: draft.title,
      upstreamSha: provenance.upstreamSha,
      contentSha: provenance.contentSha,
      currentContentSha: provenance.contentSha,
    });
    importedRoles.value = next;
  }

  /** 点卡片：先开弹窗再下载，正文没到之前弹窗里显示加载态 */
  async function openPreview(agent: AgencyAgentEntry): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api) return;
    const token = ++previewToken;
    previewEntry.value = agent;
    previewDraft.value = null;
    previewError.value = '';
    importError.value = '';
    // 副本与正文并行读：副本可能已经在索引里，先按索引显示角标，读到再覆盖
    previewOverride.value = null;
    overrideError.value = '';
    void loadPreviewOverride(agent.id, token);
    isPreviewOpen.value = true;
    isPreviewLoading.value = true;
    try {
      const result = await api.previewAgent({ agentId: agent.id });
      if (token !== previewToken) return;
      if (result.ok && result.draft) {
        previewDraft.value = result.draft;
      } else {
        previewError.value = result.error || t('agency.notice.downloadFailed');
      }
    } catch (e) {
      if (token !== previewToken) return;
      previewError.value = e instanceof Error ? e.message : t('agency.notice.downloadFailed');
    } finally {
      if (token === previewToken) isPreviewLoading.value = false;
    }
  }

  function closePreview(): void {
    // 令牌自增让在途下载的结果作废，避免关闭后又被回填
    previewToken += 1;
    isPreviewOpen.value = false;
    isPreviewLoading.value = false;
    previewEntry.value = null;
    previewDraft.value = null;
    previewError.value = '';
    importError.value = '';
    updateError.value = '';
    previewOverride.value = null;
    overrideError.value = '';
    isOverrideLoading.value = false;
    isOverrideHistoryOpen.value = false;
  }

  /** 用户确认后才入库；写入的就是权威正文，译文不进入提示词库 */
  async function confirmImport(): Promise<boolean> {
    const draft = previewDraft.value;
    if (!draft || isImporting.value) return false;
    isImporting.value = true;
    importError.value = '';
    try {
      const promptId = await importAgencyDraft(draft);
      const key = roleKeyOfDraft(draft);
      if (key) {
        // 换新 Map 触发响应式更新，卡片上的「已导入」立即生效
        rememberImported(key, draft, promptId);
      }
      notice.value = t('agency.notice.imported', { title: draft.title });
      closePreview();
      return true;
    } catch (e) {
      importError.value = e instanceof Error ? e.message : t('agency.notice.importFailed');
      return false;
    } finally {
      isImporting.value = false;
    }
  }

  /**
   * 用上游最新正文覆盖本机这条提示词。
   * 覆盖成功后锚点就地更新，角标与提示条立刻回到「一致」，不必刷新整页。
   */
  async function overwriteWithUpstream(): Promise<boolean> {
    const draft = previewDraft.value;
    const imported = previewImported.value;
    if (!draft || !imported?.promptId || isUpdating.value) return false;
    isUpdating.value = true;
    updateError.value = '';
    try {
      await overwriteAgencyPrompt(imported.promptId, draft);
      const key = roleKeyOfDraft(draft);
      if (key) {
        const provenance = readProvenance(draft.tags);
        const next = new Map(importedRoles.value);
        next.set(key, {
          promptId: imported.promptId,
          title: imported.title,
          upstreamSha: provenance.upstreamSha,
          contentSha: provenance.contentSha,
          currentContentSha: provenance.contentSha,
        });
        importedRoles.value = next;
      }
      notice.value = t('agency.notice.overwritten', { title: draft.title });
      return true;
    } catch (e) {
      updateError.value = e instanceof Error ? e.message : t('agency.notice.overwriteFailed');
      return false;
    } finally {
      isUpdating.value = false;
    }
  }

  /**
   * 早期导入的提示词没有版本锚点，无法判断上游是否变过。
   * 这里以「当前本机正文 + 上游当前 blob」为基准补记一次，之后才能正常比对。
   */
  async function markCurrentAsBaseline(): Promise<boolean> {
    const entry = previewEntry.value;
    const imported = previewImported.value;
    if (!entry || !imported?.promptId || isUpdating.value) return false;
    isUpdating.value = true;
    updateError.value = '';
    try {
      const next = await recordAgencyBaseline(imported.promptId, entry.blobSha);
      const key = previewRoleKey.value;
      if (key) {
        const roles = new Map(importedRoles.value);
        roles.set(key, {
          ...imported,
          upstreamSha: next.upstreamSha,
          contentSha: next.contentSha,
          currentContentSha: next.contentSha,
        });
        importedRoles.value = roles;
      }
      notice.value = t('agency.notice.baselineRecorded', { title: imported.title });
      return true;
    } catch (e) {
      updateError.value = e instanceof Error ? e.message : t('agency.notice.overwriteFailed');
      return false;
    } finally {
      isUpdating.value = false;
    }
  }

  // ─── 本地副本：就地编辑与版本历史 ────────────────────────────────────────
  /** 卡片角标用：这个角色在本机有没有改过 */
  function hasOverride(agent: AgencyAgentEntry): boolean {
    return Boolean(overrideIndex.value[agent.id]);
  }

  function overrideVersionOf(agent: AgencyAgentEntry): number {
    return overrideIndex.value[agent.id]?.version ?? 0;
  }

  /** 读全部副本摘要；失败只是没有「已改」角标，不影响浏览 */
  async function loadOverrideIndex(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api?.listOverrideIndex) return;
    const myToken = ++overrideIndexToken;
    try {
      const index = await api.listOverrideIndex();
      if (myToken !== overrideIndexToken) return;
      overrideIndex.value = index ?? {};
    } catch {
      if (myToken !== overrideIndexToken) return;
      overrideIndex.value = {};
    }
  }

  /** 读某一条副本正文；令牌过期就丢弃，避免切角色后旧结果回填 */
  async function loadPreviewOverride(agentId: string, token: number): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api?.readOverride) return;
    isOverrideLoading.value = true;
    try {
      const record = await api.readOverride({ agentId });
      if (token !== previewToken) return;
      previewOverride.value = record;
      // 索引可能还没读回来：用这条记录补上，卡片角标立刻一致
      if (record && !overrideIndex.value[agentId]) {
        overrideIndex.value = { ...overrideIndex.value, [agentId]: summarizeOverride(record) };
      }
    } catch {
      if (token === previewToken) previewOverride.value = null;
    } finally {
      if (token === previewToken) isOverrideLoading.value = false;
    }
  }

  /** 写盘成功后就地更新弹窗与角标，不必重新读索引 */
  function applyOverrideRecord(agentId: string, record: AgencyOverrideRecord | null): void {
    previewOverride.value = record;
    const next = { ...overrideIndex.value };
    if (record) next[agentId] = summarizeOverride(record);
    else delete next[agentId];
    overrideIndex.value = next;
  }

  /** 保存一版副本；内容没变时不生成新版本（主进程返回 changed=false） */
  async function saveOverrideContent(content: string, description: string): Promise<boolean> {
    const entry = previewEntry.value;
    const api = window.electronAPI?.agency;
    if (!entry || !api?.saveOverride || isSavingOverride.value) return false;
    isSavingOverride.value = true;
    overrideError.value = '';
    try {
      const res = await api.saveOverride({ agentId: entry.id, content, description });
      if (!res.ok || !res.record) {
        overrideError.value = res.error || t('agency.override.saveFailed');
        return false;
      }
      applyOverrideRecord(entry.id, res.record);
      // 内容没变时主进程不生成新版本：如实说一句，别让用户以为白存了一版
      notice.value = res.changed === false
        ? t('agency.override.unchanged')
        : t('agency.override.saved', { version: res.record.history[0]?.version ?? 1 });
      return true;
    } catch (e) {
      overrideError.value = e instanceof Error ? e.message : t('agency.override.saveFailed');
      return false;
    } finally {
      isSavingOverride.value = false;
    }
  }

  /** 恢复某个历史版本：存成新版本，历史不丢 */
  async function restoreOverrideVersion(version: number): Promise<boolean> {
    const entry = previewEntry.value;
    const api = window.electronAPI?.agency;
    if (!entry || !api?.restoreOverride || isRestoringOverride.value) return false;
    isRestoringOverride.value = true;
    overrideError.value = '';
    try {
      const record = await api.restoreOverride({ agentId: entry.id, version });
      if (!record) {
        overrideError.value = t('agency.override.restoreFailed');
        return false;
      }
      applyOverrideRecord(entry.id, record);
      notice.value = t('agency.override.restored', { version });
      return true;
    } catch {
      overrideError.value = t('agency.override.restoreFailed');
      return false;
    } finally {
      isRestoringOverride.value = false;
    }
  }

  /**
   * 还原上游原文：删掉这条副本（含版本记录）。
   * 这是不可逆的删除，页面层必须先确认再调。
   */
  async function clearOverrideFor(agentId: string): Promise<boolean> {
    const api = window.electronAPI?.agency;
    if (!agentId || !api?.clearOverride) return false;
    isSavingOverride.value = true;
    overrideError.value = '';
    try {
      const res = await api.clearOverride({ agentId });
      if (!res?.ok) {
        overrideError.value = t('agency.override.revertFailed');
        return false;
      }
      if (previewEntry.value?.id === agentId) applyOverrideRecord(agentId, null);
      else {
        const next = { ...overrideIndex.value };
        delete next[agentId];
        overrideIndex.value = next;
      }
      notice.value = t('agency.override.reverted');
      return true;
    } catch {
      overrideError.value = t('agency.override.revertFailed');
      return false;
    } finally {
      isSavingOverride.value = false;
    }
  }

  function openOverrideHistory(): void {
    isOverrideHistoryOpen.value = true;
  }

  function closeOverrideHistory(): void {
    isOverrideHistoryOpen.value = false;
  }

  // ─── 批量导入 ───────────────────────────────────────────────────────────
  // 批量走「跳过预览直接入库」：多选 → 一次下载 → 逐条写入。
  // 选中的是 agent.id（稳定、便于全选当前筛选），判定重复仍用 tags 里的幂等键，
  // 两者不要混用：id 会随上游文件重命名变，幂等键跟着 tags 一起写入才有意义。
  const isSelectMode = ref(false);
  const selectedIds = ref<Set<string>>(new Set());
  const isBatchImporting = ref(false);
  /** 只有两个阶段：下载（按选择的 id 计）与写入（按可入库的草稿计） */
  const batchPhase = ref<'idle' | 'downloading' | 'importing'>('idle');
  const batchDone = ref(0);
  const batchTotal = ref(0);
  const batchFailures = ref<AgencyBatchFailure[]>([]);
  const batchSkipped = ref<AgencyBatchSkip[]>([]);

  const selectedCount = computed(() => selectedIds.value.size);

  /** 批量进度文案；页面直接展示，避免界面自己算阶段 */
  const batchProgressLabel = computed(() => {
    if (batchPhase.value === 'downloading') {
      return t('agency.notice.downloading', { done: batchDone.value, total: batchTotal.value });
    }
    if (batchPhase.value === 'importing') {
      return t('agency.notice.importing', { done: batchDone.value, total: batchTotal.value });
    }
    return '';
  });

  function isSelected(agentId: string): boolean {
    return selectedIds.value.has(agentId);
  }

  function toggleSelect(agentId: string): void {
    const next = new Set(selectedIds.value);
    if (next.has(agentId)) next.delete(agentId);
    else next.add(agentId);
    // 换新 Set 触发响应式更新，卡片勾选态立即生效
    selectedIds.value = next;
  }

  /** 退出批量模式时清空选择：留着选中态下次进来会误导入 */
  function toggleSelectMode(): void {
    isSelectMode.value = !isSelectMode.value;
    if (!isSelectMode.value) selectedIds.value = new Set();
  }

  function selectAllVisible(): void {
    const next = new Set(selectedIds.value);
    for (const group of visibleGroups.value) {
      for (const agent of group.agents) next.add(agent.id);
    }
    selectedIds.value = next;
  }

  function clearSelection(): void {
    selectedIds.value = new Set();
  }

  function clearBatchReport(): void {
    batchFailures.value = [];
    batchSkipped.value = [];
  }

  function resetBatchProgress(): void {
    batchPhase.value = 'idle';
    batchDone.value = 0;
    batchTotal.value = 0;
  }

  /**
   * 导入选中的角色。
   * 顺序：主进程批量下载（并发由主进程控制）→ 纯函数判定跳过/失败 → 渲染层串行写库。
   * 提前 return 的分支统一走 finally 收尾，不要在多处重复复位进度状态。
   */
  async function runBatchImport(): Promise<void> {
    const api = window.electronAPI?.agency;
    const ids = [...selectedIds.value];
    if (!api?.downloadBatch || isBatchImporting.value) return;
    if (ids.length === 0) {
      notice.value = t('agency.notice.noSelection');
      return;
    }
    isBatchImporting.value = true;
    error.value = '';
    notice.value = '';
    clearBatchReport();
    batchPhase.value = 'downloading';
    batchDone.value = 0;
    batchTotal.value = ids.length;
    try {
      const res = await api.downloadBatch({ agentIds: ids });
      if (res.error) {
        error.value = res.error;
        return;
      }
      const plan = planAgencyBatch(res.items, importedKeys.value);
      batchSkipped.value = plan.skipped;
      batchFailures.value = [...plan.failures];

      let importedCount = 0;
      if (plan.drafts.length > 0) {
        batchPhase.value = 'importing';
        batchDone.value = 0;
        batchTotal.value = plan.drafts.length;
        const write = await importAgencyDrafts(plan.drafts, (done, total) => {
          batchDone.value = done;
          batchTotal.value = total;
        });
        importedCount = write.imported.length;
        if (write.failures.length > 0) {
          batchFailures.value = [...batchFailures.value, ...write.failures];
        }
        if (write.imported.length > 0) {
          // 增量更新已导入索引，成功的卡片立刻出现「已导入」并带上版本锚点
          for (const item of write.imported) {
            const key = roleKeyOfDraft(item.draft);
            if (key) rememberImported(key, item.draft, item.promptId);
          }
        }
      }

      notice.value = describeBatchResult(
        importedCount,
        plan.skipped.length,
        batchFailures.value.length
      );
      // 全部成功就退出批量模式，否则保留选择让用户重试失败的那几条
      if (batchFailures.value.length === 0) {
        isSelectMode.value = false;
        selectedIds.value = new Set();
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : t('agency.notice.batchFailed');
    } finally {
      isBatchImporting.value = false;
      resetBatchProgress();
    }
  }

  /**
   * 拉取上游中文名表（主进程按清单 commitSha 缓存，失败会重试一次）。
   * 拉不到时只是列表显示英文名，不阻断浏览；但要把「没拉到」单独标记出来，
   * 界面上才能给用户一个重试入口，而不是让人以为上游没有中文名。
   */
  async function loadZhNames(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api?.listZhNames) return;
    const myToken = ++zhNamesToken;
    zhNamesLoading.value = true;
    try {
      const res = await api.listZhNames();
      if (myToken !== zhNamesToken) return;
      zhNames.value = res?.names ?? {};
      zhNamesFailed.value = !res?.ok;
    } catch {
      if (myToken !== zhNamesToken) return;
      zhNames.value = {};
      zhNamesFailed.value = true;
    } finally {
      if (myToken === zhNamesToken) zhNamesLoading.value = false;
    }
  }

  /**
   * 读已落盘的标题/简介译文；失败只是没有 AI 译名，不影响浏览。
   * sourceId 显式指定来源目录：切源后旧请求的响应由令牌丢弃，
   * 不会拿旧来源的索引覆盖新来源（那会让所有卡片瞬间变回英文）。
   */
  async function loadTranslationIndex(sourceId?: string): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api?.listTranslationIndex) return;
    const myToken = ++translationIndexToken;
    translationIndexLoading.value = true;
    try {
      const index = await api.listTranslationIndex(sourceId ? { sourceId } : undefined);
      if (myToken !== translationIndexToken) return;
      translationIndex.value = index ?? {};
    } catch {
      if (myToken !== translationIndexToken) return;
      translationIndex.value = {};
    } finally {
      if (myToken === translationIndexToken) translationIndexLoading.value = false;
    }
  }

  /**
   * 用磁盘上的完整译文索引校准页面索引。
   * 队列启动前会从主进程重读一次该来源目录的索引：即使页面加载阶段被切源竞态
   * 覆盖成空/旧来源索引，也不会把所有已翻过的条目当成没翻过再花钱重翻。
   */
  function setTranslationIndex(index: AgencyTranslationIndex): void {
    translationIndex.value = { ...(index ?? {}) };
  }

  /**
   * 后台预翻译翻好一条：换新对象触发列表重算。
   * skippedAt 用于「模型坚持不翻」的条目，记下来本轮之后不再排队。
   */
  function applyTranslation(
    contentHash: string,
    patch: { titleZh: string; descriptionZh: string; skippedAt?: string }
  ): void {
    const hash = contentHash.toLowerCase();
    const previous = translationIndex.value[hash];
    // 与主进程 mergeTranslationRecord 同一套语义：显式传了 skippedAt 以它为准；
    // 否则这次真的译出了标题或简介就清掉旧跳过标记，两者都没有才沿用
    const produced = Boolean(patch.titleZh || patch.descriptionZh);
    const skippedAt = patch.skippedAt !== undefined
      ? patch.skippedAt
      : (produced ? '' : (previous?.skippedAt ?? ''));
    translationIndex.value = {
      ...translationIndex.value,
      [hash]: {
        titleZh: patch.titleZh || previous?.titleZh || '',
        descriptionZh: patch.descriptionZh || previous?.descriptionZh || '',
        skippedAt,
      },
    };
  }

  /** 读本地清单；未刷新过时返回 null，由界面引导刷新 */
  async function loadCatalog(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api) {
      error.value = t('agency.notice.unsupported');
      return;
    }
    const myToken = ++catalogToken;
    isLoading.value = true;
    error.value = '';
    try {
      const loaded = await api.listCatalog();
      // 切源竞态：旧请求晚到直接丢弃，不能覆盖新来源的清单与来源 id
      if (myToken !== catalogToken) return;
      catalog.value = loaded;
      if (loaded?.sourceId) activeSourceId.value = loaded.sourceId;
      if (!loaded) notice.value = t('agency.notice.noCatalog');
      // 不 await：中文名与已落盘译文晚到就让卡片先显示英文名，到了自动换成中文。
      // 每次加载都带令牌：旧响应不会把新来源的索引/中文名盖掉
      void loadZhNames();
      void loadTranslationIndex(activeSourceId.value);
      // 本地副本的「已改」角标同理，晚到不影响先浏览
      void loadOverrideIndex();
    } catch (e) {
      if (myToken !== catalogToken) return;
      error.value = e instanceof Error ? e.message : t('agency.notice.readFailed');
    } finally {
      if (myToken === catalogToken) isLoading.value = false;
    }
  }

  /** 拉取上游清单并重建缓存；成功即替换本地视图 */
  async function refreshCatalog(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api) return;
    const myToken = ++catalogToken;
    const token = await readGithubToken();
    isRefreshing.value = true;
    error.value = '';
    notice.value = '';
    try {
      // 新清单对应新的 commitSha，旧中文名表可能对不上新文件名，先清空再重拉
      zhNames.value = {};
      const refreshed = await api.refreshCatalog(token || undefined);
      if (myToken !== catalogToken) return;
      catalog.value = refreshed;
      if (refreshed?.sourceId) activeSourceId.value = refreshed.sourceId;
      void loadZhNames();
      void loadTranslationIndex(activeSourceId.value);
      void loadOverrideIndex();
      notice.value = t('agency.notice.refreshed', { count: catalog.value.agents.length });
      if (
        activeDivision.value !== AGENCY_ALL_DIVISIONS
        && !catalog.value.divisions.some((division) => division.id === activeDivision.value)
      ) {
        activeDivision.value = AGENCY_ALL_DIVISIONS;
      }
    } catch (e) {
      if (myToken !== catalogToken) return;
      error.value = e instanceof Error ? e.message : t('agency.notice.refreshFailed');
    } finally {
      if (myToken === catalogToken) isRefreshing.value = false;
    }
  }

    /** 只比对 commit SHA：有更新时提示用户手动刷新，不静默覆盖 */
  async function checkUpdates(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api) return;
    const token = await readGithubToken();
    isChecking.value = true;
    error.value = '';
    notice.value = '';
    try {
      const result = await api.checkUpdates(token || undefined);
      if (result.error) {
        // 主进程已把网络错误翻成可读文案（限流/超时），这里只负责展示
        error.value = result.error;
        return;
      }
      notice.value = result.hasUpdate
        ? t('agency.notice.hasUpdate')
        : t('agency.notice.upToDate');
    } catch (e) {
      error.value = e instanceof Error ? e.message : t('agency.notice.checkFailed');
    } finally {
      isChecking.value = false;
    }
  }

  return {
    catalog,
    agentViews,
    zhNameCount,
    zhNamesFailed,
    zhNamesLoading,
    translationIndex,
    translationIndexLoading,
    activeSourceId,
    loadTranslationIndex,
    setTranslationIndex,
    applyTranslation,
    groups,
    visibleGroups,
    totalCount,
    filteredCount,
    hasCatalog,
    isFiltering,
    isLoading,
    isRefreshing,
    isChecking,
    error,
    notice,
    searchText,
    activeDivision,
    setActiveDivision,
    clearFilters,
    loadCatalog,
    loadZhNames,
    refreshCatalog,
    checkUpdates,
    // 单篇预览与入库
    isPreviewOpen,
    previewEntry,
    previewDraft,
    isPreviewLoading,
    isImporting,
    previewError,
    importError,
    isPreviewImported,
    isAgentImported,
    loadImported,
    openPreview,
    closePreview,
    confirmImport,
    // 上游更新提示与覆盖
    importedRoles,
    previewImported,
    previewUpdateStatus,
    updateStatusOf,
    hasUpstreamUpdate,
    isUpdating,
    updateError,
    overwriteWithUpstream,
    markCurrentAsBaseline,
    // 本地副本（就地编辑与修改记录）
    overrideIndex,
    previewOverride,
    previewOverrideVersion,
    previewOverrideVersionCount,
    previewOverrideSavedAt,
    previewOverrideContent,
    isOverrideLoading,
    isSavingOverride,
    isRestoringOverride,
    overrideError,
    isOverrideHistoryOpen,
    hasOverride,
    overrideVersionOf,
    loadOverrideIndex,
    saveOverrideContent,
    restoreOverrideVersion,
    clearOverrideFor,
    openOverrideHistory,
    closeOverrideHistory,
    // 批量导入
    isSelectMode,
    selectedCount,
    isBatchImporting,
    batchProgressLabel,
    batchFailures,
    batchSkipped,
    isSelected,
    toggleSelect,
    toggleSelectMode,
    selectAllVisible,
    clearSelection,
    clearBatchReport,
    runBatchImport,
  };
}
