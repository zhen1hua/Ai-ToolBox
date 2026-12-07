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
      :no-mermaid="true"
      :no-katex="true"
      :no-echarts="true"
      :no-prettier="true"
      :no-upload-img="true"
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
import { MdEditor, config, type ToolbarNames } from 'md-editor-v3'
import 'md-editor-v3/lib/style.css'

/**
 * 代码高亮本地化。
 *
 * md-editor-v3 默认在运行时从 unpkg.com 拉 highlight.js 与主题 CSS，
 * 断网或国内网络下代码块会一直没颜色。这里改用随包静态资源
 * （src/renderer/public/highlight/，构建时原样复制到 renderer 根目录）。
 * 用相对路径，开发（http://127.0.0.1:8080/）与打包后（file://…/renderer/index.html）都成立。
 *
 * 注意：不要改成注入 `instance` —— 源码里 `instance` 存在时会跳过主题 CSS 的加载，
 * 结果代码块有 token 但没颜色。
 */
config({
  editorExtensions: {
    highlight: {
      js: './highlight/highlight.min.js',
      css: {
        atom: {
          light: './highlight/atom-one-light.min.css',
          dark: './highlight/atom-one-dark.min.css',
        },
      },
    },
  },
})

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
