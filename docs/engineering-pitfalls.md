# 工程规范：踩坑与防复发清单

这份文档记录在本项目里**真实踩过、且容易再次踩**的坑。
每条都给出「现象 → 根因 → 正确做法」，供后续开发（含 AI 协作）查阅。

新增条目时请写清**可复现的现象**，不要只写结论。

---

## 一、文件写入与换行符

### 1.1 Windows 下 Python 写文件会把 LF 变成 CRLF

**现象**：`user-facing-copy-locales.test.ts` 报
`expected '{...}' to be '{...}'`，diff 里看不出内容差异，只有换行符不同。

**根因**：`open(path, 'w')` 在 Windows 上做换行符转换，把 `\n` 写成 `\r\n`。
而该测试断言 locale 文件内容**必须严格等于**
`JSON.stringify(messages, null, 2) + '\n'`（即 LF）。

**正确做法**：改完 locale JSON 后校验换行符，有 CRLF 就转回：

```python
data = open(p, 'rb').read().replace(b'\r\n', b'\n')
open(p, 'wb').write(data)
```

写文件时用 `open(p, 'w', encoding='utf-8', newline='')` 可避免转换。

### 1.2 locale JSON 有 canonical 格式要求

`src/renderer/i18n/locales/*.json` 必须满足：

- 内容严格等于 `JSON.stringify(messages, null, 2) + '\n'`（2 空格缩进、末尾换行、LF）
- **同一文件里不能有重复键**——JSON 解析时后者覆盖前者，但文件内容不再等于 stringify 输出，
  测试照样失败
- 键的**顺序不要求固定**（测试只比对 stringify 结果，不检查顺序），但插入时插在同组键附近便于维护
- 最稳的改法：「读 JSON → 去重（保留最后一次赋值）→ 按预期顺序重排 →
  `json.dumps(ensure_ascii=False, indent=2) + '\n'` 写回 → 校验 `CRLF=0`」

---

## 二、Shell 与脚本

### 2.1 Bash heredoc 里的反引号会被当命令执行

**现象**：用 `bash -c "python - <<'EOF' ... EOF"` 传一段含反引号的 Markdown，
结果文档内容被吃空（反引号包裹的部分变成空），**并且在项目根目录创建出一堆 0 字节中文垃圾文件**
（如 `解密`、`写云端对象`、`备份成功`）。

**根因**：反引号是 shell 的命令替换符，`$(...)` / 反引号内的内容会被执行，
执行结果被重定向成文件。

**正确做法**：**Markdown 文档一律用 Write 工具写**，不要经由 shell 传。
需要脚本处理文件时，把脚本本身写成文件（Write）再执行，不要用 heredoc 内联长文本。

### 2.2 Git Bash 会改写类 Unix 风格的参数

**现象**：`rm -rf`、`ls -S` 等参数被改写，行为异常。

**正确做法**：

```bash
export MSYS2_ARG_CONV_EXCL='*' MSYS_NO_PATHCONV=1
```

### 2.3 中文文件名在 Python / Git Bash 下可能看不见

**现象**：`git status` 显示有未跟踪的中文文件，但 `ls` 和 Python `os.path.isfile()` 都找不到。

**根因**：文件名的编码视角不一致（git 用 UTF-8，Windows Python 默认 GBK）。

**正确做法**：用 `os.listdir()` 遍历后按字节判断（`name.encode('utf-8','surrogateescape')`），
不要用硬编码的中文字面量去拼路径。

---

## 三、Git

### 3.1 本项目有两个远端，push 前先确认目标

| 远端 | 地址 | 用途 |
|---|---|---|
| `origin` | `yarin-zhang/AI-Gist` | **原作者的仓库，永不推送** |
| `backup` | `zhen1hua/Ai-ToolBox` | 本项目自己的备份远端 |

**推 `backup` 时可能需要绕过代理**（仓库 `.git/config` 里给 `backup` 配了
`remote.backup.proxy`，当代理软件没运行时该端口不通）：

```bash
git -c remote.backup.proxy= push backup feature/backup-file-sync
```

### 3.2 分批提交要保证每个 commit 独立可测

当第二批要改第一批的文件时，不要把两批混在一个 commit 里。
做法：临时回退第二批对第一批文件的增量 → 单独跑第一批测试 → 提交第一批 →
恢复增量 → 跑第二批测试 → 提交第二批。

---

## 四、测试

### 4.1 jsdom 环境没有 `crypto.subtle`

**现象**：加密相关测试报「当前环境不支持 Web Crypto」。

**根因**：`test/setup.ts` 的 `beforeEach` 会调用 `setupTestEnvironment()`，
后者在 `test/helpers/test-utils.ts:388` 用只有 `getRandomValues`、**没有 `subtle`**
的假对象覆盖 `globalThis.crypto`。
`beforeAll` 里注入的会在每个用例开始时被覆盖掉，所以必须在用例内部注入。

**正确做法**：在**每个需要加密的用例内部**重新注入完整 webcrypto：

```ts
import { webcrypto } from 'node:crypto';
function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}
it('...', async () => { useWebCrypto(); /* ... */ });
```

### 4.2 `decryptBackupData` 的第三个参数是必需的

**现象**：解密后取字段全是 `undefined`，看起来像「加密逻辑坏了」。

**根因**：签名是 `decryptBackupData(data, password, encryption)`。
漏传 `encryption` 时命中 `if (!encryption) return data;`，**原样返回不报错**。

**正确用法**：

```ts
const enc = await encryptBackupData(plain, pwd);
const dec = await decryptBackupData(enc.data, pwd, enc.encryption);
```

### 4.3 子串断言会误报

**现象**：断言「明文里不含 `VAL-1`」失败，但实际已经加密了。

**根因**：`VAL-1` 是 `VAL-10`、`VAL-11` 的前缀，`text.includes('VAL-1')` 会命中。

**正确做法**：测试值用带前后哨兵的唯一串，例如 `~#VAL-1#~`。

### 4.4 fake timers 下 `setTimeout` 不会自动推进

定时器测试必须显式推进，且**不要用 `await Promise.resolve()` 代替真实异步**——
那样测不出并发问题。用可控的门闩（promise + 手动 resolve）来精确控制时序。

### 4.5 全量测试有预存基线失败，判断回归要看「逐文件对比」

当前基线：**17 个文件 / 22 个用例失败**（i18n 文案、locale JSON、UI 布局契约、
base-database-schema、cloud-sync 文案类）。这些是改名遗留问题，与新功能无关。

**判断新改动是否引入回归，不要只看总数**，要逐文件对比：

```python
# 剥掉 ANSI 转义码后按文件统计 FAIL 行数，与基线日志对比
```

### 4.6 单跑通过、全量跑失败 → 是测试间污染

先单独跑该文件确认。若单跑绿、全量红，是并行执行时的偶发污染，不是真回归。

### 4.7 vitest 不做打包 —— 坏 import 能逃过全部单测

**现象**：所有测试全绿，`yarn build` 却报
`"SettingsAdjust" is not exported by "node_modules/@vicons/tabler/es/index.js"`。

**根因**：vitest 走 vite 的 transform 流程，**不做 rollup 的产物分析**，
所以「导入了不存在的成员」不会报错——只有真正打包（`scripts/build.js` → vite build）
才会暴露。

真实案例：第三批加的「同步设置」按钮用了 `SettingsAdjust`，
这个图标在 `@vicons/tabler` 里根本不存在（正确名字是 `Adjustments`），
从提交到打包隔了十多个小时才被发现。

**正确做法**：

1. 提交前至少跑一次 `node scripts/build.js`（比完整打包快得多，几秒级）
2. 图标导入已固化成测试：`test/ui/icon-imports-exist.test.ts`
   —— 静态核对全部 `@vicons/tabler` 导入的图标名是否真实存在，
   并断言「至少检查到 50 个导入」防止检查器本身失效。
   新增图标若报「不存在」，去 `node_modules/@vicons/tabler/es/` 看真名。

**同类风险**：其它「按名字导入」的第三方成员（`naive-ui` 的组件、工具库的函数）
同样逃不过 vitest。凡是新增这类导入，都要静态核对或跑一次 build。

---

## 五、加密与安全

### 5.1 敏感字段按**精确字段名**匹配会漏

`backup-crypto.ts` 原先只认 `password` / `token` / `apiKey` 等精确名。
`webdavPassword` / `apiToken` / `clientSecret` / `dbPwd` / `passwd` /
`credential` / `privateKey` **都不会被加密 → 会明文上云**。

**现状**：判定规则统一在 `src/shared/sensitive-field-rules.ts`（精确名单 + 后缀规则），
`backup-crypto.ts` 通过 `shouldEncrypt` 回调接入。

**新增配置项时**：如果用了新的密钥字段命名，往该文件的后缀列表补一条，
并确认 `test/backup/backup-crypto-should-encrypt.test.ts` 仍全绿。

**怎么自己核对**：跑 `test/settings/settings-sync-secret-sample.test.ts`，
会生成 `tmp/settings-sync-upload-sample.json`——那就是云端 `settings-sync/payload.json`
的真实内容。打开确认密码字段是 `enc:v1:` 开头的密文（而不是明文），非敏感字段（URL、用户名）
保持明文便于排查。

端到端验证见 `test/settings/settings-sync-secret-e2e.test.ts`：走真实的
`ElectronSettingsSyncAdapter` → `SettingsSyncService` → `buildSettingsSyncPayload`
全链路，只 mock 主进程边界（`electronAPI.cloud.getStorageConfigs`），
覆盖 `password` 现状与 7 种变体命名（`webdavPassword` / `apiToken` / `clientSecret` 等）。

### 5.2 `shouldEncrypt` 扩展点要保证加解密对称

加密与解密**共用** `collectSensitiveFields`；解密侧另按 `enc:v1:` 前缀扫描密文，
不依赖字段名。所以扩展点加在 `collectSensitiveFields` 内部即可两侧同时生效。

### 5.3 局域网通道只认已配对设备

设置快照、剪贴板内容都只投递给 `peer.paired` 的在线设备；
未配对设备发来的快照直接拒绝（覆盖本机配置比剪贴板更敏感）。
设置快照**不写系统剪贴板、不进历史**。

---

## 六、跨进程 API 契约

### 6.1 改 IPC 后要同时改三处

`src/main/electron/*-ipc.ts`（handler） → `src/main/preload.ts`（暴露） →
`src/shared/types/electron-api.ts`（类型）。漏一处 `tsc` 会报错，
但漏改 preload 的**参数形状**（推对象 vs 推两个参数）`tsc` 可能查不出来。

### 6.2 新增 handler 单独注册，别改既有函数的 handler 数量

`test/electron/mysql-sync-ipc.test.ts` 断言了 `registerMysqlSyncIpcHandlers`
注册的 handler 数量。新增 handler 时另起一个注册函数（如
`registerMysqlSyncSettingsSyncIpc`），在 `ipc-handlers.ts` 里单独调用。

### 6.3 Electron 主进程 / 渲染进程两侧都要能读写配置

主进程持有的配置文件（MySQL 配置等）在渲染层拿不到明文密码时，
需要新增一个**只读** IPC 供特定用途（如设置同步采集），
不要改动既有的脱敏返回结构。

### 6.4 HTTP 头只能是 ASCII，中文会整块功能不可用

所有出站请求的 header 值必须是 ByteString（每字符 ≤ 0xFF）。写了中文（哪怕只是
`User-Agent: 小马过河Ai-ToolBox/1.0`），Node 的 fetch 会直接抛
`Cannot convert argument to a ByteString because the character at index 0 has a value of 23567`
（23567 就是「小」），请求发不出去。

- 表现具有欺骗性：不报网络错误，而是整页功能失效（技能商店曾因此打不开）。
- 统一入口：`src/main/electron/app-user-agent.ts` 的 `appUserAgent()` / `browserUserAgent()` /
  `APP_NAME_ASCII`，**不要再手写字面量**。
- 守卫：`test/electron/app-user-agent.test.ts` 会扫 `src/**` 里
  `'User-Agent' | 'X-Title' | 'X-OpenRouter-Title'` 的字面量，含非 ASCII 直接红。

### 6.5 路径比较不要用裸字符串相等

同一个项目路径，渲染层（扫描器/IndexedDB）、主进程配置、IPC 参数三处的写法可能不同：
`D:////a////b`、`D:/a/b`、`D://a//b`、大小写差异都出现过。用 `p.path === projectPath`
直接比会「明明存在却查不到」，表现为勾了备份查无此项、起名弹窗不弹、批量里混进重复条目。

- 主进程：`ProjectBackupService.findTarget()` 用 `path.resolve` + Windows 小写化后比较。
- 渲染层：`useProjectBackup` 的 `pathKey()` 做同样规范化，overview 的 map 也用这个 key。
- 批量写配置时（`renameMany`），map 的 key 必须用**配置里存的路径**，
  不能用 IPC 传进来的原始串，否则写回时匹配不上（这个坑踩过一次）。

---

## 七、设置同步

### 7.1 新增设置存储点必须登记

`src/shared/settings-sync-registry.ts` 是设置存储点的唯一登记表。
新增任何设置存储（配置文件、localStorage key、IndexedDB 表内键）后，
`test/settings/settings-sync-registry.test.ts` 会**变红**，必须登记或写明豁免理由。

登记表机制双向生效：新增未登记 → 红；登记了已删除的键 → 也红。

### 7.2 分类语义

| 策略 | 含义 |
|---|---|
| `sync` | 参与同步，跨设备生效 |
| `device-local` | 机器专属，不同步（需填 `reason`） |
| `runtime` | 运行时状态，不同步（需填 `reason`） |
| `data-sync` | 已由业务数据同步通道覆盖，不重复搬运 |

### 7.3 机器专属字段用 `deviceLocalFields` 声明

采集时会自动剔除（窗口位置、开机自启等），不上传。

### 7.4 空数组 ≠ 「没有这条设置」

**现象**：新设备收不到云存储配置；同步看似成功但什么都没应用。

**根因**：采集时「本机没有云存储配置文件」返回的是**空数组**，
而空数组是 truthy，会被当成「有一条空的配置」参与冲突裁决——
本机那条空配置赢了远端的真实配置，远端被丢弃。

**正确做法**：读取配置类文件时，**空结果要返回 `null`**（表示「这条设置不存在」），
不要返回空数组/空对象：

```ts
const configs = await this.api.cloud.getStorageConfigs();
if (!Array.isArray(configs) || configs.length === 0) return null;
return configs;
```

同理，`applyCloudConfigs` 里对 `getStorageConfigs()` 的结果要先判 `Array.isArray` 再 `.map`。

### 7.5 设置同步的间隔开关是独立的

`settings.sync.auto.enabled` / `settings.sync.auto.intervalMinutes` 是设置同步**自己**的设置项。
早先版本复用了自动备份的 `cloud.backup.auto.*`，导致用户调备份频率时设置同步也跟着变——
两者语义不同，节奏应各自独立。新增此类开关时按同样原则：**不借用别的功能的设置项**。

### 7.6 局域网通道：本地双实例即可做真机级验证

`test/lan-clipboard/settings-sync-e2e.test.ts` 用**真实 TCP**（`TcpPeerNetwork`，
`listen(0)` 取随机端口）在本机跑两个服务实例，覆盖真实配对与真实协议编解码。

要点（踩过的坑）：

- 配置必须含 `enabled: true`，否则 `start()` 直接返回、服务根本不起
- 端口传 `0` 让系统分配，避免和真机上运行的实例撞端口
- 主动连接用 `service.connectManual(address, port)`，**服务层没有公开的 `dial` 方法**
- 配对要显式调 `service.requestPairing(deviceId)` 才会建立会话；
  之后双方各自 `confirmPairing()`，等双方 `paired` 都为 true
- `getStatus().device.deviceId` 才是设备 id（**没有 `device.id`**）
- 只 mock 剪贴板适配器（无头环境没有系统剪贴板）与配置存储，其余走真实代码

端口清单与防火墙放行见 [`lan-ports-and-firewall.md`](lan-ports-and-firewall.md)。

---

## 八、打包

### 8.1 `fs.cpSync` 在部分宿主环境会静默崩溃

现象：进程 exit 127，拷贝步骤被跳过 → 打包产物缺文件 → 安装版启动即报
`Cannot find module '../../renderer/design-tokens.json'`。

**正确做法**：`scripts/build.js` 用 `copyDirRecursive()`（`mkdir + readdir + copyFile`
手动递归），不使用 `fs.cpSync`。改动时注意 `dev-server.js` 里也有同样的拷贝逻辑。

### 8.2 打包后必须做 md5 一致性校验

不一致就 `exit 1`。否则「源码改了、包里没改」这类问题极难察觉。

### 8.3 环境依赖要随包

客户机不应被要求装 Python / Node 等。`resources/python-runtime/` 放
Python 3.11.9 embeddable；探测时用多候选 + `--version` 校验，不硬编码路径。

---

## 九、协作约定

- 面向用户的文案**一律中文**，5 个 locale 文件（zh-CN / zh-TW / en-US / ja-JP / it-IT）同步维护
- 每次重大更新后询问用户是否做 git 备份，并把更新内容写入 `docs/plan/`
- 任务前先 `git status`；工作区不干净先告知，不擅自提交 / stash / 丢弃
- 不在 `main` / `master` 直接改代码，先建 `feature/<简短描述>`
- 禁止自动 `git push` / `rebase` / `reset --hard` / `clean -fd` / force push，
  除非用户明确要求
- 新增设置入口时，`group` 直接写在 `SettingsPage.vue` 的 `settingItems` 清单里——
  分组只能有一份来源。曾用第二份 `pick('a','b',...)` 列表，新增「项目备份」时漏加，
  功能整套还在、组件也能挂载，但左侧导航永远渲染不出入口，用户体感是「功能没了」。
  `test/ui/settings-nav-completeness.test.ts` 守着这条。

---

## 十、新增功能的数据备份与同步清单（强制）

用户口径：**「整个软件的用户手动配置的数据都要能导出到 JSON，其它用户加载后即可快速配置；
所有用户数据都要能通过数据库同步到配置相同的用户；后续新增功能一律要纳入备份与同步。」**

新增任何用户可配置项、设置页开关、业务数据表、导入导出能力时，**动手前逐项回答**。
有一项答不上来，先不要写代码，把缺口补进方案再动手。

### 10.1 配置类（用户手动填的东西）

| 检查项 | 必须做的事 |
|---|---|
| 产生新的配置文件 / localStorage key / settings 表键？ | 在 `src/shared/settings-sync-registry.ts` 登记；`sync` 参与同步，`device-local` 和 `runtime` 必须写 `reason` |
| 字段是密钥 / 口令 / token？ | 在 `secretFields` 声明；按 §5.1 检查字段名是否被 `sensitive-field-rules.ts` 识别，否则会明文上云 |
| 有机器专属字段（窗口位置、设备 ID、本机路径）？ | 用 `deviceLocalFields` 声明，不能跟着配置跨机传播 |
| 是否自动进入四条通道？ | 登记表驱动：JSON 便携包、WebDAV `settings-sync/payload.json`、局域网广播、MySQL `__settings_sync` 保留行；不要为新配置单独写一套采集逻辑 |
| 是否复用既有备份口令？ | 是。不新增口令体系；导出拒绝明文密钥 |

### 10.2 业务数据类（IndexedDB 表 / CloudSyncDataSet collection）

| 检查项 | 必须做的事 |
|---|---|
| 新增了数据表或 collection？ | 确认进入 `exportAllDataForBackup` / `exportAllDataForSync`、`backup-scope.ts`、WebDAV 快照、MySQL 记录表 |
| 需要跨设备同步？ | 定义自然主键与时间戳字段，接入 `mergeCloudSyncData`；删除走 `syncTombstones` |
| 含图片 / 大字段？ | 不放进 JSON 配置包（会暴涨）；走业务数据通道，并在导出时做序列化处理 |
| 同步失败时会怎样？ | 必须是「本机数据不被部分写坏」；回填 / 回滚策略参照 §7.4 与 `settings-sync.service.ts` 的事务式写入 |
| 扩展了备份文件格式（新增顶层字段）？ | 导出、复用判断、导入三处一起改。只加导出不加导入 = 文件里有、导进来没有；不参与复用比较 = 只有配置变化时不会新建备份，旧配置被反复带去别的机器 |

### 10.3 测试门禁（缺一不可）

1. `test/settings/settings-sync-registry.test.ts`：新增存储点未登记 → 红；登记了已删除的键 → 也红。
2. 四通道覆盖断言：新 `sync` 配置必须同时出现在 JSON 包、WebDAV payload、局域网广播、MySQL 保留行。
3. 灾难场景：重复导入、损坏 / 高版本包、写入中途失败、部分包、应用失败仍推送、明文泄露。
4. 规模化真实结构回放：用接近真实使用的配置与业务数据量跑完整同步链路，验证不丢不错。
5. 验证命令：`tsc --noEmit` + 相关 Vitest + 全量 Vitest（按 §4.5 比对失败基线）+ 真实 `node scripts/build.js`（按 §4.7，Vitest 抓不到坏 import）。

### 10.4 文档

- 新功能的备份 / 同步设计写进 `docs/plan/`，说明它走哪条通道、哪些字段不同步、为什么。
- 每次重大更新后询问用户是否做 git 备份（§九）。

### 10.4.1 Python 运行时探测：不要只认一个落点

| 坑 | 表现 | 正确做法 |
|---|---|---|
| 只在 `app.isPackaged` 时才找随包运行时 | 开发态必报「没装 Python」，可打包包里明明带着 | 候选列表不按打包态分叉，按**文件是否存在**判断 |
| 只认 `process.resourcesPath` | 便携版/自定义安装目录漏掉，直接回落系统 PATH，本机没装就报错 | 至少覆盖：resourcesPath、exe 同级 resources、getAppPath 下、cwd 下 |
| 探测时不清理 `PYTHONHOME` / `PYTHONPATH` | 宿主变量污染 embeddable 运行时，python.exe 启动即失败 | 探测与真正运行两处都要 `delete env.PYTHONHOME` |
| 反例缓存太久（60 秒） | 刚解压被杀软临时锁住 → 之后一分钟全是「找不到」，界面一直红着 | 正例缓存数分钟，反例只缓存数秒 + 提供「重新检测」 |
| 错误文案直接让用户「去装 Python」 | 随包运行时存在时这是误导，用户无从判断 | 回传「每个候选 + 失败原因」，让界面能说清到底哪一步不行 |

### 10.4.2 主进程配置路径不等于 userData

`ProjectBackupConfigStore` 的默认路径是 `~/.xiaoma-guohe/project-backup-config.json`，
**不是** `app.getPath('userData')`。所以 `--user-data-dir=<临时目录>` 做隔离测试时，
配置文件仍然写进真实家目录——真机验证会把测试项目、测试备份根目录留在用户机器上。
隔离方式必须同时改 `USERPROFILE` / `HOME`，或者给 service 注入 `configPath`。

### 10.4.3 自动化验证打包版：首次启动会崩一次

Electron 打包版在受限环境里首次启动，渲染进程可能被沙箱拦下（`[渲染进程退出] reason=crashed`），
应用会自己写降级标记再以 `--no-sandbox` 重启。**CDP 连接会随第一次 target 崩溃而失效**，
表现为 `ERROR: Target crashed`，容易被误判成「应用起不来」。

自动化脚本里直接带 `--no-sandbox` 启动，一次就能连上，不必处理重启后的重连。

### 10.4.4 提示型功能不要有硬依赖

预检面板的用途是「告诉你可能会撞上什么」，但它原来第一步就调 GitHub API，
Token 一过期整个面板就弹不出来——提示功能被被提示的对象挡住了。

凡是「给用户看信息」的模块，外部依赖失败时必须降级返回**已经拿到的那部分**，
并用单独字段（如 `githubError`）说明缺了什么，让界面能区分「没找到」和「没查」。
这两句话用户看到的行为完全不同。

### 10.5 已知边界（写方案时必须主动声明）

- 加密字段有 AES-GCM 认证，未加密字段没有签名；配置文件被恶意篡改仍可能生效。
- 冲突裁决依赖客户端 `updatedAt`，语义是「最后修改者优先」，不是防篡改一致性。
- 适配器没有删除接口：原本机从未有过的配置项在写入中途失败时无法回退到「无值」，只能保证元数据不被污染。

### 10.4.5 两侧数据要用同一把尺子筛（内容比对类功能）

「本地目录 vs 远端仓库」做相似度时，最容易犯的错是两边筛噪音的规则不一样：
本地把点开头的条目全丢了（`.github`、`.gitignore`、`.yarnrc.yml`），
远端 API 返回的列表里却带着它们。结果是**真正同一个仓库，重合度也永远上不去**，
而这种偏差在单元测试的假数据里看不出来——假数据两边都是手写的、一样干净。

同理，本地是「工作现场」（构建日志、临时目录、调试脚本），远端是「历史快照」（干净），
用 Jaccard 单指标必然被本地垃圾稀释。要么先统一过滤（`isNoiseEntry`），
要么用「包含度 = 重合 / 较小一侧」，或者两个都要求过关。

判定这类功能是否真的能用，**必须拿真实账号跑一次**：假数据只能验证代码路径通，
验证不了阈值定得对不对。

补充（3.2.6 实测）：隔离 `APPDATA` / `LOCALAPPDATA` 会让打包版起不来——
`#32770` 标题为 `Error` 的 TaskDialog、`userData` 一个目录都没建；
只隔离 `USERPROFILE` / `HOME` 也不稳（跑十秒后以 `0x80000003` 退出、无任何日志）。
两轮实测里**只有真实用户目录能正常起窗口**。

结论：验证打包版界面不要靠「换 HOME」来隔离，改为给 service 注入 `configPath`
（服务层可测），或者接受「用真实配置、但只读不点推送」。

### 10.4.6 「扫描根」与「项目」是两种身份，根目录自身必须单独判定

目录扫描器常见的写法是 `scan(root)` 只遍历 root 的子项。一旦 `default_roots()` 的
策略是「把每个盘的一级子目录都当 root」（为控制耗时），那么**直接放在盘根下的项目
自己就是 root**，永远不会被检查到。

`D:/小马过河Ai-ToolBox` 就是这么消失的：旧路径 `D:/ai-gist` 同样漏扫，
只有 Everything 引擎（按标记文件反查父目录）才碰巧能命中，于是「换台机器/换个引擎
结果就不一样」，非常难查。

修法是在 `depth == 0` 时先检测 root 自身，命中即返回（与「项目内部不再下钻」一致）。
但**必须排除容器**：盘根与用户主目录本身带 `.claude` / `.workbuddy`，
不排除的话整个 `C:/Users/xxx` 会被当成一个项目，后果比漏扫更严重。

### 10.4.7 为「防跑飞」设的上限，不能小到误伤真实数据

`dir_size(max_entries=30000)` 的本意是防止把盘根当项目时卡死，但 3 万个文件对带
`node_modules` 的项目是常态：用户 2.81 GB / 7.9 万文件的项目被报成 1.x GB，
而且**没有任何提示**——`is_complete` 仍是 true，界面看起来完全正常。

两条原则：

1. 上限只作「明显异常」的保险，阈值要远离真实分布（这里改成 200 万文件），
   而不是按「跑得快」来定；
2. 真撞到上限时必须把 `is_complete` 置 false 并让界面能看出来，
   否则就是静默错误——比报错更难发现。

同类问题：统计函数只返回一个数（字节），调用方需要的文件数只能恒为 0。
需要多个指标时返回结构体，不要为了少改调用方硬省。

### 10.4.8 「对比两个提交」的方向容易反，必须拿真实关系验一次

GitHub 的 compare 是 `base...head`，返回的 `ahead_by` 是 **head 相对 base 多出来的**，
`behind_by` 是 base 多出来的。写成 `base=本地, head=远端` 时：

```
远端比我多的（我要拉的）= ahead_by
我比远端多的（我要推的）= behind_by
```

跨了一层语义转换，很容易在代码里写反，而且**用自己编的假响应写的单测会跟着错**——
假数据是照着自己的理解造出来的。

验证办法：找一个真实的父子提交，`base=父, head=子` 必须是 `ahead_by=1 / behind_by=0`。
这一步只花 2 秒，能挡住「↑↓ 全反」这种上线后极难发现的问题。

### 10.4.9 别假设 origin 就是「我的仓库」

fork、上游同步、旧项目改名之后，`origin` 经常指向**别人**的仓库，自己的推送目标是另一个
remote（本项目就是 `origin=原作者, backup=自己`）。

只查 origin 的后果是「远端没有这个分支」，等于白查，而且用户会觉得功能坏了。
正确做法是遍历全部 remote：origin 优先，其余按配置顺序，谁有当前分支就用谁；
单个 remote 报 401/403 只跳过它，不中断整轮检查。

### 10.4.10 遍历 git 历史不要用 readCommit 逐条走

`isomorphic-git` 的 `readCommit` 每次调用都会重新解析 pack，实测 **58.6ms/次**
（本仓库 1441 个提交、packed）。写「从 HEAD 往回找某个提交」时用它逐条走，
1000 个提交就要一分钟以上，真实仓库直接 180 秒超时，而且现象是**卡死不动**，
很容易误判成网络请求挂住。

对照实测：`git.log({ ref, depth: 200 })` 一次取批只要 **225ms**（快 ~50 倍）。

规则：要遍历历史就先 `git.log` 拉一段，在内存里建 `oid → parents` 表再走；
`readCommit` 只用在「已知确切 oid，读一个对象」的场合。
另外这类本地遍历必须设上限（本项目取 500 条），超出就降级「算不出」，
不要让一次检查随仓库大小线性变慢。

## 十一、密钥库跨设备同步与剪贴板

### 11.1 备份加密器默认只认「精确字段名」，后缀规则要自己传

**现象**：`encryptBackupData({ plaintextSecret: json }, password)` 返回 `encryption: undefined`，
数据原样返回，封包函数只能返回 null，看起来像「本机没有可同步的内容」。

**根因**：`backup-crypto` 的默认判定是 `SENSITIVE_FIELD_NAMES.has(name)`（**精确匹配**），
**不含**后缀规则。`apiKey` / `password` 这类能命中，`plaintextSecret` / `webdavPassword` 不能。
后缀规则（`isSensitiveFieldName`）只在调用方显式传 `shouldEncrypt` 时才生效——
设置同步正是这么传的（`settings-sync-payload.ts`）。

**正确做法**：给加密器一个显式谓词，别依赖字段命名习惯：

```ts
encryptBackupData({ [SEALED_FIELD]: json }, password, {
  shouldEncrypt: key => key === SEALED_FIELD
})
```

新增敏感字段时要么改谓词，要么把名字改成 `password` / `token` / `secret` 等词根结尾，
否则就会「看着像加密了，其实是明文」。

### 11.2 同步条目的值必须可复现，否则每轮都判定「本机改过」

**现象**：密钥库每轮自动同步都上传一次，对端每次都判定远端更新而重写本地密钥。

**根因**：设置同步靠「明文值 checksum 有没有变」判断本机有无改动
（`settings-sync.service.ts` 的 `collect`）。AES-GCM 的 salt/iv 每次随机，密文每次都不同，
checksum 就永远在变。顺带还有性能问题：PBKDF2 21 万次迭代一次约 100ms。

**正确做法**：在导出侧按「明文内容哈希」缓存封包，内容没变就返回同一个对象，
密文与 checksum 一起稳定下来。

**缓存键必须带上加密口令**（存口令的 sha256，别存原文）。只比内容哈希会漏掉
「用户改了备份口令」：vault.json 没变 → 命中缓存 → 返回上一轮用旧口令封的包。
对端解外层 payload 正常（外层用新口令），解内层密钥库永远失败；而本机 checksum
没变也不会重传，等于永久卡死，还没法靠「再改一次内容」自救。

### 11.3 目录项的跨设备合并需要 updatedAt，否则「只补缺」会吞掉用户配置

**现象**：A 机给商汤日日新填了自定义校验接口，换到 B 机导入后还是预置的空值。

**根因**：`VaultSource` / `VaultCategory` 原本没有时间戳，合并只能「按 id 只补缺」，
而两边都有同名预置项（id 相同）时，用户的修改永远进不来。

**正确做法**：给目录项加 `updatedAt`（写入时更新，预置默认值不带），
合并按 `远端.updatedAt > 本地.updatedAt` 取新。预置默认值没有时间戳，
所以对端的任何真实修改都会赢过本机的未改动状态。

### 11.4 剪贴板敏感标记要「有效期内持续生效」，且不要留快照

**现象**：手机网页入口一启动，「来」列表里就出现了刚才从密钥库复制的密钥。

**根因**：两处漏拦——① 标记做成「一次性消费」，watcher 消费掉之后标记就没了；
② watcher 虽然没广播，但仍把快照存进 `lastSnapshot`，而
`service.startWebGateway` 会用 `watcher.current` 补发一次当前内容。

**正确做法**：标记按 TTL 持续生效（`isSensitiveClipboardIdentity`，只查询不消费），
被拦下的快照只记 `lastIdentity`（防止下一轮重复判定）、**清空 `lastSnapshot`**；
网页入口的补发路径与「发送当前剪贴板」也要各自查一次这个标记。

### 11.5 vitest 的 node 环境下没有完整的 Web Crypto

**现象**：`getCrypto` 抛 `当前环境不支持 Web Crypto，无法加密备份`，
而命令行 `node -e "typeof crypto.subtle"` 明明是 `object`。

**根因**：全局 `test/setup.ts` 注入的假 `crypto` 只有 `getRandomValues`。

**正确做法**：用到 `subtle` 的测试自己在 `beforeEach` 里换成真的：

```ts
import { webcrypto } from 'node:crypto'
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
```

### 11.6 校验地址选到「公开接口」，等于永远显示可用

**现象**：密钥是错的，测试结果却是「可用」；或者像商汤那样，好端端的密钥被判成「权限受限」。

**根因**：`probeUrl` 挑的端点不是「需要鉴权的只读接口」：

- **公开端点**（`api-inference.modelscope.cn/v1/models`、`integrate.api.nvidia.com/v1/models`、
  `api.novita.ai/v3/openai/models`）不传密钥也返回 200，假密钥同样 200 → 永远判可用。
- **不该用的端点**（`api.assemblyai.com/v2/account`）对无效 token 也回 `200 {}`，同样没有区分度。
- **域名选错**（商汤）：个人版密钥属于 `token.sensenova.cn`，旧配置指向大装置
  `api.sensenova.cn/v1/llm/models` —— 密钥在大装置那边是「认证通过但无权访问」，回 403，
  于是被归成「权限受限」。`openapi.mobvoi.com` 更是整站官网 HTML，根本没有 API。

**正确做法**：验收标准只有一个 —— **拿一个假密钥请求，必须得到 401/403 且响应体明确是鉴权失败**。
拿到 200 或者 HTML 的地址一律不能用作校验。批量自查的办法：把 81 家 `probeUrl` 抽出来，
统一带 `Bearer sk-fake-...` 请求一次，按状态码分组，200 的就是假阳性。
实在没有可鉴权只读接口的平台（出门问问），**宁可不配地址**（会报「不支持」），也不要配一个永远 200 的。

改预置地址时记得同时更新 `LEGACY_PRESET_PROBE_URLS`（`vault-store.ts`），
否则老用户库里存的旧值不会跟着变，修了等于没修。

### 11.7 隐藏/销毁的窗口会让「弹窗」迟到或丢失

**现象**：复制密钥后主窗口弹出来了，但「保存到密钥库」的弹窗要好几秒才出现；窗口在托盘放久了干脆不弹。

**根因**：两件事叠在一起。

- `window-manager` 在隐藏 60 秒后会 `destroy()` 窗口释放内存（`releaseWindow`）。
  这之后再检测到密钥，原实现只遍历 `BrowserWindow.getAllWindows()`，**没有窗口就没人收事件**。
- 窗口在后台时 Chromium 默认开启 `backgroundThrottling`：rAF 停摆、定时器降到每秒一次，
  于是「窗口已经 show 出来」和「弹窗真的画出来」之间隔了好几秒。

**正确做法**：

1. 命中候选时先 `windowManager.showMainWindow()`（会 `cancelRelease` 并把窗口重建起来），
   同步唤出，**再去异步读置顶配置**——反序会让窗口出现凭空晚几十毫秒。
2. 主窗口 `webPreferences.backgroundThrottling: false`，后台也保持正常帧率。
3. 窗口刚重建时 `webContents.isLoading()` 为真，此时 `send` 会撞在「监听器还没注册」的空窗上；
   留一份 `pending`，等 `did-finish-load` 再发，同时让渲染层挂载后主动 `peek` 一次兜底。
4. 检测轮询 400ms → 200ms（读剪贴板开销极低，但它是弹窗总延迟里最固定的那一段）。

实测（最小化窗口 → 写剪贴板 → 弹窗出现）从 5 秒级降到 **约 0.2 秒**。

### 11.8 「字段名敏感」判不到 JSON 字符串容器，密钥会明文躺在备份里

**现象**：设置表里 `type: 'object' | 'array'` 的行，`value` 是 `JSON.stringify` 后的字符串
（`AppSettingsService.setJsonValue` 就是这么写的）。备份加密与无口令降级都只看**字段名**，
`value` 不在名单里 → 里面的 `password` / `apiKey` 既不被加密，也不会被摘除，
网盘备份里就是一串明文 JSON。

**根因**：遍历器把「字符串」一律当成不透明标量，只比较 key 的名字，不看内容格式。

**正确做法**：把这种行当成容器显式识别，解析 → 递归处理 → 再序列化回写。
判定要收得很紧，否则会误改「内容像 JSON 的普通文本」（提示词正文）：

1. 字段名必须是 `value`，同一层还要有 `type` 且为 `object` / `array`；
2. 首字符是 `{` / `[`，`JSON.parse` 成功，且解析结果形状与 `type` 一致。

`parseJsonContainerValue()`（`@shared/backup-crypto`）是这个判定的单一事实源，
加密、解密、`stripBackupCredentials` 三条路径共用；**仅在实际有改动时才重新序列化**，
没命中的容器保持原格式。`encryption.fieldCount` 要把容器内的字段算进去，
否则恢复时会报「加密字段数量与记录不一致」。

**尚未覆盖**：`vaultSecretId` 之类的引用字段只在容器内一并摘除，没有独立的迁移逻辑；
`settings-sync` 不受影响（那边读到的是已经 `JSON.parse` 过的结构化值）。

## 十二、应用锁（本地密码）

### 12.1 锁定范围要按「提示词/密钥库」禁用，而不是放行

需求是：配过大模型必须有密码；锁着时**不能用提示词和密钥库**，其它功能照常。
渲染层的 `canNavigate` 用黑名单（`prompts` / `vault`）而不是白名单——写反了整个功能就失效。
另外别只靠导航守卫：全局快捷键、托盘启动器会绕过窗口内点击，
`shortcut-manager.openLauncher/executeText` 里必须再查一次主进程的锁状态；
剪贴板密钥候选弹窗是全局监听，也要在锁着时收起，否则能直接从系统剪贴板把密钥存进库。

### 12.2 找回密码没有服务端

不接手机号/邮箱，设置密码时生成 24 位恢复码（去掉易混字符），只显示一次，
主进程只存 scrypt 哈希；恢复码用一次即换新。恢复码也丢了时走 `RESET` 确认词，
**先清空 AI 配置里的 Key 和密钥库里的密钥值，再删锁文件**——否则「重置」等于零成本绕过。

### 12.3 关闭应用锁要留痕

用户验证密码关闭后写 `app-lock-skipped.flag`，`autoPromptDismissed` 为真，
否则下次一配模型又被强制弹设置，开关等于关不掉。锁文件 `app-lock.dat` 只放 userData，
不进备份目录、不进设置同步；系统加密不可用时退回机器密钥 AES-GCM，
文件拷到别的机器解不开，比落明文强。

### 12.4 主进程禁止用 WebCrypto 的异步 AES（CipherJob 断言直接 abort）

**现象**：3.2.39 起部分机器安装版启动几秒内闪退（exit 134），stderr 是
`node::crypto::CipherJob<...>::ToResult ... Assertion failed: errors->Empty()`
（`crypto_cipher.h`），无事件日志、无崩溃转储。dev 模式不复现、换全新 userData 不复现。

**根因**：Node 的已知缺陷（nodejs/node#42919 一类）：WebCrypto 的异步 AES 任务
完成时若同时有输出和 OpenSSL 错误，断言 `errors->Empty()` 失败 → 整个进程 abort。
3.2.39 引入密钥库跨设备同步后，设置同步在**每次启动**都会调
`vault:sync:export-package` → `sealSyncPackage` → WebCrypto PBKDF2+AES-GCM 加密，
只要备份口令在（含解密失败的机器），就踩中这条路径。

**正确做法**：主进程一律用 `src/main/vault/backup-crypto-node.ts` 的同步
node:crypto 实现（PBKDF2-SHA256 + AES-256-GCM，密文格式 `enc:v1:` + base64(iv|ct|tag)
与 shared 版完全互通）；渲染层/浏览器/移动端继续用 shared 的 WebCrypto 版。
主进程里 WebCrypto 只允许做 digest 这类无密文输出的操作。

**定位手段**（断言是原生 abort，拿不到 JS 栈）：临时包装 `globalThis.crypto.subtle`
的 encrypt/decrypt/deriveKey，把 `new Error().stack` 打进 stderr，打包后复现即可看到调用点。

### 12.5 safeStorage 钥匙层丢失 ≠ 密钥丢失本身：所有 safeStorage 落盘点必须走双信封

**现象**：3.2.41 覆盖安装后，密钥库里已保存的密钥、MySQL 连接密码全部解不开。
用户确认未删 userData（Local State 还在），但 Chromium os_crypt 的解密钥匙
失效——safeStorage 的 `v10` 密文由「Local State 里 DPAPI 包裹的钥匙」加密，
任何导致该钥匙重置的因素（Local State 损坏/被安全软件清理/系统账户 SID 变化等）
都会让**所有** safeStorage 密文永久不可解，且解密不抛错、只是返回空串。

**教训一：safeStorage 不是可靠的持久加密层**。它依赖 userData/Local State 里
DPAPI 链条，链条断 = 数据全丢。这层「钥匙」比数据本身脆弱得多。

**正确做法（3.2.42 起）**：`src/main/security/storage-resilient.ts` 双信封——
存 `{v:1, ss(safeStorage密文), mk(机器密钥 AES-256-GCM 密文)}`，机器密钥由
`~/.xiaoma-guohe/machine-id.txt`（与 userData 解耦）+ scrypt 派生。解密时先试 ss、
失败落 mk，都不行再退 legacy（裸 base64）。所有 safeStorage 落盘点必须走它：
vault 主密钥、MySQL 密码、WebDAV 密码、备份口令。

**教训二：调用点必须显式传 store**。helper 的默认 store 走 `resolveStore()`，
electron 测试 mock 的 `decryptString` 返回空串而非抛错，会让「解密失败」静默
变成 `via:'ss'` + 空字符串——全部调用点显式传入注入的 store，禁止依赖默认值。

**教训三：判断此类问题的依据**。旧格式密文解出空串/报错 + 用户未删数据目录
→ safeStorage 钥匙层失效，数据不可恢复（没有旧钥匙），只能重录 + 上双信封防复发。

### 12.6 主口令统一：应用锁密码 = 端到端加密口令（不可逆，绝不落盘）

**需求演进（3.2.43）**：用户要求「一个口令、不可逆、多端同密码即可解密同步数据」。
此前「应用锁密码」（门禁，scrypt 哈希）与「备份口令」（同步加密，可逆落盘
`backup-password.enc`）是两套——用户认为密码太多，且明确要求「不能搞可逆加密」。

**最终设计**：应用锁密码 = 唯一主口令，身兼两职。
- 存储：只存 scrypt 哈希（不可逆）。绝无可逆密文、绝不明文落盘。
- 加密：解锁时口令进**内存会话**（`AppLockService.sessionPassword`），所有加密
  （vault 封印、云同步 payload、备份文件）走 `encryptBackupData(data, password)`，
  `PBKDF2(口令, 随机盐) → key → AES-GCM`，**盐随密文走** → 多端设同一口令即派生
  同一 key，天然互解，无需额外机制。
- 会话口令生命周期：`setup/unlock/changePassword/recover` 成功 → 缓存；
  `lock/disable/reset`/重启 → 清除。

**代价（不可逆 + 不落盘的必然结果，已与用户确认）**：重启或锁定后内存无口令，
加密类同步/备份暂停，等用户再输一次密码。「锁着 = 数据不出门」。

**改密码的影响面（关键澄清，避免误以为会丢数据）**：本机密钥值由密钥库主密钥
（safeStorage/双信封）加密，**与主口令无关**，改口令动不到它们。改口令只影响
「云端传输的那份」：下次同步用新口令重新封印上传覆盖。其他设备需改成同一新密码
才能解密新数据（端到端加密的本质）。恢复码重置（拿不到旧口令）时云端旧密文
解不开，需重新上传——这是「彻底忘密码」的合理代价。

**坑：废弃落盘点必须同步移除 settings-sync-registry 登记**。registry 有「防漏扫描」
测试（`test/settings/settings-sync-registry.test.ts`）：登记的存储 locator 必须
在源码里真实存在（无僵尸登记）。删掉 `backup-password.enc` 落盘后，registry 里
`file:backup-password.enc` 那条 entry 成了僵尸 → 测试失败。必须同步删除该 entry。
反向也成立：新增落盘点若未登记，扫描器会报「未登记」。

**注意**：12.5 提到的「所有 safeStorage 落盘点包括备份口令」自 3.2.43 起不再适用
——备份口令已废弃、不再落盘，改由内存会话的主口令承担加密。
