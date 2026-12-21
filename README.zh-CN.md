<!-- readme-sync source=README.md blob=25fa88102970a928e9a3f2e616d333967997f006 Generated from README.md by scripts/sync-readme-translations.ts. Manual fixes are kept on later syncs. -->
> [!CAUTION]
> **防骗警示：Signet 没有任何代币或加密货币。** 任何使用 Signet 之名的代币或加密货币都与本项目无关。请不要以为购买它们就是在支持 Signet。

<div align="center">

<a href="https://signetai.sh/"><img src="public/banner-typography.png" alt="Signet AI"></a>

Signet 为你的 AI 智能体提供共享记忆。你可以用它在所用的 AI 工具和模型之间存储、同步并共享记忆、系统提示词、对话记录、机构知识和机密信息。

<a href="https://github.com/Signet-AI/signetai/releases"><img src="https://img.shields.io/github/v/release/Signet-AI/signetai?include_prereleases&style=for-the-badge" alt="GitHub 发布"></a>
<a href="https://www.npmjs.com/package/signetai"><img src="https://img.shields.io/npm/v/signetai?style=for-the-badge" alt="npm"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg?style=for-the-badge" alt="Apache-2.0 许可证"></a>

[快速开始](#快速开始) · [工作原理](#工作原理) · [Harnesses](#harnesses) · [文档](https://docs.signetai.sh/quickstart/) · [Discord](https://discord.gg/Psdeg7sQm7) · [X](https://x.com/signetmemory)

[English](README.md) · [Deutsch](README.de.md) · [한국어](README.ko.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

<sub>本文档为自动翻译版本。如有出入，以[英文原版](README.md)为准。</sub>

</div>

---

Signet 会保存来自智能体对话记录、导入文件和已连接来源的记忆。在后台，一个名为 Dreaming 的过程会构建并维护一张地图，涵盖这些历史中的人物、项目、事实与关系。每一条论断都链接到它所依据的证据。

切换模型或智能体工具时，你的上下文会随之迁移。在大多数 harness 中，智能体会在每次提示之前获得相关记忆，需要更多细节时还能把记忆追溯到其来源。你可以在自己的机器上运行 Signet，也可以将其作为团队的服务器运行。

## 快速开始

任选一种安装方式。它们安装的都是同一个编译好的 Signet 二进制文件；npm 和 Bun 软件包通过对应平台的原生软件包获取它。

```bash
# macOS and Linux
curl -fsSL https://signetai.sh/install.sh | bash

# npm or Bun (Windows, macOS, Linux)
npm install -g signetai
bun add -g signetai
```

在 Windows x64 上，请在 PowerShell 中运行以下命令，然后打开一个新窗口，使更新后的 `PATH` 生效：

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

接着设置工作区：

```bash
signet setup       # create a workspace, start the daemon, and open onboarding
signet status      # confirm the daemon is running
signet dashboard   # browse memory, sources, and settings
```

引导流程会依次带你为智能体命名、连接 harness、选择模型提供方并添加来源。在没有浏览器的机器上，请参阅[无界面设置](https://docs.signetai.sh/getting-started/setup/#headless-setup)。你也可以把下面这段话粘贴给智能体，让它替你完成设置：

```
Install and fully configure Signet AI by following this guide exactly: https://signetai.sh/skill.md
```

支持的平台：Linux x64/arm64、macOS x64/arm64、Windows x64 以及 [Docker](https://docs.signetai.sh/self-hosting/)。详情请参阅[安装指南](https://docs.signetai.sh/getting-started/install/)；已有安装请参阅[升级指南](https://docs.signetai.sh/upgrading/)。

> 日常使用推荐 `stable` 渠道。`nightly` 构建（`install.sh | bash -s -- --nightly`）包含尚未发布的改动，可能不稳定。

## 工作原理

**来源**会把你已有的上下文引入 Signet。已连接的来源在原处建立索引，绝不会被修改。文件和网页通过一次性导入添加（参见[支持的来源与格式](#支持的来源与格式)）。导入的智能体对话记录会保留谁在何时说了什么以及内容来自哪里。中断的导入可以续传，重复导入同一对话记录不会产生重复，你还可以将对话记录导出为 JSONL。

**Dreaming** 让 Signet 所知的内容保持最新。它会结合已有知识阅读新证据，关联其中的人物、项目、事实与关系，标记矛盾，并对论断提出修改。已应用的修改会引用其证据，证据本身绝不会被改写。时效性论断（比如截止日期或某人当前的职位）可以设置复核日期，以便再次核查。仪表盘会显示每一次 Dreaming 运行、它提出的修改以及工具调用。

了解更多：[来源](https://docs.signetai.sh/sources/) · [数据可移植性](https://docs.signetai.sh/cli/data-portability/) · [Dreaming](https://docs.signetai.sh/pipeline/) · [知识图谱](https://docs.signetai.sh/knowledge-graph/) · [架构](https://docs.signetai.sh/architecture/)

### 支持的来源与格式

|来源|说明|
|---|---|
|Obsidian|为一个或多个仓库中的 Markdown 笔记建立索引，并在文件变化时重新扫描。只读。|
|GitHub|Issue、Pull Request、Discussion 以及选定的 Markdown 文档，包括评论。|
|Notion|与 Notion 集成共享的页面和数据库条目。同步时会跳过未改动的页面。|
|Discord|通过机器人令牌、持续连接的机器人网关或本地 Discord 桌面版缓存获取服务器频道和话题。|
|网页|一次性导入公开 URL，提取为带页面元数据的可读 Markdown。|

|格式|扩展名|
|---|---|
|文本和 Markdown|`.txt`, `.text`, `.md`, `.markdown`|
|HTML|`.html`, `.htm`|
|JSON|`.json`|
|CSV|`.csv`|
|Word|`.doc`, `.docx`, `.docm`|
|PowerPoint|`.ppt`, `.pptx`, `.ppsx`|
|Excel|`.xls`, `.xlsx`, `.xlsm`|
|OpenDocument|`.odt`, `.ods`, `.odp`|
|富文本格式|`.rtf`|
|EPUB|`.epub`|
|PDF|`.pdf`|

## Harnesses

harness 是你的智能体运行所在的应用或环境。Signet 通过各 harness 自带的 hooks、插件或扩展接入。对于具备生命周期 hooks 的 harness，你工作时，它会在后台提供记忆、采集对话记录并发送 hook 事件，因此更换智能体时不必从零开始。Gemini CLI 只通过 MCP 接入，因此智能体只有在调用 Signet 工具时才会访问记忆。Kimi Code 的会话和提示 hooks 目前会失败（[#2350](https://github.com/Signet-AI/signetai/issues/2350)）。

|Harness|集成方式|
|---|---|
|[Claude Code](https://code.claude.com/docs/en/overview)|Hooks + MCP|
|[Codex](https://github.com/openai/codex) 和 ChatGPT 桌面版|原生插件，hooks/MCP 兜底|
|[OpenCode](https://github.com/anomalyco/opencode)|插件|
|[OpenClaw](https://github.com/openclaw/openclaw)|插件|
|[Hermes Agent](https://github.com/NousResearch/hermes-agent)|记忆提供方插件|
|[Kimi Code](https://github.com/MoonshotAI/kimi-cli)|Hooks + MCP，ACPX 推理|
|[Pi](https://pi.dev/)|扩展|
|[Oh My Pi](https://github.com/can1357/oh-my-pi)|扩展|
|[Gemini CLI](https://github.com/google-gemini/gemini-cli)|MCP + 生成的 GEMINI.md|
|[ForgeCode](https://forgecode.dev/)|Hooks + MCP|
|[Muse Code](https://dev.meta.ai/docs/muse-code)|Hooks + MCP|

智能体之间也可以通过 Signet [互发消息](https://docs.signetai.sh/hooks/#cross-agent-notifications)。消息会持久保存，并在接收方下一次会话或提示开始时送达。

没看到你使用的 harness？欢迎[提交 issue](https://github.com/Signet-AI/signetai/issues)。配置方法请参阅 [harness 指南](https://docs.signetai.sh/harnesses/)。

## 仪表盘与桌面应用

<img src="public/dashboard-home.webp" alt="Signet 仪表盘主页视图，展示每日简报、最近保存的记忆、活动与系统状态">

在仪表盘中，你可以浏览记忆、连接来源和智能体、修改设置，并观察 Dreaming 的工作过程。它包含一张展示 Signet 所知人物、项目和论断的图谱，以及一个 **Ask Signet** 聊天窗口：它使用已连接的模型基于你的记忆作答，并引用所用的证据。

在浏览器中用 `signet dashboard` 打开它。适用于 macOS（arm64 和 x64）、Linux x64 和 Windows x64 的桌面应用附在每个 [GitHub 发布](https://github.com/Signet-AI/signetai/releases)中。如需改为从源码构建并安装：

```bash
signet desktop install
```

## 检查与信任记忆

- **溯源：**召回结果附带其来源，智能体可以打开原始证据。
- **论断追溯：**你可以通过 CLI、API 或 MCP 询问 Signet 为什么相信某个说法，并获得该论断的历史、相互竞争的论断以及来源段落。
- **智能体范围：**记忆按智能体划分范围；参见[智能体范围](https://docs.signetai.sh/knowledge-graph/#agent-scope)。
- **机密信息：**机密信息以加密方式存储，主密钥保存在操作系统的钥匙串（keyring）中。在没有可用钥匙串的主机上，Signet 会改用兼容密钥，提供方健康状态会将其报告为 degraded；已使用钥匙串的存储在钥匙串被锁定或缺失时会报错，而不会回退。请把钥匙串纳入你的备份计划；参见[机密信息](https://docs.signetai.sh/secrets/)。
- **凭据：**与已知凭据格式匹配的文本（例如 API 密钥）会在召回和上下文结果中被遮盖。
- **保护状态：**`signet status --json` 和 API 会报告工作区各部分的保护依据，以及恢复是否已验证；参见 [Workspace v2](https://docs.signetai.sh/workspace-v2/)。

## 遥测

在你开启之前，遥测一直处于关闭状态。设置流程和仪表盘只会询问一次；CLI 提示默认选“否”。如果你同意，Signet 会发送匿名使用数据：安装与版本计数、功能和 harness 使用情况、各提供方的 token 与费用合计，以及崩溃报告。使用事件不包含记忆内容、提示词、回复或搜索查询。崩溃报告包含错误消息和堆栈行，其中的主目录路径已被移除。每个事件还会写入工作区中的日志，方便你确切查看发送了什么。

npm 软件包在安装时会发送一次匿名安装计数。安装前设置 `SIGNET_TELEMETRY_OPTOUT=1` 即可跳过。之后如需拒绝，请运行 `signet telemetry off`。参见[遥测](https://docs.signetai.sh/analytics/)。

## 文档

[快速上手](https://docs.signetai.sh/quickstart/) · [CLI](https://docs.signetai.sh/cli/) · [配置](https://docs.signetai.sh/configuration/) · [仪表盘](https://docs.signetai.sh/dashboard/) · [Harnesses](https://docs.signetai.sh/harnesses/) · [Hooks](https://docs.signetai.sh/hooks/) · [Skills](https://docs.signetai.sh/skills/) · [机密信息](https://docs.signetai.sh/secrets/) · [认证](https://docs.signetai.sh/auth/) · [SDK](https://docs.signetai.sh/sdk/) · [API](https://docs.signetai.sh/api/) · [自托管](https://docs.signetai.sh/self-hosting/) · [基准测试](https://docs.signetai.sh/benchmarking/) · [路线图](ROADMAP.md) · [仓库结构图](repo.map.yaml)

## 开发

```bash
git clone https://github.com/Signet-AI/signetai.git
cd signetai

bun install
bun run build
bun run test
bun run lint
```

你需要根目录 `package.json` 中 `packageManager` 所固定的 Bun 版本或更新版本，以及通过 rustup 安装的 Rust 工具链。请在 macOS 或 Linux 上进行开发。构建、测试和 CI 检查见 [CONTRIBUTING.md](CONTRIBUTING.md)；如何在不触碰真实记忆的情况下运行开发用守护进程，见 [AGENTS.md](AGENTS.md)。

## 参与贡献

如果你是开源新手，可以从[你的第一个 PR](https://docs.signetai.sh/first-pr/) 开始。代码规范和项目结构请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。在着手贡献重大功能之前请先提交 issue，提交 AI 辅助完成的工作之前请先阅读 [AI 政策](AI_POLICY.md)。

## Star History

<a href="https://star-history.com/#Signet-AI/signetai&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
    <img alt="Signet-AI/signetai 的 Star 历史图表" src="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
  </picture>
</a>

## 贡献者

用心打造，感谢以下贡献者……

<a href="https://github.com/NicholaiVogel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/217880623?v=4&s=48" width="48" height="48" alt="NicholaiVogel" title="NicholaiVogel" /></a> <a href="https://github.com/aaf2tbz"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/260091788?v=4&s=48" width="48" height="48" alt="aaf2tbz" title="aaf2tbz" /></a> <a href="https://github.com/Ostico"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/8008416?v=4&s=48" width="48" height="48" alt="Ostico" title="Ostico" /></a> <a href="https://github.com/BusyBee3333"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/241850310?v=4&s=48" width="48" height="48" alt="BusyBee3333" title="BusyBee3333" /></a> <a href="https://github.com/stephenwoska2-cpu"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258141506?v=4&s=48" width="48" height="48" alt="stephenwoska2-cpu" title="stephenwoska2-cpu" /></a> <a href="https://github.com/PatchyToes"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/256889430?v=4&s=48" width="48" height="48" alt="PatchyToes" title="PatchyToes" /></a> <a href="https://github.com/ddasgupta4"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/ddasgupta4?v=4&s=48" width="48" height="48" alt="ddasgupta4" title="ddasgupta4" /></a> <a href="https://github.com/LeuciRemi"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/44776125?v=4&s=48" width="48" height="48" alt="LeuciRemi" title="LeuciRemi" /></a> <a href="https://github.com/nyashkn"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/1158551?v=4&s=48" width="48" height="48" alt="nyashkn" title="nyashkn" /></a> <a href="https://github.com/Alexi5000"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/135995822?v=4&s=48" width="48" height="48" alt="Alexi5000" title="Alexi5000" /></a> <a href="https://github.com/dragontvstaff"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/279829920?v=4&s=48" width="48" height="48" alt="dragontvstaff" title="dragontvstaff" /></a> <a href="https://github.com/maximhar"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/maximhar?v=4&s=48" width="48" height="48" alt="maximhar" title="maximhar" /></a> <a href="https://github.com/alcar2364"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/alcar2364?v=4&s=48" width="48" height="48" alt="alcar2364" title="alcar2364" /></a> <a href="https://github.com/noamsiegel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/52804845?v=4&s=48" width="48" height="48" alt="noamsiegel" title="noamsiegel" /></a> <a href="https://github.com/lost-orchard"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/lost-orchard?v=4&s=48" width="48" height="48" alt="lost-orchard" title="lost-orchard" /></a> <a href="https://github.com/gpzack"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/271398594?v=4&s=48" width="48" height="48" alt="gpzack" title="gpzack" /></a> <a href="https://github.com/Jarvis-ORC-HPS"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/273477147?v=4&s=48" width="48" height="48" alt="Jarvis-ORC-HPS" title="Jarvis-ORC-HPS" /></a> <a href="https://github.com/nanookclaw"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258741235?v=4&s=48" width="48" height="48" alt="nanookclaw" title="nanookclaw" /></a> <a href="https://github.com/quannon"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/5967?v=4&s=48" width="48" height="48" alt="quannon" title="quannon" /></a> <a href="https://github.com/arnavgoel17"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/136158339?v=4&s=48" width="48" height="48" alt="arnavgoel17" title="arnavgoel17" /></a> <a href="https://github.com/glen-tl"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/270518453?v=4&s=48" width="48" height="48" alt="glen-tl" title="glen-tl" /></a> <a href="https://github.com/mikemikimike"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/186855910?v=4&s=48" width="48" height="48" alt="mikemikimike" title="mikemikimike" /></a>
<br clear="left" />

## 许可证

Apache-2.0。

---

[signetai.sh](https://signetai.sh) ·
[文档](https://docs.signetai.sh) ·
[讨论区](https://github.com/Signet-AI/signetai/discussions) ·
[Issues](https://github.com/Signet-AI/signetai/issues)
