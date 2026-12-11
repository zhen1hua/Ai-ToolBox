<template>
  <NModal v-model:show="visible" preset="card" title="密钥识别正则校正" style="width: 720px; max-width: 94vw" :mask-closable="false">
    <NAlert type="info" :bordered="false" style="margin-bottom: 14px">
      为自定义来源生成剪贴板识别规则。勾选要参与校正的密钥（已能正确识别的可不勾），由大模型分析后生成规则；结果需你确认才会写入。
    </NAlert>

    <div class="calib-row">
      <label class="calib-label">来源平台</label>
      <NSelect v-model:value="sourceId" :options="sourceOptions" placeholder="选择要校正的来源" filterable style="flex: 1" />
    </div>
    <div class="calib-row">
      <label class="calib-label">大模型</label>
      <NSelect v-model:value="modelKey" :options="modelOptions" placeholder="选择模型" filterable style="flex: 1" />
    </div>
    <NAlert v-if="!modelOptions.length" type="warning" :bordered="false" style="margin-bottom: 12px">
      还没有可用模型，请先在「模型」页添加并启用一个 AI 配置。
    </NAlert>

    <div v-if="samples.length" class="calib-samples">
      <div class="calib-samples__head">
        <span>参与校正的密钥（共 {{ samples.length }} 条，已勾 {{ checkedIds.length }} 条）</span>
        <NSpace size="small">
          <NButton size="tiny" quaternary @click="checkAll">全选</NButton>
          <NButton size="tiny" quaternary @click="checkNone">清空</NButton>
        </NSpace>
      </div>
      <div v-for="sample in samples" :key="sample.id" class="calib-sample">
        <NCheckbox v-model:checked="checkedMap[sample.id]" />
        <span class="calib-sample__name">{{ sample.name }}</span>
        <span class="calib-sample__value ui-mono">{{ mask(sample.value) }}</span>
      </div>
    </div>
    <NEmpty v-else-if="sourceId" description="该来源下还没有密钥" size="small" />

    <div class="calib-actions">
      <NButton type="primary" :disabled="!canGenerate" :loading="generating" @click="generate">生成规则预览</NButton>
    </div>

    <div v-if="plan" class="calib-preview">
      <div class="calib-preview__title">生成结果（{{ plan.mode === 'source' ? '来源级 1 条' : `按密钥 ${plan.perSecret?.length ?? 0} 条` }}）</div>
      <div v-if="plan.pattern" class="calib-preview__rule ui-mono">{{ plan.pattern }}</div>
      <template v-else>
        <div v-for="item in plan.perSecret ?? []" :key="item.id" class="calib-preview__rule ui-mono">
          {{ sampleName(item.id) }}: {{ item.pattern }}
        </div>
      </template>
      <div v-if="invalidCount > 0" class="calib-preview__warn">{{ invalidCount }} 条规则未通过安全校验，已跳过。</div>
      <NAlert type="warning" :bordered="false" style="margin-top: 10px">确认后将替换该来源现有的识别规则，请核对无误。</NAlert>
    </div>

    <template #footer>
      <NSpace justify="end">
        <NButton @click="visible = false">取消</NButton>
        <NButton type="primary" :disabled="!plan" :loading="applying" @click="apply">确认写入</NButton>
      </NSpace>
    </template>
  </NModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  NAlert, NButton, NCheckbox, NEmpty, NModal, NSelect, NSpace, useMessage
} from 'naive-ui'
import type { VaultSource } from '@shared/types/vault'
import { useAIModels } from '@/composables/prompt/useAIModels'
import {
  buildCalibrationPlan,
  buildCalibrationPrompt,
  judgeDifference,
  parseCalibrationResponse,
  type CalibrationPlan,
  type CalibrationSample
} from '~/lib/vault/pattern-calibration'

const props = defineProps<{
  show: boolean
  sources: VaultSource[]
}>()
const emit = defineEmits<{ 'update:show': [value: boolean] }>()
const message = useMessage()

const visible = computed({
  get: () => props.show,
  set: value => emit('update:show', value)
})
const sourceId = ref<string | null>(null)
// 统一使用应用已配置的模型列表（与提示词页同一个来源），不再走主进程空实现
const modelSource = useAIModels()
const modelKey = ref<string | null>(null)
const samples = ref<CalibrationSample[]>([])
const checkedMap = ref<Record<string, boolean>>({})
const plan = ref<CalibrationPlan | null>(null)
const invalidCount = ref(0)
const generating = ref(false)
const applying = ref(false)

const sourceOptions = computed(() =>
  props.sources.map(item => ({ label: item.name, value: item.id }))
)
const modelOptions = computed(() =>
  modelSource.options.value.map(item => ({
    label: `${item.config.name} · ${item.model}`,
    value: item.key
  }))
)
const selectedModel = computed(() =>
  modelSource.options.value.find(item => item.key === modelKey.value) ?? null
)
const checkedIds = computed(() =>
  samples.value.filter(item => checkedMap.value[item.id]).map(item => item.id)
)
const canGenerate = computed(() => !!sourceId.value && !!selectedModel.value && checkedIds.value.length > 0)

function mask(value: string): string {
  if (value.length <= 10) return value.slice(0, 3) + '••••'
  return `${value.slice(0, 6)}••••${value.slice(-4)}`
}
function sampleName(id: string): string {
  return samples.value.find(item => item.id === id)?.name ?? id
}
function checkAll() {
  for (const sample of samples.value) checkedMap.value[sample.id] = true
}
function checkNone() {
  for (const sample of samples.value) checkedMap.value[sample.id] = false
}

async function loadSamples() {
  if (!sourceId.value) return
  try {
    samples.value = await window.electronAPI.vault.getCalibrationSamples(sourceId.value)
    const next: Record<string, boolean> = {}
    for (const sample of samples.value) next[sample.id] = false
    checkedMap.value = next
    plan.value = null
  } catch (error) {
    message.error(`读取样本失败：${(error as Error).message}`)
  }
}

async function generate() {
  if (!canGenerate.value) return
  generating.value = true
  plan.value = null
  try {
    const picked = samples.value.filter(item => checkedMap.value[item.id])
    const { mode, reason } = judgeDifference(picked)
    const pickedModel = selectedModel.value
    if (!pickedModel) throw new Error('请先选择模型')
    const prompt = buildCalibrationPrompt(
      props.sources.find(item => item.id === sourceId.value)?.name ?? '来源',
      picked,
      mode
    )
    const result = await window.electronAPI.ai.testModel(pickedModel.config, pickedModel.model, prompt)
    if (!result.success || !result.response) throw new Error(result.error || '模型未返回内容')
    const parsed = parseCalibrationResponse(result.response)
    if (!parsed) throw new Error('模型返回内容无法解析为规则')
    const built = buildCalibrationPlan(picked, mode, parsed)
    invalidCount.value = built.invalidCount
    if (!built.plan) throw new Error(built.reason)
    plan.value = built.plan
    message.success(`已生成规则预览：${reason}`)
  } catch (error) {
    message.error(`生成失败：${(error as Error).message}`)
  } finally {
    generating.value = false
  }
}

async function apply() {
  if (!plan.value || !sourceId.value) return
  applying.value = true
  try {
    await window.electronAPI.vault.applyCalibration({
      sourceId: sourceId.value,
      mode: plan.value.mode,
      pattern: plan.value.pattern,
      perSecret: plan.value.perSecret
    })
    message.success('识别规则已写入')
    visible.value = false
  } catch (error) {
    message.error(`写入失败：${(error as Error).message}`)
  } finally {
    applying.value = false
  }
}

watch(() => props.show, show => {
  if (!show) return
  plan.value = null
  void modelSource.refresh().then(() => {
    // 默认选中「首选配置的默认模型」，否则取第一个可用模型
    const options = modelSource.options.value
    const preferred = options.find(item => item.config.isPreferred && item.isDefault)
      ?? options.find(item => item.isDefault)
      ?? options[0]
    modelKey.value = preferred?.key ?? null
  })
})
watch(sourceId, () => { void loadSamples() })
</script>

<style scoped>
.calib-row { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
.calib-label { flex: none; width: 84px; font-size: 13px; color: var(--content-secondary); }
.calib-samples { max-height: 220px; overflow: auto; border: 1px solid var(--border-default); border-radius: var(--radius-small); padding: 6px 10px; }
.calib-samples__head { display: flex; align-items: center; justify-content: space-between; padding: 4px 0 8px; font-size: 12px; color: var(--content-tertiary); }
.calib-sample { display: flex; align-items: center; gap: 10px; min-height: 30px; font-size: 12px; }
.calib-sample__name { flex: none; min-width: 100px; color: var(--content-primary); }
.calib-sample__value { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--content-tertiary); }
.calib-actions { margin: 12px 0; }
.calib-preview { padding: 10px 12px; border-radius: var(--radius-small); background: var(--surface-tertiary); }
.calib-preview__title { margin-bottom: 6px; font-size: 12px; font-weight: 600; color: var(--content-secondary); }
.calib-preview__rule { margin: 3px 0; font-size: 11px; color: var(--content-primary); word-break: break-all; }
.calib-preview__warn { margin-top: 6px; font-size: 11px; color: var(--error-color); }
</style>
