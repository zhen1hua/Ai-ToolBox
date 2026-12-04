<template>
    <div class="project-backup">
        <UiAlert v-if="unsupported" tone="warning">
            当前版本没有项目备份能力，只在桌面版 小马过河Ai-ToolBox 里可用。
        </UiAlert>

        <template v-else>
            <UiAlert v-if="notice" :tone="notice.level === 'error' ? 'error' : 'info'">
                {{ notice.text }}
            </UiAlert>

            <!-- 备份位置 -->
            <UiPanel title="备份位置"
                description="默认留空。留空时不会在本机留副本，git 只推送到 GitHub（需先填下面的 Token）；填了目录则每个项目在这里占一个独立文件夹（<项目名>/repo.git），里面是完整的 git 历史，源项目本身一个字节都不会被改动。">
                <div class="project-backup__fields">
                    <div class="project-backup__field">
                        <span class="ui-help">备份保存到（文件夹，可留空）</span>
                        <div class="project-backup__row">
                            <NInput v-model:value="backupRootDraft"
                                placeholder="留空 = 只推送到 GitHub；填目录 = 同时在本机留一份" clearable />
                            <NButton :disabled="!backupRootDirty || isBusy" :loading="busy === 'backup-root'"
                                @click="saveBackupRoot">
                                保存
                            </NButton>
                        </div>
                        <div class="project-backup__row">
                            <NTag v-if="overview?.backupRoot" size="small" type="success" :bordered="false">
                                本地备份：{{ overview.backupRoot }}
                            </NTag>
                            <NTag v-else size="small" :bordered="false">未设置：只推 GitHub</NTag>
                            <NButton v-if="dataBackupDir" size="tiny" quaternary :disabled="isBusy"
                                @click="useDataBackupDir">
                                用数据备份目录
                            </NButton>
                        </div>
                        <span class="ui-help project-backup__hint">
                            备份目录留空、又没填 GitHub Token 时，勾任何备份去向都会被拦下并提示先配置其中一个。
                        </span>
                        <span v-if="dataBackupDir" class="ui-help project-backup__hint">
                            数据备份目录：{{ dataBackupDir }}
                        </span>
                    </div>
                </div>
            </UiPanel>

            <!-- GitHub 备份 -->
            <UiPanel title="GitHub 备份"
                description="填一个 Personal Access Token（需要 repo 权限）。勾了 GitHub 的项目会在该账号下自动创建同名私有仓库（项目名 + -backup）并推送，不用自己先去建仓。">
                <div class="project-backup__fields">
                    <div class="project-backup__field">
                        <span class="ui-help">GitHub Token</span>
                        <div class="project-backup__row">
                            <NInput v-model:value="tokenDraft" type="password" show-password-on="click"
                                :placeholder="overview?.githubConnected ? '已保存，留空则不修改' : 'ghp_... 或 github_pat_...'" />
                            <NButton :disabled="isBusy" :loading="busy === 'token'" @click="saveToken">
                                保存并验证
                            </NButton>
                            <NButton :disabled="isBusy || !overview?.githubConnected" :loading="busy === 'test'"
                                @click="testGithub">
                                测试连接
                            </NButton>
                        </div>
                        <div class="project-backup__row">
                            <NTag v-if="overview?.githubConnected" size="small" type="success" :bordered="false">
                                已连接{{ overview?.githubLogin ? `：${overview.githubLogin}` : '' }}
                            </NTag>
                            <NTag v-else size="small" :bordered="false">未配置</NTag>
                            <NButton v-if="overview?.githubConnected" size="tiny" quaternary :disabled="isBusy"
                                @click="clearToken">
                                清除
                            </NButton>
                        </div>
                        <span class="ui-help project-backup__hint">
                            Token 只保存在本机配置文件里；清空后所有勾了 GitHub 的项目会自动退回「仅本地备份」。
                        </span>
                    </div>
                </div>
            </UiPanel>

            <!-- 定时备份与提交说明 -->
            <UiPanel title="定时备份"
                description="到点自动给启用的项目做备份（按各自勾选的本机 / GitHub 去向）；没有变更的项目会自动跳过，不会产生空版本。">
                <div class="project-backup__fields">
                    <div class="project-backup__row project-backup__row--wrap">
                        <span class="ui-help project-backup__label">自动备份节奏</span>
                        <NSelect v-model:value="scheduleDraft.mode" :options="scheduleModeOptions" size="small"
                            class="project-backup__schedule-mode" />
                        <NInputNumber v-if="scheduleDraft.mode === 'interval'" v-model:value="scheduleDraft.intervalHours"
                            size="small" :min="1" :max="720" class="project-backup__schedule-num">
                            <template #suffix>小时</template>
                        </NInputNumber>
                        <NInput v-if="scheduleDraft.mode === 'daily'" v-model:value="scheduleDraft.dailyTime"
                            size="small" placeholder="12:00" class="project-backup__schedule-num" />
                        <NButton size="small" :loading="busy === 'schedule'" @click="saveSchedule">
                            保存
                        </NButton>
                    </div>
                    <div class="project-backup__row">
                        <NSwitch v-model:value="aiEnabled" size="small" @update:value="toggleAiEnabled" />
                        <span class="ui-help">
                            手动备份时用已配置的大模型生成中文提交说明（不可用时自动改为「时间 + 变更统计」）
                        </span>
                    </div>
                </div>
            </UiPanel>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { NButton, NInput, NInputNumber, NSelect, NSwitch, NTag, useMessage } from 'naive-ui';

import UiAlert from '@/components/ui/UiAlert.vue';
import UiPanel from '@/components/ui/UiPanel.vue';
import { backupLocationService } from '@/lib/services/backup-location.service';
import type { ProjectBackupActionResult, ProjectBackupOverview } from '@shared/types/project-backup';

const message = useMessage();

const api = window.electronAPI?.projectBackup;
const unsupported = ref(!api);

const overview = ref<ProjectBackupOverview | null>(null);
const busy = ref('');
const isBusy = computed(() => busy.value !== '');
const notice = ref<{ level: 'info' | 'error'; text: string } | null>(null);

const backupRootDraft = ref('');
const tokenDraft = ref('');
const dataBackupDir = ref('');

const scheduleModeOptions = [
    { label: '手动（不自动备份）', value: 'manual' },
    { label: '每隔一段时间', value: 'interval' },
    { label: '每天固定时刻', value: 'daily' }
];
const scheduleDraft = ref({ mode: 'manual' as 'manual' | 'interval' | 'daily', intervalHours: 6, dailyTime: '12:00' });
const aiEnabled = ref(true);

const backupRootDirty = computed(() => backupRootDraft.value.trim() !== (overview.value?.backupRoot ?? ''));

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

async function loadOverview(): Promise<void> {
    if (!api) return;
    const data = await api.getOverview();
    if (isFailure(data)) {
        showNotice('error', data.error ?? '读取备份配置失败');
        return;
    }
    overview.value = data;
    backupRootDraft.value = data.backupRoot;
    scheduleDraft.value = {
        mode: data.schedule.mode,
        intervalHours: data.schedule.intervalHours,
        dailyTime: data.schedule.dailyTime
    };
    aiEnabled.value = data.aiMessageEnabled;
}

/** 「数据备份」里已经配好的目录：只作为可点的一键填入，不再自动当成默认值。 */
async function loadDataBackupDir(): Promise<void> {
    try {
        dataBackupDir.value = (await backupLocationService.getConfiguredDirectory()) || '';
    } catch (error) {
        console.warn('读取数据备份目录失败:', error);
    }
}

function useDataBackupDir(): void {
    if (!dataBackupDir.value) return;
    backupRootDraft.value = dataBackupDir.value;
}

async function saveBackupRoot(): Promise<void> {
    if (!api) return;
    busy.value = 'backup-root';
    try {
        const next = backupRootDraft.value.trim();
        const result = await api.setBackupRoot(next);
        if (isFailure(result)) throw new Error(result.error ?? '保存失败');
        await loadOverview();
        if (next === '') {
            message.success('已清空备份目录：之后只把 git 推送到 GitHub');
        } else {
            message.success('备份位置已保存');
        }
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function saveToken(): Promise<void> {
    if (!api) return;
    const token = tokenDraft.value.trim();
    if (!token) {
        showNotice('error', '请先填写 GitHub Token');
        return;
    }
    busy.value = 'token';
    try {
        const result = await api.setGithubToken(token);
        if (!result || ('success' in result && result.success === false)) {
            throw new Error((result as ProjectBackupActionResult)?.error ?? '保存失败');
        }
        tokenDraft.value = '';
        await loadOverview();
        message.success('GitHub 已连接');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function testGithub(): Promise<void> {
    if (!api) return;
    busy.value = 'test';
    try {
        const result = await api.testGithub();
        if (!result || ('success' in result && result.success === false)) {
            throw new Error((result as ProjectBackupActionResult)?.error ?? '测试失败');
        }
        await loadOverview();
        message.success('连接正常');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function clearToken(): Promise<void> {
    if (!api) return;
    busy.value = 'token';
    try {
        const result = await api.setGithubToken('');
        if (result && 'success' in result && result.success === false) {
            throw new Error(result.error ?? '清除失败');
        }
        await loadOverview();
        message.success('已清除 Token，勾了 GitHub 的项目已退回仅本地备份');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function saveSchedule(): Promise<void> {
    if (!api) return;
    busy.value = 'schedule';
    try {
        const result = await api.setSchedule({
            mode: scheduleDraft.value.mode,
            intervalHours: scheduleDraft.value.intervalHours ?? 6,
            dailyTime: scheduleDraft.value.dailyTime || '12:00'
        });
        if (isFailure(result)) throw new Error(result.error ?? '保存失败');
        await loadOverview();
        message.success('定时备份已保存');
    } catch (error) {
        showNotice('error', error instanceof Error ? error.message : String(error));
    } finally {
        busy.value = '';
    }
}

async function toggleAiEnabled(value: boolean): Promise<void> {
    if (!api) return;
    try {
        const result = await api.setAiEnabled(value);
        if (isFailure(result)) throw new Error(result.error ?? '保存失败');
        message.success(value ? '已开启 AI 提交说明' : '已关闭 AI 提交说明');
    } catch (error) {
        aiEnabled.value = !value;
        showNotice('error', error instanceof Error ? error.message : String(error));
    }
}

onMounted(async () => {
    if (!api) return;
    await loadOverview();
    await loadDataBackupDir();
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

.project-backup__row--wrap {
    flex-wrap: wrap;
}

.project-backup__label {
    margin-right: 4px;
}

.project-backup__hint {
    font-size: 12px;
    opacity: 0.75;
    word-break: break-all;
}

.project-backup__schedule-mode {
    width: 150px;
}

.project-backup__schedule-num {
    width: 110px;
}
</style>
