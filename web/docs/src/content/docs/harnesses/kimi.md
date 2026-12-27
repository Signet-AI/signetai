---
title: "Kimi Code (Kimi CLI)"
description: "Connect Signet to Kimi Code with hook entries in config.toml and an MCP server in mcp.json."
---

The Kimi connector adds Signet hooks to Kimi's `config.toml`, registers the Signet MCP server in Kimi's `mcp.json`, and links your workspace skills. The hooks give Kimi your context at session start and recalled memory on each prompt. The MCP tools let the agent search and save memory when it decides to.

## Requirements

- Kimi Code is installed.
- The Signet daemon is running. See [Install](/getting-started/install/).

## Connect

```bash
signet connect kimi
```

`signet setup` also installs the connector when you select Kimi, and so does the dashboard under **Settings → Connectors**. Options are listed under [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

### Kimi home

The connector writes to `KIMI_SHARE_DIR` if set, then `KIMI_CODE_HOME` if set, then `~/.kimi` if it exists, then `~/.kimi-code` if it exists.

Kimi Code reads `~/.kimi-code` by default; `~/.kimi` belongs to the older Kimi CLI. To make sure Signet connects to Kimi Code, set this in your shell profile before you connect:

```bash
export KIMI_CODE_HOME="$HOME/.kimi-code"
```

### Files

| Path in the Kimi home | Change |
|---|---|
| `config.toml` | Adds `[[hooks]]` entries for `SessionStart`, `UserPromptSubmit`, and `SessionEnd`. Your own hooks are kept. |
| `mcp.json` | Sets `mcpServers.signet`. Other servers are kept. |
| `skills` | Links your workspace skills. Your own skills are kept. |

The MCP entry looks like this. `signet` may be an absolute path or a Node or Bun command; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

```json
{
  "mcpServers": {
    "signet": {
      "command": "signet",
      "args": ["connector", "mcp", "kimi"]
    }
  }
}
```

See the [MCP server reference](/mcp/) for the tools.

## What happens during a session

| Kimi event | Signet route | Effect |
|---|---|---|
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Adds identity and memory context. When a local daemon is offline or times out, the hook adds the workspace identity files instead. |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the prompt and adds recalled memory and the current time. |
| `SessionEnd` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Closes the session. Signet keeps your prompts, not Kimi's replies. |

Use Kimi Code 2.9 or later to get both session-start context and recall. Kimi Code 2.8 uses only recall. The older Kimi CLI uses neither, so ask it to use the Signet MCP tools instead.

`SessionEnd` is a final boundary; see [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

## Configuration

`SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1` in Kimi's environment turns off every Signet hook. See [Bypass](/hooks/#bypass). Hook timeout variables are on [Environment variables](/configuration/environment/#hook-timeouts); run `signet connect kimi` again after you change one.

Signet can also use Kimi for its own background model calls. See [ACPX targets](/configuration/inference-routing/#acpx-targets).

## Check that it works

1. Open `mcp.json` in the Kimi home and find `mcpServers.signet` with `connector mcp kimi` in its arguments.
2. Start Kimi Code and send a prompt. It shows a `UserPromptSubmit hook` block with what Signet added.
3. Run `signet connector doctor`. It checks the saved connection and any session uploads still waiting.

## Disconnect

```bash
signet disconnect kimi
```

Disconnect removes the Signet hooks, `mcpServers.signet`, and the skill links it made. Your own files in the Kimi home and captured session evidence stay. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

## Troubleshooting

**Connect or disconnect fails and names `config.toml`.** Signet cannot update its hooks there without changing your settings, usually because a Signet `[[hooks]]` table was edited. Move your settings to a hook of your own and run the command again.

**Kimi shows no Signet hooks or tools.** They might be in the wrong Kimi home. Disconnect, set the [variable Kimi uses](#kimi-home), and connect again.

**Connect fails with "could not parse".** `mcp.json` is not valid JSON, and connect changed nothing. Fix the file and connect again.
