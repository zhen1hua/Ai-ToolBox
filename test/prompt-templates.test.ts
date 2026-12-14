import { describe, expect, it } from 'vitest';
import { DEFAULT_GENERATION_SYSTEM_PROMPT } from '@shared/ai-default-prompts';
import { getPromptTemplateManager } from '../src/main/ai/providers/prompt-templates';

const manager = getPromptTemplateManager();

/** 试运行（raw）请求：渲染层把要执行的提示词放在 customPrompt 里 */
function rawRequest(customPrompt: string, overrides: Record<string, unknown> = {}) {
  return { topic: customPrompt, customPrompt, ...overrides };
}

/** 按需求生成提示词的请求：topic 是需求描述，不带 customPrompt */
function generateRequest(topic: string, overrides: Record<string, unknown> = {}) {
  return { topic, ...overrides };
}

describe('提示词模板选择 - 试运行与生成的判定', () => {
  it('treats a request with customPrompt as raw and sends it verbatim', () => {
    const rendered = manager.selectTemplate(rawRequest('把这段文字翻成英文：你好'), { systemPrompt: '' });

    expect(rendered.userPrompt).toBe('把这段文字翻成英文：你好');
    // 没注入角色、配置也没自定义时，试运行沿用「直接回应用户」的助手人设
    expect(rendered.systemPrompt).toBe('你是一个有用的AI助手。请直接回应用户的请求。');
  });

  it('does not mistake a topic containing 调试 for a raw request', () => {
    const rendered = manager.selectTemplate(generateRequest('帮我调试登录流程的提示词'), { systemPrompt: '' });

    // 主题里出现「调试」不该让整段需求被原样发给模型
    expect(rendered.userPrompt).toContain('主题：帮我调试登录流程的提示词');
    expect(rendered.systemPrompt).toBe(DEFAULT_GENERATION_SYSTEM_PROMPT);
  });

  it('also ignores the old 请直接回应 keyword', () => {
    const rendered = manager.selectTemplate(generateRequest('请直接回应客户的退款要求'), { systemPrompt: '' });

    expect(rendered.userPrompt).toContain('主题：请直接回应客户的退款要求');
    expect(rendered.systemPrompt).toBe(DEFAULT_GENERATION_SYSTEM_PROMPT);
  });

  it('does not treat a whitespace-only customPrompt as raw', () => {
    const rendered = manager.selectTemplate({ topic: '写一个周报模板', customPrompt: '   ' }, { systemPrompt: '' });

    expect(rendered.userPrompt).toContain('主题：写一个周报模板');
    expect(rendered.systemPrompt).toBe(DEFAULT_GENERATION_SYSTEM_PROMPT);
  });
});

describe('提示词模板选择 - 系统提示词优先级', () => {
  it('lets the injected role override the built-in assistant prompt in raw mode', () => {
    const rendered = manager.selectTemplate(
      rawRequest('评审这段代码', { systemPrompt: '你是资深代码评审员，只看正确性和安全性。' }),
      { systemPrompt: '' }
    );

    // 角色注入随请求下发，试运行时必须生效，不能被模板默认话术盖掉
    expect(rendered.systemPrompt).toBe('你是资深代码评审员，只看正确性和安全性。');
    expect(rendered.userPrompt).toBe('评审这段代码');
  });

  it('lets the configured systemPrompt apply to raw mode as well', () => {
    const rendered = manager.selectTemplate(rawRequest('评审这段代码'), {
      systemPrompt: '你是一名严格的架构师。',
    });

    expect(rendered.systemPrompt).toBe('你是一名严格的架构师。');
  });

  it('prefers the request systemPrompt over the configured one', () => {
    const rendered = manager.selectTemplate(
      rawRequest('评审这段代码', { systemPrompt: '你是代码评审员。' }),
      { systemPrompt: '你是一名严格的架构师。' }
    );

    expect(rendered.systemPrompt).toBe('你是代码评审员。');
  });

  it('falls back to the configured systemPrompt when the request has none', () => {
    const rendered = manager.selectTemplate(generateRequest('写一个客服话术提示词'), {
      systemPrompt: '你是一名严格的架构师。',
    });

    expect(rendered.systemPrompt).toBe('你是一名严格的架构师。');
    // 生成模式下需求仍然走 {topic}
    expect(rendered.userPrompt).toContain('主题：写一个客服话术提示词');
  });

  it('uses the request systemPrompt for generation when the config has none', () => {
    const rendered = manager.selectTemplate(
      generateRequest('写一个客服话术提示词', { systemPrompt: '你是客服培训师。' }),
      { systemPrompt: '' }
    );

    expect(rendered.systemPrompt).toBe('你是客服培训师。');
  });

  it('treats a config systemPrompt identical to the built-in default as unset', () => {
    // 「重置为默认」后保存的是同一段文字，此时应继续走提示词工程师模板
    const rendered = manager.selectTemplate(generateRequest('写一个周报模板'), {
      systemPrompt: DEFAULT_GENERATION_SYSTEM_PROMPT,
    });

    expect(rendered.systemPrompt).toBe(DEFAULT_GENERATION_SYSTEM_PROMPT);
    expect(rendered.userPrompt).toContain('主题：写一个周报模板');
  });

  it('ignores blank request systemPrompt instead of blanking the config one', () => {
    const rendered = manager.selectTemplate(rawRequest('评审这段代码', { systemPrompt: '   ' }), {
      systemPrompt: '你是一名严格的架构师。',
    });

    expect(rendered.systemPrompt).toBe('你是一名严格的架构师。');
  });
});
