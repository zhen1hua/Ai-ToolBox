/**
 * Agent 项目 composable
 * 对齐 小马过河Ai-ToolBox 现有模式：useDatabase().safeDbOperation + 服务类单例
 * 迁移自 PromptHub 的 useAgentProjectsStore + window.api.agentProjects.*
 */
import { ref, computed, readonly } from "vue";
import type {
  AgentProject,
  AgentProjectSnapshotInput,
  AgentRemoteProject,
  AgentScanTool,
} from "@shared/types/database";
import { agentProjectService } from "~/lib/services";
import { useDatabase } from "./useDatabase";

/** 来源筛选：'all' 全部 / 'local' 仅本机 / 其它值为具体 deviceId */
export type AgentProjectSource = "all" | "local" | string;

/** 人类可读的文件大小 */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  return `${(bytes / 1024 / 1024 / 1024 / 1024).toFixed(1)} TB`;
}

/**
 * 表格展示行：本机记录 + 他机快照合并后的统一形状。
 * sourceKind='remote' 的行只读（路径在本机不存在），操作按钮一律禁用。
 */
export interface AgentProjectRow extends AgentProject {
  sourceKind: "local" | "remote";
  sourceDeviceId: string;
  sourceDeviceName: string;
}

/** 列表/搜索统一用的显示名：用户或 AI 起过名就用它，否则退回目录名。 */
export { displayName, isGenericName } from "@shared/agent-project-name";

export function useAgentProjects() {
  const { safeDbOperation } = useDatabase();

  const projects = ref<AgentProject[]>([]);
  const remoteProjects = ref<AgentRemoteProject[]>([]);
  const remoteDevices = ref<{ deviceId: string; deviceName: string; scannedAt: string; count: number }[]>([]);
  const isLoading = ref(false);
  const isScanning = ref(false);
  const activeTool = ref<AgentScanTool | "all">("all");
  // 默认只看本机：跨机项目需要主动切「全部电脑」才混进来。
  // 来源筛选不参与界面状态持久化，所以每次打开都是「本机」。
  const sourceFilter = ref<AgentProjectSource>("local");
  const intros = ref<Record<string, string>>({});

  // ─── Computed ──────────────────────────────────────────────────────────

  /** 本机 + 他机合并（本机在前，便于逐行看归属） */
  const allRows = computed<AgentProjectRow[]>(() => {
    const local = projects.value.map<AgentProjectRow>((p) => ({
      ...p,
      sourceKind: "local",
      sourceDeviceId: "",
      sourceDeviceName: "本机",
    }));
    const remote = remoteProjects.value.map<AgentProjectRow>((p) => ({
      // 他机记录没有本机 id/uuid，用占位值满足类型；只读行不会走任何按 id 的写操作
      id: undefined,
      uuid: "",
      // name 保留该机上的原始目录名，custom_name 放显示名：
      // 这样表格「主标题=显示名、副标题=原目录名」对两种来源表现一致。
      name: p.name,
      custom_name: p.display_name || p.name,
      path: p.path,
      tools: p.tools,
      size_bytes: p.size_bytes,
      file_count: p.file_count,
      is_complete: p.is_complete,
      created: p.created,
      modified: p.modified,
      git_origin: p.git_origin,
      package_name: p.package_name,
      createdAt: new Date(p.modified || Date.now()),
      updatedAt: new Date(p.modified || Date.now()),
      sourceKind: "remote",
      sourceDeviceId: p.deviceId,
      sourceDeviceName: p.deviceName,
    }));
    return [...local, ...remote];
  });

  /** 先按来源筛选，再按工具筛选 */
  const sourceScopedRows = computed<AgentProjectRow[]>(() => {
    const f = sourceFilter.value;
    if (f === "all") return allRows.value;
    if (f === "local") return allRows.value.filter((r) => r.sourceKind === "local");
    return allRows.value.filter((r) => r.sourceKind === "remote" && r.sourceDeviceId === f);
  });

  const filteredProjects = computed(() => {
    const tool = activeTool.value;
    if (tool === "all") return sourceScopedRows.value;
    return sourceScopedRows.value.filter((p) => p.tools.includes(tool));
  });

  const toolCounts = computed(() => {
    const counts: Record<string, number> = {};
    for (const p of sourceScopedRows.value) {
      for (const tool of p.tools) {
        counts[tool] = (counts[tool] ?? 0) + 1;
      }
    }
    return counts;
  });

  /** 来源筛选项：全部 / 本机 / 各他机主机名 */
  const sourceOptions = computed(() => [
    { label: "全部电脑", value: "all" as const },
    { label: "本机", value: "local" as const },
    ...remoteDevices.value.map((d) => ({ label: d.deviceName, value: d.deviceId })),
  ]);

  const totalSizeFormatted = computed(() =>
    humanSize(sourceScopedRows.value.reduce((sum, p) => sum + p.size_bytes, 0))
  );

  /** 空项目只能清本机的（他机路径删不到，也不该碰） */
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
   * 读取其它机器的扫描快照（共享盘 .wb-sync/agent-projects）。
   * 未配置备份目录、或目录不可达时返回空，界面自动退化为「仅本机」。
   */
  async function loadRemoteProjects(): Promise<void> {
    try {
      const api = window.electronAPI?.agentProjects;
      if (!api?.remoteList) return;
      const res = await api.remoteList();
      remoteProjects.value = res?.projects ?? [];
      remoteDevices.value = res?.devices ?? [];
    } catch (error) {
      console.warn('[loadRemoteProjects] 读取他机快照失败：', error);
    }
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
      // 扫描后把最新列表（含已有显示名）写到自己那份共享盘快照，其它机器即可看到
      void publishSnapshot();
      // 顺带刷一次他机快照：别的机器可能刚扫完写了自己的那份
      void loadRemoteProjects();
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
    // 列表变了就同步他机那份快照，否则别的机器还会看到已删除的项目
    void publishSnapshot();
  }

  async function clearEmptyProjects(): Promise<number> {
    const count = (await safeDbOperation(() => agentProjectService.clearEmptyProjects(), 0)) ?? 0;
    await loadProjects();
    void publishSnapshot();
    return count;
  }

  function setActiveTool(tool: AgentScanTool | "all"): void {
    activeTool.value = tool;
  }

  function setSourceFilter(source: AgentProjectSource): void {
    sourceFilter.value = source;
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
   * 设置显示名（用户手改或 AI 起的名）。空串表示恢复用目录名。
   *
   * 写 custom_name 而不是 name：扫描入库会全字段覆盖 name，
   * 改 name 下次扫描就打回日期目录名；custom_name 不在扫描结果里，所以能长久保留。
   */
  async function setCustomName(projectPath: string, name: string): Promise<void> {
    const project = projects.value.find((p) => p.path === projectPath);
    const clean = (name ?? "").trim();
    if (!project) return;
    project.custom_name = clean || undefined;
    if (project.id) {
      await safeDbOperation(() =>
        agentProjectService.updateProject(project.id!, { custom_name: clean || undefined })
      );
    }
    // 显示名变了，同步给他机看的那份快照
    void publishSnapshot();
  }

  /** 把当前本机项目列表（含显示名）写到自己那份共享盘快照；失败只告警。 */
  async function publishSnapshot(): Promise<void> {
    try {
      const api = window.electronAPI?.agentProjects;
      if (!api?.publishSnapshot) return;
      if (projects.value.length === 0) return;
      // 必须先转成纯数据再发 IPC：projects 里是 Vue 的响应式代理，数组/对象字段也是
      // Proxy，Electron 的结构化克隆复制不了，会抛 "An object could not be cloned."。
      const payload = JSON.parse(
        JSON.stringify(
          projects.value.map((p) => ({
            name: p.name,
            custom_name: p.custom_name,
            path: p.path,
            tools: p.tools,
            size_bytes: p.size_bytes,
            file_count: p.file_count,
            is_complete: p.is_complete,
            created: p.created,
            modified: p.modified,
            git_origin: p.git_origin,
            package_name: p.package_name,
          }))
        )
      ) as AgentProjectSnapshotInput[];
      const res = await api.publishSnapshot(payload);
      if (res && res.written === false && res.error && !/未配置备份根目录/.test(res.error)) {
        console.warn("[publishSnapshot] 写跨机快照失败：", res.error);
      }
    } catch (error) {
      console.warn("[publishSnapshot] 写跨机快照异常：", error);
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
    // 占用变了，他机看到的数字也该跟着变
    if (changed > 0) void publishSnapshot();
    return changed;
  }

  return {
    // state
    projects: readonly(projects),
    remoteProjects: readonly(remoteProjects),
    remoteDevices: readonly(remoteDevices),
    isLoading: readonly(isLoading),
    isScanning: readonly(isScanning),
    activeTool: readonly(activeTool),
    sourceFilter: readonly(sourceFilter),
    intros: readonly(intros),
    // computed
    allRows,
    sourceScopedRows,
    filteredProjects,
    toolCounts,
    sourceOptions,
    totalSizeFormatted,
    emptyProjects,
    // actions
    loadProjects,
    loadRemoteProjects,
    setSourceFilter,
    scanProjects,
    deleteProject,
    clearEmptyProjects,
    setActiveTool,
    setIntro,
    setCustomName,
    publishSnapshot,
    recalcSizes,
    humanSize,
  };
}
