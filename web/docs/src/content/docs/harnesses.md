---
title: "Harnesses"
description: "Choose a harness to connect to Signet and see what each integration provides."
---

A harness is the tool you run agents in, such as Claude Code, Codex, or OpenCode. A harness integration (a connector) installs Signet into that tool. Depending on the harness, it adds hook commands or a plugin that call the Signet daemon at session events, a `signet` MCP server entry, and an identity file. Harnesses expose different events, so each integration provides a different part of the list below.

## Choose a harness

Connect a harness with `signet connect <id>`, or select harnesses during `signet setup`. The Signet daemon must be running; see [Install](/getting-started/install/). Flags for `signet connect` are on [Integrations and security](/cli/integrations-security/).

| Harness | `<id>` | Session-start context | Prompt recall | Transcript capture | MCP server | Identity file |
|---|---|---|---|---|---|---|
| [Claude Code](/harnesses/claude-code/) | `claude-code` | Yes | Yes | Yes | Yes | None |
| [Codex](/harnesses/codex/) | `codex` | Yes | Yes | Yes | Yes | None |
| [OpenCode](/harnesses/opencode/) | `opencode` | Yes | Yes | Yes | Yes | `~/.config/opencode/AGENTS.md` |
| [OpenClaw](/harnesses/openclaw/) | `openclaw` | Yes | Yes | Yes | No; the plugin adds its own memory tools | None; OpenClaw reads the Signet workspace |
| [Hermes Agent](/harnesses/hermes-agent/) | `hermes-agent` | Yes | Yes | Yes | No; the memory provider adds its own tools | None |
| [Pi](/harnesses/pi/) | `pi` | Yes | Yes | Yes | No; the extension adds its own tools | None |
| [Oh My Pi](/harnesses/oh-my-pi/) | `oh-my-pi` | Yes | Yes | Yes | No | None |
| [Kimi Code](/harnesses/kimi/) | `kimi` | Fails ([#2350](https://github.com/Signet-AI/signetai/issues/2350)) | Fails ([#2350](https://github.com/Signet-AI/signetai/issues/2350)) | Remote daemon only ([#2014](https://github.com/Signet-AI/signetai/issues/2014)) | Yes | None |
| [Muse Code](/harnesses/muse-code/) | `muse-code` | Yes | Yes | Yes | Yes | None |
| [ForgeCode](/harnesses/forge/) | `forge` | No | No | No | Yes | `AGENTS.md` in the Forge config directory |
| [Gemini CLI](/harnesses/gemini/) | `gemini` | No | No | No | Yes | `~/.gemini/GEMINI.md` |

What the columns mean:

- **Session-start context**: when a session starts, the daemon returns identity, `MEMORY.md`, and ranked memory previews, and the harness adds them to the agent's context. See [Hooks](/hooks/#session-start).
- **Prompt recall**: on each prompt, the daemon records the turn and adds memories when the prompt names a known person, project, or alias. See [Hooks](/hooks/#prompt-submit).
- **Transcript capture**: the integration sends the session transcript to the daemon as evidence. Capture writes no memories; Dreaming later derives memory from transcripts. On a local daemon, the Claude Code and Kimi Code `SessionEnd` hooks end the session but do not capture the harness transcript file ([#2014](https://github.com/Signet-AI/signetai/issues/2014)); Claude Code's prompts and replies are still recorded turn by turn. Signet declares no native final event for Codex, Muse Code, and OpenClaw, so their sessions close through Signet's own final reasons or the stale-session sweep. Per-harness boundaries are in [Turn and final boundaries](/hooks/#turn-and-final-boundaries).
- **MCP server**: the connector registers a `signet` MCP server, so the agent can call tools such as `memory_search` and `memory_store`. The tools and per-harness MCP setup are on [MCP](/mcp/).
- **Identity file**: a file the connector writes into the harness's own config directory. Harnesses without one get identity through session-start context.

ForgeCode and Gemini CLI have no lifecycle hooks. They get Signet through MCP tools and the generated identity file only.

`signet connect openclaw` patches the OpenClaw config but does not install the `@signetai/signet-memory-openclaw` plugin package. `signet setup` with OpenClaw selected installs it, and so does `signet sync` when `openclaw` is in the `harnesses:` list in `agent.yaml`. See [OpenClaw](/harnesses/openclaw/).

For a harness that is not listed, see [Develop a harness integration](/harnesses/develop/).

## Identity file sync

Your identity lives in the Signet workspace (`~/.agents` by default): `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, and `MEMORY.md`. Signet owns the files it generates from them and overwrites them. Edit the workspace files, not the generated copies.

Signet writes identity files only when the identity mode is `managed`, the default. See [Workspace and identity](/configuration/workspace-identity/#identity-files).

### When you connect

`signet connect` and `signet setup` write the identity file for OpenCode, ForgeCode, and Gemini CLI. Below a header, the generated file holds the `AGENTS.md` content, followed by `SOUL.md`, `IDENTITY.md`, `USER.md`, and `MEMORY.md`, each under a generated heading. Missing or empty files are skipped. The Gemini CLI file also tells the agent to check its Signet inbox each turn, since Gemini CLI has no hooks.

These files start with this header. ForgeCode adds a `# Managed by Signet (@signet/connector-forge)` line above it.

```text
# Auto-generated from /home/you/.agents/AGENTS.md
# Source: /home/you/.agents/AGENTS.md
# Generated: 2026-12-16T18:00:00.000Z
# DO NOT EDIT - changes will be overwritten
# Edit the source files in /home/you/.agents/ instead
```

`signet sync` runs each connector's install again for every harness in the `harnesses:` list in `agent.yaml`. `signet setup` writes that list. `signet connect` does not add to it.

### While the daemon runs

The daemon watches `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, `agent.yaml`, and the `agents/` directory in the workspace. It syncs 2 seconds after the last change. If a sync is already running, it runs once more after that sync finishes. Each sync:

- Rewrites `~/.config/opencode/AGENTS.md` when `opencode` is in the `harnesses:` list and `~/.config/opencode` exists. A `MEMORY.md` that Dreaming generated is left out of this file.
- Writes `agents/<name>/workspace/AGENTS.md` for each named agent under `agents/` in the workspace. Signet-managed OpenClaw agents use these directories as their workspaces.
- Refreshes `SIGNET-ARCHITECTURE.md` in the workspace.

The daemon writes the OpenCode file with a different header. Its related-documents list shows only files that exist:

```text
# AGENTS.md
# ============================================================================
# AUTO-GENERATED from /home/you/.agents/AGENTS.md by Signet
# Generated: 2026-12-16T18:00:00.000Z
#
# DO NOT EDIT THIS FILE - changes will be overwritten
# Edit the source file instead: /home/you/.agents/AGENTS.md
#
# Signet Agent Home: /home/you/.agents
# Dashboard: http://127.0.0.1:3850
# CLI: signet --help
#
# Related documents:
#   - /home/you/.agents/SOUL.md (Personality & tone)
#   - /home/you/.agents/USER.md (User profile & preferences)
#   - /home/you/.agents/agent.yaml (Configuration & settings)
#
# Memory commands: /remember <content> | /recall <query>
# ============================================================================
```

The daemon does not rewrite the ForgeCode or Gemini CLI identity files when workspace files change ([#2480](https://github.com/Signet-AI/signetai/issues/2480)). After you edit identity files, regenerate them:

```bash
signet sync
```

`signet sync` regenerates them only for harnesses in the `harnesses:` list. Otherwise, run `signet connect forge` or `signet connect gemini` again. `signet sync` also refreshes hooks, built-in skills, and templates.

When the identity mode is `passthrough` or `off`, the daemon writes no harness identity files and no named-agent `AGENTS.md` files, but still refreshes `SIGNET-ARCHITECTURE.md`. On each sync it deletes the Signet-generated OpenCode and Gemini CLI files for harnesses in the `harnesses:` list.
