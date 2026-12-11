<template>
  <div class="vault-page">
    <header class="vault-page__head">
      <div>
        <h2 class="vault-page__title">密钥存储</h2>
        <p class="vault-page__desc">集中保存只展示一次的密钥，来源平台始终可查，复制即可调用。</p>
      </div>
      <NSpace>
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

    <div class="vault-workspace">
      <aside class="vault-nav">
        <div class="vault-nav__heading">密钥分类</div>
        <div class="vault-nav__subtitle">按用途分组管理</div>
        <div
          v-for="category in snapshot.categories"
          :key="category.id"
          class="vault-nav__item"
          :class="{ 'vault-nav__item--active': category.id === activeCategoryId }"
          @click="activeCategoryId = category.id"
        >
          <NIcon :size="15" class="vault-nav__icon"><Folder /></NIcon>
          <span class="vault-nav__name" :title="category.name">{{ category.name }}</span>
          <span class="vault-nav__badge">{{ countOf(category.id) }}</span>
        </div>
        <div class="vault-nav__footer" @click="showCatalog = true">管理分类与来源 →</div>
      </aside>

      <section class="vault-detail">
        <div class="vault-detail__head">
          <div class="vault-detail__meta">
            <h3 class="vault-detail__name">{{ activeCategoryName }}</h3>
            <div class="vault-detail__path-row">
              <span class="vault-detail__sub">{{ filteredSecrets.length }} 个密钥 · 值加密保存在本机</span>
              <NTag v-if="status?.configured" size="tiny" :bordered="false" type="success">系统钥匙串保护中</NTag>
            </div>
          </div>
          <NInput v-model:value="search" size="small" placeholder="搜索名称 / 来源…" clearable style="width: 220px" />
        </div>

        <div class="vault-detail__table-wrap">
          <table class="vault-table">
            <thead>
              <tr>
                <th style="width: 22%">名称</th>
                <th style="width: 16%">来源平台</th>
                <th style="width: 14%">官网</th>
                <th style="width: 20%">密钥值</th>
                <th style="width: 12%">添加时间</th>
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
                    <NButton size="tiny" quaternary @click="openEdit(secret)">编辑</NButton>
                    <NPopconfirm @positive-click="removeSecret(secret)">
                      <template #trigger><NButton size="tiny" quaternary type="error">删除</NButton></template>
                      确定删除密钥「{{ secret.name }}」？此操作不可撤销。
                    </NPopconfirm>
                  </NSpace>
                </td>
              </tr>
            </tbody>
          </table>
          <NEmpty v-if="filteredSecrets.length === 0" description="这个分类还没有密钥，点击右上角「新增密钥」添加" size="large" class="vault-detail__empty" />
        </div>
      </section>
    </div>

    <div class="vault-page__hint">
      密钥值加密保存在本机，来源平台始终显示；复制后 15 秒自动清空剪贴板。请勿在备注中粘贴密钥本身。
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
    <ClipboardCandidateModal
      v-model:show="showCandidate"
      :candidate="candidate"
      :categories="snapshot.categories"
      :sources="snapshot.sources"
      @saved="onCandidateSaved"
      @dismissed="onCandidateDismissed"
    />
    <PatternCalibrationModal
      v-model:show="showCalibration"
      :sources="catalog.sources"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  NAlert, NButton, NEmpty, NIcon, NInput, NPopconfirm, NSpace, NTag, useMessage
} from 'naive-ui'
import { Folder, Plus, Settings } from '@vicons/tabler'
import type { VaultCategory, VaultClipboardCandidate, VaultSecret, VaultSnapshot, VaultSource, VaultStatus } from '@shared/types/vault'
import { openExternalUrl } from '~/lib/platform/shell'
import SecretFormModal from '~/components/vault/SecretFormModal.vue'
import CatalogManagerModal from '~/components/vault/CatalogManagerModal.vue'
import ClipboardCandidateModal from '~/components/vault/ClipboardCandidateModal.vue'
import PatternCalibrationModal from '~/components/vault/PatternCalibrationModal.vue'

const message = useMessage()
const snapshot = ref<VaultSnapshot>({ categories: [], sources: [], secrets: [] })
const catalog = ref<{ categories: VaultCategory[]; sources: VaultSource[] }>({ categories: [], sources: [] })
const status = ref<VaultStatus | null>(null)
const activeCategoryId = ref('')
const search = ref('')
const showForm = ref(false)
const showCatalog = ref(false)
const showCandidate = ref(false)
const showCalibration = ref(false)
const candidate = ref<VaultClipboardCandidate | null>(null)
const editingSecret = ref<VaultSecret | null>(null)
const revealedValues = ref<Record<string, string>>({})
let unsubscribeCandidate: (() => void) | null = null

const activeCategoryName = computed(() =>
  snapshot.value.categories.find(item => item.id === activeCategoryId.value)?.name ?? '密钥存储'
)
const filteredSecrets = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return snapshot.value.secrets.filter(secret => {
    if (secret.categoryId !== activeCategoryId.value) return false
    if (!keyword) return true
    const source = snapshot.value.sources.find(item => item.id === secret.sourceId)?.name ?? ''
    return secret.name.toLowerCase().includes(keyword) || source.toLowerCase().includes(keyword)
  })
})

function countOf(categoryId: string): number {
  return snapshot.value.secrets.filter(item => item.categoryId === categoryId).length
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
    if (!snapshot.value.categories.some(item => item.id === activeCategoryId.value)) {
      activeCategoryId.value = snapshot.value.categories[0]?.id ?? ''
    }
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

function onCandidateSaved() {
  candidate.value = null
  showCandidate.value = false
  void reload()
}

function onCandidateDismissed(value: string) {
  window.electronAPI.vault.dismissClipboardCandidate(value)
  candidate.value = null
  showCandidate.value = false
}

onMounted(() => {
  void reload()
  unsubscribeCandidate = window.electronAPI.vault.onClipboardCandidate(next => {
    // 同一内容已经在弹窗里就不再重复
    if (showCandidate.value) return
    candidate.value = next
    showCandidate.value = true
  })
})

onBeforeUnmount(() => {
  unsubscribeCandidate?.()
  unsubscribeCandidate = null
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
.vault-page__hint { flex: none; margin-top: 12px; padding: 9px 12px; border-radius: var(--radius-small); background: var(--accent-soft); color: var(--accent-primary); font-size: 12px; line-height: 1.5; }
</style>
