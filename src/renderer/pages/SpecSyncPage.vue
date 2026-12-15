<template>
  <div class="spec-page">
    <header class="spec-page__head">
      <div>
        <h2 class="spec-page__title">规范文件同步</h2>
        <p class="spec-page__desc">以原稿为准，用三方合并把更新同步到多个项目，完整保留各项目自身修改。</p>
      </div>
      <NSpace>
        <NButton type="primary" :loading="isLoading" @click="openAddOrigin">
          <template #icon><NIcon><FilePlus /></NIcon></template>
          添加原稿
        </NButton>
        <NButton :loading="isSyncing" :disabled="origins.length === 0" @click="syncAll">
          <template #icon><NIcon><Refresh /></NIcon></template>
          一键同步全部
        </NButton>
      </NSpace>
    </header>

    <div class="spec-workspace">
      <!-- 左侧：原稿二级菜单 -->
      <aside class="origin-nav">
        <div class="origin-nav__top">
          <NButton quaternary size="tiny" class="origin-nav__collapse" @click="navCollapsed = !navCollapsed" :title="navCollapsed ? '展开' : '收起'">
            <template #icon><NIcon><LayoutSidebarLeftCollapse v-if="!navCollapsed" /><LayoutSidebarLeftExpand v-else /></NIcon></template>
          </NButton>
          <div v-if="!navCollapsed">
            <div class="origin-nav__heading">
              <NIcon :size="15"><FileText /></NIcon>
              <span>原稿</span>
            </div>
            <div class="origin-nav__subtitle">可管理多个规范原稿，同步到各项目</div>
          </div>
        </div>
        <div v-if="!navCollapsed" class="origin-nav__group">原稿列表 <span class="origin-nav__group-count">{{ origins.length }}</span></div>
        <div v-if="!navCollapsed && origins.length === 0" class="origin-nav__empty">还没有原稿</div>
        <template v-if="!navCollapsed">
          <div
            v-for="origin in origins"
            :key="origin.id"
            class="origin-nav__item"
            :class="{ 'origin-nav__item--active': origin.id === selectedOriginId }"
            @click="selectOrigin(origin)"
          >
            <NIcon :size="15" class="origin-nav__icon"><FileText /></NIcon>
            <span class="origin-nav__name" :title="origin.name">{{ origin.name }}</span>
            <span class="origin-nav__badge" :title="'挂载 ' + originLinks(origin.id!).length + ' 个项目'">{{ originLinks(origin.id!).length }}</span>
          </div>
        </template>
      </aside>

      <!-- 右侧：选中原稿的项目列表 -->
      <section class="origin-detail">
        <template v-if="selectedOrigin">
          <div class="origin-detail__head">
            <div class="origin-detail__meta">
              <h3 class="origin-detail__name">{{ selectedOrigin.name }}</h3>
              <div class="origin-detail__path-row">
                <span class="origin-detail__path" :title="selectedOrigin.diskPath">原稿：{{ selectedOrigin.diskPath }}</span>
                <NTag v-if="originPathMissing" size="tiny" type="error" :bordered="false">路径失效</NTag>
                <NButton size="tiny" quaternary type="primary" @click="handleRebindOrigin(selectedOrigin)">重新绑定</NButton>
              </div>
            </div>
            <div class="origin-detail__actions">
              <NSpace :size="8" :wrap="false">
                <NButton size="small" @click="openEditor(selectedOrigin)">
                  <template #icon><NIcon><Pencil /></NIcon></template>
                  编辑原稿
                </NButton>
                <NButton size="small" @click="handleRecordVersion(selectedOrigin)">记录新版本</NButton>
                <NButton size="small" type="primary" :loading="isSyncing" @click="handleSync(selectedOrigin)">同步全部项目</NButton>
                <NButton size="small" type="primary" @click="openAddLink(selectedOrigin)">
                  <template #icon><NIcon><FolderPlus /></NIcon></template>
                  挂载项目
                </NButton>
              </NSpace>
              <span class="origin-detail__divider" />
              <NPopconfirm @positive-click="handleRemoveOrigin(selectedOrigin)">
                <template #trigger><NButton size="small" quaternary type="error">删除原稿</NButton></template>
                删除原稿会一并移除其所有项目挂载（不会删除项目文件），确定吗？
              </NPopconfirm>
            </div>
          </div>

          <div class="origin-detail__table-wrap">
            <table class="link-table">
              <thead>
                <tr>
                  <th>已挂载的项目</th>
                  <th>首次挂载时间</th>
                  <th>最近更新时间</th>
                  <th>更新次数</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="link in originLinks(selectedOrigin.id!)" :key="link.id" :class="{ 'link-table__row--conflict': link.conflictState }">
                  <td>
                    <div class="link-table__project">
                      <NIcon :size="15"><Folder /></NIcon>
                      <span class="link-table__project-name" :title="link.projectPath">{{ baseName(link.projectPath) }}</span>
                      <span class="link-table__target">/ {{ link.targetPath }}</span>
                    </div>
                  </td>
                  <td class="link-table__time">{{ formatDate(link.createdAt) }}</td>
                  <td class="link-table__time">{{ formatDate(link.lastSyncAt ?? link.updatedAt) }}</td>
                  <td class="link-table__count">{{ link.syncCount ?? 0 }}</td>
                  <td>
                    <NTag size="small" :type="link.conflictState ? 'warning' : 'success'" bordered>
                      {{ link.conflictState ? '待裁决' : `已同步 v${link.baseVersion}` }}
                    </NTag>
                  </td>
                  <td>
                    <NSpace size="small" :wrap="false">
                      <NButton v-if="link.conflictState" size="tiny" type="warning" @click="openConflict(link)">裁决冲突</NButton>
                      <NButton size="tiny" quaternary @click="openBackups(link)">备份/回滚</NButton>
                      <NButton size="tiny" quaternary @click="handleRebindLink(link)">重新绑定</NButton>
                      <NPopconfirm @positive-click="handleRemoveLink(link)">
                        <template #trigger><NButton size="tiny" quaternary type="error">删除</NButton></template>
                        仅移除挂载关系，不删除项目文件。确定吗？
                      </NPopconfirm>
                    </NSpace>
                  </td>
                </tr>
              </tbody>
            </table>
            <NEmpty v-if="originLinks(selectedOrigin.id!).length === 0" description="尚未挂载任何项目，点击右上角「挂载项目」添加" size="large" class="origin-detail__empty" />
          </div>
        </template>
        <NEmpty v-else description="从左侧选择一个原稿，查看它挂载的项目" size="large" class="origin-detail__empty" />
      </section>
    </div>

    <!-- 同步结果 -->
    <NModal v-model:show="showReport" preset="card" title="同步结果" style="width: 620px; max-width: 90vw">
      <div v-if="lastReport" class="report">
        <div v-if="lastReport.newVersion" class="report__newver">原稿检测到更新，已记录为 v{{ lastReport.newVersion }}</div>
        <div v-for="(item, i) in lastReport.items" :key="i" class="report__item">
          <NTag size="small" :type="reportTag(item.status)">{{ reportLabel(item.status) }}</NTag>
          <span class="report__path">{{ baseName(item.projectPath) }}{{ item.targetPath ? ' / ' + item.targetPath : '' }}</span>
          <span class="report__msg">{{ item.message }}</span>
        </div>
        <NEmpty v-if="lastReport.items.length === 0 && !lastReport.newVersion" description="所有项目均已是最新" size="small" />
      </div>
    </NModal>

    <!-- 冲突逐处裁决 -->
    <NModal v-model:show="showConflict" preset="card" title="冲突裁决" style="width: 820px; max-width: 94vw">
      <template #footer>
        <NSpace justify="end">
          <NButton @click="showConflict = false">取消</NButton>
          <NButton type="primary" :disabled="!allDecided" :loading="isResolving" @click="submitDecisions">应用裁决</NButton>
        </NSpace>
      </template>
      <template v-if="activeLink">
        <NAlert type="warning" :bordered="false" style="margin-bottom: 12px">
          「{{ baseName(activeLink.projectPath) }} / {{ activeLink.targetPath }}」有 {{ activeLink.conflicts.length }} 处冲突。
          请选择每一处的处理方式，全部裁决后写回干净文件并推进基准版本。
        </NAlert>
        <div v-for="block in activeLink.conflicts" :key="block.index" class="conflict-block">
          <div class="conflict-block__head">第 {{ block.index + 1 }} 处</div>
          <div class="conflict-block__cols">
            <div class="conflict-block__col">
              <div class="conflict-block__label">原稿 (origin)</div>
              <pre class="conflict-block__code">{{ block.origin || '（空）' }}</pre>
            </div>
            <div class="conflict-block__col">
              <div class="conflict-block__label">我的项目 (target)</div>
              <pre class="conflict-block__code">{{ block.target || '（空）' }}</pre>
            </div>
          </div>
          <NRadioGroup :value="decisions[block.index] ?? null" @update:value="v => setDecision(block.index, v as Choice)" class="conflict-block__choices">
            <NRadioButton value="origin">用原稿</NRadioButton>
            <NRadioButton value="target">用我的</NRadioButton>
            <NRadioButton value="both">都保留</NRadioButton>
          </NRadioGroup>
        </div>
      </template>
    </NModal>

    <!-- 编辑原稿（Markdown） -->
    <NModal
      v-model:show="showEditor"
      preset="card"
      display-directive="show"
      :title="editorTitle"
      :mask-closable="false"
      :close-on-esc="!editorDirty"
      style="width: 1040px; max-width: 94vw"
    >
      <template #header-extra>
        <span class="editor-modal__path" :title="selectedOrigin?.diskPath">{{ selectedOrigin?.diskPath }}</span>
      </template>
      <div class="editor-modal__body">
        <!-- KeepAlive：关掉弹窗只卸载 DOM，组件实例（含 CodeMirror）留着，下次打开不用重建 -->
        <KeepAlive>
          <component
            :is="OriginMarkdownEditor"
            v-if="showEditor && editReady"
            v-model="editContent"
            :dark="isDark"
            @save="handleSaveOrigin"
          />
        </KeepAlive>
        <div v-if="!(showEditor && editReady)" class="editor-modal__loading"><NSpin size="small" /></div>
      </div>
      <template #footer>
        <div class="editor-modal__footer">
          <span class="editor-modal__hint">保存只写磁盘；点「同步全部项目」后各项目才会收到更新。</span>
          <NSpace :size="8">
            <NButton @click="closeEditor">{{ discardArmed ? '确认放弃' : '取消' }}</NButton>
            <NButton type="primary" :loading="isSavingOrigin" :disabled="!editorDirty" @click="handleSaveOrigin">
              保存
            </NButton>
          </NSpace>
        </div>
      </template>
    </NModal>

    <!-- 备份 / 回滚 -->
    <NModal v-model:show="showBackups" preset="card" title="备份与回滚" style="width: 560px; max-width: 90vw">
      <template v-if="activeLink">
        <NAlert type="info" :bordered="false" style="margin-bottom: 12px">
          每次同步前会自动备份项目文件到软件私有目录。回滚会用备份覆盖当前文件，并把基准版本退回一版。
        </NAlert>
        <NEmpty v-if="backupList.length === 0" description="暂无备份" size="small" />
        <div v-for="b in backupList" :key="b.path" class="backup-row">
          <span>{{ formatDate(b.mtime) }}</span>
          <NButton size="tiny" quaternary type="warning" @click="handleRollback(b.path)">回滚到此版本</NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch, nextTick, defineAsyncComponent, h } from 'vue'
import {
  NButton, NIcon, NTag, NEmpty, NSpace, NModal, NPopconfirm, NSpin, NInput,
  NAlert, NRadioGroup, NRadioButton, useMessage, useDialog,
} from 'naive-ui'
import { FileText, FilePlus, Folder, FolderPlus, Refresh, Pencil, LayoutSidebarLeftCollapse, LayoutSidebarLeftExpand } from '@vicons/tabler'
import type { SpecOrigin, SpecLink } from '@shared/types/database'
import { useSpecSync, type SyncReport, type SyncReportItem } from '~/composables/useSpecSync'
import { useTheme } from '~/composables/useTheme'

type Choice = 'origin' | 'target' | 'both'

const message = useMessage()
const dialog = useDialog()
const {
  origins, links, isLoading, isSyncing, linksByOrigin,
  loadAll, addOrigin, recordVersion, addLink, syncOrigin,
  rebindOriginPath, rebindLinkPath,
  resolveLinkConflicts, rollback, removeLink, removeOrigin,
} = useSpecSync()

const api = () => window.electronAPI?.specSync

// ── 选中原稿（左侧二级菜单）──────────────────────────────────────────────
const selectedOriginId = ref<number | null>(null)
const navCollapsed = ref(false)
const selectedOrigin = computed<SpecOrigin | null>(() =>
  origins.value.find(o => o.id === selectedOriginId.value) ?? null
)

function selectOrigin(origin: SpecOrigin) {
  if (origin.id !== undefined) selectedOriginId.value = origin.id
}

// 加载后默认选中第一个原稿；删除当前原稿后自动切到下一个
watch(origins, (list) => {
  if (list.length === 0) {
    selectedOriginId.value = null
  } else if (!list.some(o => o.id === selectedOriginId.value)) {
    const first = list[0]
    if (first.id !== undefined) selectedOriginId.value = first.id
  }
}, { immediate: true })

onMounted(() => {
  void loadAll()
  scheduleEditorPreload()
})

/**
 * 页面空闲时预取编辑器模块。
 *
 * 只加载代码、不挂载组件，所以不产生额外的编辑器实例；
 * 好处是用户点「编辑原稿」时不用再等一个 800KB 的 chunk 下载与解析。
 * 用 requestIdleCallback 让出首屏渲染，超时 3 秒兜底；不支持时退化为定时器。
 */
function scheduleEditorPreload(): void {
  const run = () => { void loadOriginMarkdownEditor() }
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  }
  if (typeof w.requestIdleCallback === 'function') w.requestIdleCallback(run, { timeout: 3000 })
  else setTimeout(run, 1500)
}

function originLinks(originId: number): SpecLink[] { return linksByOrigin.value(originId) }
function originConflictCount(originId: number): number {
  return linksByOrigin.value(originId).filter(l => l.conflictState).length
}
function baseName(p: string): string { return p.replace(/\\/g, '/').split('/').filter(Boolean).pop() || p }
function formatDate(d: Date | string | null): string {
  if (!d) return '—'
  const date = new Date(d)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false })
}
function reportTag(s: SyncReportItem['status']): 'success' | 'warning' | 'error' | 'default' {
  return s === 'synced' ? 'success' : s === 'conflict' ? 'warning' : s === 'error' ? 'error' : 'default'
}
function reportLabel(s: SyncReportItem['status']): string {
  return { synced: '已同步', conflict: '冲突', error: '失败', unchanged: '无变化' }[s]
}

// ── 原稿 ──────────────────────────────────────────────────────────────────
async function openAddOrigin() {
  const r = await addOrigin()
  if (r.message) message[r.ok ? 'success' : 'warning'](r.message)
}
async function handleRecordVersion(origin: SpecOrigin) {
  const r = await recordVersion(origin.id!)
  if (r.message) message[r.ok ? 'success' : 'info'](r.message)
}
async function handleSync(origin: SpecOrigin) {
  const r = await syncOrigin(origin.id!)
  showReport.value = true
  lastReport.value = r
}
async function syncAll() {
  if (origins.value.length === 0) return
  const merged: SyncReport = { newVersion: null, items: [] }
  for (const o of origins.value) {
    const r = await syncOrigin(o.id!)
    if (r.newVersion) merged.newVersion = r.newVersion
    merged.items.push(...r.items)
  }
  lastReport.value = merged
  showReport.value = true
}
async function handleRemoveOrigin(origin: SpecOrigin) {
  await removeOrigin(origin.id!)
  message.success('已删除原稿及其挂载')
}

/**
 * 原稿路径是否已失效。
 *
 * 挂载与原稿记录会随云同步搬到另一台电脑，diskPath 却是原来那台机器的绝对路径；
 * 选中时探一次，失效就在路径旁亮红标并给出「重新绑定」入口。
 */
const originPathMissing = ref(false)
async function checkOriginPath(origin: SpecOrigin | null) {
  originPathMissing.value = false
  const a = api()
  if (!origin || !a) return
  const probe = await a.probePath(origin.diskPath)
  // 探测是异步的，回来时用户可能已经切到别的原稿
  if (selectedOrigin.value?.id === origin.id) originPathMissing.value = !probe.exists || !probe.isFile
}
watch(
  [() => selectedOrigin.value?.id, () => selectedOrigin.value?.diskPath],
  () => { void checkOriginPath(selectedOrigin.value) },
  { immediate: true }
)
async function handleRebindOrigin(origin: SpecOrigin) {
  const r = await rebindOriginPath(origin.id!)
  if (!r.message) return // 用户取消
  message[r.ok ? 'success' : 'warning'](r.message)
  if (r.ok) void checkOriginPath(origin)
}

// ── 编辑原稿（md-editor-v3，按需加载，不进主包）──────────────────────────
const { isDark } = useTheme()

/**
 * 编辑器模块的加载入口。
 *
 * 单独抽成函数，是为了「预加载」和「异步组件」共用同一个模块 id——
 * 提前 import 一次后，点「编辑原稿」时模块已在内存里，不再等下载与编译。
 */
function loadOriginMarkdownEditor() {
  return import('~/components/spec-sync/OriginMarkdownEditor.vue')
}

const OriginMarkdownEditor = defineAsyncComponent(loadOriginMarkdownEditor)

/**
 * 内容读到位才挂载编辑器，避免先以空内容渲染、随后被覆盖。
 * 挂载后由 KeepAlive 缓存实例，关闭弹窗不再销毁 CodeMirror。
 */
const editReady = ref(false)

const showEditor = ref(false)
const editContent = ref('')
/** 打开时的内容快照，用来判断有没有改动 */
const editBaseline = ref('')
const isSavingOrigin = ref(false)
/** 有未保存修改时，取消要点两次：先变成「确认放弃」，避免手滑丢改动 */
const discardArmed = ref(false)

const editorDirty = computed(() => editContent.value !== editBaseline.value)
const editorTitle = computed(() =>
  selectedOrigin.value ? `编辑原稿 · ${selectedOrigin.value.name}` : '编辑原稿'
)

async function openEditor(origin: SpecOrigin) {
  const a = api()
  if (!a) { message.error('当前环境不支持文件操作'); return }
  try {
    // 先读到位再开弹窗，避免编辑器先以空内容挂载、随后被覆盖
    const { content } = await a.readWithHash(origin.diskPath)
    editContent.value = content
    editBaseline.value = content
    discardArmed.value = false
    showEditor.value = true
    if (!editReady.value) {
      // 首次：等弹窗容器真正可见再挂载编辑器，否则 CodeMirror 会量到 0 宽
      await nextTick()
      editReady.value = true
    }
  } catch (e) {
    message.error(`读取原稿失败：${(e as Error).message}。路径可能已失效，请点「重新绑定」选择本机文件`)
  }
}

function closeEditor() {
  if (editorDirty.value && !discardArmed.value) {
    discardArmed.value = true
    message.warning('还有未保存的修改，再点一次「确认放弃」才会关闭')
    return
  }
  showEditor.value = false
  discardArmed.value = false
}

async function handleSaveOrigin() {
  const origin = selectedOrigin.value
  const a = api()
  if (!origin || origin.id === undefined || !a) return
  if (!editorDirty.value) { showEditor.value = false; return }
  isSavingOrigin.value = true
  try {
    await a.atomicWrite(origin.diskPath, editContent.value)
    editBaseline.value = editContent.value
    // 顺手记一版：否则会出现「磁盘改了、版本历史里没有」的空档
    const r = await recordVersion(origin.id)
    message.success(r.ok ? `已保存，${r.message}` : '已保存到磁盘（内容与最新版相同，未新增版本）')
    showEditor.value = false
    discardArmed.value = false
  } catch (e) {
    message.error(`保存失败：${(e as Error).message}`)
  } finally {
    isSavingOrigin.value = false
  }
}

// ── 挂载 ──────────────────────────────────────────────────────────────────
async function openAddLink(origin: SpecOrigin) {
  const dir = await api()?.selectDirectory()
  if (!dir) return
  const defaultTarget = origin.name
  const input = await promptLinkTarget(dir, defaultTarget)
  if (input === null) return
  const r = await addLink(origin.id!, dir, input || defaultTarget)
  if (r.message) message[r.ok ? 'success' : 'warning'](r.message)
}

/** 挂载目标路径输入：非阻塞弹窗，替代 window.prompt */
function promptLinkTarget(dir: string, defaultTarget: string): Promise<string | null> {
  return new Promise((resolve) => {
    let value = defaultTarget
    let settled = false
    const settle = (result: string | null): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    dialog.create({
      title: '挂载到项目',
      content: () =>
        h('div', [
          h('p', { style: 'margin: 0 0 8px; color: var(--content-secondary)' }, `挂载到项目：${dir}`),
          h(NInput, {
            value,
            placeholder: `项目内文件相对路径（默认：${defaultTarget}）`,
            'onUpdate:value': (next: string) => {
              value = next
            },
          }),
        ]),
      positiveText: '确定',
      negativeText: '取消',
      onPositiveClick: () => settle(value || defaultTarget),
      onNegativeClick: () => settle(null),
      onClose: () => settle(null),
      onMaskClick: () => settle(null),
    })
  })
}
async function handleRemoveLink(link: SpecLink) {
  await removeLink(link.id!)
  message.success('已移除挂载')
}
async function handleRebindLink(link: SpecLink) {
  const r = await rebindLinkPath(link.id!)
  if (!r.message) return // 用户取消
  message[r.ok ? 'success' : 'warning'](r.message)
}

// ── 冲突裁决 ──────────────────────────────────────────────────────────────
const showConflict = ref(false)
const activeLink = ref<SpecLink | null>(null)
const decisions = ref<Record<number, Choice>>({})
const isResolving = ref(false)
const allDecided = computed(() =>
  activeLink.value ? activeLink.value.conflicts.every(c => decisions.value[c.index] !== undefined) : false
)
function openConflict(link: SpecLink) {
  activeLink.value = link
  decisions.value = {}
  showConflict.value = true
}
function setDecision(index: number, choice: Choice) { decisions.value[index] = choice }
async function submitDecisions() {
  if (!activeLink.value) return
  isResolving.value = true
  try {
    const list = Object.entries(decisions.value).map(([k, v]) => ({ index: Number(k), choice: v as Choice }))
    const r = await resolveLinkConflicts(activeLink.value.id!, list)
    message[r.ok ? 'success' : 'warning'](r.message)
    if (r.ok) showConflict.value = false
  } finally { isResolving.value = false }
}

// ── 备份 / 回滚 ───────────────────────────────────────────────────────────
const showBackups = ref(false)
const backupList = ref<{ path: string; mtime: Date }[]>([])
async function openBackups(link: SpecLink) {
  activeLink.value = link
  backupList.value = (await api()?.listBackups(String(link.id))) ?? []
  showBackups.value = true
}
async function handleRollback(backupPath: string) {
  if (!activeLink.value) return
  const r = await rollback(activeLink.value.id!, backupPath)
  message[r.ok ? 'success' : 'warning'](r.message)
  if (r.ok) showBackups.value = false
}

// ── 同步结果 ──────────────────────────────────────────────────────────────
const showReport = ref(false)
const lastReport = ref<SyncReport | null>(null)
</script>

<style scoped>
.spec-page { display: flex; flex-direction: column; height: 100%; min-height: 0; padding: 20px 24px; box-sizing: border-box; }
.spec-page__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex: none; margin-bottom: 16px; }
.spec-page__title { margin: 0 0 4px; font-size: 20px; font-weight: 600; color: var(--content-primary); }
.spec-page__desc { margin: 0; font-size: 13px; color: var(--content-tertiary); }

.spec-workspace { display: flex; flex: 1; min-height: 0; gap: 16px; }

/* 左侧原稿二级菜单 */
.origin-nav { width: 186px; flex: none; display: flex; flex-direction: column; min-height: 0; padding: 8px 6px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); overflow-y: auto; }
.origin-nav__top { padding: 2px 4px 8px; border-bottom: 1px solid var(--border-default); margin-bottom: 8px; }
.origin-nav__collapse { margin-bottom: 6px; }
.origin-nav__heading { display: flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: var(--content-primary); }
.origin-nav__subtitle { margin-top: 4px; font-size: 11px; line-height: 1.4; color: var(--content-tertiary); }
.origin-nav__group { display: flex; align-items: center; gap: 6px; padding: 4px 8px 8px; font-size: 12px; font-weight: 600; color: var(--content-tertiary); }
.origin-nav__group-count { margin-left: auto; font-weight: 400; }
.origin-nav__empty { padding: 16px 8px; font-size: 13px; color: var(--content-tertiary); text-align: center; }
.origin-nav__item { display: flex; align-items: center; gap: 7px; padding: 8px 8px; margin-bottom: 2px; border-radius: var(--radius-small); cursor: pointer; transition: background .15s; }
.origin-nav__item:hover { background: var(--surface-tertiary); }
.origin-nav__item--active { background: var(--accent-soft); color: var(--accent-primary); }
.origin-nav__icon { color: var(--accent-primary); flex: none; }
.origin-nav__name { flex: 1; min-width: 0; font-size: 13px; color: var(--content-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.origin-nav__badge { flex: none; min-width: 18px; height: 18px; padding: 0 5px; line-height: 18px; text-align: center; font-size: 11px; border-radius: 9px; background: var(--surface-tertiary); color: var(--content-secondary); }
.origin-nav__item--active .origin-nav__badge { background: var(--accent-primary); color: #fff; }

/* 右侧详情 */
.origin-detail { flex: 1; min-width: 0; display: flex; flex-direction: column; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); overflow: hidden; }
.origin-detail__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 14px 16px; border-bottom: 1px solid var(--border-default); flex: none; }
.origin-detail__actions { display: flex; align-items: center; gap: 10px; margin-left: auto; flex: none; }
.origin-detail__divider { width: 1px; height: 18px; background: var(--border-default); }
.editor-modal__body { height: min(64vh, 600px); }
.editor-modal__loading { display: flex; align-items: center; justify-content: center; height: 100%; }
.editor-modal__footer { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.editor-modal__hint { font-size: 12px; color: var(--content-tertiary); }
.editor-modal__path { display: block; max-width: 440px; font-size: 12px; color: var(--content-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.origin-detail__meta { min-width: 0; }
.origin-detail__name { margin: 0 0 4px; font-size: 16px; font-weight: 600; color: var(--content-primary); }
.origin-detail__path { font-size: 12px; color: var(--content-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 380px; }
.origin-detail__path-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.origin-detail__table-wrap { flex: 1; min-height: 0; overflow: auto; }
.origin-detail__empty { margin: 48px auto; }

.link-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.link-table th { position: sticky; top: 0; z-index: 1; padding: 10px 14px; text-align: left; font-weight: 600; color: var(--content-secondary); background: var(--surface-tertiary); border-bottom: 1px solid var(--border-default); white-space: nowrap; }
.link-table td { padding: 11px 14px; color: var(--content-primary); border-bottom: 1px solid var(--border-default); vertical-align: middle; }
/* 冲突行用整行底色而不是左侧色条：设计规范禁止用彩色 leading-edge 强调 */
.link-table__row--conflict { background: color-mix(in srgb, var(--warning-color, #f0a020) 12%, transparent); }
.link-table__project { display: flex; align-items: center; gap: 6px; min-width: 0; }
.link-table__project-name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 200px; }
.link-table__target { color: var(--content-tertiary); }
.link-table__time { color: var(--content-tertiary); white-space: nowrap; }
.link-table__count { text-align: left; font-variant-numeric: tabular-nums; }

.report__newver { margin-bottom: 10px; padding: 8px 10px; border-radius: var(--radius-small); background: var(--accent-soft); color: var(--accent-primary); font-size: 13px; }
.report__item { display: flex; align-items: center; gap: 10px; padding: 6px 0; font-size: 13px; border-bottom: 1px solid var(--border-default); }
.report__path { color: var(--content-primary); font-weight: 500; }
.report__msg { color: var(--content-tertiary); }

.conflict-block { padding: 12px; margin-bottom: 12px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); }
.conflict-block__head { font-size: 13px; font-weight: 600; margin-bottom: 8px; color: var(--content-secondary); }
.conflict-block__cols { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.conflict-block__label { font-size: 12px; color: var(--content-tertiary); margin-bottom: 4px; }
.conflict-block__code { margin: 0; padding: 8px; min-height: 48px; max-height: 160px; overflow: auto; font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; border-radius: var(--radius-small); background: var(--surface-tertiary); color: var(--content-primary); }
.conflict-block__choices { margin-top: 10px; }
.backup-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 0; font-size: 13px; color: var(--content-secondary); border-bottom: 1px solid var(--border-default); }
</style>
