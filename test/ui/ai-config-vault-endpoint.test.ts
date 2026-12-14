import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * 「选了密钥库的密钥 → 接口地址按来源校验地址自动填入」的真实接线验证。
 *
 * 这里不测纯函数（那部分在 test/vault-endpoint.test.ts），而是把 composable 真跑起来：
 * 拉密钥库快照 → 选密钥 → 看表单地址与提示位。护栏只有一条：
 * 用户手填/手改过的地址不能被自动值覆盖。
 */

// createI18n 要留真实现：i18n/index.ts 在模块加载时就建实例
vi.mock('vue-i18n', async importOriginal => {
    const actual = await importOriginal<typeof import('vue-i18n')>()
    return { ...actual, useI18n: () => ({ t: (key: string) => key }) }
})
vi.mock('naive-ui', () => ({
    useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
    useDialog: () => ({ warning: vi.fn(), error: vi.fn(), info: vi.fn() }),
}))
vi.mock('@/lib/db', () => ({ databaseService: {} }))

import { useAIConfigEditor } from '@/composables/ai/useAIConfigEditor'

const SNAPSHOT = {
    secrets: [
        { id: 'sec-sensenova', name: '商汤日日新', sourceId: 'src-sensenova' },
        { id: 'sec-zhipu', name: '智谱', sourceId: 'src-zhipu' },
        { id: 'sec-nosource', name: '手工登记', sourceId: 'src-missing' },
    ],
    sources: [
        { id: 'src-sensenova', name: '商汤日日新', probeUrl: 'https://token.sensenova.cn/v1/models' },
        { id: 'src-zhipu', name: '智谱 AI', probeUrl: 'https://open.bigmodel.cn/api/paas/v4/models' },
    ],
}

const mountEditor = () => useAIConfigEditor(() => undefined)

beforeEach(() => {
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
        vault: { snapshot: vi.fn(async () => SNAPSHOT) },
        ai: {},
    }
})

describe('选密钥后自动填入接口地址', () => {
    it('按密钥来源的校验地址推导，并标记「已自动填入」', async () => {
        const editor = mountEditor()
        editor.openCreate()
        // 新建时地址栏是服务商内置默认值（OpenAI 官方），不是用户填的
        expect(editor.formData.baseURL).toBe('https://api.openai.com/v1')

        await editor.openVaultPicker()
        editor.selectVaultSecret('sec-sensenova')

        expect(editor.formData.baseURL).toBe('https://token.sensenova.cn/v1')
        expect(editor.vaultEndpointAutofilled.value).toBe(true)
        expect(editor.formData.apiKey).toBe('')
        expect(editor.pickingVault.value).toBe(false)
    })

    it('换成另一条密钥时跟随更新（地址仍是上次自动填的值）', async () => {
        const editor = mountEditor()
        editor.openCreate()
        await editor.openVaultPicker()
        editor.selectVaultSecret('sec-sensenova')
        editor.selectVaultSecret('sec-zhipu')

        expect(editor.formData.baseURL).toBe('https://open.bigmodel.cn/api/paas/v4')
        expect(editor.vaultEndpointAutofilled.value).toBe(true)
    })

    it('用户手改过地址后不再覆盖，提示位收起', async () => {
        const editor = mountEditor()
        editor.openCreate()
        await editor.openVaultPicker()
        editor.selectVaultSecret('sec-sensenova')
        editor.formData.baseURL = 'https://token.sensenova.cn/v2'
        expect(editor.vaultEndpointAutofilled.value).toBe(false)

        editor.selectVaultSecret('sec-zhipu')
        expect(editor.formData.baseURL).toBe('https://token.sensenova.cn/v2')
    })

    it('来源缺失或校验地址是模板时不写地址，也不标记', async () => {
        const editor = mountEditor()
        editor.openCreate()
        await editor.openVaultPicker()
        editor.selectVaultSecret('sec-nosource')

        // 推导不出就先留着默认值，界面不出「已自动填入」提示
        expect(editor.formData.baseURL).toBe('https://api.openai.com/v1')
        expect(editor.vaultEndpointAutofilled.value).toBe(false)
    })

    it('解除引用后地址留着（用户可能想继续用这个接口地址）', async () => {
        const editor = mountEditor()
        editor.openCreate()
        await editor.openVaultPicker()
        editor.selectVaultSecret('sec-sensenova')
        editor.clearVaultSecret()

        expect(editor.formData.vaultSecretId).toBe('')
        expect(editor.formData.baseURL).toBe('https://token.sensenova.cn/v1')
    })

    it('向导里把「已自动填入」提示挂在地址输入框下', () => {
        const wizard = readFileSync('src/renderer/components/models/ModelConfigWizard.vue', 'utf8')
        expect(wizard).toContain('v-if="vaultEndpointAutofilled"')
        expect(wizard).toContain("t('aiConfig.workspace.vaultEndpointFilled')")
    })
})
