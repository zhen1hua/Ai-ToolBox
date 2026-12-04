<template>
  <UiModal :show="show" :title="t(titleKey)" :subtitle="t('dataBackup.scope.subtitle')" width="var(--overlay-width-form)"
    :close-label="t('common.close')" @close="emit('close')">
    <div class="scope-dialog">
      <p class="scope-dialog__intro">{{ t(mode === 'import' ? 'dataBackup.scope.importIntro' : 'dataBackup.scope.backupIntro') }}</p>

      <div class="scope-dialog__groups" role="group" :aria-label="t('dataBackup.scope.groupsLabel')">
        <label v-for="group in groups" :key="group.id" class="scope-dialog__group"
          :class="{ 'scope-dialog__group--disabled': isUnavailable(group.id) }">
          <NCheckbox :checked="isSelected(group.id)" :disabled="isUnavailable(group.id)"
            @update:checked="value => toggle(group.id, value)">
            <span class="scope-dialog__label">{{ t(group.labelKey) }}</span>
            <template v-if="isUnavailable(group.id)">
              <span class="scope-dialog__unavailable">{{ t('dataBackup.scope.notInBackup') }}</span>
            </template>
            <span v-if="group.containsApiKeys" class="ui-tag ui-tag--warning">{{ t('dataBackup.containsApiKeys') }}</span>
          </NCheckbox>
          <span class="scope-dialog__desc">{{ t(group.descriptionKey) }}</span>
        </label>
      </div>

      <UiAlert v-if="selectedHasApiKeys" tone="warning">
        <strong>{{ t('dataManagement.securityWarning') }}</strong> {{ t('dataBackup.scope.apiKeyWarning') }}
      </UiAlert>

      <p v-if="!hasSelection" class="scope-dialog__error" role="alert">{{ t('dataBackup.scope.needOne') }}</p>
    </div>

    <template #footer-start>
      <NButton text size="tiny" @click="selectAll">{{ t('dataBackup.scope.selectAll') }}</NButton>
    </template>
    <template #footer>
      <NButton @click="emit('close')">{{ t('common.cancel') }}</NButton>
      <NButton type="primary" :disabled="!hasSelection" :loading="loading" @click="confirm">
        {{ t(mode === 'import' ? 'dataBackup.scope.importConfirm' : 'dataBackup.scope.backupConfirm') }}
      </NButton>
    </template>
  </UiModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { NButton, NCheckbox } from 'naive-ui';
import UiAlert from '@/components/ui/UiAlert.vue';
import UiModal from '@/components/ui/UiModal.vue';
import {
  BACKUP_GROUP_DEFINITIONS,
  fullBackupScope,
  scopeContainsApiKeys,
  type BackupScope,
  type BackupScopeGroup
} from '@shared/backup-scope';

const props = withDefaults(defineProps<{
  show: boolean;
  /** 备份 = 选择要备份的组（默认全选）；导入 = 选择要导入的组 */
  mode: 'backup' | 'import';
  /** 导入时：备份文件里实际包含的组。不在其中的组显示为禁用 */
  availableScope?: BackupScope;
  loading?: boolean;
}>(), {
  availableScope: undefined,
  loading: false
});

const emit = defineEmits<{
  close: [];
  confirm: [scope: BackupScope];
}>();

const { t } = useI18n();
const groups = BACKUP_GROUP_DEFINITIONS;
const titleKey = computed(() => props.mode === 'import' ? 'dataBackup.scope.importTitle' : 'dataBackup.scope.backupTitle');
const selected = ref<BackupScope>([]);

const isUnavailable = (id: BackupScopeGroup) =>
  props.mode === 'import' && !!props.availableScope && !props.availableScope.includes(id);

const isSelected = (id: BackupScopeGroup) => selected.value.includes(id) && !isUnavailable(id);

// 每次打开时重置：备份默认全选；导入默认全选备份里实际有的组（不在的组禁用）
watch(() => props.show, (show) => {
  if (!show) return;
  const base = props.mode === 'import' && props.availableScope
    ? props.availableScope
    : fullBackupScope();
  selected.value = [...base];
});

const toggle = (id: BackupScopeGroup, value: boolean) => {
  if (isUnavailable(id)) return;
  if (value) {
    if (!selected.value.includes(id)) selected.value = [...selected.value, id];
  } else {
    selected.value = selected.value.filter(item => item !== id);
  }
};

const selectAll = () => {
  selected.value = (props.mode === 'import' && props.availableScope ? props.availableScope : fullBackupScope()).slice();
};

const hasSelection = computed(() => selected.value.length > 0);
const selectedHasApiKeys = computed(() => scopeContainsApiKeys(selected.value));

const confirm = () => {
  if (!hasSelection.value) return;
  emit('confirm', [...selected.value]);
};
</script>

<style scoped>
.scope-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.scope-dialog__intro {
  margin: 0;
  color: var(--content-secondary);
  font-size: var(--font-size-sm);
  line-height: 1.6;
}

.scope-dialog__groups {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.scope-dialog__group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md, 6px);
}

.scope-dialog__group--disabled {
  opacity: 0.55;
}

.scope-dialog__label {
  font-size: var(--font-size-base);
}

.scope-dialog__desc {
  padding-left: 28px;
  color: var(--content-tertiary);
  font-size: var(--font-size-xs);
  line-height: 1.5;
}

.scope-dialog__unavailable {
  margin-left: 6px;
  color: var(--content-tertiary);
  font-size: var(--font-size-xs);
}

.scope-dialog__error {
  margin: 0;
  color: var(--accent-error);
  font-size: var(--font-size-sm);
}
</style>
