---
title: "Kimi Code (Kimi CLI)"
description: "Connect Signet to Kimi Code with hook entries in config.toml and an MCP server in mcp.json."
---

The Kimi connector adds Signet hooks to Kimi's `config.toml`, registers the Signet MCP server in Kimi's `mcp.json`, and links your workspace skills. The MCP tools let the agent search and save memory when it decides to. In Kimi Code 2.11, the hooks do not add context or record prompts; see [What happens during a session](#what-happens-during-a-session).

## Requirements

- Kimi Code is installed.
- The Signet daemon is running. See [Install](/getting-started/install/).

## Connect

```bash
signet connect kimi
```

`signet setup` also installs the connector when you select Kimi, and so does the dashboard under **Settings → Connectors**. Options are listed under [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

### Kimi home

The connector uses the first of these that applies:

1. `KIMI_SHARE_DIR`, if set.
2. `KIMI_CODE_HOME`, if set.
3. `~/.kimi`, if it exists.
4. `~/.kimi-code`, if it exists.
5. `~/.kimi`.

Set the same variable for `signet connect` that Kimi uses, or the connector writes to a different home.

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
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Prints identity and memory context. When a local daemon is offline or times out, the hook prints the workspace identity files instead. |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the prompt and prints recalled memory and the current time. |
| `SessionEnd` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Closes the session. The installed hooks carry no replies and name no transcript file, so only recorded prompts are kept. |

The hooks run, but Kimi does not use everything they print:

- **Kimi Code 2.11** ignores the printed session-start context. It sends prompts in a format Signet does not read, so the prompt hook adds no recall and records nothing. `kimi -p` does not run the `SessionEnd` hook.
- **Kimi CLI 1.52**, the archived Python version, ignores what both hooks print. Signet records prompts passed on the command line, but not prompts typed in the interactive shell.

To give Kimi your memory, ask it to use the Signet MCP tools.

`SessionEnd` is a final boundary; see [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

## Configuration

`SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1` in Kimi's environment turns off every Signet hook. See [Bypass](/hooks/#bypass). Hook timeout variables are on [Environment variables](/configuration/environment/#hook-timeouts); run `signet connect kimi` again after you change one.

Signet can also use Kimi for its own background model calls. See [ACPX targets](/configuration/inference-routing/#acpx-targets).

## Check that it works

1. Open `mcp.json` in the Kimi home and find `mcpServers.signet` with `connector mcp kimi` in its arguments.
2. Start Kimi and ask it to search Signet memory. It should call `memory_search`.
3. Run `signet connector doctor`. It checks the saved connection and any session uploads still waiting.

## Disconnect

```bash
signet disconnect kimi
```

Disconnect removes the Signet hooks, `mcpServers.signet`, and the skill links it made. Your own files in the Kimi home and captured session evidence stay. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

## Troubleshooting

**Connect or disconnect stops at `config.toml`.** You added your own settings to a Signet `[[hooks]]` table. Move them to a hook of your own and run the command again.

**The hooks went to the wrong Kimi home.** Disconnect, set the [variable Kimi uses](#kimi-home), and connect again.

**Connect fails with "could not parse".** `mcp.json` is not valid JSON. Connect undoes its changes. Fix the file and connect again.
