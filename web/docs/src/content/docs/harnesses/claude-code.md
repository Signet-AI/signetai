---
title: "Claude Code"
description: "Connect Signet to Claude Code with command hooks in ~/.claude/settings.json and an MCP server in ~/.claude.json."
---

The Claude Code connector installs command hooks and an MCP server. Each Claude Code session gets Signet identity and memory context at session start, recall on each prompt, and messages from other agents. The MCP tools let the agent search and save memory when it decides to.

## Requirements

- Claude Code is installed.
- The Signet daemon is running. See [Install](/getting-started/install/).

## Connect

```bash
signet connect claude-code
```

`signet setup` also installs the connector when you select Claude Code, and so does the dashboard under **Settings → Connectors**. Options are listed under [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

The command changes these files. When `CLAUDE_CONFIG_DIR` is set, they are all in that directory instead.

| Path | Change |
|---|---|
| `~/.claude/settings.json` | Adds Signet hooks for `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PreCompact`, `Stop`, and `SessionEnd`. Your own hooks stay in place. |
| `~/.claude.json` | Sets `mcpServers.signet`. Other servers are kept. |
| `~/.claude/skills/<name>` | Adds one symlink for each skill directory in `<workspace>/skills`. A real directory with the same name is left alone. |
| `~/.claude/CLAUDE.md` | Deleted only if an older Signet version generated it. A file you wrote is not touched. |

The MCP entry looks like this. `signet` may be an absolute path or a Node or Bun command; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

```json
{
  "mcpServers": {
    "signet": {
      "type": "stdio",
      "command": "signet",
      "args": ["connector", "mcp", "claude-code"],
      "env": {}
    }
  }
}
```

See the [MCP server reference](/mcp/) for the tools.

## What happens during a session

| Claude Code event | Signet route | Effect |
|---|---|---|
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Adds identity and memory context to the session. When a local daemon is offline or times out, the hook adds the workspace identity files instead. |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the prompt and adds recalled memory and the current time. |
| `PreToolUse` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Adds unread messages from other agents. |
| `PreCompact` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Records a checkpoint. Claude Code compacts with its own instructions. |
| `Stop` | [`POST /api/hooks/stop`](/api/sessions-hooks/#post-apihooksstop) | Records the turn's final reply. |
| `SessionEnd` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Closes the session and queues capture of its transcript file. After `/clear`, a local daemon captures nothing. |
| `SessionStart`, `Stop` | [`POST /api/cross-agent/wake`](/api/sessions-hooks/#post-apicross-agentwake) | Waits in the background and wakes an idle session when another agent sends it a direct message. See [Direct-message wake](/hooks/#direct-message-wake). |

`Stop` is a turn boundary and `SessionEnd` is a final boundary; see [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

The `Stop` hook runs in the background. In print mode (`claude -p`), Claude Code can exit before it finishes, so the last reply can be missing until Signet reads the transcript file.

## Configuration

| Variable | Effect |
|---|---|
| `SIGNET_SESSION_START_TIMEOUT` | How long the session-start hook waits |
| `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long the prompt and `PreToolUse` hooks wait |
| `SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1` | Turns off every Signet hook. See [Bypass](/hooks/#bypass) |

Set these in the environment Claude Code starts from. After you change a timeout, also run `signet connect claude-code` again with the variable set. Defaults and ranges are on [Environment variables](/configuration/environment/#hook-timeouts).

## Check that it works

1. Run `claude mcp get signet`. It shows the stdio server with `connector mcp claude-code` in its arguments.
2. In a Claude Code session, run `/hooks` and look for the `signet hook` entries.
3. Start a new session. It opens with Signet context.
4. Run `signet connector doctor`. It checks the saved connection and any session uploads still waiting.

## Disconnect

```bash
signet disconnect claude-code
```

Disconnect removes the Signet hooks, `mcpServers.signet`, and the skill symlinks it made. Your own hooks and skills and captured session evidence stay. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

## Troubleshooting

**Connect fails with "could not parse".** `~/.claude.json` is not valid JSON. Connect undoes its changes. Fix the file and run the command again.

**A session opens with only your identity files.** The local daemon was offline or slow. Check `signet status`. If it is slow, raise `SIGNET_SESSION_START_TIMEOUT` as described under [Configuration](#configuration).

**Connect fails with "Refusing to modify".** `~/.claude/settings.json` is not valid JSON or its `hooks` value is not an object. Fix the file and run the command again.
