<template>
  <ClipboardCandidateModal
    v-model:show="show"
    :candidate="candidate"
    :categories="categories"
    :sources="sources"
    @saved="handleSaved"
    @dismissed="handleDismissed"
  />
</template>

<script setup lang="ts">
/**
 * 剪贴板候选弹窗的全局宿主
 *
 * 检测发生在主进程，候选事件是全应用级的：用户可能正在设置页或提示词页，
 * 密钥存储页（VaultPage）此时并未挂载。因此监听和弹窗必须挂在应用根部，
 * 否则只有停留在密钥存储页时才会弹。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useMessage } from 'naive-ui'
import type { VaultCategory, VaultClipboardCandidate, VaultSource } from '@shared/types/vault'
import ClipboardCandidateModal from './ClipboardCandidateModal.vue'

const message = useMessage()
const candidate = ref<VaultClipboardCandidate | null>(null)
const show = ref(false)
const categories = ref<VaultCategory[]>([])
const sources = ref<VaultSource[]>([])
let unsubscribe: (() => void) | null = null

/** 保存后通知密钥存储页刷新列表（VaultPage 不一定挂载，用窗口事件解耦） */
function notifyVaultChanged() {
  window.dispatchEvent(new CustomEvent('vault:changed'))
}

async function loadCatalog() {
  try {
    const snapshot = await window.electronAPI.vault.catalog()
    categories.value = snapshot.categories
    sources.value = snapshot.sources
  } catch (error) {
    message.error(`读取密钥分类失败：${(error as Error).message}`)
  }
}

function handleSaved() {
  candidate.value = null
  show.value = false
  notifyVaultChanged()
}

function handleDismissed(value: string) {
  window.electronAPI.vault.dismissClipboardCandidate(value)
  candidate.value = null
  show.value = false
}

onMounted(() => {
  unsubscribe = window.electronAPI.vault.onClipboardCandidate(async next => {
    // 同一内容已经在弹窗里就不再打断用户
    if (show.value) return
    if (!categories.value.length) await loadCatalog()
    candidate.value = next
    show.value = true
  })
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
})
</script>
