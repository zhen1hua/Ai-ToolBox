import { ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// 角色注入：把角色库里的角色正文作为「试运行」的系统提示词随请求下发。
// 只影响试运行，改写建议 / 生成标题仍走默认系统提示词。

const mocks = vi.hoisted(() => ({
  streamGeneration: vi.fn(),
  listPromptRoles: vi.fn(),
  readPromptRoleContent: vi.fn(),
  recordGeneration: vi.fn(),
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('naive-ui', () => ({
  useMessage: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}))
vi.mock('@/lib/api', () => ({
  api: {
    aiGenerationHistory: {
      create: { mutate: (...args: unknown[]) => mocks.recordGeneration(...args) },
    },
  },
}))
vi.mock('@/lib/utils/ai-request', () => {
  class GenerationStoppedError extends Error {}
  return {
    GenerationStoppedError,
    streamGeneration: (...args: unknown[]) => mocks.streamGeneration(...args),
    stopGeneration: async () => undefined,
  }
})
vi.mock('@/composables/prompt/useAIModels', () => ({
  useAIModels: () => ({ selected: ref({ config: { configId: 'cfg' }, model: 'model-a' }) }),
}))
vi.mock('@/lib/services/prompt-role.service', () => ({
  listPromptRoles: (...args: unknown[]) => mocks.listPromptRoles(...args),
  readPromptRoleContent: (...args: unknown[]) => mocks.readPromptRoleContent(...args),
}))

const { usePromptAISession } = await import('@/composables/prompt/usePromptAISession')

const source = {
  content: () => '请帮我把这段周报整理成三条要点。',
  rendered: () => '请帮我把这段周报整理成三条要点。',
  title: () => '周报整理',
}

/** 取出 streamGeneration 收到的请求参数 */
function requestOf(callIndex = 0) {
  return mocks.streamGeneration.mock.calls[callIndex][0] as Record<string, unknown>
}

beforeEach(() => {
  mocks.streamGeneration.mockReset()
  mocks.listPromptRoles.mockReset()
  mocks.readPromptRoleContent.mockReset()
  mocks.recordGeneration.mockReset()

  mocks.streamGeneration.mockResolvedValue({ generatedPrompt: '整理结果' })
  mocks.recordGeneration.mockResolvedValue(undefined)
  mocks.listPromptRoles.mockResolvedValue([{ id: 7, title: '学术人类学家' }])
  mocks.readPromptRoleContent.mockResolvedValue('你是一名人类学家，只做田野观察记录。')
})

describe('角色注入 - 角色候选', () => {
  it('lists imported roles for the picker', async () => {
    const session = usePromptAISession(source)
    await session.loadRoles()

    expect(session.roleOptions.value).toEqual([{ id: 7, title: '学术人类学家' }])
    expect(session.rolesLoading.value).toBe(false)
  })

  it('keeps the picker empty when reading the library fails', async () => {
    mocks.listPromptRoles.mockRejectedValue(new Error('库读不出来'))
    const session = usePromptAISession(source)
    await session.loadRoles()

    expect(session.roleOptions.value).toEqual([])
  })
})

describe('角色注入 - 试运行', () => {
  it('sends no systemPrompt when no role is selected', async () => {
    const session = usePromptAISession(source)
    await session.run()

    // 不传这个字段，让主进程按「配置里的系统提示词 > 模板默认」处理
    expect('systemPrompt' in requestOf()).toBe(false)
  })

  it('sends the role body as systemPrompt when a role is selected', async () => {
    const session = usePromptAISession(source)
    session.setRole(7)
    await session.run()

    expect(requestOf().systemPrompt).toBe('你是一名人类学家，只做田野观察记录。');
    // 注入的是系统提示词，用户提示词仍是提示词正文
    expect(requestOf().prompt).toContain('请帮我把这段周报整理成三条要点')
  })

  it('falls back to no role when the role body is blank', async () => {
    mocks.readPromptRoleContent.mockResolvedValue('   \n  ')
    const session = usePromptAISession(source)
    session.setRole(7)
    await session.run()

    // 空正文当成没人设，不能把空字符串当系统提示词发下去
    expect('systemPrompt' in requestOf()).toBe(false)
  })

  it('falls back to no role when the role was deleted from the library', async () => {
    mocks.readPromptRoleContent.mockRejectedValue(new Error('记录不存在'))
    const session = usePromptAISession(source)
    session.setRole(7)
    await session.run()

    expect('systemPrompt' in requestOf()).toBe(false)
    // 角色读不到不该阻断试运行
    expect(mocks.streamGeneration).toHaveBeenCalledTimes(1)
  })

  it('does not inject the role into rewriting requests', async () => {
    const session = usePromptAISession(source)
    session.setRole(7)
    await session.optimize({ id: 'x', name: '精简', prompt: '{{content}}' } as never)

    // 改写是把提示词本身改好，掺进角色人设会污染结果
    expect('systemPrompt' in requestOf()).toBe(false)
  })

  it('reuses the cached role body across runs', async () => {
    const session = usePromptAISession(source)
    session.setRole(7)
    await session.run()
    await session.run()

    // 选角色时读一次、运行时最多补一次，不该每次试运行都读库
    expect(mocks.readPromptRoleContent.mock.calls.length).toBeLessThanOrEqual(2)
  })
})
