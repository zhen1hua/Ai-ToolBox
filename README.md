<div align="center">

![Logo](docs/images/logo.png)

# 小马过河Ai-ToolBox

![100% 本地数据](https://img.shields.io/badge/数据存储-100%25本地-success?style=flat&logo=database&logoColor=white) ![AI 支持](https://img.shields.io/badge/AI-支持多模型-blue?style=flat&logo=openai&logoColor=white) ![桌面端](https://img.shields.io/badge/桌面端-Windows-purple?style=flat&logo=electron&logoColor=white)

一个本地优先的 AI 提示词管理工具：收藏的提示词能带变量反复用，本机的 AI 项目也能顺手管起来。

所有数据存在本机，默认不需要联网；AI 既可以接本地模型，也可以接在线 API。

![主界面](docs/images/image-main.png)

[🔗 仓库](https://github.com/zhen1hua/Ai-ToolBox) | [⬇️ 下载](https://github.com/zhen1hua/Ai-ToolBox/releases)

</div>

> **关于这个仓库**：本项目基于 [yarin-zhang/AI-Gist](https://github.com/yarin-zhang/AI-Gist) 修改而来，是一个个人维护的分支，遵循原项目的 AGPL-3.0 许可证。
> 当前**只维护 Windows 桌面版**，其它平台已经停止更新，详见[平台支持现状](#-平台支持现状)。

## ✨ 能做什么

### 提示词

- **变量填充**：正文里用 `{{变量名}}` 挖空，调用时填值，变量支持文本、数字、选项、列表、开关等类型。
- **Jinja 模板**：需要条件、循环时切换到 Jinja 模式，同一套变量照常填。
- **多种视图**：工作台（列表 + 正文 + 填写区）、卡片、表格，外加按分类分组的文件夹视图。
- **组织方式**：分类、标签、收藏、搜索，筛选条件可叠加。
- **使用记录与版本历史**：每次复制都留一条记录，正文改动留历史版本，事后能翻、能回。

![变量填充](docs/images/image-variable-fill.png)

### AI 辅助

- **多模型接入**：本地 Ollama、LM Studio，在线 OpenAI、DeepSeek、硅基流动等，可设全局首选。
- **AI 生成**：从一句话描述生成提示词，系统提示词可自定义。
- **快速调整**：在编辑页一键「更简短 / 更丰富 / 更通用 / 更口语 / 提取变量 / 生成标题和描述」，改动以对比形式呈现，你决定是否采纳。

![AI 快速调整](docs/images/image-ai-quick-adjust.png)

### 项目与规范

- **项目扫描**：扫描本机的 AI 项目，按占用空间、文件数、最后修改时间排序，看得出哪些该收拾。
- **清理临时文件**：清理构建产物、缓存、日志等，删进回收站而不是直接抹掉；默认跳过 180 天内活跃过的项目，勾选项目时只处理勾选的。
- **Git 备份**：把项目备份成本机裸仓库，可推送远端；支持查看差异、按版本回滚。
- **规范同步**：一份原稿挂到多个项目，同步时做三方合并，冲突留标记等你裁决；原稿或项目路径换机器后可以重新绑定，不会凭空造目录。

### 数据与同步

- **本地优先**：数据存在本机 IndexedDB，默认不联网也能用。
- **完整备份**：导出完整备份（含 API 密钥，请自行保管）、导入恢复；也可以导出 CSV / JSON 做可读存档。
- **多设备同步**：WebDAV 或 iCloud 自动同步业务数据与设置，另有 MySQL 同步通道。
- **局域网**：局域网剪贴板，手机浏览器打开 `http://电脑IP:43120`，扫电脑屏幕上的二维码即可与电脑互传（票据 10 分钟一换，扫一次长期有效）。

### 其它

- **多语言**：简体中文、繁体中文、英文、日语、意大利语。
- **技能商店**：浏览、安装技能，下载与账号切换依赖本机安装的 WorkBuddy Shift 登录态（只读取账号文件，不启动也不修改它）。

## ⬇️ 下载

| 平台 | 安装包 | 说明 |
|------|--------|------|
| ![Windows](https://custom-icon-badges.demolab.com/badge/Windows-0078D6?logo=windows11&logoColor=white) | [Windows 安装版（Setup）](https://github.com/zhen1hua/Ai-ToolBox/releases/latest) | 常规安装，写入开始菜单，支持卸载 |
| ![Windows](https://custom-icon-badges.demolab.com/badge/Windows-0078D6?logo=windows11&logoColor=white) | [Windows 便携版（Portable）](https://github.com/zhen1hua/Ai-ToolBox/releases/latest) | 单文件，免安装，放在 U 盘里也能跑 |

只提供 Windows 安装包，其它平台不再发布，原因见下一节。

## 🖥 平台支持现状

| 平台 | 状态 | 说明 |
|------|------|------|
| Windows 桌面 | ✅ 维护中 | 安装版 + 便携版，功能更新只在这里发布 |
| macOS 桌面 | ⏸ 停止更新 | 上游项目曾发布，本分支没有跟进，不提供安装包 |
| Linux 桌面 | ⏸ 停止更新 | 同上 |
| Android | ⏸ 停止更新 | 同上 |
| iOS | ⏸ 停止更新 | 同上 |

代码里的多平台构建配置（macOS / Linux / Android / iOS）和脚本都还留着，但**本分支不验证、不发布、也不保证可用**。需要这些平台请回到上游项目 [yarin-zhang/AI-Gist](https://github.com/yarin-zhang/AI-Gist)。

## 🚀 安装说明

- **安装版**：下载 `.exe` 双击运行，按提示安装。
- **便携版**：下载后直接运行，不写注册表；数据仍保存在用户目录，换机器时记得用「完整备份」搬数据。
- 首次启动会创建本地数据库，不需要联网；要接在线 AI 时再到「设置 → 模型管理」里填 API 地址与密钥。

## 📸 界面截图

<table>
  <tr>
    <td align="center"><img src="docs/images/image-main.png" alt="卡片视图" width="420"><br>卡片视图</td>
    <td align="center"><img src="docs/images/image-table-view.png" alt="表格视图" width="420"><br>表格视图</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/image-folder-view.png" alt="文件夹视图" width="420"><br>文件夹视图与分类</td>
    <td align="center"><img src="docs/images/image-filter.png" alt="筛选" width="420"><br>按分类与标签筛选</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/image-variable-fill.png" alt="变量填充" width="420"><br>变量填充</td>
    <td align="center"><img src="docs/images/image-edit-prompt.png" alt="编辑提示词" width="420"><br>编辑提示词与变量面板</td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/image-ai-quick-adjust.png" alt="AI 快速调整" width="420"><br>AI 快速调整</td>
    <td align="center"><img src="docs/images/image-ai-config.png" alt="模型管理" width="420"><br>模型管理</td>
  </tr>
</table>

## 🛠 开发说明

### 安装依赖

```bash
yarn install
```

### 启动开发环境

```bash
yarn dev          # 启动桌面端并开启热重载
yarn dev:web      # 只在浏览器里预览渲染层
```

渲染层改动由 Vite 热更新；主进程与 preload 改动会自动重新编译并重启客户端。

### 打包

```bash
yarn build        # 构建主进程与渲染层，输出到 build/
yarn build:win    # 构建 Windows 安装包与便携版，输出到 dist/
```

### 文档

- [项目架构指南](./docs/project-architecture.md)
- [Web 本地部署与多端差异说明](./docs/web-deployment-and-platform-differences.md)
- [工程踩坑记录](./docs/engineering-pitfalls.md)

## 🤝 贡献

**来源与署名**

本项目是 [yarin-zhang/AI-Gist](https://github.com/yarin-zhang/AI-Gist) 的修改版（fork），界面设计、提示词管理、AI 接入等基础能力来自原作者 [@yarin-zhang](https://github.com/yarin-zhang)，在此致谢。原项目同样采用 AGPL-3.0 许可证。

本分支的主要改动：

- 全局改名为「小马过河Ai-ToolBox」
- 新增「项目管理」：扫描本机项目、清理临时文件（进回收站、按活跃度跳过）、Git 备份与回滚
- 新增「规范同步」：一份原稿挂载到多个项目、三方合并、冲突裁决、版本回滚、路径重新绑定
- 原稿 Markdown 编辑器，代码高亮改用随包静态资源，断网可用
- 数据同步补上 MySQL 通道，并修复删除标记重复导致同步整轮失败的问题

**反馈**

有问题或建议请在本仓库提交 Issue 或 Pull Request。改动请保持现有代码风格，提交信息用 Conventional Commits。

## 📄 许可证

本项目采用 [AGPL-3.0](./LICENSE)。使用、修改、分发请遵守该许可证条款：衍生作品需要同样以 AGPL-3.0 开源，并通过网络提供服务时也要提供源码。
