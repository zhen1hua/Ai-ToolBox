<template>
  <div class="md-shell">
    <MdEditor
      v-model="text"
      :theme="dark ? 'dark' : 'light'"
      preview-theme="github"
      code-theme="atom"
      language="zh-CN"
      :toolbars="toolbars"
      :footers="[]"
      :show-code-row-number="false"
      placeholder="在这里编辑原稿内容（Markdown）"
      style="height: 100%"
      @on-save="emit('save')"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 原稿 Markdown 编辑器（薄封装）
 *
 * 直接用 md-editor-v3，不自研：带工具栏、分栏预览、Ctrl+S、随主题切换。
 * 这里只做三件事：v-model 透传、按应用主题切明暗、裁剪工具栏到「改文字够用」的范围。
 * 组件本身被 SpecSyncPage 异步加载，不进主包。
 */
import { computed } from 'vue'
import { MdEditor, type ToolbarNames } from 'md-editor-v3'
import 'md-editor-v3/lib/style.css'

const props = defineProps<{ modelValue: string; dark?: boolean }>()
const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'save'): void
}>()

const text = computed({
  get: () => props.modelValue,
  set: (value: string) => emit('update:modelValue', value),
})

/** 只留改文字要用的按钮，减少误点；不做图片上传（原稿是本地 md 文件，不托管资源） */
const toolbars: ToolbarNames[] = [
  'bold', 'italic', 'strikeThrough', '-',
  'title', 'quote', 'unorderedList', 'orderedList', '-',
  'code', 'link', 'table', '-',
  'revoke', 'next', '=', 'preview',
]
</script>

<style scoped>
.md-shell { height: 100%; }
.md-shell :deep(.md-editor) { border-radius: 8px; }
</style>
