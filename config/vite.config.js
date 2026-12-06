// @ts-nocheck
const Path = require('path');
const vuePlugin = require('@vitejs/plugin-vue')
const { version } = require('../package.json');

const { defineConfig } = require('vite');

// 本文件位于 config/，所有路径都以仓库根目录为基准
const Root = Path.join(__dirname, '..');

/**
 * https://vitejs.dev/config
 */
const config = defineConfig({
    root: Path.join(Root, 'src', 'renderer'),
    publicDir: 'public',
    server: {
        // 绑定 IPv4 回环地址：Electron 用 http://localhost:8080 加载页面，
        // Chromium 常把 localhost 解析为 127.0.0.1；若 Vite 只监听 IPv6 ::1，
        // 页面会加载失败、窗口停在最小化/白屏，看起来像"启动不了"。
        // 无局域网用户，故只用 127.0.0.1，不暴露到 0.0.0.0。
        host: '127.0.0.1',
        port: 8080,
    },
    open: false,
    // md-editor-v3 只有在打开「编辑原稿」时才动态加载；放进预构建，
    // 免得首次打开时 Vite 才去发现新依赖、中途强制整页刷新。
    optimizeDeps: {
        include: ['md-editor-v3'],
    },
    build: {
        outDir: Path.join(Root, 'build', 'renderer'),
        emptyOutDir: true,
    },
    plugins: [vuePlugin()],
    define: {
        '__PLATFORM__': JSON.stringify('electron'),
        '__APP_PLATFORM__': JSON.stringify('electron'),
        '__APP_VERSION__': JSON.stringify(version)
    },
    resolve: {
        alias: {
            '@renderer': Path.resolve(Root, 'src/renderer'),
            '@shared': Path.resolve(Root, 'src/shared'),
            '@main': Path.resolve(Root, 'src/main'),
            '@root': Path.resolve(Root, 'src'),
            '@': Path.resolve(Root, 'src/renderer'),
            '~': Path.resolve(Root, 'src/renderer'),
        }
    }
});

module.exports = config;
