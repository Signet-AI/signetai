---
title: "Kimi Code (Kimi CLI)"
description: "Connect Signet to Kimi Code with hook entries in config.toml and an MCP server in mcp.json."
---

The Kimi connector registers the Signet MCP server in Kimi's `mcp.json`, adds Signet hooks to Kimi's `config.toml`, and links your workspace skills. The MCP tools let the agent search and save memory when it decides to.

The hooks send hook events. They do not write memories. [Dreaming](/pipeline/) decides later what becomes memory.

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
| `SessionEnd` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Reports the end of the session. With a remote daemon, also uploads the transcript. |

`SessionEnd` is a final boundary; see [Turn and final boundaries](/hooks/#turn-and-final-boundaries). During the session, the agent reaches Signet by calling MCP tools.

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

If `kimi` is listed under `harnesses` in `agent.yaml`, remove it first, or `signet sync` installs the hooks again.

Disconnect removes the Signet hooks, `mcpServers.signet`, and the skill links that point into the workspace. Your own files in the Kimi home and captured session evidence stay. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

## Troubleshooting

**Kimi sessions start without Signet context or recall.** The session-start and prompt hooks fail before they reach the daemon. Ask the agent to search Signet memory with its MCP tools instead ([#2350](https://github.com/Signet-AI/signetai/issues/2350)).

**The hooks went to the wrong Kimi home.** Disconnect, set the [variable Kimi uses](#kimi-home), and connect again.

**The `signet` MCP server is missing.** Check that `mcp.json` is valid JSON, then run `signet connect kimi` again.
