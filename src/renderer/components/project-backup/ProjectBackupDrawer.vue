<template>
    <NDrawer :show="show" :width="720" placement="right" @update:show="(v: boolean) => { if (!v) emit('close') }">
        <NDrawerContent :title="`备份历史 · ${projectName}`" closable>
            <div class="pb-drawer">
                <NSpin :show="loading">
                    <NEmpty v-if="!loading && versions.length === 0" description="还没有备份版本">
                        <template #extra>
                            <span class="ui-help">在项目管理页勾选「本地」后点「备份所选」即可生成第一个版本。</span>
                        </template>
                    </NEmpty>

                    <template v-else-if="versions.length > 0">
                        <div class="pb-drawer__row">
                            <span class="ui-help">对比</span>
                            <NSelect v-model:value="fromCommit" :options="versionOptions" size="small"
                                class="pb-drawer__select" placeholder="较早版本" />
                            <span class="ui-help">→</span>
                            <NSelect v-model:value="toCommit" :options="versionOptions" size="small"
                                class="pb-drawer__select" placeholder="较新版本" />
                            <NButton size="small" :disabled="!fromCommit || !toCommit" :loading="diffing"
                                @click="runDiff">
                                对比
                            </NButton>
                        </div>

                        <div class="pb-drawer__versions">
                            <div v-for="v in versions" :key="v.commitId" class="pb-drawer__version">
                                <span class="pb-drawer__version-time">{{ formatTime(v.timestamp) }}</span>
                                <span class="pb-drawer__version-msg">{{ v.message }}</span>
                                <span class="ui-help">{{ v.commitId.slice(0, 8) }}</span>
                            </div>
                        </div>

                        <template v-if="diff">
                            <div class="pb-drawer__files">
                                <div v-for="f in diff.files" :key="f.path" class="pb-drawer__file"
                                    :class="{ 'is-active': f.path === activeFile }"
                                    @click="openFile(f.path)">
                                    <NTag size="tiny" :type="statusType(f.status)" :bordered="false">
                                        {{ statusLabel(f.status) }}
                                    </NTag>
                                    <span class="pb-drawer__file-path">{{ f.path }}</span>
                                    <span class="pb-drawer__file-stat">
                                        <span class="pb-drawer__add">+{{ f.additions }}</span>
                                        <span class="pb-drawer__del">-{{ f.deletions }}</span>
                                    </span>
                                </div>
                            </div>

                            <div v-if="activeFile" class="pb-drawer__code">
                                <p v-if="fileDiff?.tooLarge" class="ui-help">文件过大，只显示统计。</p>
                                <div v-else class="pb-drawer__diff">
                                    <div v-for="(row, i) in fileDiff?.rows ?? []" :key="i" class="pb-drawer__diff-row"
                                        :class="{ 'is-add': row.type === 'add', 'is-del': row.type === 'del' }">
                                        <span class="pb-drawer__diff-mark">
                                            {{ row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ' }}
                                        </span>
                                        <span class="pb-drawer__diff-text">{{ row.text }}</span>
                                    </div>
                                </div>
                            </div>
                        </template>
                    </template>
                </NSpin>

                <NDivider />
                <div class="pb-drawer__rules">
                    <div class="pb-drawer__row">
                        <span class="ui-help">
                            额外排除规则（每行一条，.gitignore 语法；默认已排除 node_modules、dist、.git 等）
                        </span>
                    </div>
                    <NInput v-model:value="rulesDraft" type="textarea" :rows="5"
                        placeholder="*.log&#10;secrets/&#10;!keep.log" />
                    <div class="pb-drawer__row pb-drawer__row--end">
                        <NButton size="small" :loading="savingRules" @click="saveRules">保存排除规则</NButton>
                    </div>
                </div>
            </div>
        </NDrawerContent>
    </NDrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
    NButton, NDivider, NDrawer, NDrawerContent, NEmpty, NInput, NSelect, NSpin, NTag, useMessage
} from 'naive-ui';

import type { BackupVersionEntry, DiffLineRow, VersionDiffResult } from '@shared/types/project-backup';

const props = defineProps<{
    show: boolean;
    projectPath: string;
    projectName: string;
    customRulesText: string | null;
}>();

const emit = defineEmits<{ close: [] }>();

const message = useMessage();
const api = window.electronAPI?.projectBackup;

const versions = ref<BackupVersionEntry[]>([]);
const loading = ref(false);
const diffing = ref(false);
const savingRules = ref(false);
const fromCommit = ref<string | null>(null);
const toCommit = ref<string | null>(null);
const diff = ref<VersionDiffResult | null>(null);
const activeFile = ref('');
const fileDiff = ref<{ rows: DiffLineRow[]; tooLarge: boolean } | null>(null);
const rulesDraft = ref('');

const versionOptions = computed(() =>
    versions.value.map((v) => ({
        value: v.commitId,
        label: `${formatTime(v.timestamp)} ${v.message.slice(0, 36)}`
    }))
);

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

function statusType(status: string): 'success' | 'error' | 'info' {
    if (status === 'added') return 'success';
    if (status === 'deleted') return 'error';
    return 'info';
}

async function loadVersions(): Promise<void> {
    if (!api || !props.projectPath) return;
    loading.value = true;
    diff.value = null;
    activeFile.value = '';
    fileDiff.value = null;
    try {
        const result = await api.listVersions(props.projectPath, 100);
        if (Array.isArray(result)) {
            versions.value = result;
            // 默认对比最近两个版本，省一次点击。
            toCommit.value = result[0]?.commitId ?? null;
            fromCommit.value = result[1]?.commitId ?? null;
        } else {
            versions.value = [];
        }
    } catch (error) {
        message.error(error instanceof Error ? error.message : '读取版本失败');
    } finally {
        loading.value = false;
    }
}

async function runDiff(): Promise<void> {
    if (!api || !fromCommit.value || !toCommit.value) return;
    diffing.value = true;
    try {
        const result = await api.diffVersions(props.projectPath, fromCommit.value, toCommit.value);
        if (Array.isArray((result as VersionDiffResult).files)) {
            diff.value = result as VersionDiffResult;
            activeFile.value = '';
            fileDiff.value = null;
        }
    } catch (error) {
        message.error(error instanceof Error ? error.message : '对比失败');
    } finally {
        diffing.value = false;
    }
}

async function openFile(filepath: string): Promise<void> {
    if (!api || !fromCommit.value || !toCommit.value) return;
    activeFile.value = filepath;
    fileDiff.value = null;
    try {
        const result = await api.diffFile(props.projectPath, fromCommit.value, toCommit.value, filepath);
        if (result && 'rows' in result) fileDiff.value = result;
    } catch (error) {
        message.error(error instanceof Error ? error.message : '读取文件差异失败');
    }
}

async function saveRules(): Promise<void> {
    if (!api) return;
    savingRules.value = true;
    try {
        await api.setCustomRules(props.projectPath, rulesDraft.value);
        message.success('排除规则已保存');
    } catch (error) {
        message.error(error instanceof Error ? error.message : '保存失败');
    } finally {
        savingRules.value = false;
    }
}

watch(
    () => [props.show, props.projectPath] as const,
    ([show]) => {
        if (!show) return;
        rulesDraft.value = props.customRulesText ?? '';
        void loadVersions();
    }
);
</script>

<style scoped>
.pb-drawer {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.pb-drawer__row {
    display: flex;
    align-items: center;
    gap: 8px;
}

.pb-drawer__row--end {
    justify-content: flex-end;
}

.pb-drawer__select {
    width: 240px;
}

.pb-drawer__versions {
    max-height: 160px;
    overflow: auto;
    border: 1px solid var(--divider-color, rgba(128, 128, 128, 0.2));
    border-radius: 8px;
}

.pb-drawer__version {
    display: flex;
    gap: 10px;
    padding: 6px 10px;
    font-size: 12px;
    border-bottom: 1px solid var(--divider-color, rgba(128, 128, 128, 0.12));
}

.pb-drawer__version:last-child {
    border-bottom: none;
}

.pb-drawer__version-time {
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
    opacity: 0.8;
}

.pb-drawer__version-msg {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pb-drawer__files {
    max-height: 200px;
    overflow: auto;
    border: 1px solid var(--divider-color, rgba(128, 128, 128, 0.2));
    border-radius: 8px;
}

.pb-drawer__file {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
}

.pb-drawer__file:hover,
.pb-drawer__file.is-active {
    background: var(--secondary-color, rgba(128, 128, 128, 0.1));
}

.pb-drawer__file-path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono, monospace);
}

.pb-drawer__file-stat {
    flex-shrink: 0;
    display: flex;
    gap: 6px;
    font-variant-numeric: tabular-nums;
}

.pb-drawer__add {
    color: var(--success-color, #18a058);
}

.pb-drawer__del {
    color: var(--error-color, #d03050);
}

.pb-drawer__code {
    border: 1px solid var(--divider-color, rgba(128, 128, 128, 0.2));
    border-radius: 8px;
    max-height: 320px;
    overflow: auto;
}

.pb-drawer__diff-row {
    display: flex;
    white-space: pre;
    font-family: var(--font-mono, monospace);
    font-size: 12px;
    line-height: 1.5;
}

.pb-drawer__diff-row.is-add {
    background: rgba(24, 160, 88, 0.12);
}

.pb-drawer__diff-row.is-del {
    background: rgba(208, 48, 80, 0.12);
}

.pb-drawer__diff-mark {
    flex-shrink: 0;
    width: 20px;
    text-align: center;
    opacity: 0.7;
    user-select: none;
}

.pb-drawer__diff-text {
    flex: 1;
    min-width: 0;
    padding-right: 8px;
}

.pb-drawer__rules {
    display: flex;
    flex-direction: column;
    gap: 8px;
}
</style>
