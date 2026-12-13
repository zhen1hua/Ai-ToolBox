<template>
  <div class="vault-page">
    <header class="vault-page__head">
      <div>
        <h2 class="vault-page__title">密钥存储</h2>
        <p class="vault-page__desc">集中保存只展示一次的密钥，来源平台始终可查，复制即可调用。</p>
      </div>
      <NSpace>
        <NButton :disabled="filteredSecrets.length === 0 || batchRunning" :loading="batchRunning" @click="probeBatch">
          <template #icon><NIcon><ShieldCheck /></NIcon></template>
          {{ batchRunning ? `测试中 ${batchProgress.done}/${batchProgress.total}` : '批量测试' }}
        </NButton>
        <NButton type="primary" :disabled="!status?.encryptionAvailable" @click="openCreate">
          <template #icon><NIcon><Plus /></NIcon></template>
          新增密钥
        </NButton>
        <NButton @click="showCatalog = true">
          <template #icon><NIcon><Settings /></NIcon></template>
          分类与来源管理
        </NButton>
      </NSpace>
    </header>

    <NAlert v-if="status && !status.encryptionAvailable" type="warning" :bordered="false" style="margin-bottom: 12px">
      当前系统没有可用的钥匙串 / 密钥环，无法安全保存密钥。{{ status.unavailableReason }}
    </NAlert>

    <!--
      密钥库同步的加密口令 = 应用锁密码，只认密码不认机器：两台机器设成同一个密码即可互解。
      免输期内（默认一天）口令会以系统加密存一份在本机，重启后能自动恢复，不用重复输入；
      免输期过了、系统加密不可用、或免输时长设为 0 时拿不到口令，同步暂停。
      必须显式告知用户，绝不能让密钥「看似同步成功、实际没上传」。
    -->
    <NAlert
      v-if="!appLockStatus.hasPassword"
      type="warning"
      :bordered="false"
      style="margin-bottom: 12px"
    >
      <template #icon><NIcon><Lock /></NIcon></template>
      尚未设置应用锁密码，密钥不会同步到云端 / 局域网。应用锁密码同时是密钥的加密口令，两台设备设成同一个密码即可互相同步密钥（只认密码，不认设备）。
      <div style="margin-top: 8px">
        <NButton size="small" type="warning" @click="requestSetup('vault')">去设置密码</NButton>
      </div>
    </NAlert>
    <!-- 免输期已过 / 系统加密不可用 / 免输时长设为 0：本机没有可用口令，同步暂停 -->
    <NAlert
      v-else-if="appLockStatus.hasPassword && !appLockStatus.unlockedForSync"
      type="warning"
      :bordered="false"
      style="margin-bottom: 12px"
    >
      <template #icon><NIcon><Lock /></NIcon></template>
      密钥库同步已暂停：本机当前没有可用的同步口令（免输期已过，或系统加密不可用）。重新输入一次应用锁密码即可恢复同步（两台设备密码相同即可互相同步，与设备无关）。
      <div style="margin-top: 8px">
        <NButton size="small" type="warning" @click="requestUnlock('vault')">去解锁</NButton>
      </div>
    </NAlert>

    <div class="vault-workspace">
      <aside class="vault-nav">
        <div class="vault-nav__heading">密钥分类</div>
        <div class="vault-nav__subtitle">按用途分组</div>
        <div
          class="vault-nav__item"
          :class="{ 'vault-nav__item--active': isAllActive('category') }"
          @click="selectAll('category')"
        >
          <NIcon :size="15" class="vault-nav__icon"><Folder /></NIcon>
          <span class="vault-nav__name">全部分类</span>
          <span class="vault-nav__badge">{{ snapshot.secrets.length }}</span>
        </div>
        <div
          v-for="category in visibleCategories"
          :key="category.id"
          class="vault-nav__item"
          :class="{ 'vault-nav__item--active': isActive('category', category.id) }"
          @click="select('category', category.id)"
        >
          <NIcon :size="15" class="vault-nav__icon"><Folder /></NIcon>
          <span class="vault-nav__name" :title="category.name">{{ category.name }}</span>
          <span class="vault-nav__badge">{{ countOf(category.id) }}</span>
        </div>

        <template v-if="visibleSources.length">
          <div class="vault-nav__divider" role="separator" />
          <div class="vault-nav__heading">厂商</div>
          <div class="vault-nav__subtitle">按来源平台</div>
          <div
            class="vault-nav__item"
            :class="{ 'vault-nav__item--active': isAllActive('source') }"
            @click="selectAll('source')"
          >
            <NIcon :size="15" class="vault-nav__icon vault-nav__icon--source"><BuildingStore /></NIcon>
            <span class="vault-nav__name">全部厂商</span>
            <span class="vault-nav__badge">{{ snapshot.secrets.length }}</span>
          </div>
          <div
            v-for="source in visibleSources"
            :key="source.id"
            class="vault-nav__item"
            :class="{ 'vault-nav__item--active': isActive('source', source.id) }"
            @click="select('source', source.id)"
          >
            <NIcon :size="15" class="vault-nav__icon vault-nav__icon--source"><BuildingStore /></NIcon>
            <span class="vault-nav__name" :title="source.name">{{ source.name }}</span>
            <span class="vault-nav__badge">{{ sourceCountOf(source.id) }}</span>
          </div>
        </template>

        <div class="vault-nav__footer" @click="showCatalog = true">管理分类与来源 →</div>
      </aside>

      <section class="vault-detail">
        <div class="vault-detail__head">
          <div class="vault-detail__meta">
            <h3 class="vault-detail__name">{{ activeCategoryName }}</h3>
            <div class="vault-detail__path-row">
              <span class="vault-detail__sub">{{ filteredSecrets.length }} 个密钥 · 本机用系统钥匙串加密，跨设备同步改走备份口令</span>
              <NTag v-if="status?.configured" size="tiny" :bordered="false" type="success">系统钥匙串保护中</NTag>
            </div>
          </div>
          <NInput v-model:value="search" size="small" placeholder="搜索名称 / 来源…" clearable style="width: 220px" />
        </div>

        <div class="vault-detail__table-wrap">
          <table class="vault-table">
            <thead>
              <tr>
                <th style="width: 19%">名称</th>
                <th style="width: 13%">来源平台</th>
                <th style="width: 8%">官网</th>
                <th style="width: 12%">状态</th>
                <th style="width: 16%">密钥值</th>
                <th style="width: 10%">添加时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="secret in filteredSecrets" :key="secret.id">
                <td>
                  <span class="vault-table__name" :title="secret.note || secret.name">{{ secret.name }}</span>
                  <span v-if="secret.note" class="vault-table__note" :title="secret.note">{{ secret.note }}</span>
                </td>
                <td>
                  <NTag size="small" :bordered="false" type="info">{{ sourceName(secret.sourceId) }}</NTag>
                </td>
                <td>
                  <NButton
                    v-if="sourceUrl(secret.sourceId)"
                    size="tiny"
                    quaternary
                    type="primary"
                    class="vault-table__site"
                    :title="sourceUrl(secret.sourceId)"
                    @click="openSite(secret.sourceId)"
                  >官网 ↗</NButton>
                  <span v-else class="vault-table__site-empty">—</span>
                </td>
                <td>
                  <div v-if="secret.lastCheck" class="vault-table__check-cell">
                    <NTag
                      size="small"
                      :bordered="false"
                      :type="checkType(secret.lastCheck.status)"
                      class="vault-table__check"
                      :title="checkTitle(secret)"
                    >{{ CHECK_LABELS[secret.lastCheck.status] }}</NTag>
                    <span v-if="secret.lastCheck.balance" class="vault-table__balance" :title="checkTitle(secret)">
                      {{ formatBalance(secret.lastCheck.balance) }}
                    </span>
                  </div>
                  <span v-else class="vault-table__site-empty">未测试</span>
                </td>
                <td>
                  <span v-if="revealedValues[secret.id]" class="vault-table__value">{{ revealedValues[secret.id] }}</span>
                  <span v-else class="vault-table__value vault-table__value--masked">••••••••</span>
                </td>
                <td class="vault-table__time">{{ formatDate(secret.createdAt) }}</td>
                <td>
                  <NSpace size="small" :wrap="false">
                    <NButton size="tiny" quaternary type="primary" @click="copySecret(secret)">复制</NButton>
                    <NButton size="tiny" quaternary @click="toggleReveal(secret)">
                      {{ revealedValues[secret.id] ? '隐藏' : '显示' }}
                    </NButton>
                    <NButton
                      size="tiny"
                      quaternary
                      :loading="testing.has(secret.id)"
                      :disabled="batchRunning"
                      @click="probeOne(secret, true)"
                    >测试</NButton>
                    <NButton size="tiny" quaternary @click="openEdit(secret)">编辑</NButton>
                    <NPopconfirm @positive-click="removeSecret(secret)">
                      <template #trigger><NButton size="tiny" quaternary type="error">删除</NButton></template>
                      确定删除密钥「{{ secret.name }}」？此操作不可撤销，且会在下次同步时
                      同步删除其它设备上已配置同一应用锁密码的这把密钥。请确认是你本人要删除。
                    </NPopconfirm>
                  </NSpace>
                </td>
              </tr>
            </tbody>
          </table>
          <NEmpty v-if="filteredSecrets.length === 0" :description="emptyHint" size="large" class="vault-detail__empty" />
        </div>
      </section>
    </div>

    <div class="vault-page__hint">
      密钥值加密保存在本机，来源平台始终显示；复制后 15 秒自动清空剪贴板。请勿在备注中粘贴密钥本身。
      测试只调用各平台的只读接口，不消耗额度；小厂商或自建中转站可在「分类与来源管理」里填写校验接口与认证方式。
    </div>

    <SecretFormModal
      v-model:show="showForm"
      :categories="snapshot.categories"
      :sources="snapshot.sources"
      :secret="editingSecret"
      :default-category-id="activeCategoryId"
      @saved="reload"
      @catalog-changed="reload"
    />
    <CatalogManagerModal
      v-model:show="showCatalog"
      :categories="catalog.categories"
      :sources="catalog.sources"
      @changed="reload"
    />
    <PatternCalibrationModal
      v-model:show="showCalibration"
      :sources="catalog.sources"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import {
  NAlert, NButton, NEmpty, NIcon, NInput, NPopconfirm, NSpace, NTag, useMessage
} from 'naive-ui'
import { BuildingStore, Folder, Lock, Plus, Settings, ShieldCheck } from '@vicons/tabler'
import {
  SECRET_PROBE_STATUSES,
  type SecretProbeStatus,
  type VaultCategory,
  type VaultProbeResult,
  type VaultSecret,
  type VaultSnapshot,
  type VaultSource,
  type VaultStatus
} from '@shared/types/vault'
import { openExternalUrl } from '~/lib/platform/shell'
import { requestVaultSync } from '~/lib/services/vault-sync-trigger'
import { useAppLock } from '~/composables/useAppLock'
import SecretFormModal from '~/components/vault/SecretFormModal.vue'
import CatalogManagerModal from '~/components/vault/CatalogManagerModal.vue'
import PatternCalibrationModal from '~/components/vault/PatternCalibrationModal.vue'

const message = useMessage()
// 应用锁状态：用来提示「密钥库同步因免输期内重启而暂停，需重新输入一次密码」
const { status: appLockStatus, requestUnlock, requestSetup } = useAppLock()
const snapshot = ref<VaultSnapshot>({ categories: [], sources: [], secrets: [] })
const catalog = ref<{ categories: VaultCategory[]; sources: VaultSource[] }>({ categories: [], sources: [] })
const status = ref<VaultStatus | null>(null)
const activeCategoryId = ref('')
/** 侧边栏选中项：分类和厂商二选一，同一时刻只有一个生效 */
/**
 * 侧边栏选中项。kind=all 表示「全部」，此时 id 记录是从哪一组点的
 * （'category' / 'source'）——两组合计显示所有密钥，但要各自高亮，
 * 否则点「全部分类」会把「全部厂商」一起点亮。
 */
type VaultFilter = { kind: 'category' | 'source' | 'all'; id: string }
const activeFilter = ref<VaultFilter>({ kind: 'category', id: '' })
const search = ref('')
const showForm = ref(false)
const showCatalog = ref(false)
const showCalibration = ref(false)
const editingSecret = ref<VaultSecret | null>(null)
const revealedValues = ref<Record<string, string>>({})

function countOf(categoryId: string): number {
  return snapshot.value.secrets.filter(item => item.categoryId === categoryId).length
}
function sourceCountOf(sourceId: string): number {
  return snapshot.value.secrets.filter(item => item.sourceId === sourceId).length
}

/**
 * 只有真的存了密钥的分类才出现在侧边栏，避免一长串空分类。
 * 一把密钥都没有时退回显示全部分类，让首次使用的人能看到结构。
 */
const visibleCategories = computed(() => {
  const withSecrets = snapshot.value.categories.filter(item => countOf(item.id) > 0)
  return withSecrets.length > 0 ? withSecrets : snapshot.value.categories
})
/** 厂商同理，只列已存过密钥的；密钥多的排前面 */
const visibleSources = computed(() =>
  snapshot.value.sources
    .filter(item => sourceCountOf(item.id) > 0)
    .sort((a, b) => sourceCountOf(b.id) - sourceCountOf(a.id))
)

const activeCategoryName = computed(() => {
  const { kind, id } = activeFilter.value
  if (kind === 'all') return '全部密钥'
  if (kind === 'source') {
    return snapshot.value.sources.find(item => item.id === id)?.name ?? '密钥存储'
  }
  return snapshot.value.categories.find(item => item.id === id)?.name ?? '密钥存储'
})
const filteredSecrets = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  const { kind, id } = activeFilter.value
  return snapshot.value.secrets.filter(secret => {
    if (kind === 'all') {
      // 「全部分类」/「全部厂商」都是看全部，只受搜索框约束
    } else if (kind === 'source') {
      if (secret.sourceId !== id) return false
    } else if (secret.categoryId !== id) {
      return false
    }
    if (!keyword) return true
    const source = snapshot.value.sources.find(item => item.id === secret.sourceId)?.name ?? ''
    return secret.name.toLowerCase().includes(keyword) || source.toLowerCase().includes(keyword)
  })
})

const emptyHint = computed(() => {
  const { kind } = activeFilter.value
  if (kind === 'all') return '还没有任何密钥，点击右上角「新增密钥」添加'
  if (kind === 'source') {
    return '这个厂商下还没有密钥，点击右上角「新增密钥」添加'
  }
  return '这个分类还没有密钥，点击右上角「新增密钥」添加'
})

function isActive(kind: 'category' | 'source', id: string): boolean {
  return activeFilter.value.kind === kind && activeFilter.value.id === id
}
/** 「全部分类」/「全部厂商」：两者结果相同，但高亮要区分来自哪一组 */
function isAllActive(scope: 'category' | 'source'): boolean {
  return activeFilter.value.kind === 'all' && activeFilter.value.id === scope
}
function selectAll(scope: 'category' | 'source'): void {
  activeFilter.value = { kind: 'all', id: scope }
}
function select(kind: 'category' | 'source', id: string): void {
  activeFilter.value = { kind, id }
  if (kind === 'category') activeCategoryId.value = id
}

function sourceName(sourceId: string): string {
  return snapshot.value.sources.find(item => item.id === sourceId)?.name ?? '未知来源'
}
function sourceUrl(sourceId: string): string | undefined {
  return snapshot.value.sources.find(item => item.id === sourceId)?.url
}
function openSite(sourceId: string): void {
  const url = sourceUrl(sourceId)
  if (url) void openExternalUrl(url)
}
function formatDate(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

async function reload() {
  try {
    const api = window.electronAPI.vault
    status.value = await api.status()
    snapshot.value = await api.snapshot()
    catalog.value = await api.catalog()
    // 选中的分组可能因为把密钥删完而消失，回落到第一个有内容的分类
    const { kind, id } = activeFilter.value
    const stillVisible = kind === 'all'
      ? snapshot.value.secrets.length > 0
      : (kind === 'source' ? sourceCountOf(id) > 0 : countOf(id) > 0)
    if (!stillVisible && snapshot.value.secrets.length > 0) {
      activeFilter.value = { kind: 'category', id: visibleCategories.value[0]?.id ?? '' }
    }
    // 「新增密钥」表单的默认分类：优先跟着当前分类走
    activeCategoryId.value =
      activeFilter.value.kind === 'category' && activeFilter.value.id
        ? activeFilter.value.id
        : (visibleCategories.value[0]?.id ?? snapshot.value.categories[0]?.id ?? '')
  } catch (error) {
    message.error(`读取密钥库失败：${(error as Error).message}`)
  }
}

function openCreate() {
  editingSecret.value = null
  showForm.value = true
}
function openEdit(secret: VaultSecret) {
  editingSecret.value = secret
  showForm.value = true
}

async function copySecret(secret: VaultSecret) {
  try {
    const value = await window.electronAPI.vault.revealSecret(secret.id)
    // 顺序反了会留一个洞：局域网剪贴板每 300ms 轮询一次，先写剪贴板再打标，
    // 中间那几毫秒里 watcher 恰好读到就会把明文推给已配对设备。先打标再写。
    await window.electronAPI.vault.markSecretCopied(secret.id).catch(() => undefined)
    await navigator.clipboard.writeText(value)
    message.success('已复制，15 秒后自动清空剪贴板')
    setTimeout(async () => {
      try {
        if (await navigator.clipboard.readText() === value) await navigator.clipboard.writeText('')
      } catch {
        // 没有剪贴板读取权限时不强行覆盖用户后来复制的内容
      }
    }, 15_000)
  } catch (error) {
    message.error(`复制失败：${(error as Error).message}`)
  }
}

async function toggleReveal(secret: VaultSecret) {
  if (revealedValues.value[secret.id]) {
    delete revealedValues.value[secret.id]
    return
  }
  try {
    const value = await window.electronAPI.vault.revealSecret(secret.id)
    revealedValues.value = { ...revealedValues.value, [secret.id]: value }
    setTimeout(() => {
      const next = { ...revealedValues.value }
      delete next[secret.id]
      revealedValues.value = next
    }, 10_000)
  } catch (error) {
    message.error(`读取失败：${(error as Error).message}`)
  }
}

// ---------------- 测试密钥是否有效 ----------------

const CHECK_LABELS: Record<SecretProbeStatus, string> = {
  valid: '可用',
  invalid: '无效',
  quota: '额度不足',
  rate_limit: '限流',
  permission: '权限受限',
  banned: '账号停用',
  error: '连接失败',
  unsupported: '不支持'
}
const CHECK_TYPES: Record<SecretProbeStatus, 'success' | 'error' | 'warning' | 'default'> = {
  valid: 'success',
  invalid: 'error',
  quota: 'warning',
  rate_limit: 'warning',
  permission: 'warning',
  banned: 'error',
  error: 'default',
  unsupported: 'default'
}

/** 正在测试中的密钥 id，用于按钮 loading */
const testing = reactive(new Set<string>())
const batchRunning = ref(false)
const batchProgress = ref({ done: 0, total: 0 })
/** 并发数：太高容易被平台限流，4 条同时足够快 */
const PROBE_CONCURRENCY = 4

function checkType(status: SecretProbeStatus) {
  return CHECK_TYPES[status] ?? 'default'
}

function formatDateTime(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (num: number) => String(num).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatBalance(balance: { amount: number; currency: string }): string {
  const symbol = balance.currency === 'CNY' ? '¥' : balance.currency === 'USD' ? '$' : `${balance.currency} `
  return `${symbol}${balance.amount.toFixed(2)}`
}

function checkTitle(secret: VaultSecret): string {
  const check = secret.lastCheck
  if (!check) return ''
  const lines = [formatDateTime(check.at), check.message]
  if (check.balance) lines.push(`余额：${formatBalance(check.balance)}`)
  if (check.status === 'error' || check.status === 'unsupported') {
    lines.push('可在「分类与来源管理」里修改该来源的校验接口与认证方式')
  }
  return lines.filter(Boolean).join('\n')
}

/** 把探测结果写回列表项（不整表刷新，避免列表跳动） */
function applyCheck(result: VaultProbeResult) {
  const target = snapshot.value.secrets.find(item => item.id === result.id)
  if (!target) return
  target.lastCheck = {
    at: result.at,
    status: result.status,
    message: result.message,
    ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
    ...(result.balance ? { balance: result.balance } : {})
  }
}

async function probeOne(secret: VaultSecret, notify = false): Promise<VaultProbeResult | null> {
  if (testing.has(secret.id)) return null
  testing.add(secret.id)
  try {
    const result = await window.electronAPI.vault.probeSecret(secret.id)
    applyCheck(result)
    if (notify) {
      const detail = result.message ? `：${result.message}` : ''
      if (result.status === 'valid') message.success(`「${secret.name}」可以使用`)
      else if (result.status === 'unsupported') message.warning(`「${secret.name}」${result.message}`)
      else message.error(`「${secret.name}」${CHECK_LABELS[result.status]}${detail}`)
    }
    return result
  } catch (error) {
    if (notify) message.error(`测试失败：${(error as Error).message}`)
    return null
  } finally {
    testing.delete(secret.id)
  }
}

function summarize(results: VaultProbeResult[]): string {
  const counts = new Map<SecretProbeStatus, number>()
  for (const item of results) counts.set(item.status, (counts.get(item.status) ?? 0) + 1)
  return SECRET_PROBE_STATUSES
    .filter(status => counts.has(status))
    .map(status => `${CHECK_LABELS[status]} ${counts.get(status)}`)
    .join(' · ')
}

/** 一键批量测试当前列表（尊重分类与搜索过滤），并发探测并实时刷新状态列 */
async function probeBatch() {
  if (batchRunning.value) return
  const list = [...filteredSecrets.value]
  if (list.length === 0) return
  batchRunning.value = true
  batchProgress.value = { done: 0, total: list.length }
  const results: VaultProbeResult[] = []
  let cursor = 0
  const worker = async () => {
    while (cursor < list.length) {
      const item = list[cursor]
      cursor += 1
      const result = await probeOne(item)
      if (result) results.push(result)
      batchProgress.value = { done: batchProgress.value.done + 1, total: list.length }
    }
  }
  try {
    const lanes = Math.min(PROBE_CONCURRENCY, list.length)
    await Promise.all(Array.from({ length: lanes }, () => worker()))
    const summary = summarize(results)
    if (summary) message.success(`测试完成：${summary}`)
  } finally {
    batchRunning.value = false
  }
}

async function removeSecret(secret: VaultSecret) {
  try {
    await window.electronAPI.vault.deleteSecret(secret.id)
    delete revealedValues.value[secret.id]
    message.success('密钥已删除')
    await reload()
  } catch (error) {
    message.error(`删除失败：${(error as Error).message}`)
  }
}

/** 全局候选弹窗（ClipboardCandidateHost）保存后广播，这里刷新列表 */
function onVaultChanged() {
  void reload()
}

/**
 * 打开页面 / 切回窗口时补一轮即时同步。
 * 后台自动轮是 10 分钟一次，进来看见旧列表会让人以为「同步没生效」；
 * 限频在 requestVaultSync 内部（30 秒），反复切窗口不会反复压 SQL。
 */
function syncNowIfUnlocked() {
  if (!appLockStatus.value?.unlockedForSync) return
  void requestVaultSync()
}

function onWindowFocus() {
  syncNowIfUnlocked()
}

onMounted(() => {
  void reload()
  window.addEventListener('vault:changed', onVaultChanged)
  window.addEventListener('focus', onWindowFocus)
  syncNowIfUnlocked()
})

onBeforeUnmount(() => {
  window.removeEventListener('vault:changed', onVaultChanged)
  window.removeEventListener('focus', onWindowFocus)
})
</script>

<style scoped>
.vault-page { display: flex; flex-direction: column; height: 100%; min-height: 0; padding: 20px 24px; box-sizing: border-box; }
.vault-page__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex: none; margin-bottom: 16px; }
.vault-page__title { margin: 0 0 4px; font-size: 20px; font-weight: 600; color: var(--content-primary); }
.vault-page__desc { margin: 0; font-size: 13px; color: var(--content-tertiary); }
.vault-workspace { display: flex; flex: 1; min-height: 0; gap: 16px; }

.vault-nav { width: 186px; flex: none; display: flex; flex-direction: column; min-height: 0; padding: 8px 6px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); overflow-y: auto; }
.vault-nav__heading { padding: 2px 4px; font-size: 14px; font-weight: 600; color: var(--content-primary); }
.vault-nav__subtitle { padding: 4px 4px 10px; font-size: 11px; color: var(--content-tertiary); }
.vault-nav__item { display: flex; align-items: center; gap: 7px; padding: 8px; margin-bottom: 2px; border-radius: var(--radius-small); cursor: pointer; }
.vault-nav__item:hover { background: var(--surface-tertiary); }
.vault-nav__item--active { background: var(--accent-soft); color: var(--accent-primary); }
.vault-nav__icon { flex: none; color: var(--accent-primary); }
.vault-nav__icon--source { color: var(--content-tertiary); }
/* 分区之间的分隔线：跟着侧边栏宽度走，不写死长度 */
.vault-nav__divider { margin: 10px 2px; border-top: 1px dashed var(--border-strong); }
.vault-nav__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; color: var(--content-primary); }
.vault-nav__badge { flex: none; min-width: 18px; height: 18px; padding: 0 5px; line-height: 18px; text-align: center; font-size: 11px; border-radius: 9px; background: var(--surface-tertiary); color: var(--content-secondary); }
.vault-nav__item--active .vault-nav__badge { background: var(--accent-primary); color: #fff; }
.vault-nav__footer { margin-top: auto; padding: 10px 4px 2px; border-top: 1px solid var(--border-default); font-size: 12px; color: var(--accent-primary); cursor: pointer; }

.vault-detail { flex: 1; min-width: 0; display: flex; flex-direction: column; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); overflow: hidden; }
.vault-detail__head { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 16px; border-bottom: 1px solid var(--border-default); flex: none; }
.vault-detail__name { margin: 0 0 4px; font-size: 16px; font-weight: 600; color: var(--content-primary); }
.vault-detail__path-row { display: flex; align-items: center; gap: 8px; }
.vault-detail__sub { font-size: 12px; color: var(--content-tertiary); }
.vault-detail__table-wrap { flex: 1; min-height: 0; overflow: auto; background: var(--surface-primary); }
.vault-detail__empty { margin: 48px auto; }

.vault-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.vault-table th { position: sticky; top: 0; z-index: 1; padding: 10px 14px; text-align: left; font-weight: 600; color: var(--content-secondary); background: var(--surface-tertiary); border-bottom: 1px solid var(--border-default); white-space: nowrap; }
.vault-table td { padding: 11px 14px; color: var(--content-primary); border-bottom: 1px solid var(--border-default); vertical-align: middle; }
.vault-table__name { display: block; font-weight: 500; }
.vault-table__note { display: block; margin-top: 2px; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--content-tertiary); }
.vault-table__value { font-family: var(--font-mono); font-size: 12px; word-break: break-all; }
.vault-table__value--masked { color: var(--content-tertiary); }
.vault-table__time { color: var(--content-tertiary); white-space: nowrap; }
.vault-table__site { padding: 0; }
.vault-table__site-empty { color: var(--content-tertiary); }
.vault-table__check-cell { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.vault-table__balance { font-size: 11px; color: var(--content-tertiary); font-variant-numeric: tabular-nums; }
.vault-page__hint { flex: none; margin-top: 12px; padding: 9px 12px; border-radius: var(--radius-small); background: var(--accent-soft); color: var(--accent-primary); font-size: 12px; line-height: 1.5; }
</style>
