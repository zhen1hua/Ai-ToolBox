import { describe, it, expect } from 'vitest'
import { deriveBaseURLFromProbeUrl, shouldApplyDerivedEndpoint } from '~/lib/utils/vault-endpoint'

/**
 * 校验地址 → 接口地址的推导。
 * 这些样例全部取自项目内置来源（vault.json 的 sources[].probeUrl），
 * 改动规则时如果这里挂了，说明真实平台的自动填充会填错。
 */
describe('deriveBaseURLFromProbeUrl', () => {
    it('官方形态：/v1/models 只剥资源段，保留版本段', () => {
        expect(deriveBaseURLFromProbeUrl('https://api.openai.com/v1/models')).toBe('https://api.openai.com/v1')
        expect(deriveBaseURLFromProbeUrl('https://open.bigmodel.cn/api/paas/v4/models'))
            .toBe('https://open.bigmodel.cn/api/paas/v4')
        expect(deriveBaseURLFromProbeUrl('https://ark.cn-beijing.volces.com/api/v3/models'))
            .toBe('https://ark.cn-beijing.volces.com/api/v3')
        // 阿里云的兼容入口带路径前缀，同样要保留
        expect(deriveBaseURLFromProbeUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/models'))
            .toBe('https://dashscope.aliyuncs.com/compatible-mode/v1')
        // 用户实际遇到的那条：引用「商汤日日新-密钥」后地址应自动变成这个
        expect(deriveBaseURLFromProbeUrl('https://token.sensenova.cn/v1/models'))
            .toBe('https://token.sensenova.cn/v1')
    })

    it('余额类校验接口：/user/balance 与 /users/me/balance 都要去掉', () => {
        expect(deriveBaseURLFromProbeUrl('https://api.deepseek.com/user/balance')).toBe('https://api.deepseek.com')
        expect(deriveBaseURLFromProbeUrl('https://api.moonshot.cn/v1/users/me/balance'))
            .toBe('https://api.moonshot.cn/v1')
    })

    it('丢弃 query，{key} 只对校验接口有意义', () => {
        expect(deriveBaseURLFromProbeUrl('https://generativelanguage.googleapis.com/v1beta/models?key={key}'))
            .toBe('https://generativelanguage.googleapis.com/v1beta')
    })

    it('path 里含占位符时整条视为模板，不产出地址', () => {
        expect(deriveBaseURLFromProbeUrl('https://api.example.com/v1/models/{key}')).toBe('')
    })

    it('没有资源尾段时原样返回（不做猜测性拼接）', () => {
        expect(deriveBaseURLFromProbeUrl('https://token.sensenova.cn/v1')).toBe('https://token.sensenova.cn/v1')
        expect(deriveBaseURLFromProbeUrl('https://api.example.com')).toBe('https://api.example.com')
        expect(deriveBaseURLFromProbeUrl('https://api.example.com/')).toBe('https://api.example.com')
    })

    it('大小写不敏感，去掉末尾多余斜杠', () => {
        expect(deriveBaseURLFromProbeUrl('https://API.OpenAI.com/v1/MODELS/')).toBe('https://api.openai.com/v1')
    })

    it('空值或非法地址返回空串，交给调用方保留原输入', () => {
        expect(deriveBaseURLFromProbeUrl()).toBe('')
        expect(deriveBaseURLFromProbeUrl('')).toBe('')
        expect(deriveBaseURLFromProbeUrl('   ')).toBe('')
        expect(deriveBaseURLFromProbeUrl('not-a-url')).toBe('')
        expect(deriveBaseURLFromProbeUrl('ftp://api.example.com/v1/models')).toBe('')
    })
})

/** 选中密钥后要不要覆盖地址栏：动手改之前先看这三条，否则会悄悄改掉用户手填的正式地址 */
describe('shouldApplyDerivedEndpoint', () => {
    it('地址为空时填入', () => {
        expect(shouldApplyDerivedEndpoint('', '', 'https://api.openai.com/v1')).toBe(true)
        expect(shouldApplyDerivedEndpoint('   ', '', 'https://api.openai.com/v1')).toBe(true)
    })

    it('当前值就是上次自动填的：换密钥跟着换', () => {
        expect(shouldApplyDerivedEndpoint('https://api.openai.com/v1', 'https://api.openai.com/v1', 'https://api.deepseek.com'))
            .toBe(true)
    })

    it('用户手填/手改过的地址不覆盖', () => {
        expect(shouldApplyDerivedEndpoint('https://my-gateway.example.com/v1', 'https://api.openai.com/v1', 'https://api.deepseek.com'))
            .toBe(false)
    })

    it('推导不出地址时一律不覆盖', () => {
        expect(shouldApplyDerivedEndpoint('', '', '')).toBe(false)
        expect(shouldApplyDerivedEndpoint('https://api.openai.com/v1', 'https://api.openai.com/v1', '')).toBe(false)
    })

    it('只是服务商内置默认地址时照样覆盖（换了平台的密钥，地址得跟密钥走）', () => {
        const defaults = ['https://api.openai.com/v1']
        expect(shouldApplyDerivedEndpoint('https://api.openai.com/v1', '', 'https://token.sensenova.cn/v1', defaults))
            .toBe(true)
        // 尾斜杠不影响判定
        expect(shouldApplyDerivedEndpoint('https://api.openai.com/v1/', '', 'https://token.sensenova.cn/v1', defaults))
            .toBe(true)
        // 用户手填的地址不在默认列表里，仍然不动
        expect(shouldApplyDerivedEndpoint('https://my-gateway.example.com/v1', '', 'https://token.sensenova.cn/v1', defaults))
            .toBe(false)
    })
})
