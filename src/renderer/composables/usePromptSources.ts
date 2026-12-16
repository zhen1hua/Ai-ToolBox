/**
 * 提示词来源管理（渲染层）
 *
 * 只负责来源的列表/切换/启停/刷新/添加/删除与状态展示；
 * 切换成功后由调用方重新 loadCatalog，角色库全链路随之切换到新来源。
 * 每个操作都返回是否成功与提示文案，由页面决定怎么反馈给用户。
 */
import { ref } from 'vue';
import type { PromptSource, PromptSourceStatus } from '@shared/prompt-sources';

interface SourceListResult {
  ok: boolean;
  sources: PromptSource[];
  statuses: PromptSourceStatus[];
  activeId: string;
  error?: string;
}

export function usePromptSources() {
  const sources = ref<PromptSource[]>([]);
  const statuses = ref<PromptSourceStatus[]>([]);
  const activeId = ref('agency-agents');
  const isLoading = ref(false);
  const busyId = ref('');
  const error = ref('');
  /** 列表加载令牌：切换来源后旧响应晚到不覆盖新 activeId */
  let loadToken = 0;

  async function load(): Promise<void> {
    const api = window.electronAPI?.sources;
    if (!api) return;
    const myToken = ++loadToken;
    isLoading.value = true;
    error.value = '';
    try {
      const result = await api.list() as SourceListResult;
      if (myToken !== loadToken) return;
      if (!result.ok) {
        error.value = result.error ?? '来源列表读取失败';
        return;
      }
      sources.value = result.sources ?? [];
      statuses.value = result.statuses ?? [];
      activeId.value = result.activeId || 'agency-agents';
    } catch (e) {
      if (myToken !== loadToken) return;
      error.value = e instanceof Error ? e.message : '来源列表读取失败';
    } finally {
      if (myToken === loadToken) isLoading.value = false;
    }
  }

  /**
   * 切换来源：只等主进程写注册表（毫秒级），来源状态列表在后台刷新，
   * 不再让按钮转圈等全部来源的清单统计读完。
   */
  async function switchTo(sourceId: string): Promise<{ ok: boolean; error?: string }> {
    const api = window.electronAPI?.sources;
    if (!api) return { ok: false, error: '当前环境不支持来源管理' };
    busyId.value = sourceId;
    try {
      const result = await api.switch(sourceId);
      if (!result.ok) return { ok: false, error: result.error ?? '切换失败' };
      activeId.value = sourceId;
      void load();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '切换失败' };
    } finally {
      busyId.value = '';
    }
  }

  async function setEnabled(sourceId: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    const api = window.electronAPI?.sources;
    if (!api) return { ok: false, error: '当前环境不支持来源管理' };
    try {
      const result = await api.setEnabled(sourceId, enabled);
      if (!result.ok) return { ok: false, error: result.error ?? '操作失败' };
      await load();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '操作失败' };
    }
  }

  /** 刷新单源清单；token 由主进程读取已配置的 GitHub 密钥 */
  async function refresh(sourceId: string): Promise<{ ok: boolean; error?: string; count?: number }> {
    const api = window.electronAPI?.sources;
    if (!api) return { ok: false, error: '当前环境不支持来源管理' };
    busyId.value = sourceId;
    try {
      const result = await api.refresh(sourceId);
      await load();
      return result;
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '刷新失败' };
    } finally {
      busyId.value = '';
    }
  }

  async function add(payload: unknown): Promise<{ ok: boolean; error?: string }> {
    const api = window.electronAPI?.sources;
    if (!api) return { ok: false, error: '当前环境不支持来源管理' };
    try {
      const result = await api.add(payload);
      if (!result.ok) return { ok: false, error: result.error ?? '添加失败' };
      await load();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '添加失败' };
    }
  }

  async function remove(sourceId: string): Promise<{ ok: boolean; error?: string }> {
    const api = window.electronAPI?.sources;
    if (!api) return { ok: false, error: '当前环境不支持来源管理' };
    try {
      const result = await api.remove(sourceId);
      if (!result.ok) return { ok: false, error: result.error ?? '删除失败' };
      await load();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '删除失败' };
    }
  }

  async function clearCache(sourceId: string): Promise<{ ok: boolean; error?: string }> {
    const api = window.electronAPI?.sources;
    if (!api) return { ok: false, error: '当前环境不支持来源管理' };
    try {
      const result = await api.clearCache(sourceId);
      await load();
      return result;
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : '清空失败' };
    }
  }

  function statusOf(id: string): PromptSourceStatus | undefined {
    return statuses.value.find((s) => s.id === id);
  }

  return {
    sources,
    statuses,
    activeId,
    isLoading,
    busyId,
    error,
    load,
    switchTo,
    setEnabled,
    refresh,
    add,
    remove,
    clearCache,
    statusOf,
  };
}
