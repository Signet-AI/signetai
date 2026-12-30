> [!CAUTION]
> **Scam warning: Signet has no token or coin.** Any token or coin using the Signet name has nothing to do with this project. Do not buy it thinking it supports Signet.

<div align="center">

<a href="https://signetai.sh/"><img src="public/banner-typography.png" alt="Signet AI"></a>

Signet gives your AI agents a shared memory. You can use it to store, sync, and share memories, system prompts, transcripts, institutional knowledge, and secrets across the AI tools and models you use.

<a href="https://github.com/Signet-AI/signetai/releases"><img src="https://img.shields.io/github/v/release/Signet-AI/signetai?include_prereleases&style=for-the-badge" alt="GitHub release"></a>
<a href="https://www.npmjs.com/package/signetai"><img src="https://img.shields.io/npm/v/signetai?style=for-the-badge" alt="npm"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg?style=for-the-badge" alt="Apache-2.0 License"></a>

[Quick start](#quick-start) · [How it works](#how-it-works) · [Harnesses](#harnesses) · [Docs](https://docs.signetai.sh/quickstart/) · [Discord](https://discord.gg/Psdeg7sQm7) · [X](https://x.com/signetmemory)

[English](README.md) · [Deutsch](README.de.md) · [한국어](README.ko.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

</div>

---

Signet keeps memory from your agent transcripts, imported files, and connected sources. In the background, a process called Dreaming builds and maintains a map of the people, projects, facts, and relationships in that history. Each claim links back to the evidence it came from.

If you switch models or agent tools, your context comes with you. In most harnesses, your agent gets relevant memory before each prompt, and it can follow a memory back to its source when it needs more detail. You can run Signet on your own machine or as a server for your team.

## Quick start

Pick one installation method. They all install the same compiled Signet binary; the npm and Bun packages fetch it through a matching native package.

```bash
# macOS and Linux
curl -fsSL https://signetai.sh/install.sh | bash

# npm or Bun (Windows, macOS, Linux)
npm install -g signetai
bun add -g signetai
```

On npm 12, allow the native package and its install script: `npm install -g --allow-remote=all --allow-scripts=signetai signetai`.

On Windows x64, run this in PowerShell, then open a new window to get the updated `PATH`:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

Then set up a workspace:

```bash
signet setup       # create a workspace, start the daemon, and open onboarding
signet status      # confirm the daemon is running
signet dashboard   # browse memory, sources, and settings
```

Onboarding walks you through naming your agent, connecting harnesses, choosing a model provider, and adding sources. On a machine without a browser, see [headless setup](https://docs.signetai.sh/getting-started/setup/#headless-setup). You can also have an agent do the setup by pasting this to it:

```
Install and fully configure Signet AI by following this guide exactly: https://signetai.sh/skill.md
```

Supported platforms: Linux x64/arm64, macOS x64/arm64, Windows x64, and [Docker](https://docs.signetai.sh/self-hosting/). See the [installation guide](https://docs.signetai.sh/getting-started/install/) for details and the [upgrade guide](https://docs.signetai.sh/upgrading/) for existing installs.

> We recommend the `stable` channel for everyday use. `nightly` builds (`install.sh | bash -s -- --nightly`) contain unreleased work and can break.

## How it works

**Sources** bring context you already have into Signet. Connected sources are indexed in place and never edited. Files and web pages come in through a one-time import (see [supported sources and formats](#supported-sources-and-formats)). Imported agent transcripts keep who said what, when, and where it came from. An interrupted import resumes, importing the same transcript again doesn't duplicate it, and you can export transcripts back out as JSONL.

**Dreaming** keeps what Signet knows up to date. It reads new evidence alongside existing knowledge, links the people, projects, facts, and relationships it finds, flags contradictions, and proposes changes to claims. Applied changes cite their evidence, and the evidence itself is never rewritten. A time-sensitive claim, like a deadline or someone's current role, can carry a review date so it gets checked again. The dashboard shows each Dreaming pass, its proposed changes, and its tool calls.

Read more: [Sources](https://docs.signetai.sh/sources/) · [Data portability](https://docs.signetai.sh/cli/data-portability/) · [Dreaming](https://docs.signetai.sh/pipeline/) · [Knowledge graph](https://docs.signetai.sh/knowledge-graph/) · [Architecture](https://docs.signetai.sh/architecture/)

### Supported sources and formats

|Source|Notes|
|---|---|
|Obsidian|Indexes the Markdown notes in one or more vaults and rescans them as files change. Read-only.|
|GitHub|Issues, pull requests, discussions, and selected Markdown docs, with comments.|
|Notion|Pages and database entries shared with a Notion integration. A sync skips unchanged pages.|
|Discord|Guild channels and threads through a bot token, a live bot gateway connection, or your local Discord Desktop cache.|
|Web pages|One-time import of a public URL, extracted to readable Markdown with page metadata.|

|Format|Extensions|
|---|---|
|Text and Markdown|`.txt`, `.text`, `.md`, `.markdown`|
|HTML|`.html`, `.htm`|
|JSON|`.json`|
|CSV|`.csv`|
|Word|`.doc`, `.docx`, `.docm`|
|PowerPoint|`.ppt`, `.pptx`, `.ppsx`|
|Excel|`.xls`, `.xlsx`, `.xlsm`|
|OpenDocument|`.odt`, `.ods`, `.odp`|
|Rich Text Format|`.rtf`|
|EPUB|`.epub`|
|PDF|`.pdf`|

## Harnesses

A harness is the app or environment your agent runs in. Signet connects through each harness's own hooks, plugins, or extensions. Where a harness has lifecycle hooks, Signet supplies memory in the background, captures transcripts, and sends hook events as you work, so you don't start over when you switch agents. Gemini CLI connects through MCP only, so the agent reaches memory only when it calls a Signet tool.

|Harness|Integration|
|---|---|
|[Claude Code](https://code.claude.com/docs/en/overview)|Hooks + MCP|
|[Codex](https://github.com/openai/codex) and ChatGPT desktop|Native plugin, hooks/MCP fallback|
|[OpenCode](https://github.com/anomalyco/opencode)|Plugin|
|[OpenClaw](https://github.com/openclaw/openclaw)|Plugin|
|[Hermes Agent](https://github.com/NousResearch/hermes-agent)|Memory provider plugin|
|[Kimi Code](https://github.com/MoonshotAI/kimi-cli)|Hooks + MCP, ACPX inference|
|[Pi](https://pi.dev/)|Extension|
|[Oh My Pi](https://github.com/can1357/oh-my-pi)|Extension|
|[Gemini CLI](https://github.com/google-gemini/gemini-cli)|MCP + generated GEMINI.md|
|[ForgeCode](https://forgecode.dev/)|Hooks + MCP|
|[Muse Code](https://dev.meta.ai/docs/muse-code)|Hooks + MCP|

Agents can also [message each other](https://docs.signetai.sh/hooks/#cross-agent-notifications) through Signet. A message stays unread until the recipient acknowledges it or it expires.

Don't see your harness? [Open an issue](https://github.com/Signet-AI/signetai/issues). See the [harness guides](https://docs.signetai.sh/harnesses/) for setup.

## Dashboard and desktop

<img src="public/dashboard-home.webp" alt="Signet dashboard home view showing the daily brief, recently saved memories, activity, and system status">

The dashboard is where you browse memory, connect sources and agents, change settings, and watch Dreaming work. It includes a graph of the people, projects, and claims Signet knows about, and an **Ask Signet** chat that answers from your memory with a connected model and cites the evidence it used.

Open it in your browser with `signet dashboard`. The desktop app for macOS (arm64 and x64), Linux x64, and Windows x64 is attached to each [GitHub release](https://github.com/Signet-AI/signetai/releases). To build and install it from source instead:

```bash
signet desktop install
```

## Inspecting and trusting memory

- **Provenance:** recall results carry their source, so an agent can open the original evidence.
- **Claim traces:** you can ask why Signet believes something and get the claim's history, competing claims, and source passages, from the CLI, API, or MCP.
- **Agent scope:** memory is scoped per agent; see [agent scope](https://docs.signetai.sh/knowledge-graph/#agent-scope).
- **Secrets:** secrets are stored encrypted, with the master key in your OS keyring. A host with no keyring available uses a compatibility key instead, and provider health reports it as degraded. Once a store uses the keyring, a locked or missing keyring is an error, not a fallback. Include the keyring in your backup plan; see [Secrets](https://docs.signetai.sh/secrets/).
- **Credentials:** text that matches a known credential format, such as an API key, is redacted from recall and context results.
- **Protection status:** `signet status --json` and the API report the protection evidence for each part of your workspace and whether a restore has been verified; see [Workspace v2](https://docs.signetai.sh/workspace-v2/).

## Telemetry

Telemetry is off until you turn it on. Setup and the dashboard ask once; the CLI prompt defaults to no. If you opt in, Signet sends anonymous usage data: install and version counts, feature and harness use, token and cost totals per provider, and crash reports. Usage events don't include memory content, prompts, responses, or search queries. Crash reports include the error message and stack, which can contain local paths and other text from the error. Every event is also written to a log in your workspace so you can read exactly what was sent.

The npm package sends one anonymous install count when it installs. Set `SIGNET_TELEMETRY_OPTOUT=1` before installing to skip it. Run `signet telemetry off` to decline later. See [Telemetry](https://docs.signetai.sh/analytics/).

## Documentation

[Quickstart](https://docs.signetai.sh/quickstart/) · [CLI](https://docs.signetai.sh/cli/) · [Configuration](https://docs.signetai.sh/configuration/) · [Dashboard](https://docs.signetai.sh/dashboard/) · [Harnesses](https://docs.signetai.sh/harnesses/) · [Hooks](https://docs.signetai.sh/hooks/) · [Skills](https://docs.signetai.sh/skills/) · [Secrets](https://docs.signetai.sh/secrets/) · [Auth](https://docs.signetai.sh/auth/) · [SDK](https://docs.signetai.sh/sdk/) · [API](https://docs.signetai.sh/api/) · [Self-hosting](https://docs.signetai.sh/self-hosting/) · [Benchmarks](https://docs.signetai.sh/benchmarking/) · [Roadmap](ROADMAP.md) · [Repository map](repo.map.yaml)

## Development

```bash
git clone https://github.com/Signet-AI/signetai.git
cd signetai

bun install
bun run build
bun run test
bun run lint
```

You need Bun at the version pinned in the root `package.json` (`packageManager`) or newer, and a Rust toolchain from rustup. Develop on macOS or Linux. [CONTRIBUTING.md](CONTRIBUTING.md) covers builds, tests, and CI checks. [AGENTS.md](AGENTS.md) explains how to run a development daemon without touching your real memory.

## Contributing

If you're new to open source, start with [Your First PR](https://docs.signetai.sh/first-pr/). For code conventions and project structure, see [CONTRIBUTING.md](CONTRIBUTING.md). Open an issue before contributing significant features, and read the [AI Policy](AI_POLICY.md) before submitting AI-assisted work.

## Star History

<a href="https://star-history.com/#Signet-AI/signetai&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
    <img alt="Star history chart for Signet-AI/signetai" src="https://api.star-history.com/svg?repos=Signet-AI/signetai&type=Date" />
  </picture>
</a>

## Contributors

Made with love by...

<a href="https://github.com/NicholaiVogel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/217880623?v=4&s=48" width="48" height="48" alt="NicholaiVogel" title="NicholaiVogel" /></a> <a href="https://github.com/aaf2tbz"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/260091788?v=4&s=48" width="48" height="48" alt="aaf2tbz" title="aaf2tbz" /></a> <a href="https://github.com/Ostico"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/8008416?v=4&s=48" width="48" height="48" alt="Ostico" title="Ostico" /></a> <a href="https://github.com/BusyBee3333"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/241850310?v=4&s=48" width="48" height="48" alt="BusyBee3333" title="BusyBee3333" /></a> <a href="https://github.com/stephenwoska2-cpu"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258141506?v=4&s=48" width="48" height="48" alt="stephenwoska2-cpu" title="stephenwoska2-cpu" /></a> <a href="https://github.com/PatchyToes"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/256889430?v=4&s=48" width="48" height="48" alt="PatchyToes" title="PatchyToes" /></a> <a href="https://github.com/ddasgupta4"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/ddasgupta4?v=4&s=48" width="48" height="48" alt="ddasgupta4" title="ddasgupta4" /></a> <a href="https://github.com/LeuciRemi"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/44776125?v=4&s=48" width="48" height="48" alt="LeuciRemi" title="LeuciRemi" /></a> <a href="https://github.com/nyashkn"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/1158551?v=4&s=48" width="48" height="48" alt="nyashkn" title="nyashkn" /></a> <a href="https://github.com/Alexi5000"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/135995822?v=4&s=48" width="48" height="48" alt="Alexi5000" title="Alexi5000" /></a> <a href="https://github.com/dragontvstaff"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/279829920?v=4&s=48" width="48" height="48" alt="dragontvstaff" title="dragontvstaff" /></a> <a href="https://github.com/maximhar"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/maximhar?v=4&s=48" width="48" height="48" alt="maximhar" title="maximhar" /></a> <a href="https://github.com/alcar2364"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/alcar2364?v=4&s=48" width="48" height="48" alt="alcar2364" title="alcar2364" /></a> <a href="https://github.com/noamsiegel"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/52804845?v=4&s=48" width="48" height="48" alt="noamsiegel" title="noamsiegel" /></a> <a href="https://github.com/lost-orchard"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/lost-orchard?v=4&s=48" width="48" height="48" alt="lost-orchard" title="lost-orchard" /></a> <a href="https://github.com/gpzack"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/271398594?v=4&s=48" width="48" height="48" alt="gpzack" title="gpzack" /></a> <a href="https://github.com/Jarvis-ORC-HPS"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/273477147?v=4&s=48" width="48" height="48" alt="Jarvis-ORC-HPS" title="Jarvis-ORC-HPS" /></a> <a href="https://github.com/nanookclaw"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/258741235?v=4&s=48" width="48" height="48" alt="nanookclaw" title="nanookclaw" /></a> <a href="https://github.com/quannon"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/5967?v=4&s=48" width="48" height="48" alt="quannon" title="quannon" /></a> <a href="https://github.com/arnavgoel17"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/136158339?v=4&s=48" width="48" height="48" alt="arnavgoel17" title="arnavgoel17" /></a> <a href="https://github.com/glen-tl"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/270518453?v=4&s=48" width="48" height="48" alt="glen-tl" title="glen-tl" /></a> <a href="https://github.com/mikemikimike"><img align="left" hspace="4" src="https://avatars.githubusercontent.com/u/186855910?v=4&s=48" width="48" height="48" alt="mikemikimike" title="mikemikimike" /></a>
<br clear="left" />

## License

Apache-2.0.

---

[signetai.sh](https://signetai.sh) ·
[docs](https://docs.signetai.sh) ·
[discussions](https://github.com/Signet-AI/signetai/discussions) ·
[issues](https://github.com/Signet-AI/signetai/issues)
