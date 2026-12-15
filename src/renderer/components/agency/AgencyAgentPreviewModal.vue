<!--
  角色正文预览弹窗（纯展示）

  职责边界：只负责把「下载好的草稿」原样摆给用户看，不下载、不写库。
  正文用 <pre> 逐字呈现：这里要做的是让用户核对原文，任何高亮或格式化都会
  让人分不清「上游原文」和「界面加工过的样子」。
-->
<template>
  <NModal
    :show="show"
    preset="card"
    class="preview-modal"
    style="width: 860px; max-width: 92vw"
    :mask-closable="!importing"
    @update:show="(value: boolean) => emit('update:show', value)"
  >
    <template #header>
      <div class="preview-head">
        <div class="preview-head__titles">
          <span class="preview-head__title" :title="displayTitle">{{ displayTitle }}</span>
          <span v-if="displaySubtitle" class="preview-head__subtitle">{{ displaySubtitle }}</span>
        </div>
        <span v-if="translatingTitle" class="preview-head__hint">{{ t('agency.preview.titleTranslating') }}</span>
        <span v-if="agent" class="preview-head__division">{{ divisionName }}</span>
      </div>
    </template>

    <div v-if="agent" class="preview-meta ui-help">
      <span class="ui-mono">{{ agent.path }}</span>
      <span class="preview-meta__sep">·</span>
      <span>{{ formatAgentSize(agent.size) }}</span>
      <span class="preview-meta__sep">·</span>
      <span>{{ languageLabel }}</span>
    </div>

    <!-- 简介：官方中文描述优先，其次本机 AI 译文；两者都没有就不占位置 -->
    <p v-if="displayDescription" class="preview-description">{{ displayDescription }}</p>

    <!-- 已导入：先说清版本关系，再给覆盖入口。覆盖是写操作，按钮不放在这里就没人找得到 -->
    <NAlert v-if="alreadyImported" class="preview-alert" :type="updateAlertType" :bordered="false">
      <div class="preview-update">
        <p class="preview-update__text">{{ updateText }}</p>
        <div v-if="canOverwrite || canBaseline" class="preview-update__actions">
          <NButton v-if="canOverwrite" size="tiny" :loading="updating" @click="emit('overwrite')">
            {{ t('agency.update.overwrite') }}
          </NButton>
          <NButton v-if="canBaseline" size="tiny" :loading="updating" @click="emit('baseline')">
            {{ t('agency.update.baseline') }}
          </NButton>
        </div>
      </div>
      <p class="preview-update__dup">{{ t('agency.preview.alreadyImported') }}</p>
    </NAlert>
    <NAlert v-if="updateError" class="preview-alert" type="error" :bordered="false">
      {{ t('agency.update.failed', { error: updateError }) }}
    </NAlert>
    <NAlert v-if="importError" class="preview-alert" type="error" :bordered="false">
      {{ t('agency.preview.importFailed', { error: importError }) }}
    </NAlert>

    <!-- 本地副本状态：改过才出现，说明「现在看的是本机副本」，并给出历史与还原入口 -->
    <div v-if="overrideVersion > 0 && !editing" class="preview-local">
      <NTag size="tiny" type="warning">{{ t('agency.override.badge', { version: overrideVersion }) }}</NTag>
      <span class="ui-help preview-local__time">{{ overrideSavedLabel }}</span>
      <div class="preview-local__actions">
        <NButton size="tiny" :disabled="savingOverride" @click="emit('open-history')">
          {{ t('agency.override.history', { count: overrideVersionCount }, overrideVersionCount) }}
        </NButton>
        <NButton size="tiny" :disabled="savingOverride" @click="emit('clear-override')">
          {{ t('agency.override.revert') }}
        </NButton>
      </div>
    </div>
    <!-- 副本与上游的关系：副本不会被上游自动覆盖，导入提示词库也不会用副本，两件事都说清 -->
    <div v-if="overrideVersion > 0 && !editing" class="preview-local__notes">
      <p v-if="showUpstreamNotice" class="ui-help preview-local__note">
        {{ t('agency.override.upstreamNote') }}
      </p>
      <p class="ui-help preview-local__note">{{ t('agency.override.localNote') }}</p>
    </div>

    <div class="preview-body">
      <div v-if="loading" class="preview-state">
        <NSpin size="small" />
        <span class="ui-help">{{ t('agency.preview.downloading') }}</span>
      </div>
      <div v-else-if="error" class="preview-state preview-state--error">
        <p class="preview-state__text">{{ error }}</p>
        <NButton size="small" @click="emit('retry')">{{ t('agency.actions.retry') }}</NButton>
      </div>
      <!-- 编辑态：复用「规范同步」那套 md-editor-v3，按需加载，不进主包 -->
      <div v-else-if="editing" class="preview-editor">
        <NAlert v-if="overrideError" class="preview-alert" type="error" :bordered="false">
          {{ overrideError }}
        </NAlert>
        <!-- 编辑器是异步加载的：拉不下来要给重试，而不是让用户对着转圈卡住 -->
        <NAlert v-if="editorError" class="preview-alert" type="warning" :bordered="false">
          {{ t('agency.override.editorFailed') }}
          <NButton size="tiny" quaternary @click="startEdit">{{ t('agency.actions.retry') }}</NButton>
        </NAlert>
        <div v-else class="preview-editor__box">
          <KeepAlive>
            <component
              :is="MarkdownEditor"
              v-if="editorReady"
              v-model="editContent"
              :dark="isDark"
              @save="requestSave"
            />
          </KeepAlive>
          <div v-if="!editorReady" class="preview-state"><NSpin size="small" /></div>
        </div>
        <div class="preview-editor__foot">
          <NInput
            v-model:value="editDescription"
            size="small"
            maxlength="120"
            :placeholder="t('agency.override.descriptionPlaceholder')"
            :input-props="{ 'aria-label': t('agency.override.descriptionLabel') }"
          />
          <span class="ui-help">{{ t('agency.override.editHint') }}</span>
        </div>
      </div>
      <template v-else-if="draft">
        <div v-if="tabs.length > 1" class="preview-switch" role="tablist" :aria-label="t('agency.preview.tabsAria')">
          <button
            v-for="item in tabs"
            :key="item.value"
            type="button"
            role="tab"
            class="preview-switch__item"
            :class="{ 'is-active': tab === item.value }"
            :aria-selected="tab === item.value"
            @click="tab = item.value"
          >
            {{ item.label }}
          </button>
        </div>

        <pre v-if="tab === 'local'" class="preview-content ui-mono">{{ overrideContent }}</pre>
        <pre v-else-if="tab === 'source'" class="preview-content ui-mono">{{ draft.content }}</pre>
        <div v-else class="preview-zh">
          <p class="preview-zh__hint">
            {{ t('agency.preview.note') }}
          </p>

          <div v-if="translating" class="preview-zh__progress">
            <NSpin size="small" />
            <span class="ui-help">{{ t('agency.preview.generating', { progress: translateProgress || t('agency.preview.generatingFallback') }) }}</span>
          </div>

          <NAlert v-if="translateError" class="preview-alert" type="error" :bordered="false">
            {{ translateError }}
          </NAlert>
          <NAlert
            v-if="translateFailedChunks.length"
            class="preview-alert"
            type="warning"
            :bordered="false"
          >
            {{ t('agency.preview.failedChunks', { chunks: failedChunkList }) }}
          </NAlert>

          <NButton
            v-if="!hasTranslation && !translating"
            size="small"
            type="primary"
            @click="emit('translate')"
          >
            {{ t('agency.preview.generate') }}
          </NButton>
          <!-- 失败或部分段落没译好时给一次重试入口，不用关掉弹窗重来 -->
          <NButton
            v-else-if="!translating && (translateError || translateFailedChunks.length)"
            size="small"
            @click="emit('translate')"
          >
            {{ t('agency.preview.retranslate') }}
          </NButton>

          <pre v-if="contentZh" class="preview-content preview-content--zh">{{ contentZh }}</pre>
        </div>
      </template>
    </div>

    <template #footer>
      <div class="preview-foot">
        <span class="ui-help">
          {{ editing ? t('agency.override.footNote') : t('agency.preview.importNote') }}
        </span>
        <div class="preview-foot__actions">
          <template v-if="editing">
            <NButton size="small" :disabled="savingOverride" @click="cancelEdit">{{ t('agency.preview.cancel') }}</NButton>
            <NButton
              size="small"
              type="primary"
              :loading="savingOverride"
              :disabled="!canSave"
              @click="requestSave"
            >
              {{ t('agency.override.save') }}
            </NButton>
          </template>
          <template v-else>
            <NButton size="small" :disabled="!draft || loading" @click="startEdit">
              {{ t('agency.override.edit') }}
            </NButton>
            <NButton size="small" :disabled="importing" @click="emit('update:show', false)">{{ t('agency.preview.cancel') }}</NButton>
            <NButton
              size="small"
              type="primary"
              :loading="importing"
              :disabled="!draft || loading"
              @click="emit('confirm')"
            >
              {{ alreadyImported ? t('agency.preview.importAnyway') : t('agency.preview.import') }}
            </NButton>
          </template>
        </div>
      </div>
    </template>
  </NModal>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { NAlert, NButton, NInput, NModal, NSpin, NTag } from 'naive-ui';
import type { AgencyAgentEntry } from '@shared/agency-agents-catalog';
import type { AgencyPromptDraft } from '@shared/agency-agents-agent';
import type { AgencyUpdateStatus } from '@shared/agency-agents-update';
import { divisionLabelZh, formatAgentSize } from '@shared/agency-agents-group';
import { useTheme } from '~/composables/useTheme';
import { formatFriendlyDate } from '~/lib/utils/date';

const { t, locale } = useI18n();
const { isDark } = useTheme();

const props = withDefaults(defineProps<{
  show: boolean;
  agent: AgencyAgentEntry | null;
  draft: AgencyPromptDraft | null;
  loading: boolean;
  error: string;
  importing: boolean;
  importError: string;
  alreadyImported: boolean;
  /** 与上游的版本关系：unknown / current / upstream-changed / local-edited / both-changed */
  updateStatus?: AgencyUpdateStatus;
  /** 覆盖上游或记录基准进行中 */
  updating?: boolean;
  /** 覆盖 / 记录基准的失败原因 */
  updateError?: string;
  /** 译文视图（只读派生，不参与导入） */
  contentZh?: string;
  /** 标题/简介的中文译文：官方中文名优先，其次是本机已落盘的 AI 译文 */
  titleZh?: string;
  descriptionZh?: string;
  translating?: boolean;
  /** 标题/简介还在翻译，弹窗头部给一个轻提示 */
  translatingTitle?: boolean;
  translateProgress?: string;
  translateError?: string;
  translateFailedChunks?: number[];
  hasTranslation?: boolean;
  /** 本地副本：当前版本号（0 = 没改过，走上游原文） */
  overrideVersion?: number;
  /** 本地副本保留的版本数，用于「修改记录（N）」 */
  overrideVersionCount?: number;
  /** 本地副本最后一次保存时间（ISO），展示时按当前语言格式化 */
  overrideSavedAt?: string;
  /** 本地副本正文；有值就多出一个「本机副本」页签，并作为编辑起点 */
  overrideContent?: string;
  /** 本地副本读写失败的原因，直接摆在编辑区上方，不吞掉 */
  overrideError?: string;
  /** 保存本地副本进行中 */
  savingOverride?: boolean;
}>(), {
  updateStatus: 'unknown',
  updating: false,
  updateError: '',
  contentZh: '',
  titleZh: '',
  descriptionZh: '',
  translating: false,
  translatingTitle: false,
  translateProgress: '',
  translateError: '',
  translateFailedChunks: () => [],
  hasTranslation: false,
  overrideVersion: 0,
  overrideVersionCount: 0,
  overrideSavedAt: '',
  overrideContent: '',
  overrideError: '',
  savingOverride: false,
});
const emit = defineEmits<{
  'update:show': [value: boolean];
  confirm: [];
  retry: [];
  translate: [];
  overwrite: [];
  baseline: [];
  /** 保存到本机副本：内容 + 这次改了什么 */
  'save-override': [payload: { content: string; description: string }];
  /** 打开修改记录 */
  'open-history': [];
  /** 还原上游原文（删除本地副本） */
  'clear-override': [];
}>();

type PreviewTab = 'local' | 'source' | 'zh';

/**
 * 默认页签：有本地副本就看副本（那才是这个角色现在长什么样），否则看上游原文。
 * 译文是阅读用的派生视图，永远不抢默认位置。
 */
const defaultTab = (): PreviewTab => (props.overrideContent ? 'local' : 'source');

const tab = ref<PreviewTab>(defaultTab());

// 换角色时回到默认视图，避免上一个角色的译文残留在新角色的弹窗里
watch(
  () => props.draft?.contentHash,
  () => {
    tab.value = defaultTab();
    editing.value = false;
  }
);
// 副本读回来 / 被清掉时同步默认页签：否则刚存完还停在「上游原文」上，看着像没存上
watch(
  () => props.overrideContent,
  (content) => {
    if (content && tab.value === 'source') tab.value = 'local';
    if (!content && tab.value === 'local') tab.value = 'source';
  }
);
// 中文源没有译文视图：强制停在原文
watch(
  () => props.draft?.sourceLanguage,
  (lang) => { if (lang === 'zh' && tab.value === 'zh') tab.value = defaultTab(); }
);

const translatable = computed(() => props.draft?.sourceLanguage === 'en');

/**
 * 页签按「有什么就显示什么」拼：本机副本 > 上游原文 > 中文译文。
 * 只有一个页签时不显示切换条（原来靠 translatable 判断，现在副本也是可选项）。
 */
const tabs = computed<{ value: PreviewTab; label: string }[]>(() => {
  const list: { value: PreviewTab; label: string }[] = [];
  if (props.overrideContent) list.push({ value: 'local', label: t('agency.override.tabLocal') });
  list.push({ value: 'source', label: t('agency.preview.tabSource') });
  if (translatable.value) list.push({ value: 'zh', label: t('agency.preview.zh') });
  return list;
});

const failedChunkList = computed(() => (
  props.translateFailedChunks.map((index) => index + 1).join('、')
));

// 标题三档：本机/官方中文译文 > 草稿标题（已是中文名优先）> 清单文件名兜底。
// 副标题保留英文原名，方便对照上游。
const displayTitle = computed(
  () => props.titleZh || props.draft?.title || props.agent?.nameFromPath || t('agency.preview.fallbackTitle')
);
const displaySubtitle = computed(() => {
  const english = props.agent?.nameFromPath ?? '';
  return english && english !== displayTitle.value ? english : '';
});
// 简介同理：AI 译文 > 草稿里的描述（官方中文描述或上游英文描述）
const displayDescription = computed(
  () => props.descriptionZh || props.draft?.description || ''
);
const divisionName = computed(() => {
  const entry = props.agent;
  if (!entry) return '';
  return divisionLabelZh(entry.division, entry.division);
});
// 中文源保持中文、不翻译；英文源只入库原文，译文视图留给后续阶段
const languageLabel = computed(() => {
  if (!props.draft) return t('agency.preview.langPending');
  return props.draft.sourceLanguage === 'zh'
    ? t('agency.preview.langZh')
    : t('agency.preview.original');
});

// ─── 与上游的版本关系 ─────────────────────────────────────────────────────
/** 提示条语气：上游变了用警示，一致用成功，无法判断用中性 */
const updateAlertType = computed<'warning' | 'info' | 'success'>(() => {
  if (props.updateStatus === 'upstream-changed' || props.updateStatus === 'both-changed') return 'warning';
  if (props.updateStatus === 'current') return 'success';
  return 'info';
});

const updateText = computed(() => {
  switch (props.updateStatus) {
    case 'upstream-changed': return t('agency.update.upstreamChanged');
    case 'local-edited': return t('agency.update.localEdited');
    case 'both-changed': return t('agency.update.bothChanged');
    case 'current': return t('agency.update.upToDate');
    default: return t('agency.update.unknown');
  }
});

/**
 * 只有「上游确实变了」才给覆盖入口：上游没变时点覆盖，等于拿弹窗里这份
 * 与库里相同的正文重写一遍，白白冲掉用户的变量与历史。
 */
const canOverwrite = computed(
  () => props.alreadyImported
    && (props.updateStatus === 'upstream-changed' || props.updateStatus === 'both-changed')
);

/** 早期导入没有版本锚点，先补记一次基准，之后才谈得上「有没有更新」 */
const canBaseline = computed(() => props.alreadyImported && props.updateStatus === 'unknown');

// ─── 本地副本：就地编辑 ───────────────────────────────────────────────────
/**
 * 编辑复用「规范同步」那套 md-editor-v3（OriginMarkdownEditor）。
 * md-editor-v3 体积不小，走异步加载，不进主包；首次进编辑态时再拉，
 * 拉完标记 editorReady，之后 KeepAlive 会保住编辑器实例。
 */
const loadEditor = () => import('~/components/spec-sync/OriginMarkdownEditor.vue');
const MarkdownEditor = defineAsyncComponent(loadEditor);

const editing = ref(false);
const editorReady = ref(false);
/** 编辑器（md-editor-v3）异步加载失败：给重试，而不是让用户对着转圈 */
const editorError = ref(false);
const editContent = ref('');
const editDescription = ref('');

/** 编辑起点：有副本就从副本改，没有就从上游原文改 */
const currentContent = computed(() => props.overrideContent || props.draft?.content || '');

const overrideSavedLabel = computed(() => (
  props.overrideSavedAt ? formatFriendlyDate(props.overrideSavedAt, locale.value, { withTime: true }) : ''
));

/** 上游也变了时提醒一句：本机副本不会被上游自动覆盖，要不要合入由用户决定 */
const showUpstreamNotice = computed(() => (
  props.overrideVersion > 0
  && (props.updateStatus === 'upstream-changed' || props.updateStatus === 'both-changed')
));

/**
 * 空白正文不许存（等于把角色清空）。
 * 内容没变也允许点：主进程不生成新版本、页面回一句「内容没有变化」，
 * 比把按钮灰掉、让人猜「为什么存不了」更清楚。
 */
const canSave = computed(() => !props.savingOverride && editContent.value.trim().length > 0);

const startEdit = async (): Promise<void> => {
  editContent.value = currentContent.value;
  editDescription.value = '';
  editing.value = true;
  editorError.value = false;
  if (editorReady.value) return;
  // 异步组件与这里共用同一次 import，模块本身只拉一遍
  try {
    await loadEditor();
    editorReady.value = true;
    await nextTick();
  } catch {
    editorError.value = true;
  }
};

const cancelEdit = (): void => {
  editing.value = false;
  editContent.value = '';
  editDescription.value = '';
};

/** 保存交给上层写盘；成功与否由 overrideContent / overrideError 反馈回来 */
const requestSave = (): void => {
  if (!canSave.value) return;
  emit('save-override', { content: editContent.value, description: editDescription.value.trim() });
};

/** 保存成功后由上层调用：退出编辑态，正文留在副本页签上 */
const exitEdit = (): void => { cancelEdit(); };
defineExpose({ exitEdit });

</script>

<style scoped lang="scss">
.preview-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.preview-head__titles {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.preview-head__title {
  overflow: hidden;
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
  color: var(--content-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview-head__subtitle {
  overflow: hidden;
  font-size: var(--font-size-xs);
  color: var(--content-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview-head__division {
  flex: none;
  padding: 2px 8px;
  border-radius: var(--radius-tag);
  background: var(--accent-soft);
  font-size: var(--font-size-xs);
  color: var(--accent-soft-text);
}

.preview-head__hint {
  flex: none;
  font-size: var(--font-size-xs);
  color: var(--content-tertiary);
}

.preview-description {
  margin: 0 0 10px;
  font-size: var(--font-size-sm);
  line-height: var(--line-height-normal);
  color: var(--content-secondary);
}

.preview-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
}

.preview-meta__sep {
  color: var(--content-tertiary);
}

.preview-alert {
  margin-bottom: 10px;
}

/* 本地副本状态条：标签 + 时间靠左，历史/还原靠右，与版本提示条同一套排法 */
.preview-local {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.preview-local__time {
  flex: 1;
  min-width: 0;
}

.preview-local__actions {
  display: flex;
  flex: none;
  gap: 8px;
}

.preview-local__note {
  margin: 0;
}

.preview-local__notes {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 8px;
}

/* 编辑态：编辑器撑满正文区，说明与保存入口压到底部一行 */
.preview-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.preview-editor__box {
  height: 52vh;
  min-height: 260px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-control);
  overflow: hidden;
}

.preview-editor__foot {
  display: flex;
  align-items: center;
  gap: 10px;
}

.preview-editor__foot :deep(.n-input) {
  max-width: 340px;
}

/* 版本提示条：左文右动作，动作不换行挤掉说明文字 */
.preview-update {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.preview-update__text {
  margin: 0;
  line-height: var(--line-height-normal);
}

.preview-update__actions {
  display: flex;
  flex: none;
  gap: 8px;
}

/* 「再导入会多一条」是次要信息，压小压淡，不抢版本提示的位置 */
.preview-update__dup {
  margin: 6px 0 0;
  font-size: var(--font-size-xs);
  line-height: var(--line-height-normal);
  color: var(--content-tertiary);
}

.preview-body {
  min-height: 220px;
}

/* 原文 / 译文切换：分段控件，保持与弹窗内其它控件同一套令牌 */
.preview-switch {
  display: inline-flex;
  gap: 2px;
  margin-bottom: 10px;
  padding: 2px;
  border-radius: var(--radius-control);
  background: var(--surface-secondary);
}

.preview-switch__item {
  padding: 4px 12px;
  border: 0;
  border-radius: var(--radius-small);
  background: transparent;
  font: inherit;
  font-size: var(--font-size-xs);
  color: var(--content-secondary);
  cursor: pointer;
}

.preview-switch__item:hover {
  color: var(--content-primary);
}

.preview-switch__item.is-active {
  background: var(--surface-primary);
  font-weight: var(--font-weight-medium);
  color: var(--content-primary);
}

.preview-switch__item:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.preview-zh {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}

.preview-zh__hint {
  margin: 0;
  font-size: var(--font-size-xs);
  line-height: var(--line-height-normal);
  color: var(--content-tertiary);
}

.preview-zh__progress {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* 译文用正文字体：等宽字体只留给原文核对 */
.preview-content--zh {
  width: 100%;
  font-family: inherit;
}

.preview-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 220px;
  border-radius: var(--radius-control);
  background: var(--surface-secondary);
}

.preview-state__text {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--content-secondary);
}

.preview-content {
  max-height: 52vh;
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  border-radius: var(--radius-control);
  background: var(--surface-secondary);
  font-size: var(--font-size-sm);
  line-height: var(--line-height-normal);
  color: var(--content-secondary);
  /* 正文逐字展示：保留换行与缩进，长行折行而不是横向滚动 */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.preview-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.preview-foot__actions {
  display: flex;
  flex: none;
  gap: 8px;
}
</style>
