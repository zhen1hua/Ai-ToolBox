<template>
    <div class="mysql-sync">
        <UiAlert v-if="unsupported" tone="warning">
            当前版本没有桌面端数据库能力，MySQL 同步只在桌面版 AI Gist 里可用。
        </UiAlert>

        <template v-else>
            <!-- 连接信息：主机、账号、库名与同步空间，保存后由主进程加密落盘 -->
            <UiPanel title="连接信息" description="多台电脑填同一个数据库和同一个工作区标识，即视为同一份数据。">
                <NForm ref="formRef" :model="form" :rules="rules" label-placement="top" class="mysql-sync__form">
                    <NFormItem label="主机地址" path="host">
                        <NInput v-model:value="form.host" placeholder="127.0.0.1 或 db.example.com"
                            class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="端口" path="port">
                        <NInputNumber v-model:value="form.port" :min="1" :max="65535" :show-button="false"
                            class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="用户名" path="user">
                        <NInput v-model:value="form.user" placeholder="ai_gist" class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="密码" path="password">
                        <NInput v-model:value="form.password" type="password" show-password-on="click"
                            :placeholder="passwordPlaceholder" class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="数据库名" path="database">
                        <NInput v-model:value="form.database" placeholder="ai_gist" class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="工作区标识" path="workspaceId">
                        <NInput v-model:value="form.workspaceId" placeholder="default" class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="表前缀" path="tablePrefix">
                        <NInput v-model:value="form.tablePrefix" placeholder="aigist_" class="mysql-sync__mono" />
                    </NFormItem>
                </NForm>

                <div class="mysql-sync__switches">
                    <div class="mysql-sync__switch-row">
                        <span class="mysql-sync__switch-text">
                            <span class="mysql-sync__switch-title">启用 TLS</span>
                            <span class="ui-help">公网直连建议开启；局域网自建库可以关掉</span>
                        </span>
                        <NSwitch v-model:value="form.ssl" aria-label="启用 TLS" />
                    </div>
                    <div class="mysql-sync__switch-row">
                        <span class="mysql-sync__switch-text">
                            <span class="mysql-sync__switch-title">允许自签名证书</span>
                            <span class="ui-help">仅自建库使用，公网数据库不要开启</span>
                        </span>
                        <NSwitch v-model:value="form.allowSelfSigned" :disabled="!form.ssl"
                            aria-label="允许自签名证书" />
                    </div>
                </div>

                <template #footer>
                    <span class="ui-help mysql-sync__footer-hint">
                        密码用系统凭据加密后只存本机；留空表示沿用已保存的密码。
                    </span>
                    <NButton :loading="busy === 'test'" :disabled="isBusy" @click="handleTest">测试连接</NButton>
                    <NButton type="primary" :loading="busy === 'save'" :disabled="isBusy" @click="handleSave">
                        保存配置
                    </NButton>
                </template>
            </UiPanel>

            <!-- 建表：只补缺失的表，不动已有数据 -->
            <UiPanel title="初始化数据表" description="首次连接后点一次即可；只创建缺失的表，不会改动已有数据。">
                <div v-if="schemaTables.length" class="mysql-sync__result">
                    <span class="ui-help">已就绪的表：</span>
                    <span v-for="table in schemaTables" :key="table" class="ui-tag ui-tag--success ui-mono">{{ table }}</span>
                </div>
                <p v-else class="ui-help">还没有初始化的记录。点下方按钮在目标库里建表。</p>

                <template #footer>
                    <NButton :loading="busy === 'ensure'" :disabled="isBusy" @click="handleEnsureSchema">
                        初始化数据表
                    </NButton>
                </template>
            </UiPanel>

            <!-- 通道开关与清理：开关要等连接信息保存后才能动 -->
            <UiPanel body="rows">
                <UiSettingRow title="启用 MySQL 同步"
                    :description="saved ? '关闭后不再读写数据库，本机数据保持不变。' : '先保存连接信息，才能启用这条通道。'">
                    <NSwitch :value="enabled" :loading="busy === 'toggle'" :disabled="!saved || isBusy"
                        aria-label="启用 MySQL 同步" @update:value="handleToggle" />
                </UiSettingRow>
                <UiSettingRow title="清空连接信息" description="只删本机保存的配置和密码，不会删除数据库里的数据。">
                    <NPopconfirm positive-text="清空" negative-text="取消" @positive-click="handleClear">
                        <template #trigger>
                            <NButton size="small" :disabled="!saved || isBusy">清空</NButton>
                        </template>
                        清空后需要重新填写连接信息。
                    </NPopconfirm>
                </UiSettingRow>
            </UiPanel>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { NButton, NForm, NFormItem, NInput, NInputNumber, NPopconfirm, NSwitch, useMessage, type FormRules, type FormInst } from 'naive-ui';
import UiAlert from '@/components/ui/UiAlert.vue';
import UiPanel from '@/components/ui/UiPanel.vue';
import UiSettingRow from '@/components/ui/UiSettingRow.vue';
import { DEFAULT_MYSQL_SYNC_CONFIG, type MysqlSyncConfigInput } from '@shared/types/mysql-sync';

const message = useMessage();

/** 各动作互斥：同一时间只允许一个在跑，避免重复点出多条连接 */
const busy = ref<'' | 'test' | 'save' | 'ensure' | 'toggle' | 'clear'>('');
const isBusy = computed(() => busy.value !== '');

const unsupported = ref(!window.electronAPI?.mysqlSync);

const formRef = ref<FormInst | null>(null);
const form = reactive({
    host: '',
    port: DEFAULT_MYSQL_SYNC_CONFIG.port,
    user: '',
    password: '',
    database: '',
    workspaceId: 'default',
    tablePrefix: DEFAULT_MYSQL_SYNC_CONFIG.tablePrefix,
    ssl: DEFAULT_MYSQL_SYNC_CONFIG.ssl,
    allowSelfSigned: DEFAULT_MYSQL_SYNC_CONFIG.allowSelfSigned,
});

/** 是否已有保存过的配置；决定开关是否可动、密码框提示文案 */
const saved = ref(false);
const hasPassword = ref(false);
const enabled = ref(DEFAULT_MYSQL_SYNC_CONFIG.enabled);
const schemaTables = ref<string[]>([]);

const rules: FormRules = {
    host: { required: true, message: '请填写主机地址', trigger: ['blur', 'input'] },
    user: { required: true, message: '请填写用户名', trigger: ['blur', 'input'] },
    database: { required: true, message: '请填写数据库名', trigger: ['blur', 'input'] },
    port: { required: true, type: 'number', message: '请填写 1-65535 之间的端口', trigger: ['blur', 'change'] },
};

const passwordPlaceholder = computed(() => (hasPassword.value ? '已保存，留空则不修改' : '数据库密码'));

const ERROR_HINTS: Record<string, string> = {
    tls: 'TLS 握手失败：确认服务端证书有效；自建库可以勾选「允许自签名证书」',
    auth: '用户名或密码不正确',
    network: '连不上数据库：确认主机地址、端口和防火墙设置',
    database: '数据库不存在：请先在服务端建好库',
    permission: '账号权限不足：需要该库的建表与读写权限',
    schema: '表结构初始化失败',
};

/** 把主进程的错误码翻成可操作的话；原文附在括号里，便于排查 */
function describeError(error?: string, errorCode?: string): string {
    const hint = errorCode ? ERROR_HINTS[errorCode] : '';
    if (!hint) return error || '未知错误';
    return error && !error.includes(hint) ? `${hint}（${error}）` : hint;
}

/** 组装入参：密码留空时不带这个字段，主进程会沿用已保存的密码 */
function buildPayload(): MysqlSyncConfigInput {
    const payload: MysqlSyncConfigInput = {
        host: form.host.trim(),
        port: form.port,
        user: form.user.trim(),
        database: form.database.trim(),
        workspaceId: form.workspaceId.trim() || 'default',
        tablePrefix: form.tablePrefix.trim() || DEFAULT_MYSQL_SYNC_CONFIG.tablePrefix,
        ssl: form.ssl,
        allowSelfSigned: form.allowSelfSigned,
        enabled: enabled.value,
    };
    if (form.password) payload.password = form.password;
    return payload;
}

async function validate(): Promise<boolean> {
    try {
        await formRef.value?.validate();
        return true;
    } catch {
        return false;
    }
}

function applyConfig(config: {
    host: string
    port: number
    user: string
    database: string
    workspaceId: string
    tablePrefix: string
    ssl: boolean
    allowSelfSigned: boolean
    enabled: boolean
    hasPassword: boolean
}): void {
    form.host = config.host;
    form.port = config.port;
    form.user = config.user;
    form.database = config.database;
    form.workspaceId = config.workspaceId || 'default';
    form.tablePrefix = config.tablePrefix || DEFAULT_MYSQL_SYNC_CONFIG.tablePrefix;
    form.ssl = config.ssl;
    form.allowSelfSigned = config.allowSelfSigned;
    // 明文密码不回传，输入框始终从空开始
    form.password = '';
    enabled.value = config.enabled;
    hasPassword.value = config.hasPassword;
    saved.value = true;
}

async function loadConfig(): Promise<void> {
    if (unsupported.value) return;
    try {
        const config = await window.electronAPI.mysqlSync.getConfig();
        if (config) applyConfig(config);
    } catch (error) {
        console.error('读取 MySQL 同步配置失败:', error);
        message.error('读取已保存的配置失败');
    }
}

async function handleSave(): Promise<void> {
    if (!(await validate())) return;
    busy.value = 'save';
    try {
        const result = await window.electronAPI.mysqlSync.saveConfig(buildPayload());
        if (!result.success || !result.config) {
            message.error(result.error || '保存失败');
            return;
        }
        applyConfig(result.config);
        message.success('配置已保存');
    } catch (error) {
        message.error(error instanceof Error ? error.message : '保存失败');
    } finally {
        busy.value = '';
    }
}

async function handleTest(): Promise<void> {
    if (!(await validate())) return;
    busy.value = 'test';
    try {
        const result = await window.electronAPI.mysqlSync.testConnection(buildPayload());
        if (result.success) {
            message.success(result.serverVersion ? `连接成功，服务端版本 ${result.serverVersion}` : '连接成功');
            return;
        }
        message.error(describeError(result.error, result.errorCode));
    } catch (error) {
        message.error(error instanceof Error ? error.message : '测试连接失败');
    } finally {
        busy.value = '';
    }
}

async function handleEnsureSchema(): Promise<void> {
    if (!(await validate())) return;
    busy.value = 'ensure';
    try {
        const result = await window.electronAPI.mysqlSync.ensureSchema(buildPayload());
        if (!result.success) {
            message.error(describeError(result.error, result.errorCode));
            return;
        }
        schemaTables.value = result.tables ?? [];
        message.success(`表已就绪（${schemaTables.value.length} 张）`);
    } catch (error) {
        message.error(error instanceof Error ? error.message : '初始化失败');
    } finally {
        busy.value = '';
    }
}

/** 开关立即落盘；失败时回滚开关状态，避免界面和实际配置不一致 */
async function handleToggle(value: boolean): Promise<void> {
    const previous = enabled.value;
    enabled.value = value;
    busy.value = 'toggle';
    try {
        const result = await window.electronAPI.mysqlSync.saveConfig(buildPayload());
        if (!result.success) {
            enabled.value = previous;
            message.error(result.error || '切换失败');
            return;
        }
        if (result.config) applyConfig(result.config);
    } catch (error) {
        enabled.value = previous;
        message.error(error instanceof Error ? error.message : '切换失败');
    } finally {
        busy.value = '';
    }
}

async function handleClear(): Promise<void> {
    busy.value = 'clear';
    try {
        const result = await window.electronAPI.mysqlSync.clearConfig();
        if (!result.success) {
            message.error(result.error || '清空失败');
            return;
        }
        form.host = '';
        form.user = '';
        form.password = '';
        form.database = '';
        form.workspaceId = 'default';
        form.port = DEFAULT_MYSQL_SYNC_CONFIG.port;
        form.tablePrefix = DEFAULT_MYSQL_SYNC_CONFIG.tablePrefix;
        form.ssl = DEFAULT_MYSQL_SYNC_CONFIG.ssl;
        form.allowSelfSigned = DEFAULT_MYSQL_SYNC_CONFIG.allowSelfSigned;
        enabled.value = DEFAULT_MYSQL_SYNC_CONFIG.enabled;
        hasPassword.value = false;
        saved.value = false;
        schemaTables.value = [];
        message.success('已清空本机保存的连接信息');
    } catch (error) {
        message.error(error instanceof Error ? error.message : '清空失败');
    } finally {
        busy.value = '';
    }
}

onMounted(loadConfig);
</script>

<style scoped>
.mysql-sync {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.mysql-sync__form {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0 16px;
}

.mysql-sync__mono :deep(input),
.mysql-sync__mono.ui-mono {
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}

.mysql-sync__switches {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-top: 4px;
    border-top: 1px solid var(--border-default);
}

.mysql-sync__switch-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
}

.mysql-sync__switch-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.mysql-sync__switch-title {
    color: var(--content-primary);
    font-size: var(--font-size-base);
}

.mysql-sync__footer-hint {
    margin-right: auto;
    text-align: left;
}

.mysql-sync__result {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
</style>
