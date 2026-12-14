/**
 * agency-agents 角色库的界面状态（渲染层）
 *
 * 数据只来自主进程的清单缓存（`agency:listCatalog`），这里不联网、不落盘：
 * 缓存位置、更新检测与字节上限都在主进程，渲染层只负责分组与筛选。
 */
import { computed, ref } from 'vue';
import type { AgencyCatalog } from '@shared/agency-agents-catalog';
import {
  filterAgents,
  groupAgentsByDivision,
  totalAgentCount,
  type AgencyDivisionGroup,
} from '@shared/agency-agents-group';

/** 侧栏「全部」用固定值，避免和真实部门 id 冲突 */
export const AGENCY_ALL_DIVISIONS = 'all';

export function useAgencyAgents() {
  const catalog = ref<AgencyCatalog | null>(null);
  const isLoading = ref(false);
  const isRefreshing = ref(false);
  const isChecking = ref(false);
  const error = ref('');
  const notice = ref('');
  const searchText = ref('');
  const activeDivision = ref<string>(AGENCY_ALL_DIVISIONS);

  /** 先按搜索词过滤，再按部门分组；计数随之更新，保证侧栏数字与卡片数一致 */
  const groups = computed<AgencyDivisionGroup[]>(() => {
    const all = groupAgentsByDivision(catalog.value);
    const keyword = searchText.value.trim();
    if (!keyword) return all;
    return all
      .map((group) => {
        const agents = filterAgents(group.agents, keyword);
        return { ...group, agents, count: agents.length };
      })
      .filter((group) => group.count > 0);
  });

  /** 当前选中的部门；选「全部」时等于全部分组，否则只留该部门，不做隐式回落 */
  const visibleGroups = computed<AgencyDivisionGroup[]>(() => {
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

  /** 读本地清单；未刷新过时返回 null，由界面引导刷新 */
  async function loadCatalog(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api) {
      error.value = '当前环境不支持角色库';
      return;
    }
    isLoading.value = true;
    error.value = '';
    try {
      catalog.value = await api.listCatalog();
      if (!catalog.value) notice.value = '本地还没有清单，请刷新后浏览';
    } catch (e) {
      error.value = e instanceof Error ? e.message : '读取本地清单失败';
    } finally {
      isLoading.value = false;
    }
  }

  /** 拉取上游清单并重建缓存；成功即替换本地视图 */
  async function refreshCatalog(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api) return;
    isRefreshing.value = true;
    error.value = '';
    notice.value = '';
    try {
      catalog.value = await api.refreshCatalog();
      notice.value = `清单已更新，共 ${catalog.value.agents.length} 个角色`;
      if (
        activeDivision.value !== AGENCY_ALL_DIVISIONS
        && !catalog.value.divisions.some((division) => division.id === activeDivision.value)
      ) {
        activeDivision.value = AGENCY_ALL_DIVISIONS;
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : '刷新清单失败';
    } finally {
      isRefreshing.value = false;
    }
  }

  /** 只比对 commit SHA：有更新时提示用户手动刷新，不静默覆盖 */
  async function checkUpdates(): Promise<void> {
    const api = window.electronAPI?.agency;
    if (!api) return;
    isChecking.value = true;
    error.value = '';
    notice.value = '';
    try {
      const result = await api.checkUpdates();
      notice.value = result.hasUpdate
        ? '上游有更新，可点「刷新清单」获取最新角色'
        : '已是最新清单';
    } catch (e) {
      error.value = e instanceof Error ? e.message : '检查更新失败';
    } finally {
      isChecking.value = false;
    }
  }

  return {
    catalog,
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
    refreshCatalog,
    checkUpdates,
  };
}
