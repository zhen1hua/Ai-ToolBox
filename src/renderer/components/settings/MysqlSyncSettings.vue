<template>
    <div class="mysql-sync">
        <UiAlert v-if="unsupported" tone="warning">
            当前版本没有桌面端数据库能力，MySQL 同步只在桌面版 小马过河Ai-ToolBox 里可用。
        </UiAlert>

        <template v-else>
            <!-- 连接信息：主机、账号、库名与同步空间，保存后由主进程加密落盘 -->
            <UiPanel title="连接信息" description="多台电脑填同一个数据库和同一个工作区标识，即视为同一份数据；业务数据和用户配置都会随这条通道同步。">
                <!-- 没有现成数据库的用户先来这里拿一个：申请完把主机、账号、库名填到下面
                     对应的输入框里，表前缀和端口保持默认即可。
                     这条必须显眼——之前做成一行小灰字，用户直接当成面板说明文字跳过了 -->
                <UiAlert tone="info" class="mysql-sync__freedb">
                    <span class="mysql-sync__freedb-text">还没有数据库？可以在 SQLPub 免费申请一个 MySQL 库。</span>
                    <NButton size="tiny" type="primary" secondary @click="handleOpenFreeDb">
                        去 SQLPub 免费申请（www.sqlpub.com）
                    </NButton>
                </UiAlert>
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
                        <NInput v-model:value="form.user" placeholder="xiaoma_guohe" class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="密码" path="password">
                        <NInput v-model:value="form.password" type="password" show-password-on="click"
                            :placeholder="passwordPlaceholder" class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="数据库名" path="database">
                        <NInput v-model:value="form.database" placeholder="xiaoma_guohe" class="mysql-sync__mono" />
                        <template #feedback>
                            <div class="mysql-sync__dbhint">
                                <NButton text size="tiny" :loading="busy === 'list'" :disabled="isBusy"
                                    @click="handleListDatabases">
                                    不确定库名？读取该账号可访问的库
                                </NButton>
                                <!-- 填库名这一步才是真正需要库的地方，这里再给一次入口 -->
                                <NButton text size="tiny" :disabled="isBusy" @click="handleOpenFreeDb">
                                    还没有库？去 SQLPub 免费申请一个
                                </NButton>
                                <div v-if="discoveredDatabases.length" class="mysql-sync__dblist">
                                    <button v-for="db in discoveredDatabases" :key="db" type="button"
                                        class="ui-tag ui-mono mysql-sync__dbpick" @click="pickDatabase(db)">
                                        {{ db }}
                                    </button>
                                </div>
                            </div>
                        </template>
                    </NFormItem>
                    <NFormItem label="工作区标识" path="workspaceId">
                        <NInput v-model:value="form.workspaceId" placeholder="default" class="mysql-sync__mono" />
                    </NFormItem>
                    <NFormItem label="表前缀" path="tablePrefix">
                        <NInput v-model:value="form.tablePrefix" placeholder="xiaoma_" class="mysql-sync__mono" />
                    </NFormItem>
                </NForm>

                <div class="mysql-sync__switches">
                    <div class="mysql-sync__switch-row">
                        <span class="mysql-sync__switch-text">
                            <span class="mysql-sync__switch-title">启用 TLS</span>
                            <span class="ui-help">公网直连建议开启；服务端不支持 TLS 时关掉</span>
                        </span>
                        <NSwitch v-model:value="form.ssl" aria-label="启用 TLS" />
                    </div>
                    <div class="mysql-sync__switch-row">
                        <span class="mysql-sync__switch-text">
                            <span class="mysql-sync__switch-title">允许自签名证书</span>
                            <span class="ui-help">免费空间和自建库常用自签名证书，不勾选会握手失败</span>
                        </span>
                        <NSwitch v-model:value="form.allowSelfSigned" :disabled="!form.ssl"
                            aria-label="允许自签名证书" />
                    </div>
                </div>

                <!-- 测试结果留在页面里，避免只弹 toast 一闪而过 -->
                <UiAlert v-if="feedback" :tone="feedback.tone" class="mysql-sync__feedback">
                    <span>{{ feedback.text }}</span>
                    <NButton v-if="feedback.action === 'accept-self-signed'" size="tiny"
                        class="mysql-sync__feedback-action" @click="acceptSelfSigned">
                        接受自签名证书并重试
                    </NButton>
                </UiAlert>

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

            <!-- 同步：手动跑一轮，并展示进度与冲突 -->
            <UiPanel title="同步" description="按当前配置跑一轮：先拉远端，合并后写回本机，再把本机改动推回去。">
                <div class="mysql-sync__sync">
                    <div class="mysql-sync__sync-head">
                        <span class="mysql-sync__switch-text">
                            <span class="mysql-sync__switch-title">{{ lastRunLabel }}</span>
                            <span class="ui-help">{{ progressLabel }}</span>
                        </span>
                        <NButton type="primary" :loading="syncing" :disabled="!enabled || isBusy"
                            @click="handleSyncNow">
                            立即同步
                        </NButton>
                    </div>

                    <p v-if="!enabled" class="ui-help">先打开上方「启用 MySQL 同步」，才能读写数据库。</p>

                    <div v-else class="mysql-sync__sync-option">
                        <NCheckbox v-model:checked="allowMassDeletion">允许本机批量删除</NCheckbox>
                        <span class="ui-help">合并结果会删掉某类记录的一半以上（且超过 20 条）时默认中止，确认无误再勾选。</span>
                    </div>

                    <UiAlert v-if="syncFeedback" :tone="syncFeedback.tone">{{ syncFeedback.text }}</UiAlert>

                    <div v-if="conflicts.length" class="mysql-sync__conflicts">
                        <span class="ui-help">以下记录两边都改过，已按修改时间保留较新的那份：</span>
                        <span v-for="item in conflicts" :key="item" class="ui-tag ui-mono">{{ item }}</span>
                    </div>

                    <div class="mysql-sync__sync-option">
                        <NPopconfirm positive-text="重置并重新同步" negative-text="取消" @positive-click="handleResetState">
                            <template #trigger>
                                <NButton size="small" :loading="busy === 'reset'" :disabled="!saved || isBusy">
                                    重置同步状态
                                </NButton>
                            </template>
                            只清空本机记录的「已同步到哪一条」和差量基线，不会删除数据库里的数据。重置后下一轮会把远端全部记录重新拉一遍。
                        </NPopconfirm>
                        <span class="ui-help">某台机器明明有数据却没同步过来、或换过工作区之后，点这里让两边重新对齐。</span>
                    </div>
                </div>
            </UiPanel>

            <!-- 诊断日志：本机排障用，一键复制后可直接贴给支持人员；只保留 7 天 -->
            <UiPanel title="诊断日志" description="记录本机最近 7 天的同步与错误信息（已自动脱敏，不含密钥明文），仅保存在本机。">
                <div class="mysql-sync__result">
                    <span class="ui-help">遇到同步或启动问题时，点「复制日志」把诊断信息贴给支持人员；旧日志会自动清理，只留 7 天。</span>
                </div>
                <template #footer>
                    <NButton size="small" :loading="busy === 'clearLogs'" :disabled="isBusy"
                        @click="handleClearLogs">清理旧日志</NButton>
                    <NButton size="small" :disabled="isBusy" @click="handleOpenLogsDir">打开日志目录</NButton>
                    <NButton type="primary" size="small" :loading="busy === 'copyLogs'" :disabled="isBusy"
                        @click="handleCopyLogs">复制日志</NButton>
                </template>
            </UiPanel>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { NButton, NCheckbox, NForm, NFormItem, NInput, NInputNumber, NPopconfirm, NSwitch, useMessage, type FormRules, type FormInst } from 'naive-ui';
import UiAlert from '@/components/ui/UiAlert.vue';
import UiPanel from '@/components/ui/UiPanel.vue';
import UiSettingRow from '@/components/ui/UiSettingRow.vue';
import { DEFAULT_MYSQL_SYNC_CONFIG, type MysqlSyncConfigInput } from '@shared/types/mysql-sync';
import { mysqlSyncScheduler } from '@/lib/services/mysql-sync-scheduler';
import { mysqlSyncService, type MysqlSyncLocalStatus, type MysqlSyncRunResult } from '@/lib/services/mysql-sync.service';
import { openExternalUrl } from '@/lib/platform/shell';

/** 免费 MySQL 申请入口：给没有现成数据库的用户一个能直接开始的地方 */
const FREE_MYSQL_APPLY_URL = 'https://www.sqlpub.com/';

/** 外链走系统浏览器；被拦或平台不支持时留在页面里说明，不静默失败 */
async function handleOpenFreeDb(): Promise<void> {
    const result = await openExternalUrl(FREE_MYSQL_APPLY_URL);
    if (!result.success) {
        message.error(result.error || '打不开外部链接，可在浏览器里访问 www.sqlpub.com');
    }
}

const message = useMessage();

/** 各动作互斥：同一时间只允许一个在跑，避免重复点出多条连接 */
const busy = ref<'' | 'test' | 'save' | 'ensure' | 'toggle' | 'clear' | 'list' | 'reset' | 'copyLogs' | 'clearLogs'>('');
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
/** 该账号能访问的库：库名填错时直接点选，省得靠猜 */
const discoveredDatabases = ref<string[]>([]);

/** 同步面板：本地进度、本轮结果与冲突 */
const localStatus = ref<MysqlSyncLocalStatus | null>(null);
const syncing = ref(false);
const syncFeedback = ref<{ tone: 'success' | 'warning' | 'error'; text: string } | null>(null);
const conflicts = ref<string[]>([]);
/** 合并结果会让某个集合大幅减少时，需要用户显式放行 */
const allowMassDeletion = ref(false);
/** 记录上一次已经展示过的运行时间，避免订阅回调重复渲染同一次结果 */
let lastSeenRunAt: string | undefined;
let unsubscribeScheduler: (() => void) | null = null;
/** 保存过的 workspace，用于发现「换了同步空间」并清掉旧游标 */
let savedWorkspace = '';

const lastRunLabel = computed(() => {
    const at = localStatus.value?.lastSyncedAt;
    return at ? `上次同步：${formatTime(at)}` : '还没有同步过';
});

const progressLabel = computed(() => {
    const status = localStatus.value;
    if (!status) return '启用后每 10 分钟自动同步一次。';
    return `游标 ${status.cursor} · 已同步 ${status.baselineCount} 条记录 · 每 10 分钟自动同步`;
});

/** 时区按本机来，展示成 2026-12-02 15:30 这种一眼能读的格式 */
function formatTime(iso: string): string {
    const time = new Date(iso);
    if (Number.isNaN(time.getTime())) return iso;
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

/** 上一次操作的结果：留在页面上，比一闪而过的提示更容易看清原因 */
const feedback = ref<{
    tone: 'success' | 'warning' | 'error'
    text: string
    action?: 'accept-self-signed'
} | null>(null);

const rules: FormRules = {
    host: { required: true, message: '请填写主机地址', trigger: ['blur', 'input'] },
    user: { required: true, message: '请填写用户名', trigger: ['blur', 'input'] },
    database: { required: true, message: '请填写数据库名', trigger: ['blur', 'input'] },
    port: { required: true, type: 'number', message: '请填写 1-65535 之间的端口', trigger: ['blur', 'change'] },
};

const passwordPlaceholder = computed(() => (hasPassword.value ? '已保存，留空则不修改' : '数据库密码'));

const ERROR_HINTS: Record<string, string> = {
    tls: 'TLS 握手失败：证书不被信任时勾选「允许自签名证书」；服务端不支持 TLS 时关掉「启用 TLS」',
    auth: '用户名或密码不正确，或该账号不允许从当前网络（IP）登录',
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

/** 列库 / 测认证只需要主机和账号，不要求库名填对 */
function hasConnectionBasics(): boolean {
    if (!form.host.trim()) {
        message.warning('请先填写主机地址');
        return false;
    }
    if (!form.user.trim()) {
        message.warning('请先填写用户名');
        return false;
    }
    return true;
}

/** 读取该账号可访问的库；库名填错时能直接点选 */
async function handleListDatabases(): Promise<void> {
    if (!hasConnectionBasics()) return;
    busy.value = 'list';
    try {
        const result = await window.electronAPI.mysqlSync.listDatabases(buildPayload());
        if (!result.success) {
            feedback.value = { tone: 'error', text: describeError(result.error, result.errorCode) };
            return;
        }
        discoveredDatabases.value = result.databases ?? [];
        feedback.value = discoveredDatabases.value.length
            ? {
                tone: 'success',
                text: `该账号可访问 ${discoveredDatabases.value.length} 个库：点一下库名即可填入。`,
            }
            : { tone: 'warning', text: '账号能登录，但看不到任何可用数据库，请到服务商面板确认库是否已创建。' };
    } catch (error) {
        feedback.value = { tone: 'error', text: error instanceof Error ? error.message : '读取数据库列表失败' };
    } finally {
        busy.value = '';
    }
}

function pickDatabase(database: string): void {
    form.database = database;
    message.success(`已填入数据库名：${database}`);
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
    savedWorkspace = config.workspaceId || 'default';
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
        const nextWorkspace = form.workspaceId.trim() || 'default';
        const workspaceChanged = Boolean(savedWorkspace) && nextWorkspace !== savedWorkspace;
        const result = await window.electronAPI.mysqlSync.saveConfig(buildPayload());
        if (!result.success || !result.config) {
            message.error(result.error || '保存失败');
            return;
        }
        applyConfig(result.config);
        feedback.value = null;
        if (workspaceChanged) {
            // 换了同步空间还沿用旧游标，会跳过新空间里版本较小的记录
            await mysqlSyncService.resetLocalState();
            syncFeedback.value = {
                tone: 'warning',
                text: '工作区标识已变更，本机的同步游标与基线已清空；下一轮会当作一个新空间重新同步。',
            };
        }
        await loadLocalStatus();
        void mysqlSyncScheduler.refresh();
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
        if (result.databases?.length) discoveredDatabases.value = result.databases;
        if (result.success) {
            feedback.value = {
                tone: 'success',
                text: result.serverVersion
                    ? `连接成功，服务端版本 ${result.serverVersion}。下一步点「初始化数据表」。`
                    : '连接成功。下一步点「初始化数据表」。',
            };
            return;
        }
        // 认证通过、库名对不上：这是最常见的坑，MySQL 也常把它报成 1045，容易误当成密码错
        if (result.databaseMissing) {
            feedback.value = {
                tone: 'warning',
                text: `账号和密码是对的，但库里没有「${form.database.trim()}」这个数据库。${discoveredDatabases.value.length ? '点上方蓝色的库名可直接填入。' : ''}原始错误：${result.error || ''}`,
            };
            return;
        }
        // 自签名证书是免费空间和自建库最常见的坑，直接给一键处理，不让用户对着英文报错猜
        if (result.certificateUntrusted && !form.allowSelfSigned) {
            feedback.value = {
                tone: 'warning',
                text: `服务端证书不被系统信任（多为自签名证书），连接在 TLS 阶段就被拦截，密码还没发出去。若这是你自己的库，可以接受自签名证书后重试。原始错误：${result.error || '证书校验失败'}`,
                action: 'accept-self-signed',
            };
            return;
        }
        feedback.value = { tone: 'error', text: describeError(result.error, result.errorCode) };
        // 密码根本没发出去：多是密码框留空、本机又没存过密码，比「密码错」更好定位
        if (result.errorCode === 'auth' && /using password:\s*NO/i.test(result.error || '')) {
            feedback.value = {
                tone: 'error',
                text: '服务端没有收到密码（using password: NO）。请填写密码后重试；如果之前保存过密码，说明本机保存的密码解不开，需要重新填写一次。',
            };
        }
    } catch (error) {
        feedback.value = { tone: 'error', text: error instanceof Error ? error.message : '测试连接失败' };
    } finally {
        busy.value = '';
    }
}

/** 接受自签名证书后立刻重测，省掉「勾选 → 再点测试」两步 */
async function acceptSelfSigned(): Promise<void> {
    form.allowSelfSigned = true;
    feedback.value = null;
    await handleTest();
}

async function handleEnsureSchema(): Promise<void> {
    if (!(await validate())) return;
    busy.value = 'ensure';
    try {
        const result = await window.electronAPI.mysqlSync.ensureSchema(buildPayload());
        if (!result.success) {
            const hint = result.certificateUntrusted && !form.allowSelfSigned
                ? '服务端证书不被系统信任，先在上方勾选「允许自签名证书」。'
                : '';
            feedback.value = {
                tone: 'error',
                text: `${hint}${describeError(result.error, result.errorCode)}`,
            };
            return;
        }
        schemaTables.value = result.tables ?? [];
        feedback.value = {
            tone: 'success',
            text: `表已就绪（${schemaTables.value.length} 张）：${schemaTables.value.join('、')}`,
        };
    } catch (error) {
        feedback.value = { tone: 'error', text: error instanceof Error ? error.message : '初始化失败' };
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
        void mysqlSyncScheduler.refresh();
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
        discoveredDatabases.value = [];
        feedback.value = null;
        savedWorkspace = '';
        localStatus.value = null;
        conflicts.value = [];
        syncFeedback.value = null;
        allowMassDeletion.value = false;
        lastSeenRunAt = undefined;
        mysqlSyncScheduler.stop();
        message.success('已清空本机保存的连接信息');
    } catch (error) {
        message.error(error instanceof Error ? error.message : '清空失败');
    } finally {
        busy.value = '';
    }
}

async function loadLocalStatus(): Promise<void> {
    if (unsupported.value || !saved.value) {
        localStatus.value = null;
        return;
    }
    try {
        localStatus.value = await mysqlSyncService.getLocalStatus();
    } catch (error) {
        console.warn('读取 MySQL 同步进度失败:', error);
    }
}

/** 把一轮同步的结果翻成一句话：成功只说做了什么，失败要说下一步怎么处理 */
function applyRunResult(result: MysqlSyncRunResult): void {
    conflicts.value = (result.conflicts || [])
        .slice(0, 8)
        .map((item) => `${item.collection} · ${item.key}`);

    if (result.success) {
        const parts = [`拉取 ${result.pulled} 条`, `推送 ${result.pushed} 条`];
        parts.push(result.appliedLocal ? '本机数据已更新' : '本机无变化');
        // 两头都是 0 时最容易误判成「同步成功」：多半是两台机器的工作区标识 / 表前缀不是同一个，
        // 或者本机游标已经停在远端最新位置。这里明确说清楚，别让人以为数据「已经同步过了」。
        if (result.pulled === 0 && result.pushed === 0) {
            syncFeedback.value = {
                tone: 'warning',
                text: '本轮没有拉到也没有推送任何记录。如果另一台机器明明有改动，先确认两台机器的「工作区标识」和「表前缀」完全一致，再点下面的「重置同步状态」后重新同步一次。'
            };
            return;
        }
        syncFeedback.value = { tone: 'success', text: `本轮完成：${parts.join('，')}` };
        return;
    }

    syncFeedback.value = { tone: 'error', text: describeSyncError(result) };
}

function describeSyncError(result: MysqlSyncRunResult): string {
    const raw = result.error ? `（${result.error}）` : '';
    switch (result.errorCode) {
        case 'busy':
            return '上一轮同步还没结束，稍等一下再点。';
        case 'safety-blocked':
            return `${result.error || '合并会让记录大幅减少'}。确认这些记录确实该删，勾选「允许本机批量删除」后再同步一次。`;
        case 'local-apply':
            return `合并结果写回本机失败，已尝试恢复同步前的数据${raw}。`;
        case 'local-export':
            return `读取本机数据失败，本轮没有动数据库${raw}。`;
        case 'config':
            return `连接信息不完整，请先检查并保存配置${raw}。`;
        default:
            // 认证 / 网络 / 权限这些沿用连接测试那套提示，原文由 describeError 一并附上
            return describeError(result.error, result.errorCode);
    }
}

async function handleSyncNow(): Promise<void> {
    if (!enabled.value) {
        message.warning('先启用 MySQL 同步');
        return;
    }
    syncing.value = true;
    try {
        const result = await mysqlSyncScheduler.runNow({ allowMassDeletion: allowMassDeletion.value });
        applyRunResult(result);
        await loadLocalStatus();
    } catch (error) {
        syncFeedback.value = { tone: 'error', text: error instanceof Error ? error.message : '同步失败' };
    } finally {
        syncing.value = false;
    }
}

/** 清空本机的同步进度与差量基线：让下一轮把远端全部记录重新拉一遍，并把本机数据重新推一遍 */
async function handleResetState(): Promise<void> {
    busy.value = 'reset';
    try {
        await mysqlSyncService.resetLocalState();
        await loadLocalStatus();
        syncFeedback.value = {
            tone: 'warning',
            text: '同步进度已清空。点「立即同步」，这一轮会把远端全部记录重新拉一遍，也会把本机数据重新推一遍（数值只会在两轮都完成后才归位）。'
        };
    } catch (error) {
        message.error(error instanceof Error ? error.message : '重置同步状态失败');
    } finally {
        busy.value = '';
    }
}

/** 定时轮次跑完也要刷新界面，否则用户看不到自动同步发生了什么 */
function syncFromScheduler(): void {
    const status = mysqlSyncScheduler.getStatus();
    syncing.value = status.running;
    if (status.lastRunAt && status.lastRunAt !== lastSeenRunAt) {
        lastSeenRunAt = status.lastRunAt;
        if (status.lastResult) applyRunResult(status.lastResult);
        void loadLocalStatus();
    }
}

/** 复制诊断日志：主进程读取+脱敏+合并，渲染层写剪贴板 */
async function handleCopyLogs(): Promise<void> {
    if (isBusy.value) return;
    busy.value = 'copyLogs';
    try {
        const result = await window.electronAPI?.app?.collectDiagnosticLogs?.();
        if (!result?.ok || !result.text) {
            message.error(result?.error || '读取诊断日志失败');
            return;
        }
        await navigator.clipboard.writeText(result.text);
        message.success(`已复制诊断日志（${result.files?.length ?? 0} 个文件，约 ${Math.round((result.bytes ?? 0) / 1024)} KB）`);
    } catch (error) {
        message.error(error instanceof Error ? error.message : '复制失败');
    } finally {
        busy.value = '';
    }
}

/** 手动清理 7 天前的诊断日志 */
async function handleClearLogs(): Promise<void> {
    if (isBusy.value) return;
    busy.value = 'clearLogs';
    try {
        const result = await window.electronAPI?.app?.clearDiagnosticLogs?.();
        if (!result?.ok) {
            message.error(result?.error || '清理失败');
            return;
        }
        message.success(result.removed ? `已清理 ${result.removed} 个过期日志文件` : '没有需要清理的过期日志');
    } catch (error) {
        message.error(error instanceof Error ? error.message : '清理失败');
    } finally {
        busy.value = '';
    }
}

/** 在系统文件管理器打开日志目录 */
async function handleOpenLogsDir(): Promise<void> {
    const result = await window.electronAPI?.app?.openLogsDir?.();
    if (result && !result.success) message.error(result.error || '打不开日志目录');
}

onMounted(async () => {
    await loadConfig();
    await loadLocalStatus();
    unsubscribeScheduler = mysqlSyncScheduler.subscribe(syncFromScheduler);
});

onUnmounted(() => {
    unsubscribeScheduler?.();
    unsubscribeScheduler = null;
});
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

.mysql-sync__feedback {
    margin-top: 12px;
}

.mysql-sync__feedback-action {
    margin-left: 8px;
    vertical-align: middle;
}

.mysql-sync__dbhint {
    display: flex;
    flex-direction: column;
    /* 两个小链接左对齐，不要挤在字段中间 */
    align-items: flex-start;
    gap: 6px;
    margin-top: 4px;
}

/* 免费库申请入口在表单上方：整条提示条 + 明确的按钮，不能做成一行灰字。
   UiAlert 的插槽内容包在一层 span 里，所以按钮按行内安排，靠右边距分隔 */
.mysql-sync__freedb {
    margin: 0 0 14px;
    text-align: left;
}

.mysql-sync__freedb-text {
    margin-right: 8px;
}

.mysql-sync__dblist {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}

.mysql-sync__dbpick {
    cursor: pointer;
    border: 1px solid var(--border-default);
    background: transparent;
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}

.mysql-sync__dbpick:hover {
    border-color: var(--border-strong, var(--border-default));
    color: var(--content-primary);
}

.mysql-sync__sync {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.mysql-sync__sync-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
}

.mysql-sync__sync-option {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}

.mysql-sync__conflicts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
</style>
