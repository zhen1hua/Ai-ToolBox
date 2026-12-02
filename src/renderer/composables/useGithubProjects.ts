/**
 * GitHub 项目库 composable
 * 对齐 小马过河Ai-ToolBox 现有模式：useDatabase().safeDbOperation + 服务类单例
 * 迁移自 PromptHub 的 useGithubStore + window.api.github.*
 */
import { ref, computed, readonly } from "vue";
import type {
  GithubProject,
  GithubCategory,
  GithubSort,
  GithubDraft,
} from "@shared/types/database";
import { githubProjectService, type GithubProjectQuery } from "~/lib/services";
import { useDatabase } from "./useDatabase";
import { streamGeneration } from "~/lib/utils/ai-request";
import { api } from "~/lib/api";
import { buildRefreshUpdate } from "@shared/github-refresh-merge";

export interface GithubFilters {
  keyword: string;
  categoryId: number | null | "";
  language: string;
  tag: string;
  minStars: number;
  hasSkill: boolean;
  archivedOnly: boolean;
  sort: GithubSort;
}

const DEFAULT_FILTERS: GithubFilters = {
  keyword: "",
  categoryId: "",
  language: "",
  tag: "",
  minStars: 0,
  hasSkill: false,
  archivedOnly: false,
  sort: "stars",
};

export function useGithubProjects() {
  const { safeDbOperation } = useDatabase();

  const projects = ref<GithubProject[]>([]);
  /** 全量项目（不受筛选影响），用于标签/语言/分类的自动统计 */
  const allProjects = ref<GithubProject[]>([]);
  const categories = ref<GithubCategory[]>([]);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  const filters = ref<GithubFilters>({ ...DEFAULT_FILTERS });
  const selectedIds = ref<Set<number>>(new Set());

  // ─── Computed ──────────────────────────────────────────────────────────

  const languageOptions = computed(() => {
    const counts = new Map<string, number>();
    for (const p of allProjects.value) {
      if (p.language) counts.set(p.language, (counts.get(p.language) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([language, count]) => ({ language, count }))
      .sort((a, b) => b.count - a.count);
  });

  /** 各标签项目数，按数量倒序（用于「标签」筛选下拉的自动分类统计） */
  const tagOptions = computed(() => {
    const counts = new Map<string, number>();
    // 保留原始大小写用于展示，用小写做去重键
    const display = new Map<string, string>();
    for (const p of allProjects.value) {
      if (!Array.isArray(p.tags)) continue;
      for (const raw of p.tags) {
        const t = String(raw ?? "").trim();
        if (!t) continue;
        const key = t.toLowerCase();
        if (!display.has(key)) display.set(key, t);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([key, count]) => ({ tag: display.get(key) ?? key, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  });

  const selectedProjects = computed(() =>
    projects.value.filter((p) => p.id != null && selectedIds.value.has(p.id))
  );

  /** 各分类项目数（含未分组），用于筛选下拉右侧计数 */
  const categoryCounts = computed(() => {
    const counts = new Map<number, number>();
    for (const p of allProjects.value) {
      const key = p.categoryId ?? 0; // 0 代表未分组
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  });

  const categoryOptions = computed(() => {
    const counts = categoryCounts.value;
    const total = allProjects.value.length;
    const ungrouped = counts.get(0) ?? 0;
    return [
      { label: `全部 (${total})`, value: "" },
      { label: `未分组 (${ungrouped})`, value: 0 },
      ...categories.value.map((c) => ({
        label: `${c.name} (${counts.get(c.id as number) ?? 0})`,
        value: c.id as number,
      })),
    ];
  });

  // ─── Actions ───────────────────────────────────────────────────────────

  async function loadProjects(): Promise<void> {
    isLoading.value = true;
    error.value = null;
    const list = (await safeDbOperation(
      () => githubProjectService.listProjects(),
      allProjects.value.length ? allProjects.value : projects.value
    )) ?? [];
    allProjects.value = list;
    projects.value = list;
    isLoading.value = false;
  }

  async function loadCategories(): Promise<void> {
    categories.value = (await safeDbOperation(
      () => githubProjectService.listCategories(),
      categories.value
    )) ?? categories.value;
  }

  async function applyFilter(): Promise<void> {
    const query: GithubProjectQuery = {};
    if (filters.value.keyword) query.keyword = filters.value.keyword;
    const cid = filters.value.categoryId;
    if (cid !== "" && cid !== null) {
      // 0 代表「未分组」（categoryId 为 null）
      query.categoryId = cid === 0 ? null : Number(cid);
    }
    if (filters.value.language) query.language = filters.value.language;
    if (filters.value.tag) query.tag = filters.value.tag;
    if (filters.value.minStars > 0) query.minStars = filters.value.minStars;
    if (filters.value.hasSkill) query.hasSkill = true;
    if (filters.value.archivedOnly) query.archived = true;
    query.sort = filters.value.sort;

    projects.value = (await safeDbOperation(
      () => githubProjectService.queryProjects(query),
      projects.value
    )) ?? projects.value;
  }

  async function importDrafts(drafts: GithubDraft[]): Promise<number> {
    const now = new Date();
    const normalized = drafts.map((d) => ({
      uuid: "",
      ownerRepo: d.ownerRepo,
      name: d.name,
      titleZh: d.titleZh,
      url: d.url,
      description: d.description,
      summary: d.summary,
      summarySource: d.summarySource,
      categoryId: d.categoryId ?? null,
      categoryName: d.categoryName ?? null,
      tags: d.tags,
      stars: d.stars,
      forks: d.forks,
      license: d.license,
      language: d.language,
      topics: d.topics,
      archived: d.archived,
      homepage: d.homepage ?? null,
      readmeExcerpt: d.readmeExcerpt ?? "",
      hasSkill: d.hasSkill,
      pushedAt: d.pushedAt ?? null,
      fetchedAt: now,
    }));
    const count = (await safeDbOperation(
      () => githubProjectService.importProjects(normalized),
      0
    )) ?? 0;
    await loadProjects();
    return count;
  }

  /**
   * 迁移旧版（PromptHub）GitHub 数据：分类按名称去重创建，项目按 ownerRepo 去重写入
   */
  async function importLegacyData(): Promise<{ categories: number; projects: number }> {
    const api = window.electronAPI?.github;
    if (!api?.readLegacyData) throw new Error('当前环境不支持导入旧版数据');
    const data = await api.readLegacyData();

    // 1. 分类
    const existing = (await safeDbOperation(() => githubProjectService.listCategories(), [])) ?? [];
    const nameToId = new Map<string, number>();
    for (const c of existing) if (c.id != null) nameToId.set(c.name, c.id);

    let createdCats = 0;
    for (const c of data.categories ?? []) {
      const name = String(c?.name ?? '').trim();
      if (!name || nameToId.has(name)) continue;
      const row = await safeDbOperation(() =>
        githubProjectService.createCategory({
          name,
          sort: Number(c?.sort ?? 0),
          projectCount: 0,
        } as Omit<GithubCategory, 'id' | 'uuid' | 'createdAt' | 'updatedAt'>)
      );
      if (row?.id != null) {
        nameToId.set(name, row.id);
        createdCats++;
      }
    }

    // 2. 项目
    const now = new Date();
    const drafts = (data.projects ?? []).map((raw) => {
      const p = raw as Record<string, unknown>;
      const catName = String(p.categoryName ?? '').trim();
      const catId = catName ? nameToId.get(catName) ?? null : null;
      const fetched = p.fetchedAt ? new Date(String(p.fetchedAt)) : now;
      return {
        ownerRepo: String(p.ownerRepo ?? ''),
        name: String(p.name ?? ''),
        titleZh: String(p.titleZh ?? ''),
        url: String(p.url ?? ''),
        description: String(p.description ?? ''),
        summary: String(p.summary ?? ''),
        summarySource: (String(p.summarySource ?? 'github') as GithubProject['summarySource']),
        categoryId: catId,
        categoryName: catId != null ? catName : null,
        tags: Array.isArray(p.tags) ? (p.tags as string[]).map(String) : [],
        stars: Number(p.stars ?? 0),
        forks: Number(p.forks ?? 0),
        license: (p.license as string | null) ?? null,
        language: (p.language as string | null) ?? null,
        topics: Array.isArray(p.topics) ? (p.topics as string[]).map(String) : [],
        archived: Boolean(p.archived),
        homepage: (p.homepage as string | null) ?? null,
        readmeExcerpt: String(p.readmeExcerpt ?? ''),
        hasSkill: Boolean(p.hasSkill),
        pushedAt: p.pushedAt ? (() => { const d = new Date(String(p.pushedAt)); return Number.isNaN(d.getTime()) ? null : d; })() : null,
        fetchedAt: Number.isNaN(fetched.getTime()) ? now : fetched,
      };
    }).filter((d) => d.ownerRepo !== '');

    const count =
      (await safeDbOperation(() => githubProjectService.importProjects(drafts), 0)) ?? 0;

    await Promise.all([loadCategories(), loadProjects()]);
    return { categories: createdCats, projects: count };
  }

  async function deleteProjects(ids: number[]): Promise<void> {
    for (const id of ids) {
      await safeDbOperation(() => githubProjectService.deleteProject(id));
    }
    for (const id of ids) selectedIds.value.delete(id);
    await loadProjects();
  }

  function toggleSelect(id: number): void {
    if (selectedIds.value.has(id)) selectedIds.value.delete(id);
    else selectedIds.value.add(id);
  }

  function selectAll(ids: number[]): void {
    for (const id of ids) selectedIds.value.add(id);
  }

  function clearSelection(): void {
    selectedIds.value.clear();
  }

  /** 更新单个项目所属分类（卡片右上角分类设置） */
  async function updateProjectCategory(id: number, categoryId: number | null): Promise<void> {
    const cat = categoryId == null ? null : categories.value.find((c) => c.id === categoryId);
    await safeDbOperation(() =>
      githubProjectService.updateProject(id, {
        categoryId,
        categoryName: cat ? cat.name : null,
      })
    );
    await loadProjects();
  }

  /**
   * 删除分类。仅当分类下无项目时允许删除；
   * 若仍有项目则拒绝（调用方据返回值提示）。
   * 删除后原分类下项目会由服务层自动归为未分类（categoryId=null）。
   */
  async function deleteCategory(id: number): Promise<{ ok: boolean; reason?: string }> {
    const count = categoryCounts.value.get(id) ?? 0;
    if (count > 0) {
      return { ok: false, reason: `该分类下仍有 ${count} 个项目，请先移动或删除项目后再删除分类` };
    }
    const res = await safeDbOperation(() => githubProjectService.deleteCategory(id));
    if (res === undefined) return { ok: false, reason: '删除失败，请重试' };
    await Promise.all([loadCategories(), loadProjects()]);
    return { ok: true };
  }

  function setFilter<K extends keyof GithubFilters>(key: K, value: GithubFilters[K]): void {
    filters.value[key] = value;
  }

  function resetFilters(): void {
    filters.value = { ...DEFAULT_FILTERS };
  }

  // ─── AI 翻译（标题 + 简介）────────────────────────────────────────────

  /** 把翻译结果写回单个项目（titleZh / summary / summarySource） */
  async function saveTranslation(
    id: number,
    titleZh: string,
    summary: string,
    tags?: string[],
  ): Promise<void> {
    await safeDbOperation(() =>
      githubProjectService.updateProject(id, {
        titleZh,
        summary,
        summarySource: 'ai',
        ...(tags && tags.length ? { tags } : {}),
      })
    );
  }

  /** 仅更新项目标签（标签中文化用） */
  async function updateProjectTags(id: number, tags: string[]): Promise<void> {
    await safeDbOperation(() => githubProjectService.updateProject(id, { tags }));
  }

  /** 一键更新结果统计 */
  interface GithubRefreshSummary {
    success: number;
    failed: number;
    skipped: number;
    errors: string[];
  }

  /**
   * 一键更新：从 GitHub 拉取最新元数据，只覆盖卡片显示字段。
   * - ids 不传 → 更新全部项目；传 ids → 只更新选中项。
   * - 只写 stars/forks/pushedAt/description/language/license/topics/archived/homepage；
   *   titleZh/summary/summarySource/tags/categoryId/categoryName 一律不碰。
   * - 通过 IPC 轻量刷新，不下载 README/SKILL/项目内容。
   */
  async function refreshProjects(ids?: number[]): Promise<GithubRefreshSummary> {
    const summary: GithubRefreshSummary = { success: 0, failed: 0, skipped: 0, errors: [] };
    const apiBridge = window.electronAPI?.github;
    if (!apiBridge?.refreshRepos) {
      throw new Error('当前环境不支持一键更新（请在桌面端使用）');
    }

    // 1. 选定目标项目
    const targets = (ids == null
      ? allProjects.value
      : allProjects.value.filter((p) => p.id != null && ids.includes(p.id))
    ).filter((p) => p.ownerRepo);
    summary.skipped = (ids == null ? allProjects.value.length : ids.length) - targets.length;

    if (targets.length === 0) return summary;

    // 2. 读取 token（失败时按无 token 处理，走低配额但可用）
    let token = '';
    try {
      token = (await api.settingValues.string.get.query({ key: 'github.token' })) || '';
    } catch { /* 无 token 也能刷新 */ }

    // 3. 按 ownerRepo 批量刷新（主进程逐条节流、逐条捕获错误）
    const ownerRepos = targets.map((p) => p.ownerRepo);
    const results = await apiBridge.refreshRepos(ownerRepos, token || undefined);

    // 4. 按 ownerRepo 回写，只更新元数据字段
    const byRepo = new Map(results.map((r) => [r.ownerRepo.toLowerCase(), r]));
    for (const project of targets) {
      const result = byRepo.get(project.ownerRepo.toLowerCase());
      if (!result?.ok || !result.data || project.id == null) {
        summary.failed++;
        summary.errors.push(`${project.ownerRepo}: ${result?.error || '刷新失败'}`);
        continue;
      }
      await safeDbOperation(() =>
        githubProjectService.updateProject(project.id as number, buildRefreshUpdate(result.data!))
      );
      summary.success++;
    }

    // 5. 刷新列表以反映最新数据
    await Promise.all([loadProjects(), loadCategories()]);
    return summary;
  }

  return {
    // state
    projects: readonly(projects),
    allProjects: readonly(allProjects),
    categories: readonly(categories),
    isLoading: readonly(isLoading),
    error: readonly(error),
    filters: readonly(filters),
    selectedIds: readonly(selectedIds),
    // computed
    languageOptions,
    tagOptions,
    selectedProjects,
    categoryOptions,
    categoryCounts,
    // actions
    loadProjects,
    loadCategories,
    applyFilter,
    importDrafts,
    importLegacyData,
    deleteProjects,
    toggleSelect,
    selectAll,
    clearSelection,
    setFilter,
    resetFilters,
    updateProjectCategory,
    saveTranslation,
    updateProjectTags,
    refreshProjects,
    deleteCategory,
  };
}
