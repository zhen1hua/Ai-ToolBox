// 把 demo-data.mjs 里的「写作态」数据整理成可以直接注入页面的 payload：
// 分配 uuid、把相对时间换算成具体时间、把图片读成 data URL、生成使用记录正文。

import fs from 'node:fs';
import path from 'node:path';
import {
  DEMO_AI_CONFIGS,
  DEMO_AI_HISTORY,
  DEMO_CATEGORIES,
  DEMO_HISTORIES,
  DEMO_IMAGES,
  DEMO_PROMPTS,
  DEMO_USAGES,
} from '../demo-data.mjs';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const daysAgo = (now, days, hour = 10, minute = 0) => {
  const date = new Date(now.getTime() - days * DAY);
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
};

const hoursAgo = (now, hours) => new Date(now.getTime() - hours * HOUR).toISOString();

/** 把 {{变量}} / {{ 变量 }} 换成填写值；Jinja 的 {% %} 块原样保留，只作展示用 */
const fillContent = (content, values) => content.replace(
  /\{\{\s*([^{}\s:]+)\s*\}\}/g,
  (match, name) => (name in values ? String(values[name]) : match),
);

const MIME_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

function readImageDataUrls(imageDir) {
  const result = {};
  if (!imageDir || !fs.existsSync(imageDir)) return result;
  for (const [promptUuid, files] of Object.entries(DEMO_IMAGES)) {
    const dataUrls = [];
    for (const file of files) {
      const fullPath = path.join(imageDir, file);
      if (!fs.existsSync(fullPath)) continue;
      const mime = MIME_BY_EXT[path.extname(file).toLowerCase()] || 'image/jpeg';
      dataUrls.push(`data:${mime};base64,${fs.readFileSync(fullPath).toString('base64')}`);
    }
    if (dataUrls.length) result[promptUuid] = dataUrls;
  }
  return result;
}

export function buildDemoPayload({ now = new Date(), imageDir = null } = {}) {
  const categoryUuidByKey = {};
  const categories = DEMO_CATEGORIES.map((category, index) => {
    const uuid = `demo-c-${category.key}`;
    categoryUuidByKey[category.key] = uuid;
    return {
      key: category.key,
      uuid,
      name: category.name,
      row: {
        description: category.description,
        color: category.color,
        isActive: true,
        sortOrder: index + 1,
        createdAt: daysAgo(now, 120 - index * 8),
        updatedAt: daysAgo(now, 30 - index * 3),
      },
    };
  });

  const historyCountByPrompt = (uuid) => DEMO_HISTORIES.filter((row) => row[0] === uuid).length;

  // 每条提示词最近一次使用时间，用来填 lastUsedAt（「最近使用」排序需要）
  const lastUsedByPrompt = {};
  for (const [uuid, hours] of DEMO_USAGES) {
    const date = hoursAgo(now, hours);
    if (!lastUsedByPrompt[uuid] || date > lastUsedByPrompt[uuid]) lastUsedByPrompt[uuid] = date;
  }

  const prompts = DEMO_PROMPTS.map((row) => {
    const [uuid, title, description, categoryKey, tags, isFavorite, useCount, isJinjaTemplate, content, , created, updated] = row;
    return {
      uuid,
      title,
      categoryKey,
      row: {
        title,
        description,
        tags,
        isFavorite,
        useCount,
        isJinjaTemplate,
        content,
        version: historyCountByPrompt(uuid) + 1,
        isActive: true,
        createdAt: daysAgo(now, created, 21, 40),
        updatedAt: daysAgo(now, updated, 11, 20),
        ...(lastUsedByPrompt[uuid] ? { lastUsedAt: lastUsedByPrompt[uuid] } : {}),
      },
    };
  });

  const promptByUuid = new Map(prompts.map((prompt) => [prompt.uuid, prompt]));

  // 变量：全局顺序编号，保证 uuid 唯一
  const variables = [];
  let variableIndex = 0;
  for (const row of DEMO_PROMPTS) {
    const [uuid, , , , , , , , , variableList = []] = row;
    variableList.forEach((variable, index) => {
      variableIndex += 1;
      variables.push({
        uuid: `demo-v-${String(variableIndex).padStart(3, '0')}`,
        promptUuid: uuid,
        row: {
          name: variable.name,
          type: variable.type,
          placeholder: variable.placeholder,
          defaultValue: variable.defaultValue,
          required: variable.required !== false,
          options: variable.options,
          sortOrder: index + 1,
          createdAt: promptByUuid.get(uuid).row.createdAt,
          updatedAt: promptByUuid.get(uuid).row.updatedAt,
        },
      });
    });
  }

  const histories = DEMO_HISTORIES.map(([promptUuid, version, days, changeDescription, content]) => {
    const prompt = promptByUuid.get(promptUuid);
    const promptVariables = variables
      .filter((variable) => variable.promptUuid === promptUuid)
      .map((variable) => ({ ...variable.row, uuid: variable.uuid }));
    return {
      uuid: `demo-h-${promptUuid}-${version}`,
      promptUuid,
      row: {
        title: prompt.title,
        content,
        description: prompt.row.description,
        tags: JSON.stringify(prompt.row.tags),
        variables: JSON.stringify(promptVariables),
        isJinjaTemplate: prompt.row.isJinjaTemplate,
        version,
        changeDescription,
        createdAt: daysAgo(now, days, 22, 5),
      },
    };
  });

  const aiConfigs = DEMO_AI_CONFIGS.map((config) => {
    const { created, updated, ...rest } = config;
    return {
      uuid: `demo-ai-${config.configId}`,
      configId: config.configId,
      row: {
        ...rest,
        createdAt: daysAgo(now, created),
        updatedAt: daysAgo(now, updated),
      },
    };
  });

  const aiHistory = DEMO_AI_HISTORY.map(([topic, configId, model, days, generatedPrompt], index) => ({
    uuid: `demo-aih-${index + 1}`,
    historyId: `demo-history-${index + 1}`,
    row: {
      topic,
      configId,
      model,
      generatedPrompt,
      temperature: 0.6,
      maxTokens: 4096,
      status: 'success',
      createdAt: daysAgo(now, days, 20, 30),
    },
  }));

  const usages = DEMO_USAGES.map(([promptUuid, hours, values]) => ({
    promptUuid,
    date: hoursAgo(now, hours),
    content: fillContent(promptByUuid.get(promptUuid).row.content, values),
    variables: values,
  }));

  return {
    generatedAt: now.toISOString(),
    categories,
    prompts,
    variables,
    histories,
    aiConfigs,
    aiHistory,
    usages,
    images: readImageDataUrls(imageDir),
  };
}

export const DEMO_SUMMARY_TEXT = {
  categories: DEMO_CATEGORIES.length,
  prompts: DEMO_PROMPTS.length,
  variables: DEMO_PROMPTS.reduce((total, row) => total + (row[9] || []).length, 0),
  histories: DEMO_HISTORIES.length,
  usages: DEMO_USAGES.length,
  images: Object.values(DEMO_IMAGES).reduce((total, files) => total + files.length, 0),
};
