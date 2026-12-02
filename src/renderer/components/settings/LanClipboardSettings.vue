<template>
    <div class="lan-clipboard">
        <UiAlert v-if="unsupported" tone="warning">
            当前版本没有桌面端剪贴板能力，局域网共享只在桌面版 AI Gist 里可用。
        </UiAlert>

        <template v-else>
            <UiAlert v-if="notice" :tone="notice.level === 'error' ? 'error' : 'info'">
                {{ notice.message }}
            </UiAlert>

            <!-- 本机身份：设备名是给对端看的，改完立刻生效 -->
            <UiPanel title="本机" description="其他电脑会看到这个名字。设备名和端口都能随时改，不用重新配对。">
                <div class="lan-clipboard__fields">
                    <div class="lan-clipboard__field">
                        <span class="ui-help">设备名称</span>
                        <div class="lan-clipboard__row">
                            <NInput v-model:value="nameDraft" maxlength="64" placeholder="我的电脑" />
                            <NButton :disabled="!nameDirty || isBusy" :loading="busy === 'name'" @click="saveName">
                                保存名称
                            </NButton>
                        </div>
                    </div>
                    <div class="lan-clipboard__field">
                        <span class="ui-help">监听端口（被占用时会自动换一个，并广播真实端口）</span>
                        <div class="lan-clipboard__row">
                            <NInputNumber v-model:value="portDraft" :min="1" :max="65535" :show-button="false"
                                class="lan-clipboard__port" />
                            <NButton :disabled="portDraft === configPort || isBusy" :loading="busy === 'port'"
                                @click="savePort">
                                保存端口
                            </NButton>
                        </div>
                    </div>
                    <div class="lan-clipboard__field">
                        <span class="ui-help">设备标识（只用于认人，不会显示给对方）</span>
                        <code class="lan-clipboard__id">{{ status?.device.deviceId || '—' }}</code>
                    </div>
                </div>
                <template #footer>
                    <span class="ui-help">
                        第一次开启时 Windows 会弹窗询问是否允许访问网络，请选择「专用网络」，否则别的电脑连不进来。
                    </span>
                </template>
            </UiPanel>

            <UiPanel body="rows">
                <UiSettingRow title="启用局域网剪贴板"
                    description="开启后自动发现同网段的电脑；复制文字或截图会推给已配对的设备。">
                    <NSwitch :value="!!status?.enabled" :loading="busy === 'toggle'" :disabled="isBusy"
                        aria-label="启用局域网剪贴板" @update:value="toggleEnabled" />
                </UiSettingRow>
                <UiSettingRow title="自动发现（UDP 广播）"
                    description="公司网和校园网常屏蔽广播；关掉后只能用手动填 IP 的方式连接。">
                    <NSwitch :value="status?.discoveryEnabled !== false" :disabled="!status?.running || isBusy"
                        aria-label="自动发现" @update:value="toggleDiscovery" />
                </UiSettingRow>
            </UiPanel>

            <!-- 手机：扫码即用，不装 App -->
            <UiPanel title="手机访问"
                description="手机用浏览器扫下面的二维码就行，不用装 App。扫完页面里「来」是电脑复制过的东西，点「复制」进手机；「往」是手机发过来的，点「发送」推回电脑。">
                <p v-if="!webInfo?.info?.running" class="ui-help">
                    打开上面的「启用局域网剪贴板」后，这里会出现二维码。
                    <template v-if="webInfo?.error">启动失败：{{ webInfo.error }}</template>
                </p>
                <div v-else class="lan-clipboard__web">
                    <img v-if="webInfo.info.qrDataUrl" class="lan-clipboard__qr" :src="webInfo.info.qrDataUrl"
                        alt="手机访问二维码" />
                    <div class="lan-clipboard__web-main">
                        <div class="lan-clipboard__field">
                            <span class="ui-help">手机浏览器地址（同一局域网）</span>
                            <code class="lan-clipboard__id">{{ webInfo.info.urls[0] || '未取到本机地址' }}</code>
                            <span v-if="webInfo.info.urls.length > 1" class="ui-help">
                                其它网卡：{{ webInfo.info.urls.slice(1).join('  ') }}
                            </span>
                        </div>
                        <div class="lan-clipboard__field">
                            <span class="ui-help">扫不了码就手输这 6 位</span>
                            <div class="lan-clipboard__pair-code">{{ webInfo.info.code }}</div>
                        </div>
                        <div class="lan-clipboard__row">
                            <span class="ui-help">已配对手机 {{ webInfo.info.clients }} 台 · 码每 10 分钟换一次</span>
                            <NButton size="small" @click="refreshWebInfo">换一张</NButton>
                        </div>
                    </div>
                </div>
                <template #footer>
                    <span class="ui-help">
                        手机浏览器不允许网页自己读写剪贴板（系统限制），所以要在手机上点一下「复制」或「发送」；点「发送」时在输入框里长按粘贴即可。
                    </span>
                </template>
            </UiPanel>

            <!-- 设备列表：配对之后才能互相写剪贴板 -->
            <UiPanel title="附近的电脑"
                description="配对后才会同步。配对时两台电脑会显示同一个 6 位码，确认一致再点确认；以后记住不再问。">
                <p v-if="!peers.length" class="ui-help">
                    还没有发现设备。确认两台电脑在同一个局域网、都开启了本功能，并且防火墙放行了专用网络。
                </p>
                <ul v-else class="lan-clipboard__peers">
                    <li v-for="peer in peers" :key="peer.deviceId" class="lan-clipboard__peer">
                        <div class="lan-clipboard__peer-main">
                            <span class="lan-clipboard__peer-name">{{ peer.deviceName }}</span>
                            <span class="lan-clipboard__peer-meta ui-help">
                                {{ peer.connected ? peer.address : '未连接' }}
                                <template v-if="peer.paired"> · 已配对</template>
                                <template v-else-if="peer.pairing"> · 待确认配对码</template>
                            </span>
                        </div>
                        <div class="lan-clipboard__peer-actions">
                            <NButton v-if="peer.paired" size="small" :disabled="isBusy" @click="sendToPeerHint">
                                已配对
                            </NButton>
                            <NButton v-else-if="peer.connected && !peer.pairing" size="small" type="primary"
                                :disabled="isBusy" :loading="busy === `pair:${peer.deviceId}`"
                                @click="startPair(peer.deviceId)">
                                配对
                            </NButton>
                            <span v-else-if="peer.pairing" class="ui-help">见上方配对码</span>
                            <span v-else class="ui-help">等待连接</span>
                            <NPopconfirm v-if="peer.paired" positive-text="解除" negative-text="取消"
                                @positive-click="unpair(peer.deviceId)">
                                <template #trigger>
                                    <NButton size="small" quaternary :disabled="isBusy">解除配对</NButton>
                                </template>
                                解除后这台电脑不能再往你的剪贴板里写内容，需要重新配对。
                            </NPopconfirm>
                        </div>
                    </li>
                </ul>
                <template #footer>
                    <span class="ui-help">「发送当前剪贴板」不受自动同步开关影响，适合临时发一张大图。</span>
                    <NButton size="small" :disabled="!status?.running || isBusy" :loading="busy === 'send'"
                        @click="sendCurrent">
                        发送当前剪贴板
                    </NButton>
                </template>
            </UiPanel>

            <!-- 名录：别的已配对电脑推荐的设备，点一次确认即可，不用核 6 位码 -->
            <UiPanel v-if="directory.length" title="朋友介绍的电脑"
                description="这些设备由你已配对的电脑担保。点「确认绑定」即可，无需再核对配对码；绑定是各自独立的，哪台电脑都能单独解除。">
                <ul class="lan-clipboard__peers">
                    <li v-for="entry in directory" :key="entry.deviceId" class="lan-clipboard__peer">
                        <div class="lan-clipboard__peer-main">
                            <span class="lan-clipboard__peer-name">{{ entry.deviceName }}</span>
                            <span class="lan-clipboard__peer-meta ui-help">
                                来自 {{ entry.viaName }}
                                <template v-if="entry.paired"> · 已绑定</template>
                                <template v-else-if="entry.online"> · 在线</template>
                                <template v-else> · 离线</template>
                            </span>
                        </div>
                        <div class="lan-clipboard__peer-actions">
                            <span v-if="entry.paired" class="ui-help">已绑定</span>
                            <NButton v-else size="small" type="primary" :disabled="isBusy || !entry.online"
                                :loading="busy === `dir:${entry.deviceId}`" @click="bindFromDirectory(entry.deviceId)">
                                确认绑定
                            </NButton>
                        </div>
                    </li>
                </ul>
            </UiPanel>

            <!-- 配对码：两台电脑显示同一串数字，各自确认 -->
            <UiPanel v-if="pendingPairings.length" title="配对码" description="确认两台电脑上显示的是同一组数字，再点确认。">
                <div v-for="session in pendingPairings" :key="session.deviceId" class="lan-clipboard__pair">
                    <div class="lan-clipboard__pair-code">{{ session.code || '等待对方出码…' }}</div>
                    <div class="ui-help lan-clipboard__pair-meta">
                        {{ session.deviceName }} ·
                        {{ session.role === 'issuer' ? '对方请求配对' : '你发起的配对' }}
                        <template v-if="session.localConfirmed"> · 你已确认，等待对方</template>
                    </div>
                    <div class="lan-clipboard__row">
                        <NButton type="primary" :disabled="session.localConfirmed || isBusy"
                            @click="confirmPair(session.deviceId)">
                            两台电脑的码一致
                        </NButton>
                        <NButton :disabled="isBusy" @click="cancelPair(session.deviceId)">取消</NButton>
                    </div>
                </div>
            </UiPanel>

            <!-- 广播被挡住时的兜底 -->
            <UiPanel title="手动连接" description="自动发现失效时，直接填对方电脑的 IP；端口填对方的监听端口，默认 43118。">
                <div class="lan-clipboard__row">
                    <NInput v-model:value="manualAddress" placeholder="192.168.1.20" class="lan-clipboard__manual" />
                    <NInputNumber v-model:value="manualPort" :min="1" :max="65535" :show-button="false"
                        placeholder="43118" class="lan-clipboard__port" />
                    <NButton :disabled="!status?.running || isBusy || !manualAddress.trim()" :loading="busy === 'manual'"
                        @click="connectManual">
                        连接
                    </NButton>
                </div>
                <template #footer>
                    <span class="ui-help">
                        在对方电脑的「设备标识」上方可以看到它实际使用的端口。连接成功后仍需要在设备列表里配对。
                    </span>
                </template>
            </UiPanel>

            <!-- 最近同步：只在内存里，不落库 -->
            <UiPanel title="最近同步" description="只保留最近 50 条，关掉应用就没了，也不会写进数据库或同步到别处。">
                <p v-if="!history.length" class="ui-help">还没有收发记录。</p>
                <ul v-else class="lan-clipboard__history">
                    <li v-for="entry in history" :key="entry.id" class="lan-clipboard__history-item">
                        <div class="lan-clipboard__history-main">
                            <span class="lan-clipboard__history-dir"
                                :class="entry.direction === 'received' ? 'is-in' : 'is-out'">
                                {{ entry.direction === 'received' ? '收到' : '发出' }}
                            </span>
                            <span class="lan-clipboard__history-text">{{ entry.preview }}</span>
                        </div>
                        <div class="lan-clipboard__history-meta ui-help">
                            <span>{{ formatTime(entry.at) }}</span>
                            <span>{{ formatBytes(entry.byteLength) }}</span>
                            <span v-if="entry.deviceName">{{ entry.deviceName }}</span>
                            <span v-else-if="entry.delivered === 0">仅本机</span>
                            <NButton v-if="entry.content" text size="tiny" :disabled="isBusy"
                                @click="copyHistory(entry.id)">
                                复制
                            </NButton>
                        </div>
                    </li>
                </ul>
                <template #footer>
                    <span class="ui-help">图片只保留 2MB 以内的内容用于预览，更大的只记录元信息。</span>
                    <NButton size="small" :disabled="!history.length || isBusy" @click="clearHistory">清空记录</NButton>
                </template>
            </UiPanel>
        </template>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { NButton, NInput, NInputNumber, NPopconfirm, NSwitch, useMessage } from 'naive-ui';

import UiAlert from '@/components/ui/UiAlert.vue';
import UiPanel from '@/components/ui/UiPanel.vue';
import UiSettingRow from '@/components/ui/UiSettingRow.vue';
import type {
    LanClipboardActionResult,
    LanClipboardConfigView,
    LanClipboardStatus,
    LanClipboardWebAccessView
} from '@shared/types/lan-clipboard';

const message = useMessage();

const api = window.electronAPI?.lanClipboard;
const unsupported = ref(!api);

const status = ref<LanClipboardStatus | null>(null);
const config = ref<LanClipboardConfigView | null>(null);
const webInfo = ref<LanClipboardWebAccessView | null>(null);
const busy = ref('');
const isBusy = computed(() => busy.value !== '');

const nameDraft = ref('');
const portDraft = ref<number | null>(null);
const manualAddress = ref('');
const manualPort = ref<number | null>(null);

const notice = computed(() => status.value?.notice ?? null);
const peers = computed(() => status.value?.peers ?? []);
const directory = computed(() => status.value?.directory ?? []);
const pendingPairings = computed(() => status.value?.pendingPairings ?? []);
const history = computed(() => status.value?.history ?? []);
const configPort = computed(() => config.value?.port ?? 43118);
const nameDirty = computed(() => !!api && nameDraft.value.trim().length > 0 && nameDraft.value.trim() !== (config.value?.deviceName ?? ''));

let unsubscribe: (() => void) | null = null;

/** 网关开关状态变过才重新取二维码：状态推送很频繁（每次复制都推），不能每次都重画。 */
let lastWebRunning: boolean | null = null;

function syncWebInfo(running: boolean): void {
    if (lastWebRunning === running) return;
    lastWebRunning = running;
    void refreshWebInfo();
}

let webExpiryTimer: ReturnType<typeof setTimeout> | null = null;

/** 面板一直开着时，票据到点就换一张 —— 否则用户扫到的是过期二维码，码也一样过期。 */
function scheduleWebExpiry(expiresAt: number | undefined): void {
    if (webExpiryTimer) {
        clearTimeout(webExpiryTimer);
        webExpiryTimer = null;
    }
    if (!expiresAt) return;
    const delay = Math.max(1000, expiresAt - Date.now() + 500);
    webExpiryTimer = setTimeout(() => {
        webExpiryTimer = null;
        void refreshWebInfo();
    }, delay);
}

async function refreshWebInfo(): Promise<void> {
    if (!api?.getWebInfo) return;
    try {
        webInfo.value = await api.getWebInfo();
    } catch {
        webInfo.value = null;
    }
    scheduleWebExpiry(webInfo.value?.info?.expiresAt);
}

async function refresh(): Promise<void> {
    if (!api) return;
    const [nextStatus, nextConfig] = await Promise.all([api.getStatus(), api.getConfig()]);
    if (nextStatus) {
        status.value = nextStatus;
        syncWebInfo(nextStatus.running);
    }
    if (nextConfig) {
        config.value = nextConfig;
        nameDraft.value = nextConfig.deviceName;
        portDraft.value = nextConfig.port;
    }
}

async function withBusy<T>(label: string, action: () => Promise<T>): Promise<T | null> {
    busy.value = label;
    try {
        return await action();
    } catch (error) {
        message.error(error instanceof Error ? error.message : String(error));
        return null;
    } finally {
        busy.value = '';
    }
}

function ensureOk(result: LanClipboardActionResult | null | undefined): boolean {
    if (!result) return false;
    if (!result.success) {
        message.warning(result.error || '操作未完成');
        return false;
    }
    return true;
}

async function saveName(): Promise<void> {
    if (!api) return;
    const name = nameDraft.value.trim();
    if (!name) {
        message.warning('设备名不能为空');
        return;
    }
    await withBusy('name', async () => {
        const result = await api.updateConfig({ deviceName: name });
        if (ensureOk(result)) {
            message.success('设备名已保存');
            await refresh();
        }
    });
}

async function savePort(): Promise<void> {
    if (!api) return;
    const port = portDraft.value;
    if (!port) return;
    await withBusy('port', async () => {
        const result = await api.updateConfig({ port });
        if (ensureOk(result)) {
            message.success('端口已保存');
            await refresh();
        }
    });
}

async function toggleEnabled(value: boolean): Promise<void> {
    if (!api) return;
    await withBusy('toggle', async () => {
        const result = await api.updateConfig({ enabled: value });
        if (ensureOk(result)) await refresh();
    });
}

async function toggleDiscovery(value: boolean): Promise<void> {
    if (!api) return;
    await withBusy('toggle', async () => {
        const result = await api.updateConfig({ discoveryEnabled: value });
        if (ensureOk(result)) await refresh();
    });
}

async function startPair(deviceId: string): Promise<void> {
    if (!api) return;
    await withBusy(`pair:${deviceId}`, async () => {
        const result = await api.pair(deviceId);
        if (ensureOk(result)) await refresh();
    });
}

/**
 * 名录一键绑定：向推荐方要担保票据再连目标设备，链路有几次往返，
 * 所以点击后先提示，最终结果靠状态推送回来。
 */
async function bindFromDirectory(deviceId: string): Promise<void> {
    if (!api?.pairDirectory) return;
    await withBusy(`dir:${deviceId}`, async () => {
        const result = await api.pairDirectory(deviceId);
        ensureOk(result);
        await refresh();
        setTimeout(() => { void refresh(); }, 3000);
    });
}

async function confirmPair(deviceId: string): Promise<void> {
    if (!api) return;
    await withBusy('confirm', async () => {
        const result = await api.confirmPair(deviceId);
        ensureOk(result);
        await refresh();
    });
}

async function cancelPair(deviceId: string): Promise<void> {
    if (!api) return;
    await withBusy('cancel', async () => {
        await api.cancelPair(deviceId);
        await refresh();
    });
}

async function unpair(deviceId: string): Promise<void> {
    if (!api) return;
    await withBusy('unpair', async () => {
        const result = await api.unpair(deviceId);
        if (ensureOk(result)) {
            message.success('已解除配对');
            await refresh();
        }
    });
}

async function sendCurrent(): Promise<void> {
    if (!api) return;
    await withBusy('send', async () => {
        const result = await api.sendCurrent();
        if (ensureOk(result)) message.success('已发送');
        await refresh();
    });
}

function sendToPeerHint(): void {
    message.info('已经配对。复制内容会自动发过去，也可以用下方的「发送当前剪贴板」。');
}

async function connectManual(): Promise<void> {
    if (!api) return;
    await withBusy('manual', async () => {
        const result = await api.connectManual(manualAddress.value.trim(), manualPort.value ?? undefined);
        if (ensureOk(result)) {
            message.info('正在连接，连上后请在设备列表里配对');
            await refresh();
        }
    });
}

async function copyHistory(id: number): Promise<void> {
    if (!api) return;
    await withBusy('history', async () => {
        const result = await api.copyHistory(id);
        if (ensureOk(result)) message.success('已写回剪贴板');
    });
}

async function clearHistory(): Promise<void> {
    if (!api) return;
    await withBusy('history', async () => {
        const result = await api.clearHistory();
        if (ensureOk(result)) await refresh();
    });
}

function formatTime(at: number): string {
    if (!at) return '';
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

onMounted(async () => {
    if (!api) return;
    // 先订阅再拉一次，避免刚好在两次之间漏掉一次状态
    unsubscribe = api.onStatus(next => {
        status.value = next;
        syncWebInfo(next.running);
    });
    await refresh();
    await refreshWebInfo();
});

onUnmounted(() => {
    unsubscribe?.();
    unsubscribe = null;
    if (webExpiryTimer) {
        clearTimeout(webExpiryTimer);
        webExpiryTimer = null;
    }
});
</script>

<style scoped>
.lan-clipboard {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.lan-clipboard__fields {
    display: flex;
    flex-direction: column;
    gap: 14px;
}

.lan-clipboard__field {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.lan-clipboard__row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.lan-clipboard__port {
    width: 120px;
}

.lan-clipboard__manual {
    max-width: 200px;
}

.lan-clipboard__id {
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    font-size: 12px;
    color: var(--text-secondary);
    word-break: break-all;
}

.lan-clipboard__web {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    flex-wrap: wrap;
}

.lan-clipboard__qr {
    width: 148px;
    height: 148px;
    flex-shrink: 0;
    /* 二维码是浅色底黑模块，深色主题下也要保持可扫，所以底色写死白色 */
    background: #ffffff;
    border: 1px solid var(--border-default);
    border-radius: 10px;
    padding: 4px;
}

.lan-clipboard__web-main {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 220px;
    flex: 1;
}

.lan-clipboard__peers,
.lan-clipboard__history {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
}

.lan-clipboard__peer,
.lan-clipboard__history-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 0;
    border-bottom: 1px solid var(--border-default);
}

.lan-clipboard__peer:last-child,
.lan-clipboard__history-item:last-child {
    border-bottom: none;
}

.lan-clipboard__peer-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.lan-clipboard__peer-name {
    font-weight: 600;
    font-size: 13px;
}

.lan-clipboard__peer-meta {
    font-size: 12px;
}

.lan-clipboard__peer-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
}

.lan-clipboard__pair {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 0;
    border-bottom: 1px solid var(--border-default);
}

.lan-clipboard__pair:last-child {
    border-bottom: none;
}

.lan-clipboard__pair-code {
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    font-size: 30px;
    letter-spacing: 8px;
    font-weight: 700;
    color: var(--text-primary);
}

.lan-clipboard__pair-meta {
    font-size: 12px;
}

.lan-clipboard__history-main {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
}

.lan-clipboard__history-dir {
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 4px;
    flex-shrink: 0;
    border: 1px solid var(--border-default);
    color: var(--text-secondary);
}

.lan-clipboard__history-dir.is-in {
    color: var(--color-success, #18a058);
    border-color: currentColor;
}

.lan-clipboard__history-text {
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.lan-clipboard__history-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 12px;
    flex-shrink: 0;
}
</style>
