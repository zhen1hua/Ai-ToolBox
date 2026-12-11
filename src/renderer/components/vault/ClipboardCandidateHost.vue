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
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useMessage } from 'naive-ui'
import type { VaultCategory, VaultClipboardCandidate, VaultSource } from '@shared/types/vault'
import ClipboardCandidateModal from './ClipboardCandidateModal.vue'
import { useAppLock } from '~/composables/useAppLock'

const message = useMessage()
// 应用锁锁着时不接收/保存密钥候选，否则全局监听会绕过密钥库页的拦截
const { lockActive } = useAppLock()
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

function handleDismissed() {
  // 忽略不做长期记录：用户之后重新复制同一把密钥，仍应再次询问
  candidate.value = null
  show.value = false
}

onMounted(() => {
  // 提前拉好分类/来源，命中时直接弹窗，不用再等一次 IPC 往返
  void loadCatalog()
  unsubscribe = window.electronAPI.vault.onClipboardCandidate(async next => {
    if (lockActive.value) return
    // 同一内容已经在弹窗里就不再打断用户
    if (show.value) return
    if (!categories.value.length) await loadCatalog()
    candidate.value = next
    show.value = true
  })

  /**
   * 补取一次候选：窗口在后台闲置超过 60 秒会被销毁释放内存，
   * 检测到密钥时需要重建窗口，而重建中的页面还没注册监听器，
   * 那一瞬间发出来的事件会丢。主进程留了一份，这里挂载后取回来。
   */
  void (async () => {
    try {
      const pending = await window.electronAPI.vault.peekClipboardCandidate()
      if (lockActive.value || !pending || show.value) return
      if (!categories.value.length) await loadCatalog()
      candidate.value = pending
      show.value = true
    } catch {
      // 取不到就当没有，不影响正常监听
    }
  })()
})

// 锁定当下已经弹出的候选框也要收起来
watch(lockActive, locked => {
  if (!locked) return
  show.value = false
  candidate.value = null
})

/** 弹窗显示期间按设置临时置顶窗口，关闭后恢复（设置在主进程读取） */
watch(show, value => {
  window.electronAPI.vault.setClipboardModalVisible(value)
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
  window.electronAPI.vault.setClipboardModalVisible(false)
})
</script>
