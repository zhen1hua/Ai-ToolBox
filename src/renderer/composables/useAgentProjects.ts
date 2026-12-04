/**
 * Agent 项目 composable
 * 对齐 小马过河Ai-ToolBox 现有模式：useDatabase().safeDbOperation + 服务类单例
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
        const imported = await safeDbOperation(() =>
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
              git_origin: r.git_origin ?? null,
              package_name: r.package_name ?? null,
            }))
          )
        );
        if (imported && imported.migrated > 0) {
          console.log(`[scanProjects] 识别到 ${imported.migrated} 个项目搬过家，已沿用原记录`);
        }
      }
      await loadProjects();
      // 扫描器本身已做完整大小统计（不再截断），入库即最新；
      // 这里不再重复跑一遍 recalc —— 那是历史上为「数字长期不更新」加的双保险，
      // 现在只会让一次扫描白扫两遍（大项目可达十余秒）。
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

  /**
   * 只重算现有项目的占用大小（清理临时文件后调用）。
   * 不重新发现项目、不改动简介/分类等用户数据，仅刷新 size_bytes 等占用字段，
   * 并就地更新内存记录 + 回写数据库，让界面统计立即反映清理后的真实占用。
   */
  async function recalcSizes(): Promise<number> {
    const before = projects.value.reduce((sum, p) => sum + p.size_bytes, 0);
    const results = await window.electronAPI?.agentProjects?.recalcSizes?.();
    if (!results || results.length === 0) {
      console.warn('[recalcSizes] 主进程未返回结果，统计未更新');
      return 0;
    }
    const norm = (v: string) => v.replace(/\//g, '\\').toLowerCase();
    const byPath = new Map(results.map((r) => [norm(r.path), r]));
    let changed = 0;
    for (const p of projects.value) {
      const fresh = byPath.get(norm(p.path));
      if (!fresh || p.id == null) continue;
      // 就地更新：totalSizeFormatted 是 projects 的 computed，会立即重算
      p.size_bytes = fresh.size_bytes;
      p.file_count = fresh.file_count;
      p.is_complete = fresh.is_complete;
      await safeDbOperation(() =>
        agentProjectService.updateProject(p.id!, {
          size_bytes: fresh.size_bytes,
          file_count: fresh.file_count,
          is_complete: fresh.is_complete,
        })
      );
      changed++;
    }
    const after = projects.value.reduce((sum, p) => sum + p.size_bytes, 0);
    console.log(`[recalcSizes] 匹配更新 ${changed}/${results.length} 项，总量 ${(before/1024**3).toFixed(2)}GB -> ${(after/1024**3).toFixed(2)}GB`);
    return changed;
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
    recalcSizes,
    humanSize,
  };
}
