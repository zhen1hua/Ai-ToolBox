# 演示示例数据（录屏 / 试玩）

给「小马过河Ai-ToolBox」准备的一套演示数据：6 个分类、25 条提示词、78 个变量、7 个历史版本、20 条使用记录和 3 组配图，另外在空库里补 3 个 AI 配置和 3 条 AI 生成记录。

导入后打开应用，看到的就是一个「用了半年、整理得挺整齐」的提示词库，适合直接录演示视频。

## 怎么用

```bash
# 导入（会先关掉应用，写完再打开）
node scripts/demo/import-demo.mjs

# 清理（只删演示数据）
node scripts/demo/remove-demo.mjs

# 只想看看会导入什么，不动应用
node scripts/demo/import-demo.mjs --dry-run
```

Windows 上也可以直接双击仓库根目录的 `演示数据-导入.bat` / `演示数据-清理.bat`。

> **改这两个 `.bat` 必须用 GBK 编码 + CRLF 换行，且不要加 `chcp 65001`。**
> 中文 Windows 的控制台代码页是 936，若把 bat 存成 UTF-8（哪怕带 `chcp`），`cmd` 会在读中文那几行时错位，
> 直接跳过脚本末尾的 `pause`，窗口一闪就关，看起来像"没反应"。改成 GBK + CRLF 后中文正常、窗口也会停住。
> 另外脚本里已加 `where node` 检查和失败提示，node 缺失或被 `ELECTRON_RUN_AS_NODE=1` 干扰时不会静默退出。

## 录视频推荐用隔离环境

```bash
node scripts/demo/import-demo.mjs --profile demo
```

`--profile demo` 会用一套独立的配置目录（仓库下的 `.demo-profile`，已在 .gitignore 里），
好处是：视频里不会露出你真实库里的东西、演示数据也不会被云同步带到别的设备。
代价是这套环境没有你自己的模型配置，需要重新填一次（或者提前用应用自己的「数据备份」导入）。

清理这个隔离环境：

```bash
node scripts/demo/remove-demo.mjs --profile demo           # 只清演示记录
node scripts/demo/remove-demo.mjs --profile demo --wipe    # 连配置目录一起删掉
```

## 其它参数

| 参数 | 作用 |
|---|---|
| `--app <路径>` | 指定应用可执行文件；默认依次找 `dist/win-unpacked`、`%LOCALAPPDATA%\Programs\小马过河Ai-ToolBox`、`%ProgramFiles%\小马过河Ai-ToolBox` |
| `--no-open` | 写完后不自动打开应用 |
| `--no-force` | 应用不响应关闭时不要结束进程（默认会结束；应用设成「关闭时最小化到托盘」时，点关闭它不会退出） |

## 安全性

- **只删自己写的东西**：所有演示记录的 uuid 都以 `demo-` 开头，删除脚本按这个前缀匹配，你后来自己新建的提示词、分类、AI 配置都不受影响。
- **不覆盖 AI 配置**：库里已经有一条 AI 配置时，演示配置完全不写入，避免把「首选模型」改掉。
- **同名分类复用**：库里已有「办公效率」这类同名分类时，直接挂到你的分类上，不会因为唯一索引冲突而失败。
- **可以重复执行**：导入是按 uuid 判断的，重复导入只会补充缺的部分，不会产生重复提示词；使用记录按提示词整组覆盖，不会累加。
- **不碰云同步**：脚本直接写本地库，不写删除标记，不会因为你清理演示数据而把真实数据同步删掉。

## 实现说明（给后来改脚本的人）

应用没有对外开放的导入接口，数据存在 IndexedDB（`XiaomaGuoheDB`，当前 v14）里，使用记录存在 localStorage 的 `prompt_history_<id>`。
脚本的做法是：用调试端口启动应用 → 通过 CDP 在页面上下文里用一次性事务写库 → 等一段时间让 localStorage 落盘 → 结束进程 → 正常方式重新打开应用。全程不改产品代码、不改任何设置项。

几个已经踩过的坑，改脚本时别踩回去：

1. **`ELECTRON_RUN_AS_NODE=1`**：某些环境（比如在别的工具里起的终端）会带这个变量，打包后的 exe 会被当成纯 Node 跑，任何参数都报 `bad option` 并退出。`lib/app.mjs` 在启动前会删掉它。
2. **新配置目录首次启动会被沙箱拦下**：应用日志里是 `[渲染进程退出] reason=crashed exitCode=5`，随后应用自己写 `no-sandbox.flag` 再重启一次，调试连接就断了。所以调试实例统一带 `--no-sandbox`（和 `scripts/dev-server.js` 一致）。
3. **localStorage 是延迟落盘的**：写完立刻杀进程，`prompt_history_*` 会丢。导入和清理都在写完后再等 6 秒才关应用。
4. **中文路径不能过 PowerShell 命令行**：`lib/app.mjs` 给 PowerShell 的脚本一律走 `-EncodedCommand`（UTF-16LE base64），避免「小马过河」被转码弄坏。
5. **读表要用 `db.transaction(store).objectStore(store)`**，`db.objectStore(...)` 是误写，会报 `not a function`。

## 改演示内容

内容都在 `demo-data.mjs` 里，改数组即可，不需要动脚本：

- `DEMO_CATEGORIES`：分类（名称、描述、颜色）
- `DEMO_PROMPTS`：提示词，一行一条，注释里标了每个字段的含义
- `DEMO_HISTORIES`：历史版本（哪条提示词、第几版、改了什么、当时的正文）
- `DEMO_USAGES`：使用记录（哪条、几小时前、当时填的值）
- `DEMO_AI_CONFIGS` / `DEMO_AI_HISTORY`：AI 配置与生成历史（只在空库里写入）
- `DEMO_IMAGES`：配图，文件放在 `scripts/private/demo-images/`，缺文件会自动跳过

时间全部是「几天前 / 几小时前」的相对值，导入时才换算成具体时间，所以任何时候导入看起来都是新鲜的。
