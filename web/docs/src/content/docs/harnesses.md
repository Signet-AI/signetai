---
title: "Harnesses"
description: "Choose a harness to connect to Signet and see what each integration provides."
---

A harness is the tool you run agents in, such as Claude Code, Codex, or OpenCode. A harness integration (a connector) installs Signet into that tool. Depending on the harness, it adds hook commands or a plugin that call the Signet daemon at session events, a `signet` MCP server entry, and an identity file.

## Choose a harness

Connect a harness with `signet connect <id>`, or select harnesses during `signet setup`. The Signet daemon must be running; see [Install](/getting-started/install/). Flags for `signet connect` are on [Integrations and security](/cli/integrations-security/). OpenClaw also needs a plugin package that `signet setup` installs; see [OpenClaw](/harnesses/openclaw/#connect).

| Harness | `<id>` | Session-start context | Prompt recall | Transcript capture | MCP server | Identity file |
|---|---|---|---|---|---|---|
| [Claude Code](/harnesses/claude-code/) | `claude-code` | Yes | Yes | Yes | Yes | None |
| [Codex](/harnesses/codex/) | `codex` | Yes | Yes | Yes | Yes | None |
| [OpenCode](/harnesses/opencode/) | `opencode` | Yes | Yes | Yes | Yes | `~/.config/opencode/AGENTS.md` |
| [OpenClaw](/harnesses/openclaw/) | `openclaw` | Yes | Yes | Yes | No; the plugin adds its own memory tools | None; OpenClaw reads the Signet workspace |
| [Hermes Agent](/harnesses/hermes-agent/) | `hermes-agent` | Yes | Yes | Yes | No; the memory provider adds its own tools | None |
| [Pi](/harnesses/pi/) | `pi` | Yes | Yes | Yes | No; the extension adds its own tools | None |
| [Oh My Pi](/harnesses/oh-my-pi/) | `oh-my-pi` | Yes | Yes | Yes | No | None |
| [Kimi Code](/harnesses/kimi/) | `kimi` | No | No | Remote daemon only | Yes | None |
| [Muse Code](/harnesses/muse-code/) | `muse-code` | Yes | Yes | Yes | Yes | None |
| [ForgeCode](/harnesses/forge/) | `forge` | No | No | No | Yes | `AGENTS.md` in the Forge config directory |
| [Gemini CLI](/harnesses/gemini/) | `gemini` | No | No | No | Yes | `~/.gemini/GEMINI.md` |

What the columns mean:

- **Session-start context**: when a session starts, the daemon returns identity, `MEMORY.md`, and ranked memory previews, and the harness adds them to the agent's context. See [Hooks](/hooks/#session-start).
- **Prompt recall**: on each prompt, the daemon records the turn and adds memories when the prompt names a known person, project, or alias. See [Hooks](/hooks/#prompt-submit).
- **Transcript capture**: the integration sends session evidence to the daemon, turn by turn or as a transcript. Capture writes no memories; [Dreaming](/pipeline/) later derives memory from it. When each harness's sessions close is in [Turn and final boundaries](/hooks/#turn-and-final-boundaries).
- **MCP server**: the connector registers a `signet` MCP server, so the agent can call tools such as `memory_search` and `memory_store`. See [MCP](/mcp/).
- **Identity file**: a file the connector writes into the harness's own config directory. Harnesses without one get identity through session-start context.

For a harness that is not listed, see [Develop a harness integration](/harnesses/develop/).

## Identity file sync

Your identity lives in the Signet workspace (`~/.agents` by default): `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, and `MEMORY.md`. The identity files for OpenCode, ForgeCode, and Gemini CLI are generated from them and start with a "DO NOT EDIT" header. Signet overwrites them, so edit the workspace files, not the generated copies.

`signet connect` and `signet setup` write the identity file. While the daemon runs, it also updates `~/.config/opencode/AGENTS.md` when workspace files change, if `opencode` is in the `harnesses:` list in `agent.yaml`.

For ForgeCode and Gemini CLI, regenerate the file after you edit your identity:

```bash
signet sync
```

`signet sync` runs the install again for every harness in the `harnesses:` list, which also refreshes hooks, built-in skills, and templates. A fresh `signet setup` writes that list; `signet connect` does not add to it. For a harness that is not in the list, run `signet connect <id>` again.

The daemon also writes `agents/<name>/workspace/AGENTS.md` for each named agent in the workspace. Signet-managed OpenClaw agents use these directories as their workspaces.

Signet writes identity files only when the identity mode is `managed`, the default. See [Workspace and identity](/configuration/workspace-identity/#identity-files).
