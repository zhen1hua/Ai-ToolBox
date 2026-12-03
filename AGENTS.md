# 小马过河Ai-ToolBox agent instructions

Before creating or changing any desktop, desktop-Web or mobile interface under `src/renderer`, read and follow [`docs/AI_UI_DESIGN_PROMPT.md`](docs/AI_UI_DESIGN_PROMPT.md).

The design prompt is a required implementation contract. New UI must use the canonical design tokens and the bordered, tinted-surface design language defined there. Do not add local theme systems or revive deprecated variables.

Ionic mobile pages follow the mobile section of the design prompt: iOS-style Ionic pages built on the same tokens. Desktop Naive UI layout rules do not apply to them.

> UI contributions must follow [AI_UI_DESIGN_PROMPT.md](docs/AI_UI_DESIGN_PROMPT.md).

## 工程规范（动手前必读）

[`docs/engineering-pitfalls.md`](docs/engineering-pitfalls.md) 记录了本项目里真实踩过、
且容易再次踩的坑，每条都给出「现象 → 根因 → 正确做法」。**在写代码前扫一遍对应章节**，尤其注意：

- **换行符**：Windows 下用 Python 写文件会把 LF 变成 CRLF，直接让 locale JSON 测试失败
- **Shell**：含反引号的长文本不要经 bash heredoc 传给脚本，会被当命令执行并污染项目根目录
- **测试**：jsdom 缺 `crypto.subtle`，加密测试要在用例内部注入 webcrypto；
  `decryptBackupData` 第三个参数是必需的，漏传会静默返回原值
- **加密**：敏感字段名按精确名匹配会漏（`webdavPassword` / `apiToken` 等会明文上云），
  新增密钥字段命名时先看该文档 §5
- **设置同步**：新增设置存储点必须在 `src/shared/settings-sync-registry.ts` 登记，否则防漏测试变红
- **新增功能的备份与同步（强制）**：任何新增用户可配置项、业务数据表、导入导出能力，动手前必须按
  [`docs/engineering-pitfalls.md` §10](docs/engineering-pitfalls.md) 逐项确认；漏接登记 / 通道 / 测试的改动不予验收
- **Git**：`origin` 是原作者的仓库，**永不推送**；备份推 `backup`（可能需 `git -c remote.backup.proxy= push`）

## Local CLI for prompt data

小马过河Ai-ToolBox's data lives only inside the running desktop app (Electron renderer's IndexedDB). To create, read, update, fill, or "挖空" (add `{{variable}}` placeholders to) prompts and categories from a terminal or from an agent session, use the bundled CLI instead of touching IndexedDB directly — there is no other supported way to reach this data from outside the app process:

```bash
node bin/xiaoma-guohe.js --help
```

The CLI talks to a running copy of 小马过河Ai-ToolBox over a local, token-authenticated loopback connection that is off by default; the user must enable it once in Settings → Local CLI. Run `node bin/xiaoma-guohe.js status` first to confirm connectivity, then `node bin/xiaoma-guohe.js --help` (and `... <command> --help`) for the full command reference — that help text, not this file, is the source of truth for available commands and flags.

## 版本号

版本信息只在 `package.json` 的 `version` 和 `buildRevision` 里手写（读作 `2.1.1 (1)`），各平台的构建号从这两个字段推导，改完后运行 `yarn version:sync` 同步到原生工程。规则见 [`docs/versioning.md`](docs/versioning.md)，不要手改 `build.gradle` 或 `project.pbxproj` 里的版本字段。
