<template>
    <div class="project-backup">
        <UiAlert v-if="unsupported" tone="warning">
            当前版本没有项目备份能力，只在桌面版 小马过河Ai-ToolBox 里可用。
        </UiAlert>

        <template v-else>
            <UiAlert v-if="notice" :tone="notice.level === 'error' ? 'error' : 'info'">
                {{ notice.text }}
            </UiAlert>

            <!-- 备份位置与扫描目录 -->
            <UiPanel title="备份位置"
                description="每个项目的完整历史都会存成一个独立的 git 仓库放在这里；源项目本身一个字节都不会被改动。">
                <div class="project-backup__fields">
                    <div class="project-backup__field">
                        <span class="ui-help">备份保存到（文件夹）</span>
                        <div class="project-backup__row">
                            <NInput v-model:value="backupRootDraft" placeholder="例如 D:\项目备份" />
                            <NButton :disabled="!backupRootDirty || isBusy" :loading="busy === 'backup-root'"
                                @click="saveBackupRoot">
                                保存
                            </NButton>
                        </div>
                    </div>
                    <div class="project-backup__field">
                        <span class="ui-help">要扫描的父目录（每行一个，如 D:\projects）</span>
                        <NInput v-model:value="watchDirsDraft" type="textarea" :rows="3"
                            placeholder="D:\projects" />
                        <div class="project-backup__row project-backup__row--end">
                            <NButton size="small" :disabled="isBusy" :loading="busy === 'watch-dirs'"
                                @click="saveWatchDirs">
                                保存扫描目录
                            </NButton>
                        </div>
                    </div>
                    <div class="project-backup__row project-backup__row--end">
                        <NButton size="small" type="primary" ghost :disabled="isBusy || !hasBackupRoot"
                            :loading="busy === 'scan'" @click="scan">
                            扫描项目
                        </NButton>
                    </div>
                </div>

                <!-- 扫描结果：勾选添加 -->
                <div v-if="scanResults.length" class="project-backup__scan">
                    <span class="ui-help">扫描到 {{ scanResults.length }} 个项目，点击「添加」纳入备份：</span>
                    <ul class="project-backup__scan-list">
                        <li v-for="proj in scanResults" :key="proj.path" class="project-backup__scan-item">
                            <div class="project-backup__scan-main">
                                <span class="project-backup__scan-name">{{ proj.name }}</span>
                                <span class="project-backup__scan-path ui-help">{{ proj.path }}</span>
                            </div>
                            <NButton size="tiny" type="primary" ghost @click="addProject(proj.path, proj.name)">
                                添加
                            </NButton>
                        </li>
                    </ul>
                </div>
            </UiPanel>

            <!-- 项目列表 -->
            <UiPanel title="备份项目"
                description="关闭开关只暂停自动备份，备份历史仍然保留。备份是整份快照，可随时对比任意两个版本。">
                <p v-if="!overview?.projects.length" class="ui-help">
                    还没有项目。先在上面的扫描目录里找到项目，点「添加」。
                </p>
                <ul v-else class="project-backup__projects">
                    <li v-for="proj in overview.projects" :key="proj.path" class="project-backup__project"
                        :class="{ 'is-active': selectedPath === proj.path }" @click="selectProject(proj.path)">
                        <div class="project-backup__project-main">
                            <span class="project-backup__project-name">{{ proj.name }}</span>
                            <span class="project-backup__project-meta ui-help">
                                {{ proj.path }}
                            </span>
                            <span class="project-backup__project-meta ui-help">
                                <template v-if="proj.enabled && proj.versionCount > 0">
                                    已备份 {{ proj.versionCount }} 个版本 · 最近 {{ formatTime(proj.lastBackupAt) }}
                                </template>
                                <template v-else-if="proj.enabled">尚未备份</template>
                                <template v-else>已停用</template>
                            </span>
                            <span v-if="proj.lastMessage" class="project-backup__project-meta ui-help">
                                {{ proj.lastMessage }}
                            </span>
                        </div>
                        <div class="project-backup__project-actions" @click.stop>
                            <NButton size="tiny" :disabled="isBusy || !proj.enabled"
                                :loading="busy === `backup:${proj.path}`" @click="backupNow(proj)">
                                立即备份
                            </NButton>
                            <NButton size="tiny" :disabled="isBusy" @click="openRules(proj)">
                                排除规则
                            </NButton>
                            <NButton size="tiny" :disabled="isBusy" @click="toggleEnabled(proj)">
                                {{ proj.enabled ? '停用' : '启用' }}
                            </NButton>
                            <NPopconfirm positive-text="移除" negative-text="取消" @positive-click="removeProject(proj.path)">
                                <template #trigger>
                                    <NButton size="tiny" quaternary type="error" :disabled="isBusy">移除</NButton>
                                </template>
                                移除后备份历史文件会留在磁盘上，需要的话可以手动清理。
                            </NPopconfirm>
                        </div>
                    </li>
                </ul>
            </UiPanel>

            <!-- 版本管理：时间线 + 两版本 diff -->
            <UiPanel v-if="selectedProject" :title="`版本管理 · ${selectedProject.name}`"
                description="勾选两个版本做对比：上面是起点（旧），下面是终点（新）。">
                <div class="project-backup__row project-backup__row--gap">
                    <NSelect v-model:value="fromCommit" :options="versionOptions" placeholder="起点版本（旧）"
                        class="project-backup__select" size="small" />
                    <NSelect v-model:value="toCommit" :options="versionOptions" placeholder="终点版本（新）"
                        class="project-backup__select" size="small" />
                    <NButton size="small" type="primary" ghost :disabled="!fromCommit || !toCommit || fromCommit === toCommit"
                        :loading="busy === 'diff'" @click="loadDiff">
                        对比
                    </NButton>
                    <NButton size="small" :loading="busy === 'versions'" @click="loadVersions">刷新</NButton>
                </div>

                <p v-if="!versions.length" class="ui-help">这个项目还没有备份历史。</p>
                <ul v-else class="project-backup__versions">
                    <li v-for="v in versions" :key="v.commitId" class="project-backup__version">
                        <span class="project-backup__version-time">{{ formatTime(v.timestamp) }}</span>
                        <span class="project-backup__version-msg">{{ v.message }}</span>
                    </li>
                </ul>

                <!-- 文件清单 -->
                <div v-if="diffFiles" class="project-backup__diff-files">
                    <span class="ui-help">
                        两个版本间共 {{ diffFiles.files.length }} 个文件有变化（改动 0 的文件未列出）
                    </span>
                    <ul class="project-backup__file-list">
                        <li v-for="f in diffFiles.files" :key="f.path" class="project-backup__file"
                            :class="{ 'is-active': selectedFile === f.path }" @click="selectFile(f)">
                            <NTag size="tiny" :type="statusTagType(f.status)" :bordered="false">
                                {{ statusLabel(f.status) }}
                            </NTag>
                            <span class="project-backup__file-path">{{ f.path }}</span>
                            <span class="project-backup__file-stat">
                                <span v-if="f.tooLarge" class="ui-help">文件过大</span>
                                <template v-else>
                                    <span class="project-backup__stat-add">+{{ f.additions }}</span>
                                    <span class="project-backup__stat-del">-{{ f.deletions }}</span>
                                </template>
                            </span>
                        </li>
                    </ul>

                    <!-- 单文件行级 diff -->
                    <div v-if="fileDiff" class="project-backup__diff-view">
                        <p v-if="fileDiff.tooLarge" class="ui-help">这个文件太大，不显示逐行内容。</p>
                        <p v-else-if="!fileDiff.rows.length" class="ui-help">没有文本差异。</p>
                        <div v-else class="project-backup__diff-code">
                            <div v-for="(row, i) in fileDiff.rows" :key="i" class="project-backup__diff-row"
                                :class="`is-${row.type}`">
                                <span class="project-backup__diff-mark">
                                    {{ row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ' }}
                                </span>
                                <span class="project-backup__diff-text">{{ row.text }}</span>
                            </div>
                        </div>
                    </div>
                </div>
            </UiPanel>

            <!-- 排除规则弹窗 -->
            <NModal v-model:show="rulesOpen" preset="card" title="排除规则" class="project-backup__rules-modal">
                <p class="ui-help">
                    每行一条，语法与 .gitignore 一致（支持 *.log、目录/、!反选）。默认已排除
                    node_modules、dist、build、.git 等常见目录，这里只填额外的。
                </p>
                <NInput v-model:value="rulesDraft" type="textarea" :rows="8"
                    placeholder="*.log&#10;secrets/&#10;!keep.log" />
                <template #footer>
                    <div class="project-backup__row project-backup__row--end">
                        <NButton @click="rulesOpen = false">取消</NButton>
                        <NButton type="primary" :loading="busy === 'rules'" @click="saveRules">保存</NButton>
                    </div>
                </template>
            </NModal>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { NButton, NInput, NModal, NPopconfirm, NSelect, NSwitch, NTag, useMessage } from 'naive-ui';

import UiAlert from '@/components/ui/UiAlert.vue';
import UiPanel from '@/components/ui/UiPanel.vue';
import type {
    BackupOutcome,
    BackupVersionEntry,
    DiffLineRow,
    DiscoveredProject,
    ProjectBackupActionResult,
    ProjectBackupOverview,
    VersionDiffResult
} from '@shared/types/project-backup';

const message = useMessage();

const api = window.electronAPI?.projectBackup;
const unsupported = ref(!api);

const overview = ref<ProjectBackupOverview | null>(null);
const scanResults = ref<DiscoveredProject[]>([]);
const versions = ref<BackupVersionEntry[]>([]);
const diffFiles = ref<VersionDiffResult | null>(null);
const fileDiff = ref<{ rows: DiffLineRow[]; tooLarge: boolean } | null>(null);

const busy = ref('');
const isBusy = computed(() => busy.value !== '');
const notice = ref<{ level: 'info' | 'error'; text: string } | null>(null);

const backupRootDraft = ref('');
const watchDirsDraft = ref('');
const selectedPath = ref('');
const fromCommit = ref<string | null>(null);
const toCommit = ref<string | null>(null);
const selectedFile = ref('');
const rulesOpen = ref(false);
const rulesDraft = ref('');
const rulesTargetPath = ref('');

const hasBackupRoot = computed(() => !!overview.value?.backupRoot);
const selectedProject = computed(() => overview.value?.projects.find((p) => p.path === selectedPath.value) ?? null);
const backupRootDirty = computed(() => backupRootDraft.value.trim() !== (overview.value?.backupRoot ?? ''));
const versionOptions = computed(() =>
    versions.value.map((v) => ({
        value: v.commitId,
        label: `${formatTime(v.timestamp)} ${v.message.slice(0, 40)}`
    }))
);

function isFailure(result: unknown): result is ProjectBackupActionResult {
    return !!result && typeof result === 'object' && 'success' in result && (result as ProjectBackupActionResult).success === false;
}

function showNotice(level: 'info' | 'error', text: string): void {
    notice.value = { level, text };
    if (level === 'info') {
        setTimeout(() => {
            if (notice.value?.text === text) notice.value = null;
        }, 4000);
    }
}

function formatTime(ts: number | null | undefined): string {
    if (!ts) return '—';
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function statusLabel(status: string): string {
    if (status === 'added') return '新增';
    if (status === 'deleted') return '删除';
    return '修改';
}

function statusTagType(status: string): 'success' | 'error' | 'info' {
    if (status === 'added') return 'success';
    if (status === 'deleted') return 'error';
    return 'info';
}

async function loadOverview(): Promise<void> {
    if (!api) return;
    const data = await api.getOverview();
    if (isFailure(data)) {
        showNotice('error', data.error ?? '读取备份概览失败');
        return;
    }
    overview.value = data;
    backupRootDraft.value = data.backupRoot;
    watchDirsDraft.value = data.watchDirs.join('\n');
    // 当前选中的项目被移除时清掉版本面板
    if (selectedPath.value && !data.projects.some((p) => p.path === selectedPath.value)) {
        clearVersionPanel();
    }
}

function clearVersionPanel(): void {
    selectedPath.value = '';
    versions.value = [];
    diffFiles.value = null;
    fileDiff.value = null;
    fromCommit.value = null;
    toCommit.value = null;
    selectedFile.value = '';
}

async function saveBackupRoot(): Promise<void> {
    if (!api) return;
    busy.value = 'backup-root';
    try {
        const result = await api.setBackupRoot(backupRootDraft.value.trim());
        if (isFailure(result)) throw new Error(result.error ?? '保存失败');
        await loadOverview();
        message.success('备份位置已保存');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function saveWatchDirs(): Promise<void> {
    if (!api) return;
    busy.value = 'watch-dirs';
    try {
        const dirs = watchDirsDraft.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const result = await api.setWatchDirs(dirs);
        if (isFailure(result)) throw new Error(result.error ?? '保存失败');
        await loadOverview();
        message.success('扫描目录已保存');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function scan(): Promise<void> {
    if (!api) return;
    busy.value = 'scan';
    scanResults.value = [];
    try {
        const results = await api.scan();
        if (isFailure(results)) throw new Error(results.error ?? '扫描失败');
        scanResults.value = results;
        if (results.length === 0) message.info('没有发现新项目（已添加的不会重复出现）');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function addProject(projectPath: string, name: string): Promise<void> {
    if (!api) return;
    try {
        const result = await api.addProject(projectPath);
        if (isFailure(result)) throw new Error(result.error ?? '添加失败');
        scanResults.value = scanResults.value.filter((p) => p.path !== projectPath);
        await loadOverview();
        message.success(`已添加：${name}`);
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    }
}

async function removeProject(projectPath: string): Promise<void> {
    if (!api) return;
    try {
        const result = await api.removeProject(projectPath);
        if (isFailure(result)) throw new Error(result.error ?? '移除失败');
        await loadOverview();
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    }
}

async function toggleEnabled(proj: { path: string; enabled: boolean }): Promise<void> {
    if (!api) return;
    try {
        const result = await api.setEnabled(proj.path, !proj.enabled);
        if (isFailure(result)) throw new Error(result.error ?? '操作失败');
        await loadOverview();
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    }
}

async function backupNow(proj: { path: string; name: string }): Promise<void> {
    if (!api) return;
    busy.value = `backup:${proj.path}`;
    try {
        const outcome = await api.backupNow(proj.path);
        if (isFailure(outcome)) throw new Error(outcome.error ?? '备份失败');
        const data = outcome as BackupOutcome;
        if (data.status === 'skipped') {
            message.info(`${proj.name}：没有变更，不需要备份`);
        } else {
            message.success(
                `${proj.name}：已备份（新增 ${data.addedCount}，修改 ${data.modifiedCount}，删除 ${data.deletedCount}）`
            );
            if (data.skippedFiles.length > 0) {
                showNotice('info', `有 ${data.skippedFiles.length} 个大文件被跳过：${data.skippedFiles.slice(0, 3).join('、')}`);
            }
        }
        await loadOverview();
        if (selectedPath.value === proj.path) await loadVersions();
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function selectProject(projectPath: string): Promise<void> {
    if (selectedPath.value === projectPath) return;
    clearVersionPanel();
    selectedPath.value = projectPath;
    await loadVersions();
}

async function loadVersions(): Promise<void> {
    if (!api || !selectedPath.value) return;
    busy.value = 'versions';
    try {
        const list = await api.listVersions(selectedPath.value);
        if (isFailure(list)) throw new Error(list.error ?? '读取版本历史失败');
        versions.value = list as BackupVersionEntry[];
        // 默认选最近两个版本方便直接对比
        if (versions.value.length >= 2) {
            fromCommit.value = versions.value[1].commitId;
            toCommit.value = versions.value[0].commitId;
        } else if (versions.value.length === 1) {
            fromCommit.value = null;
            toCommit.value = versions.value[0].commitId;
        }
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function loadDiff(): Promise<void> {
    if (!api || !selectedPath.value || !fromCommit.value || !toCommit.value) return;
    busy.value = 'diff';
    diffFiles.value = null;
    fileDiff.value = null;
    selectedFile.value = '';
    try {
        const result = await api.diffVersions(selectedPath.value, fromCommit.value, toCommit.value);
        if (isFailure(result)) throw new Error(result.error ?? '对比失败');
        diffFiles.value = result as VersionDiffResult;
        if ((result as VersionDiffResult).files.length === 0) {
            message.info('这两个版本之间没有文件变化');
        }
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function selectFile(file: { path: string; tooLarge: boolean }): Promise<void> {
    if (!api || !selectedPath.value || !fromCommit.value || !toCommit.value) return;
    selectedFile.value = file.path;
    fileDiff.value = null;
    if (file.tooLarge) {
        fileDiff.value = { rows: [], tooLarge: true };
        return;
    }
    try {
        const result = await api.diffFile(selectedPath.value, fromCommit.value, toCommit.value, file.path);
        if (isFailure(result)) throw new Error(result.error ?? '读取差异失败');
        fileDiff.value = result as { rows: DiffLineRow[]; tooLarge: boolean };
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    }
}

function openRules(proj: { path: string; customRulesText?: string | null }): void {
    rulesTargetPath.value = proj.path;
    rulesDraft.value = proj.customRulesText ?? '';
    rulesOpen.value = true;
}

async function saveRules(): Promise<void> {
    if (!api) return;
    busy.value = 'rules';
    try {
        const result = await api.setCustomRules(rulesTargetPath.value, rulesDraft.value);
        if (isFailure(result)) throw new Error(result.error ?? '保存失败');
        rulesOpen.value = false;
        message.success('排除规则已保存，下次备份生效');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

onMounted(() => {
    void loadOverview();
});
</script>

<style scoped>
.project-backup {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.project-backup__fields {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.project-backup__field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.project-backup__row {
    display: flex;
    align-items: center;
    gap: 8px;
}

.project-backup__row--end {
    justify-content: flex-end;
}

.project-backup__row--gap {
    gap: 8px;
    margin-bottom: 8px;
}

.project-backup__select {
    flex: 1;
    min-width: 0;
}

.project-backup__scan {
    margin-top: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.project-backup__scan-list,
.project-backup__scan-item {
    margin: 0;
    padding: 0;
    list-style: none;
}

.project-backup__scan-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 8px;
    border-radius: 8px;
}

.project-backup__scan-item:hover {
    background: var(--secondary-color, rgba(128, 128, 128, 0.08));
}

.project-backup__scan-main {
    display: flex;
    flex-direction: column;
    min-width: 0;
}

.project-backup__scan-name {
    font-weight: 500;
}

.project-backup__scan-path,
.project-backup__project-meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.project-backup__projects {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.project-backup__project {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 8px;
    border-radius: 10px;
    cursor: pointer;
    border: 1px solid transparent;
}

.project-backup__project:hover {
    background: var(--secondary-color, rgba(128, 128, 128, 0.08));
}

.project-backup__project.is-active {
    border-color: var(--primary-color, currentColor);
}

.project-backup__project-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
}

.project-backup__project-name {
    font-weight: 500;
}

.project-backup__project-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
}

.project-backup__versions {
    margin: 8px 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 180px;
    overflow: auto;
}

.project-backup__version {
    display: flex;
    gap: 10px;
    padding: 3px 6px;
    font-size: 12px;
}

.project-backup__version-time {
    color: var(--muted-color, #888);
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
}

.project-backup__version-msg {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.project-backup__diff-files {
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.project-backup__file-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 220px;
    overflow: auto;
}

.project-backup__file {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 6px;
    border-radius: 6px;
    cursor: pointer;
}

.project-backup__file:hover {
    background: var(--secondary-color, rgba(128, 128, 128, 0.08));
}

.project-backup__file.is-active {
    background: var(--secondary-color, rgba(128, 128, 128, 0.12));
}

.project-backup__file-path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono, monospace);
    font-size: 12px;
}

.project-backup__file-stat {
    flex-shrink: 0;
    display: flex;
    gap: 6px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
}

.project-backup__stat-add {
    color: var(--success-color, #18a058);
}

.project-backup__stat-del {
    color: var(--error-color, #d03050);
}

.project-backup__diff-code {
    border: 1px solid var(--divider-color, rgba(128, 128, 128, 0.2));
    border-radius: 8px;
    max-height: 320px;
    overflow: auto;
    font-family: var(--font-mono, monospace);
    font-size: 12px;
    line-height: 1.5;
}

.project-backup__diff-row {
    display: flex;
    white-space: pre;
}

.project-backup__diff-mark {
    flex-shrink: 0;
    width: 20px;
    text-align: center;
    user-select: none;
    opacity: 0.7;
}

.project-backup__diff-text {
    flex: 1;
    min-width: 0;
    padding-right: 8px;
}

.project-backup__diff-row.is-add {
    background: rgba(24, 160, 88, 0.12);
    color: var(--success-color, #18a058);
}

.project-backup__diff-row.is-del {
    background: rgba(208, 48, 80, 0.12);
    color: var(--error-color, #d03050);
}

.project-backup__rules-modal {
    max-width: 560px;
}
</style>
