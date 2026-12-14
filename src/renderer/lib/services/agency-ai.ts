/**
 * 角色库翻译用到的 AI 配置（渲染层）
 *
 * 与 GitHub 智能检索共用「用户首选的模型」：角色库没有自己的模型设置，
 * 避免再多一处需要配置的地方。取不到就返回 null，由调用方给出可读提示。
 */
import { api } from '~/lib/api';

export interface AgencyAIModel {
  config: unknown;
  model: string;
}

export async function getAgencyAIModel(): Promise<AgencyAIModel | null> {
  try {
    const cfg = await api.aiConfigs.getPreferred.query();
    if (!cfg) return null;
    const models = Array.isArray(cfg.models) ? cfg.models : [];
    const model = cfg.defaultModel || cfg.customModel || models[0] || '';
    if (!model) return null;
    return { config: cfg, model };
  } catch {
    return null;
  }
}
