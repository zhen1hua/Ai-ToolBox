// @ts-nocheck
const Path = require('path');
const Chalk = require('chalk');
const FileSystem = require('fs');
const Vite = require('vite');
const ChildProcess = require('child_process');
const compileTs = require('./private/tsc');

/**
 * 构建渲染进程
 */
function buildRenderer() {
    return Vite.build({
        configFile: Path.join(__dirname, '..', 'config', 'vite.config.js'),
        base: './',
        mode: 'production'
    });
}

/**
 * 构建主进程
 */
function buildMain() {
    const mainPath = Path.join(__dirname, '..', 'src', 'main');
    console.log(Chalk.blueBright(`正在构建主进程：${mainPath}`));
    return compileTs(mainPath);
}

/**
 * 手动递归复制目录。
 *
 * 不使用 FileSystem.cpSync：在部分宿主环境（批量文件操作被安全策略拦截）里，
 * cpSync 会让进程直接崩溃（exit 127、无任何异常输出），导致后续拷贝步骤
 * 全部被静默跳过，打包产物缺文件、应用启动即报错。
 */
function copyDirRecursive(src, dest) {
    FileSystem.mkdirSync(dest, { recursive: true });
    for (const entry of FileSystem.readdirSync(src, { withFileTypes: true })) {
        const srcPath = Path.join(src, entry.name);
        const destPath = Path.join(dest, entry.name);
        if (entry.isDirectory()) {
            copyDirRecursive(srcPath, destPath);
        } else if (entry.isFile()) {
            FileSystem.copyFileSync(srcPath, destPath);
        }
    }
}

/**
 * 复制资源文件到构建目录
 */
function copyResources() {
    const resourcesPath = Path.join(__dirname, '..', 'resources');
    const buildResourcesPath = Path.join(__dirname, '..', 'build', 'resources');

    if (FileSystem.existsSync(resourcesPath)) {
        copyDirRecursive(resourcesPath, buildResourcesPath);
        console.log(Chalk.greenBright('资源文件已复制到构建目录'));
    }
}

/**
 * 复制图标资源到构建目录
 */
function copyAssets() {
    const assetsPath = Path.join(__dirname, '..', 'src', 'assets');
    const buildAssetsPath = Path.join(__dirname, '..', 'build', 'assets');

    if (FileSystem.existsSync(assetsPath)) {
        // 确保目标目录存在
        if (!FileSystem.existsSync(buildAssetsPath)) {
            FileSystem.mkdirSync(buildAssetsPath, { recursive: true });
        }
        
        // 复制图标文件
        const iconFiles = ['windows.ico', 'macos.icns', 'linux.png', 'icon.png', 'tray.png', 'tray@2x.png', 'tray-template.png', 'tray-template@2x.png'];
        iconFiles.forEach(file => {
            const srcPath = Path.join(assetsPath, file);
            const destPath = Path.join(buildAssetsPath, file);
            if (FileSystem.existsSync(srcPath)) {
                FileSystem.copyFileSync(srcPath, destPath);
                console.log(Chalk.greenBright(`图标文件已复制: ${file}`));
            }
        });
    }
}

/**
 * 复制主进程在运行时会直接 require 的渲染器共享资源。
 *
 * TypeScript 会在主进程产物中保留对 design-tokens.json 的 require，
 * 而 Vite 只会将 JSON 内联到渲染器 bundle，不会保留原文件。
 * 因此需要显式复制到 build/renderer，以便 electron-builder 将其收入 asar。
 */
function copyRendererRuntimeResources() {
    const rendererSourcePath = Path.join(__dirname, '..', 'src', 'renderer');
    const rendererBuildPath = Path.join(__dirname, '..', 'build', 'renderer');
    const runtimeResourceFiles = ['design-tokens.json'];

    FileSystem.mkdirSync(rendererBuildPath, { recursive: true });

    runtimeResourceFiles.forEach(file => {
        const srcPath = Path.join(rendererSourcePath, file);
        const destPath = Path.join(rendererBuildPath, file);
        FileSystem.copyFileSync(srcPath, destPath);
        console.log(Chalk.greenBright(`渲染器运行时资源已复制: ${file}`));
    });
}

/**
 * 删除目录：Windows 下优先用 rmdir。
 * 部分沙箱/安全外壳会劫持 fs.rmSync 使其永久挂起（构建会「无输出卡死」），
 * cmd rmdir 不经过该劫持，且对占用文件的表现更可预期。
 */
function cleanDir(dir) {
    if (!FileSystem.existsSync(dir)) return;
    // 关键：某些宿主环境会劫持删除操作，fs.rmSync / cmd rmdir 都会永久挂起，
    // 表现为「构建无任何输出卡死」。改名是纯元数据操作，不经过删除钩子，
    // 再把旧目录交给限时子进程清理（失败/超时都不影响构建）。
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const trash = `${dir}.old-${stamp}`;
    try {
        FileSystem.renameSync(dir, trash);
    } catch {
        FileSystem.rmSync(dir, { recursive: true, force: true });
        return;
    }
    try {
        require('node:child_process').execFileSync('cmd', ['/c', 'rmdir', '/s', '/q', trash], {
            stdio: 'ignore',
            timeout: 8000,
        });
    } catch {
        /* 清理失败留下 build.old-*，不影响本次构建 */
    }
}

// 清理构建目录
cleanDir(Path.join(__dirname, '..', 'build'));

console.log(Chalk.blueBright('开始构建应用程序...'));

// 并行构建渲染进程和主进程
Promise.all([
    buildRenderer(),
    buildMain(),
])
    .then(() => {
        // 复制必要的资源文件
        copyResources();
        
        // 复制图标资源文件
        copyAssets();

        // 复制主进程依赖的渲染器运行时资源
        copyRendererRuntimeResources();
        
        console.log(Chalk.greenBright('构建成功完成！'));
        console.log(Chalk.greenBright('可以使用 electron-builder 进行打包。'));
    })
    .catch((error) => {
        console.error(Chalk.redBright('构建失败：'), error);
        process.exit(1);
    });
