<script setup lang="ts">
/**
 * 技能下载监控：展示当前活跃下载的字节级进度。
 * 由父组件传入选中的活跃任务（并发 2~4 条），只负责渲染。
 */
import { computed } from 'vue'
import { NProgress } from 'naive-ui'

interface DownloadTick {
  skillId: string
  /** 主进程带来的展示名 */
  name?: string
  received: number
  total: number
  /** 0-100；-1 表示总量未知 */
  percent: number
  speed: number
  resumedFrom: number
  phase: 'downloading' | 'extracting'
}

const props = defineProps<{
  ticks: DownloadTick[]
  speed: number
  /** 技能 ID → 展示名 */
  nameOf: (skillId: string) => string
}>()

const items = computed(() => props.ticks)

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

function fmtSpeed(n: number): string {
  return n > 0 ? `${fmtBytes(n)}/s` : '—'
}

function percentOf(t: DownloadTick): number {
  return t.percent >= 0 ? t.percent : 0
}

function labelOf(t: DownloadTick): string {
  return t.name || props.nameOf(t.skillId)
}
</script>

<template>
  <div v-if="items.length" class="dl-monitor">
    <div v-for="t in items" :key="t.skillId" class="dl-item">
      <div class="dl-item__head">
        <span class="dl-item__name" :title="labelOf(t)">
          <span v-if="t.phase === 'extracting'" class="dl-item__phase">解压中</span>
          {{ labelOf(t) }}
        </span>
        <span class="dl-item__stat">
          <template v-if="t.phase === 'extracting'">已完成下载</template>
          <template v-else>
            <span class="dl-item__pct">{{ percentOf(t).toFixed(1) }}%</span>
            <span class="dl-item__size">
              {{ fmtBytes(t.received) }}<template v-if="t.total > 0"> / {{ fmtBytes(t.total) }}</template>
            </span>
            <span v-if="t.speed > 0" class="dl-item__speed">{{ fmtSpeed(t.speed) }}</span>
            <span v-if="t.resumedFrom > 0" class="dl-item__resume" title="本次从上次中断处继续下载">↻ 续传</span>
          </template>
        </span>
      </div>
      <NProgress
        type="line"
        :percentage="percentOf(t)"
        :height="4"
        :show-indicator="false"
        :status="t.phase === 'extracting' ? 'success' : 'default'"
        :processing="t.phase === 'downloading'"
      />
    </div>
    <div class="dl-monitor__summary">
      并发 {{ items.length }} 个 · 合计 {{ fmtSpeed(speed) }}
    </div>
  </div>
</template>

<style scoped>
.dl-monitor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 2px;
}

.dl-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.dl-item__head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  line-height: 1.4;
}

.dl-item__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--n-text-color-2);
}

.dl-item__phase {
  display: inline-block;
  margin-right: 4px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--n-color-embedded, rgba(0, 0, 0, 0.06));
  color: var(--n-text-color-3);
  font-size: 11px;
}

.dl-item__stat {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  color: var(--n-text-color-3);
  font-variant-numeric: tabular-nums;
}

.dl-item__pct {
  color: var(--n-text-color-1);
  font-weight: 500;
}

.dl-item__size {
  opacity: 0.85;
}

.dl-item__speed {
  opacity: 0.85;
}

.dl-item__resume {
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(24, 160, 88, 0.12);
  color: #18a058;
  font-size: 11px;
}

.dl-monitor__summary {
  font-size: 11px;
  color: var(--n-text-color-3);
  text-align: right;
}
</style>
