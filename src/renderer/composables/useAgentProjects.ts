/**
 * Agent 项目 composable
 * 对齐 AI Gist 现有模式：useDatabase().safeDbOperation + 服务类单例
 * 迁移自 PromptHub 的 useAgentProjectsStore + window.api.agentProjects.*
 */
import { ref, computed, readonly } from "vue";
import type { AgentProject, AgentScanTool } from "@shared/types/database";
import { agentProjectService } from "~/lib/services";
import { useDatabase } from "./useDatabase";

/** 人类可读的文件大小 */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  return `${(bytes / 1024 / 1024 / 1024 / 1024).toFixed(1)} TB`;
}

export function useAgentProjects() {
  const { safeDbOperation } = useDatabase();

  const projects = ref<AgentProject[]>([]);
  const isLoading = ref(false);
  const isScanning = ref(false);
  const activeTool = ref<AgentScanTool | "all">("all");
  const intros = ref<Record<string, string>>({});

  // ─── Computed ──────────────────────────────────────────────────────────

  const filteredProjects = computed(() => {
    const tool = activeTool.value;
    if (tool === "all") return projects.value;
    return projects.value.filter((p) => p.tools.includes(tool));
  });

  const toolCounts = computed(() => {
    const counts: Record<string, number> = {};
    for (const p of projects.value) {
      for (const tool of p.tools) {
        counts[tool] = (counts[tool] ?? 0) + 1;
      }
    }
    return counts;
  });

  const totalSizeFormatted = computed(() =>
    humanSize(projects.value.reduce((sum, p) => sum + p.size_bytes, 0))
  );

  const emptyProjects = computed(() =>
    projects.value.filter((p) => p.is_complete === false || p.size_bytes === 0)
  );

  // ─── Actions ───────────────────────────────────────────────────────────

  async function loadProjects(): Promise<void> {
    isLoading.value = true;
    projects.value = (await safeDbOperation(
      () => agentProjectService.listProjects(),
      projects.value
    )) ?? projects.value;
    isLoading.value = false;
  }

  /**
   * 扫描本机 AI 开发项目
   * 调用主进程扫描 → 入库 → 刷新列表
   */
  async function scanProjects(): Promise<number> {
    isScanning.value = true;
    try {
      const results = await window.electronAPI?.agentProjects?.scan();
      if (results && results.length > 0) {
        await safeDbOperation(() =>
          agentProjectService.importScanResults(
            results.map((r) => ({
              uuid: "",
              name: r.name,
              path: r.path,
              tools: r.tools,
              size_bytes: r.size_bytes,
              file_count: r.file_count,
              is_complete: r.is_complete,
              created: r.created,
              modified: r.modified,
            }))
          )
        );
      }
      await loadProjects();
      return projects.value.length;
    } finally {
      isScanning.value = false;
    }
  }

  async function deleteProject(id: number): Promise<void> {
    await safeDbOperation(() => agentProjectService.deleteProject(id));
    await loadProjects();
  }

  async function clearEmptyProjects(): Promise<number> {
    const count = (await safeDbOperation(() => agentProjectService.clearEmptyProjects(), 0)) ?? 0;
    await loadProjects();
    return count;
  }

  function setActiveTool(tool: AgentScanTool | "all"): void {
    activeTool.value = tool;
  }

  async function setIntro(projectPath: string, intro: string): Promise<void> {
    intros.value[projectPath] = intro;
    const project = projects.value.find((p) => p.path === projectPath);
    if (!project) return;
    // 就地更新内存记录：表格 "项目简介" 列读的是 row.intro，
    // 只写数据库 + intros map 不会触发列表刷新，必须改 projects 里的这条对象。
    project.intro = intro;
    if (project.id) {
      await safeDbOperation(() => agentProjectService.updateProject(project.id!, { intro }));
    }
  }

  return {
    // state
    projects: readonly(projects),
    isLoading: readonly(isLoading),
    isScanning: readonly(isScanning),
    activeTool: readonly(activeTool),
    intros: readonly(intros),
    // computed
    filteredProjects,
    toolCounts,
    totalSizeFormatted,
    emptyProjects,
    // actions
    loadProjects,
    scanProjects,
    deleteProject,
    clearEmptyProjects,
    setActiveTool,
    setIntro,
    humanSize,
  };
}
