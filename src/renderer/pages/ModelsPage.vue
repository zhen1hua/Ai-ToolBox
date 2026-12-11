<template>
  <div class="models-page">
    <div v-if="loading" class="models-page__state">
      <NSpin :size="18" />
      <span>{{ t('aiConfig.workspace.loading') }}</span>
    </div>

    <template v-else>
      <div v-if="loadError" class="models-page__state">
        <UiEmptyState :title="t('aiConfig.loadFailed')">
          <template #actions><NButton @click="loadConfigs">{{ t('common.retry') }}</NButton></template>
        </UiEmptyState>
      </div>
      <div v-else-if="!configs.length" class="models-page__state">
        <UiEmptyState :title="t('models.emptyTitle')" :description="t('settings.hints.modelDescription')">
          <template #icon><NIcon :size="24"><Robot /></NIcon></template>
          <template #actions>
            <NButton type="primary" @click="openAddConfigModal">
              <template #icon><NIcon><Plus /></NIcon></template>{{ t('aiConfig.addConfig') }}
            </NButton>
          </template>
        </UiEmptyState>
      </div>

      <div v-else class="models-page__workspace">
        <!-- 顶部工具条：批量启停与统计（模型列表与开关在左侧导航树里） -->
        <div class="models-page__toolbar">
          <NSpace :size="8" align="center">
            <NButton size="small" :disabled="!disabledCount || bulkToggling" @click="setAllEnabled(true)">
              {{ t('models.enableAll') }}
            </NButton>
            <NButton size="small" :disabled="!enabledCount || bulkToggling" @click="setAllEnabled(false)">
              {{ t('models.disableAll') }}
            </NButton>
          </NSpace>
          <span class="models-page__stat">
            {{ t('models.enabledStat', { enabled: enabledCount, disabled: disabledCount }) }}
          </span>
        </div>

        <div v-if="!filteredConfigs.length" class="models-page__state">
          <UiEmptyState :title="t('aiConfig.workspace.noMatchingConfigs')">
            <template #icon><NIcon :size="24"><Search /></NIcon></template>
            <template #actions><NButton @click="clearFilters">{{ t('promptLibrary.clearFilters') }}</NButton></template>
          </UiEmptyState>
        </div>
        <ModelDetail v-else-if="selectedConfig" class="models-page__detail" :config="selectedConfig"
          :is-fallback="!explicitPreferredConfig && fallbackConfig?.id === selectedConfig.id"
          :toggling="togglingConfigId === selectedConfig.id"
          :testing-connection="testingConfigs.has(selectedConfig.id!)"
          :connection-result="connectionResults[selectedConfig.id!]"
          :model-options="getModelOptions(selectedConfig)"
          :request-model="requestTestModels[selectedConfig.id!] || ''"
          :request-prompt="requestTestPrompts[selectedConfig.id!] ?? ''"
          :request-testing="requestTestingConfigs.has(selectedConfig.id!)"
          :request-result="requestResults[selectedConfig.id!]"
          @toggle="value => toggleConfig(selectedConfig!, value)"
          @preferred="setPreferred(selectedConfig!)"
          @edit="openEditConfig(selectedConfig!)"
          @rename="name => renameConfig(selectedConfig!, name)"
          @system-prompt="showSystemPrompt = true"
          @delete="deleteConfig(selectedConfig!)"
          @test-connection="testConnection(selectedConfig!)"
          @cancel-connection-test="cancelConnectionTest(selectedConfig!)"
          @request-test="runRequestTest(selectedConfig!)"
          @stop-request-test="stopRequestTest(selectedConfig!)"
          @update:default-model="model => updateDefaultModel(selectedConfig!, model)"
          @update:request-model="model => (requestTestModels[selectedConfig!.id!] = model)"
          @update:request-prompt="prompt => (requestTestPrompts[selectedConfig!.id!] = prompt)" />
        <div v-else class="models-page__state">
          <UiEmptyState :title="t('aiConfig.workspace.selectConfig')" />
        </div>
      </div>
    </template>

    <ModelConfigWizard ref="wizardRef" @saved="handleSaved" />
    <SystemPromptModal :show="showSystemPrompt" :config="selectedConfig" :saving="savingSystemPrompt"
      @close="showSystemPrompt = false" @save="handleSaveSystemPrompt" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NIcon, NSpace, NSpin } from 'naive-ui'
import { Plus, Robot, Search } from '@vicons/tabler'
import type { AIConfig } from '@shared/types/ai'
import ModelConfigWizard from '@/components/models/ModelConfigWizard.vue'
import ModelDetail from '@/components/models/ModelDetail.vue'
import SystemPromptModal from '@/components/models/SystemPromptModal.vue'
import UiEmptyState from '@/components/ui/UiEmptyState.vue'
import type { useAIConfigWorkspace } from '@/composables/ai/useAIConfigWorkspace'
import { useDatabase } from '@/composables/useDatabase'
import { useAppLock } from '~/composables/useAppLock'

const { t } = useI18n()
const { waitForDatabase } = useDatabase()

// 模型树在设置导航里，和这里共用同一份状态，所以由设置页创建后传进来
const props = withDefaults(defineProps<{
  workspace: ReturnType<typeof useAIConfigWorkspace>
  autoCreate?: boolean
}>(), { autoCreate: false })

const {
  configs, loading, loadError, selectedConfig, searchText, activeFilter, filteredConfigs,
  explicitPreferredConfig, fallbackConfig, togglingConfigId, testingConfigs, requestTestingConfigs,
  connectionResults, requestResults, requestTestModels, requestTestPrompts, getModelOptions, loadConfigs,
  selectConfig, toggleConfig, setAllEnabled, bulkToggling, setPreferred, updateDefaultModel, deleteConfig,
  testConnection, cancelConnectionTest, runRequestTest, stopRequestTest, saveSystemPrompt, renameConfig,
} = props.workspace

const enabledCount = computed(() => configs.value.filter(config => config.enabled).length)
const disabledCount = computed(() => configs.value.length - enabledCount.value)

const wizardRef = ref<InstanceType<typeof ModelConfigWizard>>()
const appLock = useAppLock()
const showSystemPrompt = ref(false)
const savingSystemPrompt = ref(false)

/** 从提示词引导页「连接模型」进来时，直接把添加向导打开，省一次点击 */
let autoCreateHandled = false
watch(
  () => [props.autoCreate, loading.value] as const,
  ([autoCreate, isLoading]) => {
    if (!autoCreate || isLoading || autoCreateHandled) return
    autoCreateHandled = true
    nextTick(() => wizardRef.value?.openCreate())
  },
  { immediate: true }
)

/** 编辑向导会回填 API Key，锁着时先要求解锁，避免从设置页绕过应用锁 */
function openEditConfig(config: AIConfig): void {
    if (appLock.lockActive.value) {
        appLock.requestUnlock('settings')
        return
    }
    wizardRef.value?.openEdit(config)
}

const openAddConfigModal = () => wizardRef.value?.openCreate()
const clearFilters = () => {
  searchText.value = ''
  activeFilter.value = 'all'
}

// 向导保存了配置：从提示词引导页过来的，由主界面决定要不要回到提示词页
const emit = defineEmits<{ 'config-saved': [config: AIConfig] }>()

const handleSaved = async (config: AIConfig) => {
  await loadConfigs()
  const saved = configs.value.find(item => item.id === config.id)
  if (saved) selectConfig(saved)
  emit('config-saved', config)
}

const handleSaveSystemPrompt = async (content: string) => {
  if (!selectedConfig.value) return
  savingSystemPrompt.value = true
  try {
    if (await saveSystemPrompt(selectedConfig.value, content)) showSystemPrompt.value = false
  } finally {
    savingSystemPrompt.value = false
  }
}

onMounted(async () => {
  await waitForDatabase()
  // 设置页已经加载过就不重复读库
  if (!configs.value.length) await loadConfigs()
})

defineExpose({ openAddConfigModal })
</script>

<style scoped>
.models-page {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--surface-primary);
}

.models-page__workspace {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

.models-page__toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: none;
  padding: 10px var(--page-padding-detail);
  border-bottom: 1px solid var(--border-default);
}

.models-page__stat {
  color: var(--content-tertiary);
  font-size: var(--font-size-xs);
}

.models-page__detail {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.models-page__state {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  min-width: 0;
  color: var(--content-tertiary);
  font-size: var(--font-size-sm);
}
</style>
