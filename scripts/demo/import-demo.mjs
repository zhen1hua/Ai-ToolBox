#!/usr/bin/env node
// 一键导入演示示例数据（录屏 / 试玩用）。
//
// 用法：
//   node scripts/demo/import-demo.mjs                 导入到当前这台电脑上的应用
//   node scripts/demo/import-demo.mjs --profile demo  用隔离的演示配置目录（不碰自己的提示词库）
//   node scripts/demo/import-demo.mjs --dry-run       只看会导入什么，不动应用
//   node scripts/demo/import-demo.mjs --no-force      应用不响应关闭时不要强杀进程（默认会强杀）
//   node scripts/demo/import-demo.mjs --no-open       导入完不自动打开应用
//
// 原理：应用的数据存在 IndexedDB（XiaomaGuoheDB）里，没有对外开放的导入接口，
// 所以脚本用调试端口打开应用，在页面上下文里用一次性事务把演示数据写进库，写完立刻关掉，
// 再用正常方式把应用打开——这时候界面里就是演示数据了。整个过程不改产品代码、不改任何设置。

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
import { DEMO_SUMMARY_TEXT, buildDemoPayload } from './lib/payload.mjs';

const PAGE_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'demo', 'lib', 'page-inject.js');
const IMAGE_DIR = path.join(PROJECT_ROOT, 'scripts', 'private', 'demo-images');
const UUID_PREFIX = 'demo-';

function parseArgs(argv) {
  const options = { profile: null, force: true, dryRun: false, noOpen: false, appPath: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--force') options.force = true;
    else if (arg === '--no-force') options.force = false;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--no-open') options.noOpen = true;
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
  const totalSteps = options.dryRun ? 1 : 5;

  log('小马过河Ai-ToolBox · 演示数据导入');
  log('────────────────────────────────');

  const payload = buildDemoPayload({ now: new Date(), imageDir: IMAGE_DIR });

  if (options.dryRun) {
    step(1, 1, '演练模式，不启动应用');
    log(`  将导入：${DEMO_SUMMARY_TEXT.categories} 个分类、${DEMO_SUMMARY_TEXT.prompts} 条提示词、` +
      `${DEMO_SUMMARY_TEXT.variables} 个变量、${DEMO_SUMMARY_TEXT.histories} 个历史版本、` +
      `${DEMO_SUMMARY_TEXT.usages} 条使用记录、${Object.keys(payload.images).length} 组配图`);
    log(`  这些记录的 uuid 都以 ${UUID_PREFIX} 开头，删除脚本只认这个前缀`);
    return;
  }

  step(1, totalSteps, '确认应用位置');

  const exePath = options.appPath ? path.resolve(options.appPath) : resolveAppExe();
  if (!exePath || !fs.existsSync(exePath)) {
    fail('没找到应用可执行文件。请用 --app 指定路径，例如：\n' +
      '  node scripts/demo/import-demo.mjs --app "C:\\Users\\你\\AppData\\Local\\Programs\\小马过河Ai-ToolBox\\小马过河Ai-ToolBox.exe"');
  }
  const isDevBuild = exePath.includes(`${path.sep}dist${path.sep}`);
  log(`  ${exePath}`);
  log(`  ${isDevBuild ? '来源：本地打包产物 dist/win-unpacked' : '来源：已安装的应用'}`);

  const profileDir = options.profile
    ? path.resolve(PROJECT_ROOT, '.demo-profile', options.profile === 'demo' ? '' : options.profile)
    : null;
  if (profileDir) {
    fs.mkdirSync(profileDir, { recursive: true });
    log(`  配置目录：${profileDir}（隔离环境，不会影响你自己的提示词库）`);
  }

  step(2, totalSteps, '关闭正在运行的应用');

  if (listAppProcesses(exePath).length) {
    const closed = closeApp(exePath, { force: options.force, log: (line) => log(`  ${line}`) });
    if (!closed) {
      fail(
        '应用正在运行，但没有自己退出。\n' +
        '请从托盘图标右键退出应用后重新运行本脚本，或者去掉 --no-force（默认会直接结束进程）。',
        2,
      );
    }
    log('  应用已退出');
  } else {
    log('  应用本来就没在运行');
  }

  step(3, totalSteps, '启动应用并写入演示数据');

  const port = await pickFreePort();
  launchApp({ exePath, debugPort: port, profileDir });
  let injected = null;
  try {
    const cdp = await openStableSession(port, { timeoutMs: 90000 });
    try {
      // 窗口出来了不代表数据库初始化完了，这里再多等一会儿
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const expression = composeExpression(PAGE_SCRIPT, `__injectDemoData(${toJsLiteral(payload)})`);
      injected = await cdp.evaluate(expression, { timeoutMs: 180000 });
      // 使用记录写在 localStorage 里，Chromium 是延迟落盘的；写完直接杀进程会丢掉这部分，
      // 所以这里等一下，让它在被关掉之前把 localStorage 刷到磁盘上。
      await new Promise((resolve) => setTimeout(resolve, 6000));
    } finally {
      cdp.close();
    }
  } catch (error) {
    killAll(exePath);
    fail(`写入演示数据失败：${error.message}`);
  }

  killAll(exePath);
  await new Promise((resolve) => setTimeout(resolve, 1200));

  log(`  分类 ${injected.categories} 个、提示词 ${injected.prompts} 条、变量 ${injected.variables} 个、` +
    `历史版本 ${injected.histories} 个、使用记录 ${injected.usageRecords} 条、配图 ${injected.images} 张`);
  if (injected.reusedCategories.length) {
    log(`  同名分类已复用：${injected.reusedCategories.join('、')}`);
  }
  if (injected.skippedPrompts.length) {
    log(`  已存在同 uuid 的提示词，跳过 ${injected.skippedPrompts.length} 条`);
  }
  if (injected.skippedAiConfigs) {
    log('  你库里已有 AI 配置，这次不动你的模型设置（演示配置只在空库时写入）');
  }

  step(4, totalSteps, options.noOpen ? '按要求不自动打开应用' : '用正常方式重新打开应用');

  if (!options.noOpen) {
    launchApp({ exePath, debugPort: null, profileDir });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    log('  应用已打开，刷新后看到的就是演示数据');
  }

  step(5, totalSteps, '完成');
  log('────────────────────────────────');
  log('录完视频想清掉这些内容，运行：');
  log(`  node scripts/demo/remove-demo.mjs${options.profile ? ` --profile ${options.profile}` : ''}`);
  log('它只会删 uuid 以 demo- 开头的记录，你自己新建的提示词不受影响。');
  if (!profileDir) {
    log('');
    log('提醒：如果开着云同步 / MySQL 同步，演示数据也会被同步到别的设备；');
    log('录屏时想更干净，可以加 --profile demo 用一套隔离的演示配置。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
