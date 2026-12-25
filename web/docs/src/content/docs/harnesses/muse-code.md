---
title: "Muse Code"
description: "Connect Signet to Muse Code with hooks and an MCP server in Muse's settings.json."
---

The Muse Code connector adds Signet hooks and an MCP server to Muse's `settings.json`. Each Muse session gets Signet identity and memory context at session start and recall on each prompt. The MCP tools let the agent search and save memory when it decides to.

The hooks capture transcripts and send hook events. They do not write memories. [Dreaming](/pipeline/) reads captured transcripts later and decides what becomes memory.

## Requirements

- Muse Code on macOS or Linux. Windows is not supported.
- The Signet daemon is running. See [Install](/getting-started/install/).
- `SIGNET_AGENT_ID` is unset or `default`. The connector supports only the default agent.

## Connect

```bash
signet connect muse-code
```

`signet setup` also installs the connector when you select Muse Code, and so does the dashboard under **Settings → Connectors**. Options are listed under [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

### Settings file

The connector edits `~/.config/muse/settings.json`, or `$XDG_CONFIG_HOME/muse/settings.json` when `XDG_CONFIG_HOME` is set. It creates the file if it is missing. Your other settings, hooks, and MCP servers are kept.

Under `hooks`, it adds Signet commands for `SessionStart`, `UserPromptSubmit`, and `Stop`. Under `mcp_servers`, it adds:

```json
{
  "mcp_servers": {
    "signet": {
      "transport": "stdio",
      "command": "/usr/local/bin/signet",
      "args": ["connector", "mcp", "muse-code"],
      "env": { "SIGNET_PATH": "/home/you/.agents" },
      "mode": "optional"
    }
  }
}
```

How the command is chosen is in [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers). See the [MCP server reference](/mcp/) for the tools.

The connector does not link skills. Muse Code finds skills in `~/.agents/skills`, so it does not see your Signet skills when your workspace is elsewhere.

## What happens during a session

| Muse event | Signet route | Effect |
|---|---|---|
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Adds identity and memory context. When a local daemon is offline or times out, the hook adds the workspace identity files instead. |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the prompt and adds recalled memory and the current time. |
| `Stop` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Records the turn's final reply. |

`Stop` is a turn boundary, not the end of the session. See [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

Signet records the prompt and the final reply of each turn, not the assistant text or tool calls in between.

## Configuration

The connector writes your workspace path, daemon URL, and any hook timeout variables into the hook commands. After you change one of them, run `signet connect muse-code` again. The timeout variables are on [Environment variables](/configuration/environment/#hook-timeouts).

## Check that it works

1. Open the [settings file](#settings-file) and find the three `-H muse-code` hook commands and `mcp_servers.signet`.
2. Run `signet connector doctor`. It checks the saved connection and any session uploads still waiting.

## Disconnect

```bash
signet disconnect muse-code
```

If `muse-code` is listed under `harnesses` in `agent.yaml`, remove it first, or `signet sync` installs the hooks again.

Disconnect removes the Signet hooks and `mcp_servers.signet` and keeps the rest of the file. Captured session evidence stays. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

## Troubleshooting

**Connect fails with "Refusing to modify".** The settings file is not valid JSON or has a shape Signet does not recognize. The message names the problem. Fix the file and connect again.

**Connect refuses because of `SIGNET_AGENT_ID`.** Unset it, or set it to `default`, and connect again.

**The hooks reach the wrong workspace or daemon.** Run `signet connect muse-code` again from the environment you want.
