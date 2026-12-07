// 在应用页面里执行的清理逻辑：只删 uuid 以 demo- 开头的记录。
//
// 和 page-inject.js 一样会被整体求值，不能引用 Node 侧的东西。
// 判定完全靠 uuid 前缀，所以哪怕用户自己后来新建了同名的提示词，也不会被误删。

async function __removeDemoData(payload) {
  const DB_NAME = 'XiaomaGuoheDB';
  const PREFIX = (payload && payload.uuidPrefix) || 'demo-';
  const STORES = ['categories', 'prompts', 'promptVariables', 'promptHistories', 'ai_configs', 'ai_generation_history'];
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

  let db = null;
  for (let attempt = 0; attempt < 15 && !db; attempt += 1) {
    try {
      const opened = await openDb();
      const missing = STORES.filter((name) => !opened.objectStoreNames.contains(name));
      if (missing.length) {
        opened.close();
        await sleep(800);
        continue;
      }
      db = opened;
    } catch (error) {
      await sleep(800);
    }
  }
  if (!db) throw new Error('打不开数据库，请确认应用已启动过至少一次');

  const isDemo = (record) => typeof record.uuid === 'string' && record.uuid.startsWith(PREFIX);
  const summary = { deleted: {}, usageKeys: 0, total: 0 };
  const deletedPromptIds = [];

  for (const store of STORES) {
    const records = await req(db.transaction(store).objectStore(store).getAll());
    const targets = records.filter(isDemo);
    if (!targets.length) {
      summary.deleted[store] = 0;
      continue;
    }
    if (store === 'prompts') {
      for (const record of targets) {
        if (typeof record.id === 'number') deletedPromptIds.push(record.id);
      }
    }
    await new Promise((resolve, reject) => {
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

  // 提示词记录和它的使用记录是两处存储：提示词在 IndexedDB，使用记录在 localStorage。
  // 导入时记过一份 id 清单，这里两边合起来清，避免上次中断留下孤儿使用记录。
  const markedIds = (() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('xiaoma-demo:prompt-ids') || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      return [];
    }
  })();
  const idsToClean = new Set([...deletedPromptIds, ...markedIds]);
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
