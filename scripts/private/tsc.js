// 直接调用本地 typescript / tsc-alias，不再经 yarn / npx：
// 这两个包管理器在部分环境里启动要几十秒甚至卡住，会让 dev 一直停在「正在编译」。
// 用异步 spawn（非 spawnSync），避免阻塞 dev-server 的事件循环。
const ChildProcess = require('child_process');
const FileSystem = require('fs');
const Path = require('path');
const Chalk = require('chalk');

const projectRoot = Path.join(__dirname, '..', '..');

/** 跑一个 node 脚本，把输出透传到控制台 */
function runNode(label, scriptPath, args, cwd) {
    return new Promise((resolve, reject) => {
        const child = ChildProcess.spawn(process.execPath, [scriptPath, ...args], {
            cwd,
            env: process.env,
        });
        if (child.stdout) {
            child.stdout.on('data', data => process.stdout.write(Chalk.yellowBright(`[${label}] `) + Chalk.white(data.toString())));
        }
        if (child.stderr) {
            child.stderr.on('data', data => process.stderr.write(Chalk.redBright(`[${label} error] `) + Chalk.white(data.toString())));
        }
        child.on('error', error => reject(new Error(`启动 ${label} 失败: ${error.message}`)));
        child.on('exit', code => {
            if (code && code > 0) reject(new Error(`${label} 退出代码: ${code}，目录: ${cwd}`));
            else resolve(undefined);
        });
    });
}

/**
 * 编译指定目录下的 TypeScript 代码
 * @param {string} directory - 要编译的目录路径
 * @returns {Promise<void>} 编译成功时 resolve，失败时 reject
 */
async function compile(directory) {
    const target = Path.resolve(directory);
    console.log(Chalk.blueBright(`正在编译 TypeScript 代码，目录: ${target}`));

    // TypeScript 增量编译的缓存目录可能尚不存在（首次启动或 build 被清理后）。
    // 缓存必须与产物同生命周期：build 被清空时缓存也要失效，否则 tsc 会误判产物已存在而跳过输出。
    FileSystem.mkdirSync(Path.join(projectRoot, 'build', '.cache'), { recursive: true });

    const tscBin = Path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    await runNode('tsc', tscBin, ['-p', Path.join(target, 'tsconfig.json')], target);
    console.log(Chalk.greenBright(`TypeScript 编译成功完成，目录: ${target}`));

    console.log(Chalk.blueBright('正在转换路径别名...'));
    const aliasBin = Path.join(projectRoot, 'node_modules', 'tsc-alias', 'dist', 'bin', 'index.js');
    await runNode('tsc-alias', aliasBin, [], target);
    console.log(Chalk.greenBright(`路径别名转换完成，目录: ${target}`));
}

module.exports = compile;
