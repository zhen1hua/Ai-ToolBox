/**
 * WorkBuddy 技能分类
 *
 * 官方商城（/skill/list 的 categories 字段）与本地已下载技能库（一级目录名）
 * 使用同一套分类标识。这里提供中文名与到 小马过河Ai-ToolBox SkillCategory 的映射。
 */
import type { SkillCategory } from './types/database';

export interface WbCategoryDef {
  /** 官方分类标识（目录名 / 接口值） */
  key: string;
  /** 中文显示名 */
  label: string;
  /** 映射到 小马过河Ai-ToolBox 内置分类 */
  target: SkillCategory;
}

export const WB_CATEGORIES: WbCategoryDef[] = [
  { key: 'productivity-tools', label: '效率工具', target: 'office' },
  { key: 'collaboration', label: '协作沟通', target: 'management' },
  { key: 'business-operations', label: '商业运营', target: 'management' },
  { key: 'content-creation', label: '内容创作', target: 'design' },
  { key: 'development-tools', label: '开发工具', target: 'dev' },
  { key: 'data-analysis', label: '数据分析', target: 'data' },
  { key: 'investment-finance', label: '投资理财', target: 'data' },
  { key: 'education', label: '教育教学', target: 'general' },
  { key: 'education-learning', label: '学习成长', target: 'general' },
  { key: 'knowledge-learning', label: '知识学习', target: 'general' },
  { key: 'health-wellness', label: '健康养生', target: 'general' },
  { key: 'lifestyle-services', label: '生活服务', target: 'general' },
  { key: 'news-information', label: '新闻资讯', target: 'general' },
  { key: 'opc-solo-business', label: '一人公司', target: 'management' },
  { key: 'website-deployment', label: '网站部署', target: 'deploy' },
];

/** 小马过河Ai-ToolBox 内置分类的中文名 */
export const SKILL_CATEGORY_LABELS: Record<SkillCategory, string> = {
  general: '通用',
  office: '办公',
  dev: '开发',
  ai: 'AI',
  data: '数据',
  management: '管理',
  deploy: '部署',
  design: '设计',
  security: '安全',
  meta: '元',
};

const BY_KEY = new Map(WB_CATEGORIES.map((c) => [c.key, c]));
const BY_LABEL = new Map(WB_CATEGORIES.map((c) => [c.label, c]));

/** 分类标识 → 中文名（未知值原样返回） */
export function wbCategoryLabel(key: string | null | undefined): string {
  if (!key) return '';
  return BY_KEY.get(key)?.label ?? key;
}

/** 分类标识/中文名 → 小马过河Ai-ToolBox 分类；未知归为 general */
export function wbCategoryToSkillCategory(key: string | null | undefined): SkillCategory {
  if (!key) return 'general';
  return BY_KEY.get(key)?.target ?? BY_LABEL.get(key)?.target ?? 'general';
}

/** 一组分类标识 → 中文名列表 */
export function wbCategoryLabels(keys: readonly string[] | null | undefined): string[] {
  if (!keys || keys.length === 0) return [];
  return keys.map((k) => wbCategoryLabel(k)).filter((s) => s !== '');
}
