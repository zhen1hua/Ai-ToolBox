# WorkBuddy 官方账号适配器（account-adapter）

两个模块，分工明确：

| 模块 | 用途 | 需要官方客户端？ |
|---|---|---|
| `official_account.py` | 实时账号：跟随官方客户端当前登录账号调用官方 API | 需要（运行中） |
| `market_store.py` | **应用商店**：连接器/插件/专家市场浏览与搜索 | **完全不需要**（免登录） |

旧「账号登录器」已废弃。实时账号调用经官方客户端本地 IPC（wbipc 命名管道）
透传，自动携带官方客户端**当前登录账号**的凭据；登录过期/续期全部由官方客户端
托管。历史账号不做维护。

## 应用商店（免登录，重点）

商店数据全部来自**公开静态源**，官方客户端没登录、没运行都能用：

- WorkBuddy 连接器市场：`https://static.workbuddy.cn/connector-agent-plugins/connector-plugins.zip`（腾讯 COS 公开包，642 个连接器）
- CodeBuddy 插件市场：`https://download.codebuddy.cn/plugin-marketplace/codebuddy-plugins-official-*.zip`（206 个插件，URL 从官方本地 `.zip-metadata.json` 读取）
- 离线兜底：官方客户端本地缓存 `~/.workbuddy/connectors-marketplace-sources/` 与 `~/.workbuddy/plugins/marketplaces/`（同一份 marketplace.json 格式）

注意：云端检索接口 `/api/v2/open-platform/market-wb-plugins/*` 需要 Authorization
（匿名/带官方头均 401），wbipc 技能通道又只放行 `content-type/accept` 两个头——
所以商店浏览走公开静态包是唯一免登录路径，实测有效。

```bash
python market_store.py search tencent          # 搜索（连接器+插件+专家）
python market_store.py list --market connectors   # 分页浏览（含类目统计）
python market_store.py detail tencent-docs     # 详情（本地缓存目录+文件清单）
python market_store.py refresh                 # 从公开 zip 刷新到 cache/（只抽 marketplace.json）
```

## 实时账号（跟随官方登录）

原样取自 WorkBuddy 5.12.3 内置技能的 `workbuddy_ipc/`（官方协议客户端，未修改）。

## 文件

- `official_account.py` — 适配层（账号清单 + 官方通道调用 + CLI）
- `workbuddy_ipc/` — 官方 IPC 协议客户端（原样取自 WorkBuddy 5.12.3 内置技能
  `workbuddy-builtin/skills/library/workbuddy_ipc/`，未修改）
- `_common.py` — 官方技能库公共 HTTP 封装（原样复制）
- `probe_wbipc.py` / `probe_entitlement.py` — 通道探测脚本（排查用）

## 原理

1. 读官方发现文件 `~/.workbuddy/wbipc/endpoint.json`（含命名管道地址 + ticket）
2. HMAC 双向握手（官方协议 v1）
3. 取 `wb.request` 管道，用 `http.fetch` 方法把官方 REST 请求交给客户端透传
   （客户端自动加当前登录账号的鉴权）
4. 官方 API 清单见内置技能 `skills/library/api-manifest.json`（54 个
   `/space/api/agent/v1/*` 接口：空间/文档/数据库/记录等）

### 昵称（当前登录账号）

官方客户端自身会把当前账号快照落盘（渲染进程经 `account-snapshot:persist`
IPC → 主进程写入）：

```
~/.workbuddy/storage/skeleton/account-snapshot.json
{ "primary": { version:1, uid, nickname, type, editionType, avatarUrl, isPro, savedAt, ... } }
```

适配层 `read_official_snapshot()` 按官方同款校验（version==1、uid/nickname
字符串、savedAt 数字）读取；`list_local_accounts()` 会把当前账号置顶并填上
昵称/头像/版本，其余历史账号本地无昵称快照（nickname 为 null）。

## 用法

```bash
# 官方本地账号库清单（当前账号置顶 + 昵称）
python official_account.py accounts

# 当前登录账号快照（昵称/头像/版本）
python official_account.py me

# 官方客户端在线状态（可握手 = 客户端在跑且已登录）
python official_account.py status

# 经官方通道调 API（示例：列出当前账号的空间）
MSYS_NO_PATHCONV=1 python official_account.py api POST \
  /space/api/agent/v1/list-user-spaces --body '{"scene":"user","limit":10,"offset":0}'
```

```python
from official_account import list_local_accounts, call_api, current_login_state

accounts = list_local_accounts()          # [{uid, last_active, session_count, ...}]
state = current_login_state()             # {"online": true, "pipes": [...]}
r = call_api("POST", "/space/api/agent/v1/list-user-spaces",
             body={"scene": "user", "limit": 10, "offset": 0})
```

## 已验证（2026-12-09）

- wbipc 握手成功，宿主开放 4 条管道：`wb.entitlement` / `wb.request` /
  `wb.slidep-telemetry` / `wb.wecom-a2a`
- 本地官方账号库：6 个账号（5 个有会话记录 + 1 个仅有目录）
- `list-user-spaces` 真实调用成功 `code:0`，返回账号下空间数据

## 注意

- Git Bash 下调 CLI 要带 `MSYS_NO_PATHCONV=1`，否则 `/space/...` 会被改写成
  本地路径导致 `path contains whitespace` 报错。
- 调用身份 = 客户端**当前登录**的那个账号；切换账号后无需改代码，自动跟随。
- 客户端没在运行时握手会失败（`E_NOT_WORKBUDDY`），属预期行为。
