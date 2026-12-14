/**
 * 统一提示词模板管理
 * 集中管理所有AI供应商使用的默认提示词模板
 */
import {
  DEFAULT_GENERATION_SYSTEM_PROMPT,
  DEFAULT_GENERATION_USER_PROMPT,
  normalizeCustomSystemPrompt
} from '@shared/ai-default-prompts';

/**
 * 提示词模板类型
 */
export interface PromptTemplate {
  /** 模板名称 */
  name: string;
  /** 模板描述 */
  description: string;
  /** 系统提示词 */
  systemPrompt: string;
  /** 用户提示词模板 */
  userPromptTemplate: string;
  /** 是否启用 */
  enabled: boolean;
}

/**
 * 提示词模板管理器
 */
export class PromptTemplateManager {
  private static instance: PromptTemplateManager;
  private templates = new Map<string, PromptTemplate>();

  private constructor() {
    this.initializeDefaultTemplates();
  }

  /**
   * 获取单例实例
   */
  static getInstance(): PromptTemplateManager {
    if (!PromptTemplateManager.instance) {
      PromptTemplateManager.instance = new PromptTemplateManager();
    }
    return PromptTemplateManager.instance;
  }

  /**
   * 初始化默认模板
   */
  private initializeDefaultTemplates(): void {
    // AI提示词工程师模板
    this.addTemplate({
      name: 'ai-prompt-engineer',
      description: '专业的AI提示词工程师，生成高质量、结构化的AI提示词',
      // 和桌面「系统提示词」弹窗里显示的「默认」是同一段文字（@shared/ai-default-prompts）
      systemPrompt: DEFAULT_GENERATION_SYSTEM_PROMPT,
      userPromptTemplate: DEFAULT_GENERATION_USER_PROMPT,
      enabled: true
    });

    // 通用AI助手模板
    this.addTemplate({
      name: 'general-ai-assistant',
      description: '通用的AI助手，直接回应用户请求',
      systemPrompt: '你是一个有用的AI助手。请直接回应用户的请求。',
      userPromptTemplate: '{topic}',
      enabled: true
    });

    // 调试模式模板
    this.addTemplate({
      name: 'debug-mode',
      description: '调试模式，直接测试用户提供的提示词',
      systemPrompt: '你是一个有用的AI助手。请直接回应用户的请求。',
      userPromptTemplate: '{customPrompt}',
      enabled: true
    });

    // 简化提示词模板
    this.addTemplate({
      name: 'simple-prompt',
      description: '简化模式，当用户已设置系统提示词时使用',
      systemPrompt: '{systemPrompt}',
      userPromptTemplate: '主题：{topic}',
      enabled: true
    });
  }

  /**
   * 添加模板
   */
  addTemplate(template: PromptTemplate): void {
    this.templates.set(template.name, template);
  }

  /**
   * 获取模板
   */
  getTemplate(name: string): PromptTemplate | undefined {
    return this.templates.get(name);
  }

  /**
   * 获取所有模板
   */
  getAllTemplates(): PromptTemplate[] {
    return Array.from(this.templates.values());
  }

  /**
   * 获取启用的模板
   */
  getEnabledTemplates(): PromptTemplate[] {
    return this.getAllTemplates().filter(template => template.enabled);
  }

  /**
   * 根据请求类型选择合适的模板
   *
   * 系统提示词优先级：请求自带 > 配置里保存的 > 模板内置默认。
   * 请求自带的那一路是「角色注入」用的——渲染层把选中的角色正文随请求发下来，
   * 只影响这一次调用，不该去改用户保存的 AI 配置。
   *
   * 试运行的判定只看 customPrompt：原来还看 topic 里是否出现「调试」「请直接回应」，
   * 用户把主题写成「调试登录流程」就会被当成 raw 请求，整段需求被原样发给模型。
   */
  selectTemplate(request: any, config: any): { systemPrompt: string; userPrompt: string } {
    const requestSystemPrompt = typeof request?.systemPrompt === 'string'
      ? request.systemPrompt.trim()
      : '';
    const configSystemPrompt = normalizeCustomSystemPrompt(config?.systemPrompt);
    const effectiveSystemPrompt = requestSystemPrompt || configSystemPrompt;

    const rawPrompt = typeof request?.customPrompt === 'string' ? request.customPrompt : '';
    const isRawRequest = rawPrompt.trim().length > 0;

    let templateName: string;

    if (isRawRequest) {
      templateName = 'debug-mode';
    } else if (effectiveSystemPrompt) {
      templateName = 'simple-prompt';
    } else {
      templateName = 'ai-prompt-engineer';
    }

    const template = this.getTemplate(templateName);
    if (!template) {
      throw new Error(`未找到模板: ${templateName}`);
    }

    return this.renderTemplate(template, request, effectiveSystemPrompt);
  }

  /**
   * 渲染模板
   */
  private renderTemplate(
    template: PromptTemplate,
    request: any,
    effectiveSystemPrompt: string
  ): { systemPrompt: string; userPrompt: string } {
    let systemPrompt = template.systemPrompt;
    let userPrompt = template.userPromptTemplate;

    // 替换系统提示词中的占位符
    if (template.name === 'simple-prompt') {
      systemPrompt = systemPrompt.replace('{systemPrompt}', effectiveSystemPrompt);
    } else if (template.name === 'debug-mode' && effectiveSystemPrompt) {
      // 试运行也要用生效的系统提示词：注入的角色否则会被「你是一个有用的AI助手」盖掉
      systemPrompt = effectiveSystemPrompt;
    }

    // 替换用户提示词中的占位符
    userPrompt = userPrompt
      .replace('{topic}', request?.topic || '')
      .replace('{customPrompt}', request?.customPrompt || request?.topic || '');

    return { systemPrompt, userPrompt };
  }

  /**
   * 获取默认的AI提示词工程师模板
   */
  getDefaultPromptEngineerTemplate(): PromptTemplate {
    return this.getTemplate('ai-prompt-engineer')!;
  }

  /**
   * 获取默认的通用AI助手模板
   */
  getDefaultAssistantTemplate(): PromptTemplate {
    return this.getTemplate('general-ai-assistant')!;
  }

  /**
   * 获取调试模式模板
   */
  getDebugTemplate(): PromptTemplate {
    return this.getTemplate('debug-mode')!;
  }

  /**
   * 获取简化模式模板
   */
  getSimpleTemplate(): PromptTemplate {
    return this.getTemplate('simple-prompt')!;
  }
}

/**
 * 便捷函数：获取提示词模板管理器实例
 */
export function getPromptTemplateManager(): PromptTemplateManager {
  return PromptTemplateManager.getInstance();
}

/**
 * 便捷函数：构建提示词
 */
export function buildPrompts(request: any, config: any): { systemPrompt: string; userPrompt: string } {
  const manager = getPromptTemplateManager();
  return manager.selectTemplate(request, config);
}
