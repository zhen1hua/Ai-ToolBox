/**
 * 技能商店 composable
 * 对齐 小马过河Ai-ToolBox 现有模式：useDatabase().safeDbOperation + 服务类单例
 * 核心设计：远端源默认不自动加载，需手动同步
 * 迁移自 PromptHub 的 useSkillStore（skill-registry-actions + store-remote-sync）
 */
import { ref, computed, readonly } from "vue";
import type {
  InstalledSkill,
  SkillStoreSource,
  SkillCategory,
  SkillStoreSourceType,
} from "@shared/types/database";
import {
  skillStoreService,
  type RegistrySkillLite,
} from "~/lib/services";
import { useDatabase } from "./useDatabase";
import { loadGitHubSkillRepo } from "~/lib/services/skill-md-parser.service";

// ─── 内置源（无 id，运行时不入库）─────────────────────────────────────────────
export const BUILTIN_REMOTE_STORES: Array<Omit<SkillStoreSource, "id" | "uuid" | "createdAt" | "updatedAt">> = [
  { name: "Claude Code", type: "official", url: "https://github.com/anthropics/skills", enabled: true },
  { name: "OpenAI Codex", type: "official", url: "https://github.com/openai/codex", enabled: true },
  { name: "Community", type: "community", url: "https://github.com/prompts/skills", enabled: true },
];

export function useSkillStore() {
  const { safeDbOperation } = useDatabase();

  const installedSkills = ref<InstalledSkill[]>([]);
  const storeSources = ref<SkillStoreSource[]>([]);
  const currentSkills = ref<RegistrySkillLite[]>([]);
  const selectedSourceName = ref("");
  const storeCategory = ref<SkillCategory | "all">("all");
  const storeSearchQuery = ref("");
  const isSyncing = ref(false);
  const isCatalogCached = ref(false);

  // ─── Computed ──────────────────────────────────────────────────────────

  const allSources = computed(() => [
    ...BUILTIN_REMOTE_STORES.map((s) => ({ ...s })),
    ...storeSources.value.filter((s) => s.enabled),
  ]);

  const filteredRegistrySkills = computed(() =>
    skillStoreService.filterRegistrySkills(currentSkills.value, {
      search: storeSearchQuery.value,
      category: storeCategory.value,
    })
  );

  const installedSlugs = computed(() => new Set(installedSkills.value.map((s) => s.slug)));

  // ─── Actions ───────────────────────────────────────────────────────────

  async function loadInstalledSkills(): Promise<void> {
    installedSkills.value = (await safeDbOperation(
      () => skillStoreService.listInstalledSkills(),
      installedSkills.value
    )) ?? installedSkills.value;
  }

  async function loadStoreSources(): Promise<void> {
    storeSources.value = (await safeDbOperation(
      () => skillStoreService.listStoreSources(),
      storeSources.value
    )) ?? storeSources.value;
    if (!selectedSourceName.value && BUILTIN_REMOTE_STORES.length > 0) {
      selectedSourceName.value = BUILTIN_REMOTE_STORES[0].name;
    }
  }

  /** 切换源：只切 UI，不自动拉取 */
  function selectStoreSource(name: string): void {
    selectedSourceName.value = name;
    storeSearchQuery.value = "";
    storeCategory.value = "all";
    currentSkills.value = [];
    isCatalogCached.value = false;
  }

  /**
   * 手动同步：唯一的远端回源入口
   * 通过主进程 fetchRemoteContent（绕 CORS）拉取，解析 SKILL.md 后写入缓存
   */
  async function manualSyncSource(
    sourceName: string,
    fetchRemoteContent: (url: string) => Promise<string>
  ): Promise<{ success: boolean; count: number; error?: string }> {
    const source = allSources.value.find((s) => s.name === sourceName);
    if (!source) return { success: false, count: 0, error: "源不存在" };

    isSyncing.value = true;
    try {
      const isCustom = storeSources.value.some((s) => s.name === sourceName);
      let skills: RegistrySkillLite[];
      if (source.type === "git-repo" || isCustom) {
        skills = await loadGitHubSkillRepo(source.url, {
          branch: source.branch,
          directory: source.directory,
          fetchRemoteContent,
        });
      } else {
        skills = [];
      }
      await safeDbOperation(() => skillStoreService.saveRemoteCache(sourceName, skills));
      currentSkills.value = skills;
      isCatalogCached.value = true;
      return { success: true, count: skills.length };
    } catch (e) {
      return { success: false, count: 0, error: e instanceof Error ? e.message : "同步失败" };
    } finally {
      isSyncing.value = false;
    }
  }

  /** 从缓存读取（不触网，进店时调用） */
  async function loadFromCache(): Promise<void> {
    const skills = (await safeDbOperation(() =>
      skillStoreService.getSkillsFromCache(selectedSourceName.value)
    )) ?? null;
    if (skills) {
      currentSkills.value = skills;
      isCatalogCached.value = true;
    }
  }

  async function installSkill(skill: RegistrySkillLite): Promise<void> {
    const existing = (await safeDbOperation(() => skillStoreService.findInstalledBySlug(skill.slug))) ?? null;
    if (existing) return;
    await safeDbOperation(() =>
      skillStoreService.installSkill({
        slug: skill.slug,
        name: skill.name,
        description: skill.description,
        content: skill.content,
        source_url: skill.source_url,
        source_branch: skill.source_branch,
        source_directory: skill.source_directory,
        category: skill.category,
        tags: skill.tags,
        icon_url: skill.icon_url,
        author: skill.author,
        version: skill.version,
        is_favorite: false,
      })
    );
    await loadInstalledSkills();
  }

  /** 更新已安装技能的正文/版本（同步更新） */
  async function updateInstalledSkillContent(
    id: number,
    content: string,
    version?: string
  ): Promise<void> {
    await safeDbOperation(() =>
      skillStoreService.updateInstalledSkill(id, {
        content,
        ...(version ? { version } : {}),
      })
    );
    await loadInstalledSkills();
  }

  async function uninstallSkill(id: number): Promise<void> {
    await safeDbOperation(() => skillStoreService.uninstallSkill(id));
    await loadInstalledSkills();
  }

  async function addCustomSource(input: {
    name: string;
    type: SkillStoreSourceType;
    url: string;
    branch?: string;
    directory?: string;
  }): Promise<void> {
    await safeDbOperation(() =>
      skillStoreService.addStoreSource({
        name: input.name,
        type: input.type,
        url: input.url,
        branch: input.branch,
        directory: input.directory,
        enabled: true,
      })
    );
    await loadStoreSources();
  }

  async function removeCustomSource(id: number): Promise<void> {
    await safeDbOperation(() => skillStoreService.removeStoreSource(id));
    await loadStoreSources();
  }

  async function toggleSource(id: number): Promise<void> {
    const source = storeSources.value.find((s) => s.id === id);
    if (source) {
      await safeDbOperation(() => skillStoreService.updateStoreSource(id, { enabled: !source.enabled }));
      await loadStoreSources();
    }
  }

  return {
    // state
    installedSkills: readonly(installedSkills),
    storeSources: readonly(storeSources),
    currentSkills: readonly(currentSkills),
    selectedSourceName: readonly(selectedSourceName),
    storeCategory: readonly(storeCategory),
    storeSearchQuery: readonly(storeSearchQuery),
    isSyncing: readonly(isSyncing),
    isCatalogCached: readonly(isCatalogCached),
    // computed
    allSources,
    filteredRegistrySkills,
    installedSlugs,
    // actions
    loadInstalledSkills,
    loadStoreSources,
    selectStoreSource,
    manualSyncSource,
    loadFromCache,
    installSkill,
    updateInstalledSkillContent,
    uninstallSkill,
    addCustomSource,
    removeCustomSource,
    toggleSource,
    setStoreCategory: (c: SkillCategory | "all") => { storeCategory.value = c; },
    setStoreSearchQuery: (q: string) => { storeSearchQuery.value = q; },
  };
}
