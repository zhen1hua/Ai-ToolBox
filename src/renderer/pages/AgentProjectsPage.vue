<script setup lang="ts">
import { ref, onMounted, computed, h } from 'vue'
import {
  NButton, NDataTable, NSpin, NEmpty, NTag,
  NModal, NInput, useMessage, NSpace, NAlert, NPopconfirm, NProgress,
  type DataTableColumns,
} from 'naive-ui'
import { NIcon } from 'naive-ui'
import { Refresh, Trash, Folder, Bolt, Eraser, AlertTriangle, LayoutSidebarLeftCollapse, LayoutSidebarLeftExpand } from '@vicons/tabler'
import { api } from '~/lib/api'
import { streamGeneration } from '~/lib/utils/ai-request'
import { useAgentProjects } from '~/composables/useAgentProjects'
import type { AgentProject, AgentScanTool } from '@shared/types/database'

const message = useMessage()
const {
  projects,
  isLoading,
  isScanning,
  activeTool,
  filteredProjects,
  toolCounts,
  totalSizeFormatted,
  emptyProjects,
  loadProjects,
  scanProjects,
  deleteProject,
  clearEmptyProjects,
  setActiveTool,
  setIntro,
  recalcSizes,
  humanSize,
} = useAgentProjects()

// 扫描器环境状态
const envOk = ref<boolean | null>(null)
const envMessage = ref('')

const toolOptions = computed(() => [
  { label: '全部', value: 'all' as const, count: projects.value.length },
  ...Object.entries(toolCounts.value).map(([tool, count]) => ({
    label: tool,
    value: tool as AgentScanTool | 'all',
    count,
  })),
])

const navCollapsed = ref(false)

const showIntroModal = ref(false)
const introTarget = ref<AgentProject | null>(null)
const introText = ref('')
const isGeneratingIntro = ref(false)
const cleaningTemp = ref(false)
const clearingEmpty = ref(false)

/** 检查 Python 扫描器是否可用 */
async function checkEnv() {
  try {
    const info = await window.electronAPI?.agentProjects?.checkEnv()
    envOk.value = Boolean(info?.scriptExists) && Boolean(info?.pythonVersion)
    if (!info?.scriptExists) {
      envMessage.value = `找不到扫描脚本：${info?.scriptPath || '(空)'}`
    } else if (!info?.pythonVersion) {
      envMessage.value = '找不到 Python 运行时，请安装 Python 3 并加入 PATH'
    }
  } catch (e) {
    envOk.value = false
    envMessage.value = e instanceof Error ? e.message : String(e)
  }
}

/** 扫描器在没有 Everything 时 file_count 恒为 0，此时不显示该列 */
const hasFileCount = computed(() => projects.value.some((p) => (p.file_count ?? 0) > 0))

const columns = computed<DataTableColumns<AgentProject>>(() => [
  {
    title: '项目名',
    key: 'name',
    width: 200,
    fixed: 'left',
    render: (row) => h('div', { style: 'display:flex;flex-direction:column' }, [
      h('strong', row.name),
      h('span', { style: 'font-size:11px;color:var(--n-text-color-3)' }, row.path),
    ]),
  },
  {
    title: '开发工具',
    key: 'tools',
    width: 130,
    render: (row) =>
      row.tools.map((t) =>
        h(NTag, { size: 'small', style: 'margin-right:4px', type: 'info' }, { default: () => t })
      ),
  },
  {
    title: '占用空间',
    key: 'size_bytes',
    width: 100,
    sorter: (a, b) => a.size_bytes - b.size_bytes,
    render: (row) => humanSize(row.size_bytes),
  },
  ...(hasFileCount.value
    ? [{
        title: '文件数',
        key: 'file_count',
        width: 72,
        render: (row: AgentProject) =>
          row.file_count != null && row.file_count > 0 ? row.file_count.toLocaleString() : '-',
      }]
    : []),
  {
    title: '最后修改',
    key: 'modified',
    width: 132,
    sorter: (a, b) => new Date(a.modified).getTime() - new Date(b.modified).getTime(),
    render: (row) => {
      if (!row.modified) return '-'
      const d = new Date(row.modified)
      return h('div', { style: 'display:flex;flex-direction:column;line-height:1.35' }, [
        h('span', { style: 'font-size:12px' }, d.toLocaleDateString()),
        h('span', { style: 'font-size:11px;color:var(--n-text-color-3)' }, d.toLocaleTimeString()),
      ])
    },
  },
  {
    title: '项目简介',
    key: 'intro',
    minWidth: 160,
    ellipsis: { tooltip: true },
    render: (row) =>
      h(
        'span',
        { style: 'font-size:13px;color:var(--n-text-color-2)' },
        row.intro || '（点击「简介」生成）'
      ),
  },
  {
    title: '操作',
    key: 'actions',
    width: 192,
    fixed: 'right',
    render: (row) =>
      h(NSpace, { size: 4, wrap: false, align: 'center' }, {
        default: () => [
          h(
            NButton,
            { size: 'tiny', onClick: () => openFolder(row.path) },
            { icon: () => h(Folder), default: () => '打开' }
          ),
          h(
            NButton,
            { size: 'tiny', type: 'primary', onClick: () => openIntroModal(row) },
            { icon: () => h(Bolt), default: () => '简介' }
          ),
          h(
            NPopconfirm,
            { onPositiveClick: () => handleDelete(row.id) },
            {
              trigger: () =>
                h(NButton, { size: 'tiny', type: 'error' }, { icon: () => h(Trash) }),
              default: () => `确定删除 ${row.name} 的记录？（不会删除磁盘文件）`,
            }
          ),
        ],
      }),
  },
])

function openFolder(path: string) {
  window.electronAPI?.agentProjects?.open(path)
}

function openIntroModal(row: AgentProject) {
  introTarget.value = row
  introText.value = row.intro || ''
  showIntroModal.value = true
}

/** 获取用户默认启用的 AI 配置（走主进程完整 provider，支持多协议/回退） */
async function getAIModel(): Promise<{ config: any; model: string } | null> {
  try {
    const cfg = await api.aiConfigs.getPreferred.query()
    if (!cfg) return null
    const model = cfg.defaultModel || cfg.customModel || (cfg.models || [])[0] || ''
    if (!model) return null
    return { config: cfg, model }
  } catch { return null }
}

/** 构造项目简介的提示词：整体定位 + 多功能项目逐条列出核心功能 */
function buildIntroPrompt(name: string, context: string): string {
  return [
    '根据以下项目信息，用中文写一段项目简介。',
    '要求：先用一句话说清这个项目整体是做什么的；',
    '如果项目包含多个功能或模块，再逐条列出每个核心功能（每条一句，用「·」开头）。',
    '只描述功能本身，不要技术细节、维护状态、安装命令、编号；总长度控制在 160 字以内。',
    '',
    `项目: ${name}`,
    context,
  ].join('\n')
}

/** 生成单个项目简介文本：宿主 AI 优先，失败回退 Python 本地摘要（单条与批量共用） */
async function generateIntroText(
  project: AgentProject,
  ai: { config: any; model: string } | null
): Promise<string> {
  const electron = window.electronAPI?.agentProjects
  if (!electron?.intro) throw new Error('当前环境不支持 AI 简介')

  let text = ''
  // 首选：宿主 provider 调模型（自动处理 URL 拼接、多协议、密钥、回退）
  if (ai) {
    try {
      const ctx = await electron.context(project.path)
      const res = await streamGeneration({
        config: ai.config,
        model: ai.model,
        prompt: buildIntroPrompt(ctx.name, ctx.context),
        topic: '项目简介生成',
      })
      text = (res.generatedPrompt || '').trim()
    } catch (e) {
      console.warn('[intro] 宿主 AI 调用失败，回退本地摘要:', e)
    }
  }

  // 回退：Python 扫描器（可能用其内置 AI，也可能给本地摘要）
  if (!text) {
    const result = await electron.intro(project.path, ai ? {
      apiUrl: ai.config.baseURL,
      apiKey: ai.config.apiKey || '',
      model: ai.model,
    } : undefined)
    const aiLine = [...result.lines]
      .reverse()
      .find((l) => l.startsWith('[AI 简介]') && !l.includes('调用模型生成中'))
    text = aiLine
      ? aiLine.replace(/^\[AI 简介\]\s*/, '').trim()
      : result.lines.join('\n').trim()
  }
  return text
}

/** AI 生成简介（单条）：复用核心逻辑，写入弹窗文本框 */
async function generateIntro() {
  if (!introTarget.value) return
  isGeneratingIntro.value = true
  try {
    const ai = await getAIModel()
    if (!ai) message.warning('未配置 AI 模型，将使用本地摘要')
    const text = await generateIntroText(introTarget.value, ai)
    if (text) {
      introText.value = text
      message.success('已生成简介')
    } else {
      message.warning('未生成内容，请检查 AI 配置')
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '生成失败')
  } finally {
    isGeneratingIntro.value = false
  }
}

// ─── 一键批量生成简介 ───────────────────────────────────────────────
const batchRunning = ref(false)
const batchStop = ref(false)
const batchTotal = ref(0)
const batchDone = ref(0)
const batchOk = ref(0)
const batchFail = ref(0)

/** 当前视图中缺少简介的项目（一键生成的目标） */
const missingIntroProjects = computed(() =>
  filteredProjects.value.filter((p) => !p.intro || !p.intro.trim())
)

/** 一键批量生成：有限并发（3 路），实时进度，可随时停止 */
async function handleBatchGenerate() {
  const targets = missingIntroProjects.value.slice()
  if (!targets.length) {
    message.info('当前视图没有缺少简介的项目')
    return
  }
  const ai = await getAIModel()
  if (!ai) {
    message.warning('请先配置 AI 模型，再进行一键生成')
    return
  }
  const chosenAi = ai
  const confirmed = window.confirm(
    `将为当前视图中的 ${targets.length} 个缺少简介的项目调用 AI 生成简介。\n` +
    `每个项目会读取其 README/.md 并请求一次模型，可能产生少量 token 消耗。\n\n是否继续？`
  )
  if (!confirmed) return

  batchRunning.value = true
  batchStop.value = false
  batchTotal.value = targets.length
  batchDone.value = 0
  batchOk.value = 0
  batchFail.value = 0

  let cursor = 0
  const worker = async () => {
    while (!batchStop.value) {
      const idx = cursor++
      if (idx >= targets.length) return
      const project = targets[idx]
      try {
        const text = await generateIntroText(project, chosenAi)
        if (text) {
          await setIntro(project.path, text)
          batchOk.value++
        } else {
          batchFail.value++
        }
      } catch (e) {
        console.warn('[batch intro] 生成失败:', project.path, e)
        batchFail.value++
      } finally {
        batchDone.value++
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(3, targets.length) }, () => worker())
  )
  batchRunning.value = false
  if (batchStop.value) {
    message.info(`已停止：完成 ${batchDone.value}/${batchTotal.value}，成功 ${batchOk.value}，失败 ${batchFail.value}`)
  } else {
    message.success(`一键生成完成：成功 ${batchOk.value}，失败 ${batchFail.value}`)
  }
}

async function saveIntro() {
  if (!introTarget.value) return
  await setIntro(introTarget.value.path, introText.value)
  showIntroModal.value = false
  message.success('已保存')
}

async function handleScan() {
  try {
    const count = await scanProjects()
    message.success(`扫描完成，共 ${count} 个项目`)
    emptyProjects.value // 触发响应式刷新
  } catch (e) {
    message.error(e instanceof Error ? e.message : '扫描失败')
  }
}

async function handleDelete(id?: number) {
  if (id == null) return
  await deleteProject(id)
  message.success('已删除')
}

async function handleClearEmpty() {
  clearingEmpty.value = true
  try {
    const api = window.electronAPI?.agentProjects
    if (!api?.clearEmpty) {
      message.error('当前环境不支持该操作')
      return
    }
    // 先 dry-run 拿到待删清单，再用阻塞式确认框逐条列出，用户明确确认后才删。
    // 只有「100% 空目录」(递归整树无任何文件，含隐藏)才会进清单，绝不会碰含源文件的目录。
    const preview = await api.clearEmpty({ yes: false })
    const paths = preview.lines
      .filter((l) => l.trim().startsWith('-'))
      .map((l) => l.replace(/^\s*-\s*/, '').trim())
    const list = paths.length ? paths.join('\n') : preview.lines.slice(-8).join('\n')
    const ok = window.confirm(
      `即将删除 ${paths.length || emptyProjects.value.length} 个空项目目录。\n\n` +
      `已逐个校验：这些目录递归整棵树内没有任何文件（含隐藏文件），删除不影响任何项目源文件。\n\n` +
      `将删除：\n${list}\n\n确认删除？此操作不可撤销。`
    )
    if (!ok) {
      message.info('已取消，未做任何删除')
      return
    }
    await api.clearEmpty({ yes: true })
    await clearEmptyProjects()
    await loadProjects()
    message.success('已清理空项目')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '清理失败')
  } finally {
    clearingEmpty.value = false
  }
}

async function handleCleanTemp() {
  cleaningTemp.value = true
  try {
    const api = window.electronAPI?.agentProjects
    if (!api?.cleanTemp) {
      message.error('当前环境不支持该操作')
      return
    }
    // dry-run 扫描出可安全清理的临时目录清单（纯依赖/缓存 + 已校验无手写源码的构建目录）
    const preview = await api.cleanTemp({ yes: false })
    const out = preview.lines
    // 统计行 & 跳过的源文件目录提示
    const summaryLine = out.find((l) => /个可安全清理的临时目录/.test(l)) || ''
    const skipped = out.filter((l) => /跳过\(含源文件\)/.test(l))
    const protectedLine = out.find((l) => /已保护 \d+ 个应用/.test(l)) || ''
    const protectedNote = protectedLine
      ? `\n🛡 ${protectedLine.replace(/^🛡\s*/, '')}\n   （依赖目录 node_modules/.venv 等已全局排除，永不清理）`
      : `\n🛡 依赖目录 node_modules / .venv / venv 等已全局排除，永不清理。`
    const skippedNote = skipped.length
      ? `\n\n⚠ 另有 ${skipped.length} 个目录因含疑似手写源码已被自动跳过（不影响源文件）。`
      : ''
    const ok = window.confirm(
      `扫描完成。${summaryLine}\n\n` +
      `清理范围仅限可再生的构建产物与缓存：\n` +
      `· 构建输出目录（dist/build/target/coverage）——已逐个校验不含手写源码\n` +
      `· 各类缓存（__pycache__、.cache、.turbo 等）——可由编译器/工具再生\n` +
      `不会触碰任何源码、配置、版本库(.git)及依赖目录。${protectedNote}${skippedNote}\n\n确认清理？`
    )
    if (!ok) {
      message.info('已取消，未做任何清理')
      return
    }
    await api.cleanTemp({ yes: true })
    // 清理后自动重算占用：让统计栏立即反映真实磁盘占用（不重新发现项目、不碰简介）
    const loadingMsg = message.loading('清理完成，正在重新统计项目占用...', { duration: 0 })
    try {
      const count = await recalcSizes()
      loadingMsg.destroy()
      if (count > 0) {
        message.success(`已清理临时文件，并刷新了 ${count} 个项目的占用统计`)
      } else {
        message.success('已清理临时文件')
      }
    } catch (recalcErr) {
      loadingMsg.destroy()
      // 重算失败不影响"清理成功"这一事实，仅提示用户手动点扫描刷新
      console.warn('[cleanTemp] 重算占用失败:', recalcErr)
      message.warning('已清理临时文件，但刷新统计失败，可点「扫描」手动更新')
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '清理失败')
  } finally {
    cleaningTemp.value = false
  }
}

onMounted(async () => {
  await checkEnv()
  await loadProjects()
})
</script>

<template>
  <div class="agentprojects-page">
    <div class="agentprojects-page__body">
      <!-- 左侧二级菜单：开发工具分类 -->
      <aside class="tool-nav" :class="{ 'tool-nav--collapsed': navCollapsed }">
        <div class="tool-nav__top">
          <NButton class="tool-nav__collapse" size="tiny" quaternary @click="navCollapsed = !navCollapsed">
            <template #icon>
              <NIcon :component="navCollapsed ? LayoutSidebarLeftExpand : LayoutSidebarLeftCollapse" />
            </template>
          </NButton>
          <template v-if="!navCollapsed">
            <div class="tool-nav__heading"><NIcon :component="Folder" /> AI 项目</div>
            <div class="tool-nav__subtitle">可管理本地 · DB/JSONL 全盘二次扫描</div>
          </template>
        </div>
        <div v-if="!navCollapsed" class="tool-nav__group">
          开发工具 <span class="tool-nav__group-count">{{ toolOptions.length }}</span>
        </div>
        <div
          v-for="opt in toolOptions"
          :key="opt.value"
          class="tool-nav__item"
          :class="{ 'tool-nav__item--active': (activeTool as string) === opt.value }"
          :title="opt.label"
          @click="setActiveTool(opt.value as AgentScanTool | 'all')"
        >
          <NIcon :component="Folder" class="tool-nav__icon" />
          <span v-if="!navCollapsed" class="tool-nav__name">{{ opt.label }}</span>
          <span v-if="!navCollapsed" class="tool-nav__badge">{{ opt.count }}</span>
        </div>
      </aside>

      <!-- 右侧内容 -->
      <div class="agentprojects-page__content">
        <NAlert
          v-if="envOk === false"
          type="warning"
          :bordered="false"
          style="margin-bottom: 12px"
          closable
        >
          <template #icon><NIcon :component="AlertTriangle" /></template>
          扫描器未就绪：{{ envMessage }}。安装 Python 3 后重试。
        </NAlert>

        <div class="agentprojects-page__toolbar">
          <span class="agentprojects-page__stats">
            共 {{ filteredProjects.length }} 个项目 · {{ totalSizeFormatted }}
          </span>
          <NSpace :size="8">
            <NButton
              v-if="!batchRunning"
              :disabled="missingIntroProjects.length === 0 || envOk === false"
              :title="`为当前视图中 ${missingIntroProjects.length} 个缺少简介的项目批量生成`"
              @click="handleBatchGenerate"
            >
              <template #icon><NIcon :component="Bolt" /></template>
              一键生成简介 ({{ missingIntroProjects.length }})
            </NButton>
            <NButton v-else type="warning" @click="batchStop = true">
              停止生成 ({{ batchDone }}/{{ batchTotal }})
            </NButton>
            <NButton type="primary" :loading="isScanning" :disabled="envOk === false" @click="handleScan">
              <template #icon><NIcon :component="Refresh" /></template>
              扫描
            </NButton>
            <NButton :loading="cleaningTemp" @click="handleCleanTemp">
              <template #icon><NIcon :component="Eraser" /></template>
              扫描临时文件
            </NButton>
            <NButton
              v-if="emptyProjects.length > 0"
              type="warning"
              :loading="clearingEmpty"
              @click="handleClearEmpty"
            >
              清除空项目 ({{ emptyProjects.length }})
            </NButton>
          </NSpace>
        </div>

        <!-- 批量生成进度 -->
        <div v-if="batchRunning" class="agentprojects-page__batch">
          <NProgress
            type="line"
            :percentage="batchTotal ? Math.round((batchDone / batchTotal) * 100) : 0"
            :height="8"
            :show-indicator="false"
          />
          <span class="agentprojects-page__batch-text">
            已处理 {{ batchDone }}/{{ batchTotal }} · 成功 {{ batchOk }} · 失败 {{ batchFail }}
          </span>
        </div>

        <div class="agentprojects-page__table">
          <NSpin :show="isLoading" style="height: 100%">
            <div v-if="filteredProjects.length === 0" class="agentprojects-page__empty">
              <NEmpty description="暂无项目，点击「扫描」发现本机 AI 开发项目">
                <template #extra>
                  <NButton type="primary" :loading="isScanning" :disabled="envOk === false" @click="handleScan">
                    立即扫描
                  </NButton>
                </template>
              </NEmpty>
            </div>
            <NDataTable
              v-else
              :columns="columns"
              :data="filteredProjects"
              :scroll-x="hasFileCount ? 965 : 893"
              :row-key="(row: AgentProject) => row.uuid"
              size="small"
              flex-height
              style="height: 100%"
            />
          </NSpin>
        </div>

      </div>
    </div>

    <!-- 简介编辑弹窗 -->
    <NModal v-model:show="showIntroModal" preset="card" title="项目简介" style="width: 560px">
      <div class="intro-target">{{ introTarget?.path }}</div>
      <NInput
        v-model:value="introText"
        type="textarea"
        :rows="6"
        placeholder="项目简介..."
      />
      <div style="display: flex; gap: 8px; margin-top: 12px; justify-content: flex-end">
        <NButton @click="generateIntro" :loading="isGeneratingIntro">
          <template #icon><NIcon :component="Bolt" /></template>
          AI 生成
        </NButton>
        <NButton type="primary" @click="saveIntro">保存</NButton>
      </div>
    </NModal>

  </div>
</template>

<style scoped lang="scss">
.agentprojects-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: var(--spacing-md);
  min-height: 0;
  box-sizing: border-box;

  &__table {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;

    :deep(.n-spin-container) {
      height: 100%;
    }

    :deep(.n-spin-content) {
      height: 100%;
    }
  }

  &__toolbar {
    display: flex;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-md);
    align-items: center;
    flex-wrap: wrap;
  }

  &__stats {
    font-size: 13px;
    color: var(--n-text-color-3);
    flex: 1;
  }

  &__empty {
    display: flex;
    justify-content: center;
    align-items: center;
    height: 300px;
  }

  &__batch {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: var(--spacing-md);
    padding: 8px 12px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-small);
    background: var(--surface-secondary);

    :deep(.n-progress) {
      flex: 1;
    }
  }

  &__batch-text {
    flex: none;
    font-size: 12px;
    color: var(--content-secondary);
    white-space: nowrap;
  }
}

.intro-target {
  font-size: 12px;
  color: var(--n-text-color-3);
  margin-bottom: 8px;
  word-break: break-all;
}

/* 左侧二级菜单（与规范同步页同宽同款） */
.agentprojects-page__body { display: flex; flex: 1; min-height: 0; gap: var(--spacing-md); }
.agentprojects-page__content { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.tool-nav { width: 186px; flex: none; display: flex; flex-direction: column; min-height: 0; padding: 8px 6px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); overflow-y: auto; }
.tool-nav__top { padding: 2px 4px 8px; border-bottom: 1px solid var(--border-default); margin-bottom: 8px; }
.tool-nav__collapse { margin-bottom: 6px; }
.tool-nav__heading { display: flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: var(--content-primary); }
.tool-nav__subtitle { margin-top: 4px; font-size: 11px; line-height: 1.4; color: var(--content-tertiary); }
.tool-nav__group { display: flex; align-items: center; gap: 6px; padding: 4px 8px 8px; font-size: 12px; font-weight: 600; color: var(--content-tertiary); }
.tool-nav__group-count { margin-left: auto; font-weight: 400; }
.tool-nav__item { display: flex; align-items: center; gap: 7px; padding: 8px 8px; margin-bottom: 2px; border-radius: var(--radius-small); cursor: pointer; transition: background .15s; }
.tool-nav__item:hover { background: var(--surface-tertiary); }
.tool-nav__item--active { background: var(--accent-soft); color: var(--accent-primary); }
.tool-nav__icon { color: var(--accent-primary); flex: none; }
.tool-nav__name { flex: 1; min-width: 0; font-size: 13px; color: var(--content-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tool-nav__badge { flex: none; min-width: 18px; height: 18px; padding: 0 5px; line-height: 18px; text-align: center; font-size: 11px; border-radius: 9px; background: var(--surface-tertiary); color: var(--content-secondary); }
.tool-nav__item--active .tool-nav__badge { background: var(--accent-primary); color: #fff; }
</style>
