// 在应用页面里执行的注入逻辑。
//
// 这个文件会在渲染进程上下文里被整体求值，所以：
// - 不能 import / require，也不能引用 Node 侧任何变量，输入只能来自 payload；
// - 只能用浏览器 API（indexedDB / localStorage / fetch）。
// 它本身是合法 JS，可以被 lint、被单测直接调用（只要造一个假的 indexedDB）。
//
// 幂等性：同样的数据导入第二次时，已存在的 uuid 会被跳过而不是报错。

async function __injectDemoData(payload) {
  const DB_NAME = 'XiaomaGuoheDB';
  const REQUIRED_STORES = ['categories', 'prompts', 'promptVariables', 'promptHistories', 'settings'];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const req = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const openDb = () => new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('数据库被其它实例占用'));
  });

  async function openReadyDb() {
    let lastError = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        const db = await openDb();
        const missing = REQUIRED_STORES.filter((name) => !db.objectStoreNames.contains(name));
        if (!missing.length) return db;
        db.close();
        lastError = new Error(`数据表还没建好：${missing.join(', ')}`);
      } catch (error) {
        lastError = error;
      }
      await sleep(800);
    }
    throw new Error(`打不开数据库：${lastError && lastError.message ? lastError.message : '未知原因'}`);
  }

  const toBlob = async (dataUrl) => (await fetch(dataUrl)).blob();

  // ── 图片先转 Blob，事务里只做同步写 ──────────────────────────────────
  const promptImages = {};
  for (const [uuid, dataUrls] of Object.entries(payload.images || {})) {
    const blobs = [];
    for (const dataUrl of dataUrls) {
      try {
        blobs.push(await toBlob(dataUrl));
      } catch (error) {
        // 单张失败不影响整体导入
      }
    }
    if (blobs.length) promptImages[uuid] = blobs;
  }

  const db = await openReadyDb();
  const STORES = ['categories', 'prompts', 'promptVariables', 'promptHistories', 'ai_configs', 'ai_generation_history'];
  const existing = {};
  for (const store of STORES) existing[store] = await req(db.transaction(store).objectStore(store).getAll());

  const maxIdOf = (records) => records.reduce((max, record) => (
    typeof record.id === 'number' && record.id > max ? record.id : max
  ), 0);

  const summary = {
    categories: 0,
    prompts: 0,
    variables: 0,
    histories: 0,
    aiConfigs: 0,
    aiHistory: 0,
    usageRecords: 0,
    images: 0,
    reusedCategories: [],
    skippedPrompts: [],
    skippedAiConfigs: false,
  };

  // ── 分类：同名分类直接复用，避免撞 unique 索引 ───────────────────────
  let categoryId = maxIdOf(existing.categories);
  const categoryIdByKey = {};
  const categoriesToAdd = [];
  for (const category of payload.categories) {
    const sameName = existing.categories.find((record) => record.name === category.name);
    if (sameName) {
      categoryIdByKey[category.key] = sameName.id;
      summary.reusedCategories.push(category.name);
      continue;
    }
    categoryId += 1;
    categoryIdByKey[category.key] = categoryId;
    categoriesToAdd.push({ ...category.row, id: categoryId, uuid: category.uuid, name: category.name });
  }

  // ── 提示词 ────────────────────────────────────────────────────────────
  let promptId = maxIdOf(existing.prompts);
  const promptIdByUuid = {};
  const categoryOfPrompt = {};
  const promptsToAdd = [];
  for (const prompt of payload.prompts) {
    const same = existing.prompts.find((record) => record.uuid === prompt.uuid);
    if (same) {
      promptIdByUuid[prompt.uuid] = same.id;
      categoryOfPrompt[prompt.uuid] = { categoryId: same.categoryId ?? null, categoryUuid: same.categoryUuid ?? null };
      summary.skippedPrompts.push(prompt.title);
      continue;
    }
    promptId += 1;
    promptIdByUuid[prompt.uuid] = promptId;
    const record = {
      ...prompt.row,
      id: promptId,
      uuid: prompt.uuid,
      categoryId: categoryIdByKey[prompt.categoryKey] || null,
      categoryUuid: (payload.categories.find((item) => item.key === prompt.categoryKey) || {}).uuid || null,
    };
    if (promptImages[prompt.uuid]) {
      record.imageBlobs = promptImages[prompt.uuid];
      summary.images += promptImages[prompt.uuid].length;
    }
    categoryOfPrompt[prompt.uuid] = { categoryId: record.categoryId, categoryUuid: record.categoryUuid };
    promptsToAdd.push(record);
  }

  // ── 变量与历史版本 ────────────────────────────────────────────────────
  let variableId = maxIdOf(existing.promptVariables);
  const variablesToAdd = [];
  for (const variable of payload.variables) {
    const prompt = promptIdByUuid[variable.promptUuid];
    if (!prompt) continue;
    if (existing.promptVariables.some((record) => record.uuid === variable.uuid)) continue;
    variableId += 1;
    variablesToAdd.push({ ...variable.row, id: variableId, uuid: variable.uuid, promptId: prompt, promptUuid: variable.promptUuid });
  }

  let historyId = maxIdOf(existing.promptHistories);
  const historiesToAdd = [];
  for (const history of payload.histories) {
    const prompt = promptIdByUuid[history.promptUuid];
    if (!prompt) continue;
    if (existing.promptHistories.some((record) => record.uuid === history.uuid)) continue;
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

  // ── AI 配置：库里已经有配置就完全不动，免得覆盖用户的模型设置 ────────
  const aiConfigsToAdd = [];
  let aiConfigCount = existing.ai_configs.length;
  if (payload.aiConfigs.length && existing.ai_configs.length === 0) {
    for (const config of payload.aiConfigs) {
      aiConfigCount += 1;
      aiConfigsToAdd.push({ ...config.row, id: aiConfigCount, uuid: config.uuid, configId: config.configId });
    }
  } else if (payload.aiConfigs.length) {
    summary.skippedAiConfigs = true;
  }

  const aiHistoryToAdd = [];
  let aiHistoryId = maxIdOf(existing.ai_generation_history);
  if (!existing.ai_generation_history.length) {
    for (const item of payload.aiHistory) {
      aiHistoryId += 1;
      aiHistoryToAdd.push({ ...item.row, id: aiHistoryId, uuid: item.uuid, historyId: item.historyId });
    }
  }

  // ── 一次性事务写库 ────────────────────────────────────────────────────
  const writes = {
    categories: categoriesToAdd,
    prompts: promptsToAdd,
    promptVariables: variablesToAdd,
    promptHistories: historiesToAdd,
    ai_configs: aiConfigsToAdd,
    ai_generation_history: aiHistoryToAdd,
  };

  await new Promise((resolve, reject) => {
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

  // ── 使用记录：走应用自己的 localStorage 格式，让「今天用了 N 次」有内容 ─
  // 按提示词分组后整组覆盖写入，所以重复导入不会把同一条使用记录累加多份。
  const usageByPrompt = {};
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

  // 记下这次写入的提示词 id，删除时即使记录已经被删掉，也能据此找到要清的使用记录
  try {
    const marked = JSON.parse(localStorage.getItem('xiaoma-demo:prompt-ids') || '[]');
    const merged = new Set([...(Array.isArray(marked) ? marked : []), ...Object.values(promptIdByUuid)]);
    localStorage.setItem('xiaoma-demo:prompt-ids', JSON.stringify([...merged]));
  } catch (error) {
    // 记不下也不影响导入，最多是使用记录清不干净
  }

  db.close();
  return summary;
}
