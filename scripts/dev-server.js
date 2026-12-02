// @ts-nocheck

// 设置开发环境
process.env.NODE_ENV = 'development';

// 引入必要的依赖模块
const Vite = require('vite');
const ChildProcess = require('child_process');
const Path = require('path');
const Chalk = require('chalk');
const Chokidar = require('chokidar');
const Electron = require('electron');
const ElectronGet = require('@electron/get');
const Unzipper = require('unzipper');
const compileTs = require('./private/tsc');
const FileSystem = require('fs');
const { EOL } = require('os');

// 全局变量定义
const isWindowsPreview = process.argv.includes('--windows');
const projectRoot = Path.join(__dirname, '..');
const windowsPowerShellPath = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const windowsSystemPath = '/mnt/c/Windows';
let viteServer = null;          // Vite 开发服务器实例
let electronProcess = null;     // Electron 进程实例
let electronProcessLocker = false;  // Electron 进程锁，防止重复启动
let rendererPort = 0;          // 渲染进程端口号
let windowsElectronExecutable = null;
let isStopping = false;
let pendingMainCompile = null; // 与主进程启动解耦的编译任务，便于和 Vite 并行

function runCommand(command, args, options = {}) {
    return ChildProcess.execFileSync(command, args, {
        encoding: 'utf8',
        ...options,
    }).replace(/\r/g, '').trim();
}

function appendWslEnv(currentValue, variableName) {
    const entries = (currentValue || '').split(':').filter(Boolean);
    if (!entries.some(entry => entry.split('/')[0] === variableName)) {
        entries.push(variableName);
    }
    return entries.join(':');
}

async function prepareWindowsElectron() {
    if (windowsElectronExecutable) {
        return windowsElectronExecutable;
    }

    if (process.platform !== 'linux' || !process.env.WSL_DISTRO_NAME) {
        throw new Error('dev:win 需要在 WSL 中运行；原生 Windows 环境请直接使用 yarn dev。');
    }

    if (!FileSystem.existsSync(windowsPowerShellPath)) {
        throw new Error('未找到 Windows PowerShell，无法准备 Windows Electron 开发运行时。');
    }

    const localAppDataWindows = runCommand(windowsPowerShellPath, [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Environment]::GetFolderPath("LocalApplicationData")',
    ], { cwd: windowsSystemPath });
    const localAppDataWsl = runCommand('wslpath', ['-u', localAppDataWindows]);
    const electronVersion = require('electron/package.json').version;
    const runtimeDirectory = Path.join(
        localAppDataWsl,
        '小马过河Ai-ToolBox',
        'dev-runtime',
        `electron-v${electronVersion}-win32-x64`,
    );
    const executablePath = Path.join(runtimeDirectory, 'electron.exe');

    if (!FileSystem.existsSync(executablePath)) {
        console.log(Chalk.blueBright('[windows] ') + `首次运行，正在准备 Electron ${electronVersion} Windows 开发运行时...`);
        FileSystem.rmSync(runtimeDirectory, { recursive: true, force: true });
        FileSystem.mkdirSync(runtimeDirectory, { recursive: true });

        try {
            const archivePath = await ElectronGet.downloadArtifact({
                version: electronVersion,
                artifactName: 'electron',
                platform: 'win32',
                arch: 'x64',
            });
            await FileSystem.createReadStream(archivePath)
                .pipe(Unzipper.Extract({ path: runtimeDirectory }))
                .promise();
        } catch (error) {
            FileSystem.rmSync(runtimeDirectory, { recursive: true, force: true });
            throw error;
        }
    }

    windowsElectronExecutable = executablePath;
    return windowsElectronExecutable;
}

function stopWindowsElectron() {
    if (!windowsElectronExecutable) {
        return;
    }

    const windowsExecutablePath = runCommand('wslpath', ['-w', windowsElectronExecutable]);
    const escapedExecutablePath = windowsExecutablePath.replace(/'/g, "''");
    const stopCommand = [
        `$target = '${escapedExecutablePath}';`,
        'Get-CimInstance Win32_Process',
        '| Where-Object { $_.ExecutablePath -eq $target }',
        '| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
    ].join(' ');

    try {
        runCommand(windowsPowerShellPath, [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            stopCommand,
        ], { cwd: windowsSystemPath });
    } catch (error) {
        console.log(Chalk.yellowBright('[windows] 无法结束旧的 Electron 进程，将继续尝试重启。'));
    }
}

function terminateElectron() {
    if (!electronProcess) {
        return;
    }

    electronProcess.removeAllListeners('exit');
    if (isWindowsPreview) {
        stopWindowsElectron();
    } else {
        electronProcess.kill();
    }
    electronProcess = null;
}

/**
 * 启动渲染器进程开发服务器
 * @returns {Promise} Vite 服务器实例
 */
async function startRenderer() {
    viteServer = await Vite.createServer({
        configFile: Path.join(__dirname, '..', 'config', 'vite.config.js'),
        mode: 'development',
        server: isWindowsPreview ? { host: '0.0.0.0' } : undefined,
    });

    return viteServer.listen();
}

/**
 * 安排一次主进程 TypeScript 编译。
 * 返回值是 Promise<boolean>：true 表示可以启动 Electron，false 表示编译失败。
 */
function scheduleMainCompile() {
    pendingMainCompile = compileTs(Path.join(__dirname, '..', 'src', 'main'))
        .then(() => true)
        .catch(() => {
            console.log(Chalk.redBright('由于上述 TypeScript 错误，无法启动 Electron。'));
            return false;
        });
    return pendingMainCompile;
}

/**
 * 启动 Electron 主进程
 */
async function startElectron() {
    // 单例锁：防止重复启动
    if (electronProcess) {
        return;
    }

    // 首次启动时复用与 Vite 并行开始的那次编译；热重载时现场重新编译。
    const compileTask = pendingMainCompile || scheduleMainCompile();
    pendingMainCompile = null;
    const canStart = await compileTask;
    if (!canStart) {
        electronProcessLocker = false;
        return;
    }

    // 设置 Electron 启动参数
    const mainEntryPath = Path.join(projectRoot, 'build', 'main', 'main.js');
    let executable = Electron;
    let args = [mainEntryPath, rendererPort];
    let spawnOptions = {};

    if (isWindowsPreview) {
        executable = await prepareWindowsElectron();
        const windowsMainEntryPath = runCommand('wslpath', ['-w', mainEntryPath]);
        args = [windowsMainEntryPath, rendererPort];
        spawnOptions = {
            cwd: Path.dirname(executable),
            env: {
                ...process.env,
                NODE_ENV: 'development',
                WSLENV: appendWslEnv(process.env.WSLENV, 'NODE_ENV'),
            },
        };
    }

    const remoteDebuggingPort = process.env.XIAOMA_GUOHE_REMOTE_DEBUGGING_PORT;
    if (remoteDebuggingPort && /^\d+$/.test(remoteDebuggingPort)) {
        args.push(`--remote-debugging-port=${remoteDebuggingPort}`);
    }

    // Windows 上部分机器（安全软件 / 组策略 / 提权运行）会拦下 Chromium 的渲染子进程，
    // 表现为 render-process-gone exitCode=5（ERROR_ACCESS_DENIED），窗口一片空白。
    // 开发模式直接放行沙箱：否则首次启动必崩，而主进程又不能自己 relaunch
    // （dev-server 会随 electron 退出而关闭 Vite，重启出的进程连不上渲染服务器）。
    // 需要保留沙箱：设 XIAOMA_GUOHE_KEEP_SANDBOX=1。
    if (process.platform === 'win32' && process.env.XIAOMA_GUOHE_KEEP_SANDBOX !== '1') {
        args.push('--no-sandbox');
    }

    // 关键修复：宿主终端（如 WorkBuddy）会注入 ELECTRON_RUN_AS_NODE=1，
    // 导致 electron.exe 以纯 Node 模式运行，主进程里 app 为 undefined 而崩溃。
    // 显式清除该变量，确保 electron 以应用模式启动。
    const cleanSpawnEnv = { ...process.env };
    delete cleanSpawnEnv.ELECTRON_RUN_AS_NODE;
    if (!isWindowsPreview) {
        spawnOptions = {
            ...spawnOptions,
            env: cleanSpawnEnv,
        };
    } else {
        // WSL 预览模式已有自己的 env 构造，仍需清除该变量
        spawnOptions.env = { ...spawnOptions.env, ELECTRON_RUN_AS_NODE: undefined };
    }

    electronProcess = ChildProcess.spawn(executable, args, spawnOptions);
    electronProcessLocker = false;

    // 监听 Electron 进程的标准输出
    electronProcess.stdout.on('data', data => {
        if (data == EOL) {
            return;
        }
        process.stdout.write(Chalk.blueBright(`[electron] `) + Chalk.white(data.toString()));
    });

    // 监听 Electron 进程的错误输出
    electronProcess.stderr.on('data', data =>
        process.stderr.write(Chalk.blueBright(`[electron] `) + Chalk.white(data.toString()))
    );

    // 监听 Electron 进程退出事件
    electronProcess.on('exit', () => stop());
}

/**
 * 重启 Electron 进程
 */
function restartElectron() {
    // 如果进程存在，先终止它
    if (electronProcess) {
        terminateElectron();
    }

    // 使用锁机制防止重复启动
    if (!electronProcessLocker) {
        electronProcessLocker = true;
        setTimeout(startElectron, isWindowsPreview ? 300 : 0);
    }
}

/**
 * 复制指定路径的文件或目录
 * 工作目录是 build/main 而不是 src/main，因为需要编译 TS
 * tsc 不会复制静态文件，所以需要手动复制给开发服务器使用
 * @param {string} path - 要复制的路径
 */
function copy(path) {
    const srcPath = Path.join(__dirname, '..', 'src', 'main', path);
    const destPath = Path.join(__dirname, '..', 'build', 'main', path);

    try {
        // 不用 cpSync：部分宿主环境里它会让进程直接崩溃（exit 127、无异常输出）。
        const stat = FileSystem.statSync(srcPath);
        if (stat.isDirectory()) {
            const copyDir = (src, dest) => {
                FileSystem.mkdirSync(dest, { recursive: true });
                for (const entry of FileSystem.readdirSync(src, { withFileTypes: true })) {
                    const s = Path.join(src, entry.name);
                    const d = Path.join(dest, entry.name);
                    if (entry.isDirectory()) copyDir(s, d);
                    else if (entry.isFile()) FileSystem.copyFileSync(s, d);
                }
            };
            copyDir(srcPath, destPath);
        } else {
            FileSystem.copyFileSync(srcPath, destPath);
        }
    } catch (error) {
        console.log(Chalk.yellowBright(`[警告] 复制文件失败: ${path}`));
    }
}

/**
 * 停止开发服务器
 */
function stop() {
    if (isStopping) {
        return;
    }
    isStopping = true;
    terminateElectron();
    if (viteServer) {
        viteServer.close();
    }
    process.exit();
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);

/**
 * 启动开发服务器主函数
 */
async function start() {
    console.log(`${Chalk.greenBright('=======================================')}`);
    const previewPlatform = isWindowsPreview ? 'Windows Electron' : 'Electron';
    console.log(`${Chalk.greenBright(`正在启动 ${previewPlatform} + Vite 开发服务器...`)}`);
    console.log(`${Chalk.greenBright('=======================================')}`);

    if (isWindowsPreview) {
        await prepareWindowsElectron();
    }

    // 主进程编译与 Vite 启动互不依赖，并行执行以缩短首次启动时间。
    scheduleMainCompile();

    // 启动渲染器开发服务器
    const devServer = await startRenderer();
    rendererPort = devServer.config.server.port;

    // 启动 Electron 主进程（会等待上面的编译任务完成）
    startElectron();

    // 监听主进程文件变化
    const watchPath = Path.join(__dirname, '..', 'src', 'main');
    Chokidar.watch(watchPath, {
        cwd: watchPath,
    }).on('change', (filePath) => {
        console.log(Chalk.blueBright(`[electron] `) + `检测到文件变化: ${filePath}，正在重新加载... 🚀`);

        restartElectron();
    });
}

// 启动开发服务器
start().catch(error => {
    console.error(Chalk.redBright(`开发服务器启动失败: ${error.message}`));
    stop();
});
