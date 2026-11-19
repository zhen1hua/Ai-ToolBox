<template>
    <UiPanel title="GitHub 访问令牌" description="配置后，GitHub 项目搜索的配额从 10 次/分钟提升到 30 次/分钟。">
        <div class="github-token-settings__row">
            <NInput v-model:value="token" type="password" show-password-on="click" clearable
                placeholder="ghp_... 或 github_pat_..." class="github-token-settings__input"
                @keyup.enter="save" />
            <NButton type="primary" :loading="saving" @click="save">保存</NButton>
            <a class="github-token-settings__link" title="在系统默认浏览器中打开 GitHub Token 申请页"
                @click.prevent="openApply">去申请</a>
        </div>
        <p class="ui-help github-token-settings__hint">
            申请时无需勾选任何权限（公开仓库搜索用匿名权限即可）。令牌仅保存在本机数据库，不会上传到云端。
        </p>
    </UiPanel>
</template>

<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { NButton, NInput, useMessage } from 'naive-ui'
import { api } from '~/lib/api'

const message = useMessage()
const token = ref('')
const saving = ref(false)

onMounted(async () => {
    try {
        const v = await api.settingValues.string.get.query({ key: 'github.token' })
        token.value = v || ''
    } catch { /* 读取失败时保持空值 */ }
})

async function save(): Promise<void> {
    saving.value = true
    try {
        await api.settingValues.string.set.mutate({
            key: 'github.token',
            value: token.value.trim(),
            description: 'GitHub Access Token',
        })
        message.success('Token 已保存')
    } catch (e) {
        message.error(e instanceof Error ? e.message : '保存失败')
    } finally {
        saving.value = false
    }
}

function openApply(): void {
    window.electronAPI?.shell?.openExternal('https://github.com/settings/tokens')
}
</script>

<style scoped>
.github-token-settings__row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
}

.github-token-settings__input {
    width: 320px;
    max-width: 100%;
}

.github-token-settings__link {
    font-size: 13px;
    color: var(--accent-primary);
    cursor: pointer;
    text-decoration: none;
}

.github-token-settings__link:hover {
    text-decoration: underline;
}

.github-token-settings__hint {
    margin: 8px 0 0;
}
</style>
