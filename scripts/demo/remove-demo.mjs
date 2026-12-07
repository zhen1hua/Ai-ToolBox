#!/usr/bin/env node
// 一键删除演示数据：只删 uuid 以 demo- 开头的记录，自己在应用里新建的提示词、分类、AI 配置都不会被碰。
//
// 用法：
//   node scripts/demo/remove-demo.mjs                  清理当前电脑上的应用
//   node scripts/demo/remove-demo.mjs --profile demo   清理隔离演示环境里的记录
//   node scripts/demo/remove-demo.mjs --profile demo --wipe   连整个演示配置目录一起删掉
//   node scripts/demo/remove-demo.mjs --no-force       应用不响应关闭时不要强杀进程（默认会强杀）
//   node scripts/demo/remove-demo.mjs --no-open        清理后不自动打开应用

import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECT_ROOT,
  closeApp,
  composeExpression,
  killAll,
  launchApp,
  listAppProcesses,
  openStableSession,
  pickFreePort,
  resolveAppExe,
  toJsLiteral,
} from './lib/app.mjs';

const PAGE_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'demo', 'lib', 'page-remove.js');
const UUID_PREFIX = 'demo-';

const STORE_LABELS = {
  categories: '分类',
  prompts: '提示词',
  promptVariables: '变量',
  promptHistories: '历史版本',
  ai_configs: 'AI 配置',
  ai_generation_history: 'AI 生成记录',
};

function parseArgs(argv) {
  const options = { profile: null, force: true, noOpen: false, wipe: false, appPath: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--force') options.force = true;
    else if (arg === '--no-force') options.force = false;
    else if (arg === '--no-open') options.noOpen = true;
    else if (arg === '--wipe') options.wipe = true;
    else if (arg === '--profile') options.profile = argv[++index] || 'demo';
    else if (arg.startsWith('--profile=')) options.profile = arg.slice('--profile='.length);
    else if (arg === '--app') options.appPath = argv[++index];
    else if (arg.startsWith('--app=')) options.appPath = arg.slice('--app='.length);
  }
  return options;
}

const log = (message = '') => console.log(message);
const step = (index, total, message) => log(`[${index}/${total}] ${message}`);

function fail(message, code = 1) {
  log('');
  log(`失败：${message}`);
  process.exit(code);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const totalSteps = 5;

  log('小马过河Ai-ToolBox · 演示数据清理');
  log('────────────────────────────────');

  step(1, totalSteps, '确认应用位置');
  const exePath = options.appPath ? path.resolve(options.appPath) : resolveAppExe();
  if (!exePath || !fs.existsSync(exePath)) {
    fail('没找到应用可执行文件，请用 --app 指定路径。');
  }
  log(`  ${exePath}`);

  const profileDir = options.profile
    ? path.resolve(PROJECT_ROOT, '.demo-profile', options.profile === 'demo' ? '' : options.profile)
    : null;
  if (profileDir) log(`  配置目录：${profileDir}`);

  step(2, totalSteps, '关闭正在运行的应用');
  if (listAppProcesses(exePath).length) {
    const closed = closeApp(exePath, { force: options.force, log: (line) => log(`  ${line}`) });
    if (!closed) {
      fail(
        '应用正在运行且没有自己退出。请从托盘退出后重试，或去掉 --no-force（默认会直接结束进程）。',
        2,
      );
    }
    log('  应用已退出');
  } else {
    log('  应用本来就没在运行');
  }

  step(3, totalSteps, '清理演示记录');
  const port = await pickFreePort();
  launchApp({ exePath, debugPort: port, profileDir });
  let summary = null;
  try {
    const cdp = await openStableSession(port, { timeoutMs: 90000 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const expression = composeExpression(PAGE_SCRIPT, `__removeDemoData(${toJsLiteral({ uuidPrefix: UUID_PREFIX })})`);
      summary = await cdp.evaluate(expression, { timeoutMs: 120000 });
      // localStorage 的删除同样是延迟落盘的，杀进程之前等它刷一下，
      // 否则使用记录会在下次启动时又冒出来。
      await new Promise((resolve) => setTimeout(resolve, 6000));
    } finally {
      cdp.close();
    }
  } catch (error) {
    killAll(exePath);
    fail(`清理失败：${error.message}`);
  }

  killAll(exePath);
  await new Promise((resolve) => setTimeout(resolve, 1200));

  const parts = Object.entries(summary.deleted)
    .filter(([, count]) => count > 0)
    .map(([store, count]) => `${STORE_LABELS[store] || store} ${count}`);
  if (parts.length) log(`  已删除：${parts.join('、')}`);
  else log('  库里没有演示数据，什么都没删');
  if (summary.usageKeys) log(`  同时清掉 ${summary.usageKeys} 组使用记录`);

  step(4, totalSteps, options.wipe ? '删除隔离演示配置目录' : options.noOpen ? '不自动打开应用' : '重新打开应用');

  if (options.wipe && profileDir && fs.existsSync(profileDir)) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
      log(`  已删除 ${profileDir}`);
    } catch (error) {
      log(`  目录没删掉（可能还有进程占用），可以稍后手动删除：${profileDir}`);
    }
  } else if (!options.noOpen) {
    launchApp({ exePath, debugPort: null, profileDir });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    log('  应用已打开，演示数据已经没了');
  }

  step(5, totalSteps, '完成');
  log('────────────────────────────────');
  log('想再放一遍演示数据，运行：');
  log(`  node scripts/demo/import-demo.mjs${options.profile ? ` --profile ${options.profile}` : ''}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
