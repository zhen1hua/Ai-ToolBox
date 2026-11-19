<template>
  <!-- 引导提示条：对应「开始之前」三步，完成后由父组件按状态移除，不需要用户手动关 -->
  <NAlert class="settings-hint" type="info" :bordered="false">
    <div class="settings-hint__body">
      <span class="settings-hint__index" aria-hidden="true">{{ index }}</span>
      <div class="settings-hint__text">
        <strong class="settings-hint__title">{{ title }}</strong>
        <span class="settings-hint__description">{{ description }}</span>
      </div>
      <NButton v-if="actionLabel" size="small" type="primary" class="settings-hint__action" @click="emit('action')">
        {{ actionLabel }}
      </NButton>
    </div>
  </NAlert>
</template>

<script setup lang="ts">
import { NAlert, NButton } from 'naive-ui'

defineProps<{
  index: number
  title: string
  description: string
  actionLabel?: string
}>()

const emit = defineEmits<{ action: [] }>()
</script>

<style scoped>
.settings-hint__body {
  display: flex;
  align-items: center;
  gap: 12px;
}

.settings-hint__index {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 11px;
  background: var(--surface-tertiary);
  color: var(--content-secondary);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-medium);
}

.settings-hint__text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.settings-hint__title {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
}

.settings-hint__description {
  color: var(--content-tertiary);
  font-size: var(--font-size-sm);
}

.settings-hint__action {
  flex: none;
}
</style>
