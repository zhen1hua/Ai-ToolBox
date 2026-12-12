<template>
    <div class="diagnostic-log">
        <UiPanel title="实时日志流水"
            description="主进程与渲染层的全部日志，按时间实时滚动；落盘前自动脱敏，仅保存在本机，保留最近 7 天。"
            body="flush">
            <template #actions>
                <NButton size="small" :loading="copying" @click="handleCopyLogs">复制全部日志</NButton>
                <NButton size="small" :disabled="clearing" @click="handleOpenLogsDir">打开目录</NButton>
                <NButton size="small" :loading="clearing" @click="handleClearFiles">清理 7 天前</NButton>
            </template>

            <div class="diagnostic-log__toolbar">
                <NSelect v-model:value="level" size="small" :options="levelOptions" class="diagnostic-log__level-select" />
                <NInput v-model:value="keyword" size="small" clearable placeholder="搜索模块、级别或日志内容"
                    class="diagnostic-log__search" />
                <div class="diagnostic-log__toolbar-spacer" />
                <span class="ui-help diagnostic-log__count">
                    {{ filtered.length }} / {{ entries.length }} 条
                    <template v-if="paused && pending"> · 暂停中收到 {{ pending }} 条</template>
                </span>
                <NButton size="small" :disabled="filtered.length === 0" @click="copyVisible">复制视图</NButton>
                <NButton size="small" :type="paused ? 'primary' : 'default'" @click="togglePause">
                    {{ paused ? '继续接收' : '暂停' }}
                </NButton>
                <NButton size="small" :disabled="entries.length === 0" @click="clearView">清空视图</NButton>
            </div>

            <div ref="viewport" class="diagnostic-log__viewport" @scroll.passive="handleScroll">
                <div v-if="filtered.length === 0" class="diagnostic-log__empty">
                    <span class="ui-help">暂无日志。操作应用后，日志会实时出现在这里。</span>
                </div>
                <div v-for="(entry, index) in filtered" :key="`${entry.at}-${index}`" class="diagnostic-log__row"
                    :class="`is-${entry.level}`">
                    <span class="diagnostic-log__time">{{ formatTime(entry.at) }}</span>
                    <span class="diagnostic-log__level">{{ levelLabel(entry.level) }}</span>
                    <span class="diagnostic-log__scope" :title="entry.scope">{{ entry.scope }}</span>
                    <span class="diagnostic-log__message">{{ entry.message }}</span>
                </div>
            </div>

            <div class="diagnostic-log__footer">
                <span class="ui-help">实时接收中 · 视图最多保留最近 2000 条 · 日志文件只在本机 userData/logs</span>
                <NButton v-if="!follow" size="small" @click="jumpToBottom">回到最新</NButton>
            </div>
        </UiPanel>
    </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { NButton, NInput, NSelect, useMessage } from 'naive-ui'
import type { DiagnosticLogEntry, DiagnosticLogLevel } from '@shared/diagnostic-log'
import { formatDiagnosticLine } from '@shared/diagnostic-log'
import UiPanel from '@/components/ui/UiPanel.vue'

const MAX_VIEW_ENTRIES = 2000
const PREFILL_LIMIT = 500

const message = useMessage()
const entries = ref<DiagnosticLogEntry[]>([])
const level = ref<'all' | DiagnosticLogLevel>('all')
const keyword = ref('')
const paused = ref(false)
const pending = ref(0)
const follow = ref(true)
const copying = ref(false)
const clearing = ref(false)
const viewport = ref<HTMLElement>()

let unsubscribe: (() => void) | null = null
let disposed = false

const levelOptions = [
    { label: '全部级别', value: 'all' },
    { label: '错误', value: 'error' },
    { label: '警告', value: 'warn' },
    { label: '信息', value: 'info' },
    { label: '调试', value: 'debug' }
]

const filtered = computed(() => {
    const term = keyword.value.trim().toLowerCase()
    return entries.value.filter(entry => {
        if (level.value !== 'all' && entry.level !== level.value) return false
        if (!term) return true
        return entry.message.toLowerCase().includes(term)
            || entry.scope.toLowerCase().includes(term)
            || entry.level.includes(term)
    })
})

const levelLabel = (value: DiagnosticLogLevel): string => ({
    error: 'ERR',
    warn: 'WARN',
    info: 'INFO',
    debug: 'DBG'
}[value])

const pad = (value: number, size = 2) => String(value).padStart(size, '0')

/** 流水框显示本地时间，日志文件里保留 UTC ISO，两处不混用 */
function formatTime(at: string): string {
    const date = new Date(at)
    if (Number.isNaN(date.getTime())) return at
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.`
        + `${pad(date.getMilliseconds(), 3)}`
}

function append(entry: DiagnosticLogEntry): void {
    if (!entry || typeof entry.message !== 'string') return
    entries.value.push(entry)
    if (entries.value.length > MAX_VIEW_ENTRIES) {
        entries.value.splice(0, entries.value.length - MAX_VIEW_ENTRIES)
    }
}

function mergeEntries(incoming: DiagnosticLogEntry[]): void {
    if (!incoming.length) return
    const existing = new Set(entries.value.map(entry => `${entry.at}|${entry.level}|${entry.scope}|${entry.message}`))
    for (const entry of incoming) {
        const key = `${entry.at}|${entry.level}|${entry.scope}|${entry.message}`
        if (existing.has(key)) continue
        existing.add(key)
        append(entry)
    }
}

async function refreshRecent(): Promise<void> {
    const result = await window.electronAPI?.app?.getRecentDiagnosticLogs?.(PREFILL_LIMIT)
    if (!result?.ok || !result.entries?.length) return
    mergeEntries(result.entries)
}

function handleIncoming(entry: DiagnosticLogEntry): void {
    if (paused.value) {
        pending.value += 1
        return
    }
    append(entry)
}

function scrollToBottom(): void {
    const el = viewport.value
    if (!el) return
    el.scrollTop = el.scrollHeight
}

function jumpToBottom(): void {
    follow.value = true
    nextTick(scrollToBottom)
}

function handleScroll(): void {
    const el = viewport.value
    if (!el) return
    follow.value = el.scrollHeight - el.scrollTop - el.clientHeight < 48
}

function togglePause(): void {
    if (paused.value) {
        paused.value = false
        pending.value = 0
        // 暂停期间主进程仍在写日志；恢复时补最近一段，避免漏掉
        void refreshRecent()
        nextTick(() => { if (follow.value) scrollToBottom() })
        return
    }
    paused.value = true
}

function clearView(): void {
    entries.value = []
    pending.value = 0
    follow.value = true
}

async function handleCopyLogs(): Promise<void> {
    if (copying.value) return
    copying.value = true
    try {
        const result = await window.electronAPI?.app?.collectDiagnosticLogs?.()
        if (!result?.ok || !result.text) {
            message.error(result?.error || '读取诊断日志失败')
            return
        }
        await navigator.clipboard.writeText(result.text)
        message.success(`已复制全部日志（${result.files?.length ?? 0} 个文件，约 ${Math.round((result.bytes ?? 0) / 1024)} KB）`)
    } catch (error) {
        message.error(error instanceof Error ? error.message : '复制失败')
    } finally {
        copying.value = false
    }
}

async function handleClearFiles(): Promise<void> {
    if (clearing.value) return
    clearing.value = true
    try {
        const result = await window.electronAPI?.app?.clearDiagnosticLogs?.()
        if (!result?.ok) {
            message.error(result?.error || '清理失败')
            return
        }
        message.success(result.removed ? `已清理 ${result.removed} 个过期日志文件` : '没有需要清理的过期日志')
    } catch (error) {
        message.error(error instanceof Error ? error.message : '清理失败')
    } finally {
        clearing.value = false
    }
}

async function handleOpenLogsDir(): Promise<void> {
    const result = await window.electronAPI?.app?.openLogsDir?.()
    if (result && !result.success) message.error(result.error || '打不开日志目录')
}

/** 复制当前筛选出来的流水，便于只贴出某一段 */
function copyVisible(): void {
    const text = filtered.value.map(entry => formatDiagnosticLine(entry)).join('\n')
    if (!text) {
        message.info('当前视图没有可复制的日志')
        return
    }
    void navigator.clipboard.writeText(text).then(
        () => message.success(`已复制当前视图（${filtered.value.length} 条）`),
        () => message.error('复制失败')
    )
}

watch(() => filtered.value.length, () => {
    if (!follow.value) return
    nextTick(scrollToBottom)
})

onMounted(async () => {
    // 先订阅再补最近记录，避免启动瞬间的日志落在两条通道之间
    unsubscribe = window.electronAPI?.app?.onDiagnosticLog?.((entry: DiagnosticLogEntry) => {
        if (!disposed) handleIncoming(entry)
    }) ?? null
    await refreshRecent()
    nextTick(scrollToBottom)
})

onBeforeUnmount(() => {
    disposed = true
    unsubscribe?.()
    unsubscribe = null
})
</script>

<style scoped>
.diagnostic-log {
    display: flex;
    flex-direction: column;
    min-height: 0;
}

.diagnostic-log__toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border-subtle);
}

.diagnostic-log__level-select {
    width: 112px;
    flex: none;
}

.diagnostic-log__search {
    width: 240px;
    max-width: 100%;
    flex: 0 1 240px;
}

.diagnostic-log__toolbar-spacer {
    flex: 1 1 auto;
}

.diagnostic-log__count {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.diagnostic-log__viewport {
    height: min(52vh, 520px);
    min-height: 260px;
    overflow: auto;
    background: var(--surface-secondary);
    font-family: var(--font-family-mono);
    font-size: 12px;
    line-height: 1.55;
}

.diagnostic-log__empty {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    min-height: 220px;
}

.diagnostic-log__row {
    display: grid;
    grid-template-columns: 112px 46px 104px minmax(0, 1fr);
    gap: 10px;
    padding: 3px 16px;
    border-bottom: 1px solid transparent;
    color: var(--content-secondary);
}

.diagnostic-log__row:hover {
    background: var(--surface-tertiary);
}

.diagnostic-log__time {
    color: var(--content-tertiary);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.diagnostic-log__level {
    font-weight: var(--font-weight-semibold);
    letter-spacing: 0.02em;
}

.diagnostic-log__scope {
    overflow: hidden;
    color: var(--content-tertiary);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.diagnostic-log__message {
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--content-primary);
}

.is-error .diagnostic-log__level,
.is-error .diagnostic-log__message {
    color: var(--indicator-error);
}

.is-warn .diagnostic-log__level {
    color: var(--indicator-warning);
}

.is-info .diagnostic-log__level {
    color: var(--accent-primary);
}

.is-debug .diagnostic-log__level,
.is-debug .diagnostic-log__message {
    color: var(--content-tertiary);
}

.diagnostic-log__footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 16px;
    border-top: 1px solid var(--border-subtle);
}

@media (max-width: 720px) {
    .diagnostic-log__row {
        grid-template-columns: 98px 42px minmax(0, 1fr);
    }

    .diagnostic-log__scope {
        display: none;
    }

    .diagnostic-log__search {
        flex: 1 1 160px;
    }
}
</style>
