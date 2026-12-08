/**
 * 应用内「示例数据」的导入与清除。
 *
 * 逻辑与 scripts/demo/lib/page-inject.js / page-remove.js 完全一致——那套是外部 CDP
 * 注入用的，这里搬到渲染进程，让设置页可以一键导入、一键清除，不必再跑命令行。
 *
 * 三条硬约定：
 * 1. 示例记录的 uuid 一律以 `demo-` 开头，清除只认这个前缀，用户自己的数据不会被误删；
 * 2. 库里已经有 AI 配置时不写示例配置，避免把用户的首选模型改掉；
 * 3. 清除不写同步删除标记——示例数据本来就没有云端副本，写标记反而会去删真实数据。
 */
import { buildDemoPayload, DEMO_SUMMARY_TEXT } from '@shared/demo/payload';

const DB_NAME = 'XiaomaGuoheDB';
const UUID_PREFIX = 'demo-';
const REQUIRED_STORES = ['categories', 'prompts', 'promptVariables', 'promptHistories', 'settings'];
const ALL_STORES = [
  'categories',
  'prompts',
  'promptVariables',
  'promptHistories',
  'ai_configs',
  'ai_generation_history',
];

export const DEMO_DATA_SUMMARY = DEMO_SUMMARY_TEXT;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const req = (request: IDBRequest): Promise<any> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('数据库被其它窗口占用'));
  });
}

/** 应用刚启动时建表可能还没完成，这里重试到表齐为止 */
async function openReadyDb(): Promise<IDBDatabase> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      const db = await openDb();
      const missing = REQUIRED_STORES.filter(name => !db.objectStoreNames.contains(name));
      if (!missing.length) return db;
      db.close();
      lastError = new Error(`数据表还没建好：${missing.join(', ')}`);
    } catch (error) {
      lastError = error as Error;
    }
    await sleep(800);
  }
  throw new Error(`打不开数据库：${lastError?.message || '未知原因'}`);
}

const isDemoRecord = (record: any) =>
  typeof record?.uuid === 'string' && record.uuid.startsWith(UUID_PREFIX);

/** 库里有没有示例数据（用于决定按钮显示「导入」还是「清除」） */
export async function hasDemoData(): Promise<boolean> {
  const db = await openReadyDb();
  try {
    for (const store of ['categories', 'prompts', 'promptHistories']) {
      const records = await req(db.transaction(store).objectStore(store).getAll());
      if (records.some(isDemoRecord)) return true;
    }
    return false;
  } finally {
    db.close();
  }
}

const SEEDED_FLAG = 'xiaoma-demo:seeded';

/** 是否已经配过云备份：配过说明不像全新环境，等云端数据比塞示例更合适 */
async function hasCloudStorageConfigured(): Promise<boolean> {
  try {
    const { CloudBackupAPI } = await import('@/lib/api/cloud-backup.api');
    const configs = await CloudBackupAPI.getStorageConfigs();
    return Array.isArray(configs) && configs.length > 0;
  } catch {
    return false;
  }
}

/**
 * 首次启动自动铺一份示例数据，让用户装上打开就有东西可看。
 *
 * 两个前提同时满足才铺：这台机器从没铺过（localStorage 标记），且库里一条分类和
 * 提示词都没有。标记在导入成功后写，所以用户清掉示例数据之后，下次启动不会被塞回来。
 */
export async function seedDemoDataOnFirstRun(): Promise<boolean> {
  try {
    if (localStorage.getItem(SEEDED_FLAG) === '1') return false;

    if (await hasCloudStorageConfigured()) {
      localStorage.setItem(SEEDED_FLAG, '1');
      return false;
    }

    const db = await openReadyDb();
    let empty = false;
    try {
      const categories = await req(db.transaction('categories').objectStore('categories').count());
      const prompts = await req(db.transaction('prompts').objectStore('prompts').count());
      empty = categories === 0 && prompts === 0;
    } finally {
      db.close();
    }

    // 已经有数据的是老用户，记一笔以后不再尝试
    if (!empty) {
      localStorage.setItem(SEEDED_FLAG, '1');
      return false;
    }

    await importDemoData();
    localStorage.setItem(SEEDED_FLAG, '1');
    return true;
  } catch (error) {
    // 铺不进去不影响使用，下次启动会再试
    console.warn('[demo] 首次启动导入示例数据失败:', error);
    return false;
  }
}

export interface DemoImportSummary {
  categories: number;
  prompts: number;
  variables: number;
  histories: number;
  aiConfigs: number;
  aiHistory: number;
  usageRecords: number;
  reusedCategories: string[];
  skippedPrompts: string[];
  skippedAiConfigs: boolean;
}

/** 导入示例数据；重复导入只会补缺失的部分 */
export async function importDemoData(): Promise<DemoImportSummary> {
  const payload: any = buildDemoPayload();

  const db = await openReadyDb();
  const existing: Record<string, any[]> = {};
  for (const store of ALL_STORES) {
    existing[store] = await req(db.transaction(store).objectStore(store).getAll());
  }

  const maxIdOf = (records: any[]) =>
    records.reduce((max, record) => (typeof record.id === 'number' && record.id > max ? record.id : max), 0);

  const summary: DemoImportSummary = {
    categories: 0,
    prompts: 0,
    variables: 0,
    histories: 0,
    aiConfigs: 0,
    aiHistory: 0,
    usageRecords: 0,
    reusedCategories: [],
    skippedPrompts: [],
    skippedAiConfigs: false,
  };

  // ── 分类：同名分类直接复用，避免撞唯一索引 ──────────────────────────
  let categoryId = maxIdOf(existing.categories);
  const categoryIdByKey: Record<string, number> = {};
  const categoriesToAdd: any[] = [];
  for (const category of payload.categories) {
    const sameName = existing.categories.find((record: any) => record.name === category.name);
    if (sameName) {
      categoryIdByKey[category.key] = sameName.id;
      summary.reusedCategories.push(category.name);
      continue;
    }
    categoryId += 1;
    categoryIdByKey[category.key] = categoryId;
    categoriesToAdd.push({ ...category.row, id: categoryId, uuid: category.uuid, name: category.name });
  }

  // ── 提示词 ──────────────────────────────────────────────────────────
  let promptId = maxIdOf(existing.prompts);
  const promptIdByUuid: Record<string, number> = {};
  const categoryOfPrompt: Record<string, { categoryId: number | null; categoryUuid: string | null }> = {};
  const promptsToAdd: any[] = [];
  for (const prompt of payload.prompts) {
    const same = existing.prompts.find((record: any) => record.uuid === prompt.uuid);
    if (same) {
      promptIdByUuid[prompt.uuid] = same.id;
      categoryOfPrompt[prompt.uuid] = { categoryId: same.categoryId ?? null, categoryUuid: same.categoryUuid ?? null };
      summary.skippedPrompts.push(prompt.title);
      continue;
    }
    promptId += 1;
    promptIdByUuid[prompt.uuid] = promptId;
    const record: any = {
      ...prompt.row,
      id: promptId,
      uuid: prompt.uuid,
      categoryId: categoryIdByKey[prompt.categoryKey] || null,
      categoryUuid: (payload.categories.find((item: any) => item.key === prompt.categoryKey) || {}).uuid || null,
    };
    categoryOfPrompt[prompt.uuid] = { categoryId: record.categoryId, categoryUuid: record.categoryUuid };
    promptsToAdd.push(record);
  }

  // ── 变量与历史版本 ──────────────────────────────────────────────────
  let variableId = maxIdOf(existing.promptVariables);
  const variablesToAdd: any[] = [];
  for (const variable of payload.variables) {
    const prompt = promptIdByUuid[variable.promptUuid];
    if (!prompt) continue;
    if (existing.promptVariables.some((record: any) => record.uuid === variable.uuid)) continue;
    variableId += 1;
    variablesToAdd.push({
      ...variable.row,
      id: variableId,
      uuid: variable.uuid,
      promptId: prompt,
      promptUuid: variable.promptUuid,
    });
  }

  let historyId = maxIdOf(existing.promptHistories);
  const historiesToAdd: any[] = [];
  for (const history of payload.histories) {
    const prompt = promptIdByUuid[history.promptUuid];
    if (!prompt) continue;
    if (existing.promptHistories.some((record: any) => record.uuid === history.uuid)) continue;
    historyId += 1;
    historiesToAdd.push({
      ...history.row,
      id: historyId,
      uuid: history.uuid,
      promptId: prompt,
      promptUuid: history.promptUuid,
      ...(categoryOfPrompt[history.promptUuid] || {}),
    });
  }

  // ── AI 配置：库里已有配置就完全不动 ─────────────────────────────────
  const aiConfigsToAdd: any[] = [];
  let aiConfigCount = existing.ai_configs.length;
  if (payload.aiConfigs.length && existing.ai_configs.length === 0) {
    for (const config of payload.aiConfigs) {
      aiConfigCount += 1;
      aiConfigsToAdd.push({ ...config.row, id: aiConfigCount, uuid: config.uuid, configId: config.configId });
    }
  } else if (payload.aiConfigs.length) {
    summary.skippedAiConfigs = true;
  }

  const aiHistoryToAdd: any[] = [];
  let aiHistoryId = maxIdOf(existing.ai_generation_history);
  if (!existing.ai_generation_history.length) {
    for (const item of payload.aiHistory) {
      aiHistoryId += 1;
      aiHistoryToAdd.push({ ...item.row, id: aiHistoryId, uuid: item.uuid, historyId: item.historyId });
    }
  }

  // ── 一次性事务写库 ──────────────────────────────────────────────────
  const writes: Record<string, any[]> = {
    categories: categoriesToAdd,
    prompts: promptsToAdd,
    promptVariables: variablesToAdd,
    promptHistories: historiesToAdd,
    ai_configs: aiConfigsToAdd,
    ai_generation_history: aiHistoryToAdd,
  };

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(Object.keys(writes), 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('写入失败'));
    tx.onabort = () => reject(tx.error || new Error('写入被中断'));
    for (const [store, records] of Object.entries(writes)) {
      const objectStore = tx.objectStore(store);
      for (const record of records) objectStore.put(record);
    }
  });

  summary.categories = categoriesToAdd.length;
  summary.prompts = promptsToAdd.length;
  summary.variables = variablesToAdd.length;
  summary.histories = historiesToAdd.length;
  summary.aiConfigs = aiConfigsToAdd.length;
  summary.aiHistory = aiHistoryToAdd.length;

  // ── 使用记录：走应用自己的 localStorage 格式 ────────────────────────
  const usageByPrompt: Record<string, any[]> = {};
  for (const usage of payload.usages) {
    const prompt = promptIdByUuid[usage.promptUuid];
    if (!prompt) continue;
    (usageByPrompt[prompt] = usageByPrompt[prompt] || []).push({
      date: usage.date,
      content: usage.content,
      variables: usage.variables,
    });
  }
  for (const [prompt, records] of Object.entries(usageByPrompt)) {
    records.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    localStorage.setItem(`prompt_history_${prompt}`, JSON.stringify(records.slice(0, 50)));
    summary.usageRecords += records.length;
  }

  // 记下提示词 id：即使记录后来被删，清使用记录时也找得到
  try {
    const marked = JSON.parse(localStorage.getItem('xiaoma-demo:prompt-ids') || '[]');
    const merged = new Set([...(Array.isArray(marked) ? marked : []), ...Object.values(promptIdByUuid)]);
    localStorage.setItem('xiaoma-demo:prompt-ids', JSON.stringify([...merged]));
  } catch {
    // 记不下不影响导入，最多是使用记录清不干净
  }

  db.close();
  return summary;
}

export interface DemoClearSummary {
  deleted: Record<string, number>;
  usageKeys: number;
  total: number;
}

/** 清除示例数据：只删 uuid 以 demo- 开头的记录 */
export async function clearDemoData(): Promise<DemoClearSummary> {
  const db = await openReadyDb();
  const summary: DemoClearSummary = { deleted: {}, usageKeys: 0, total: 0 };
  const deletedPromptIds: number[] = [];

  for (const store of ALL_STORES) {
    const records = await req(db.transaction(store).objectStore(store).getAll());
    const targets = records.filter(isDemoRecord);
    if (!targets.length) {
      summary.deleted[store] = 0;
      continue;
    }
    if (store === 'prompts') {
      for (const record of targets) {
        if (typeof record.id === 'number') deletedPromptIds.push(record.id);
      }
    }
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('删除失败'));
      tx.onabort = () => reject(tx.error || new Error('删除被中断'));
      const objectStore = tx.objectStore(store);
      for (const record of targets) objectStore.delete(record.id);
    });
    summary.deleted[store] = targets.length;
    summary.total += targets.length;
  }

  // 使用记录在 localStorage：把这次删掉的 id 和上次导入记的清单合起来清
  let markedIds: number[] = [];
  try {
    const parsed = JSON.parse(localStorage.getItem('xiaoma-demo:prompt-ids') || '[]');
    markedIds = Array.isArray(parsed) ? parsed : [];
  } catch {
    markedIds = [];
  }
  const idsToClean = new Set<number>([...deletedPromptIds, ...markedIds]);
  for (const id of idsToClean) {
    const key = `prompt_history_${id}`;
    if (localStorage.getItem(key) !== null) {
      localStorage.removeItem(key);
      summary.usageKeys += 1;
    }
  }
  localStorage.removeItem('xiaoma-demo:prompt-ids');

  db.close();
  return summary;
}
