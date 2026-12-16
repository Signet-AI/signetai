---
title: "Claude Code"
description: "Connect Signet to Claude Code with command hooks in ~/.claude/settings.json and an MCP server in ~/.claude.json."
---

The Claude Code connector installs command hooks and an MCP server. Each Claude Code session then gets Signet identity and memory context at session start, recall on each prompt, unread messages from other agents before tool calls, summary instructions before compaction, and a wake-up when another agent sends it a direct message while it is idle. The hooks record each prompt and each turn's final reply. On a local daemon, session end does not capture the Claude Code transcript file ([#2014](https://github.com/Signet-AI/signetai/issues/2014)). MCP tools let the agent search and save memory when it decides to.

The hooks capture transcripts and send events. They do not write memories. [Dreaming](/pipeline/) reads captured transcripts later and decides what becomes memory.

## Requirements

- Claude Code is installed.
- The Signet daemon is running. `signet connect` asks the daemon who you are before it changes any file.
- The hooks can run a Signet launcher. See [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

## Connect

```bash
signet connect claude-code
```

`signet connector install claude-code` does the same thing. `signet setup` also installs the connector when you select Claude Code, and the dashboard's harness list can connect it on the daemon's machine. Options are listed under [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

The command changes these files:

| Path | Change |
|---|---|
| `~/.claude/settings.json` | Adds the Signet hook entries listed below under `hooks`. |
| `~/.claude.json` | Sets `mcpServers.signet`. |
| `~/.claude/skills/<name>` | Adds one symlink for each skill directory in `<workspace>/skills`. A real directory with the same name is left alone. |
| `~/.claude/CLAUDE.md` | Deleted only if it starts with the header Signet used when it generated this file. A file you wrote is not touched. |
| `<workspace>/AGENTS.md` | A legacy `<!-- SIGNET:START -->` … `<!-- SIGNET:END -->` block is removed, if present. |

Signet does not write `CLAUDE.md`. Identity and memory arrive through the session-start hook.

### Hooks

Each command starts with the resolved Signet launcher, shown here as `signet`. On Windows, `$(pwd)` is `%CD%`.

| Event | Command | Timeout |
|---|---|---|
| `SessionStart` | `signet hook session-start -H claude-code --project "$(pwd)"` | session-start budget + 5 s (20 s by default) |
| `SessionStart` | `signet hook wake -H claude-code --project "$(pwd)"`, with `asyncRewake: true` | 3600 s |
| `UserPromptSubmit` | `signet hook user-prompt-submit -H claude-code --project "$(pwd)"` | prompt-submit budget + 5 s (10 s by default) |
| `PreToolUse` | `signet hook notifications -H claude-code --hook PreToolUse --project "$(pwd)" --hook-json` | prompt-submit budget + 5 s (10 s by default) |
| `PreCompact` | `signet hook pre-compaction -H claude-code --project "$(pwd)"` | 10 s |
| `SessionEnd` | `signet hook session-end -H claude-code` | 15 s |
| `Stop` | `signet hook stop -H claude-code`, with `async: true` | none |
| `Stop` | `signet hook wake -H claude-code --project "$(pwd)"`, with `asyncRewake: true` | 3600 s |

Signet recognizes its own entries as a `hook <name> -H claude-code` command run by the Signet CLI: a `signet` executable, or Node.js or Bun running `signet.js`. A command from another tool that only mentions a Signet path is not treated as Signet's. Each install removes the old Signet entries and adds new ones after your own groups on each event. Hooks you added stay in place.

If `settings.json` is not valid JSON, is not a JSON object, or has a `hooks` value that is not an object, connect and disconnect stop with an error and leave the file unchanged.

### MCP server

The connector writes a stdio server to `~/.claude.json`, where Claude Code reads user MCP servers:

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

`command` and any arguments before `connector` are the resolved Signet launcher. `signet connector mcp claude-code` relays MCP requests to the daemon with the credential stored for Claude Code. Other servers in the file are kept. On an existing Signet entry, your own `env` keys are kept and Signet's credential, daemon, and agent keys are dropped. See the [MCP server reference](/mcp/) for the tools.

## What happens during a session

| Claude Code event | Signet route | Effect |
|---|---|---|
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Prints identity and memory context, which Claude Code adds to the session. With a local daemon that is offline or times out, the hook prints the workspace identity files instead. |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the prompt and prints recalled memory and the current time. |
| `PreToolUse` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Adds unread messages from other agents as context. |
| `PreCompact` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Prints summary instructions, which Claude Code adds to its compaction instructions. |
| `Stop` | [`POST /api/hooks/stop`](/api/sessions-hooks/#post-apihooksstop) | Records the turn's final reply from `last_assistant_message`. Prints nothing. |
| `SessionEnd` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Ends the session. On a local daemon it returns `"queued": false` and does not capture the transcript file named in `transcript_path` ([#2014](https://github.com/Signet-AI/signetai/issues/2014)). With a remote daemon, the transcript is uploaded and queued for capture. |
| `SessionStart`, `Stop` (wake hooks) | [`POST /api/cross-agent/wake`](/api/sessions-hooks/#post-apicross-agentwake) | Waits for a direct message. When one arrives, the hook exits with code 2 and Claude Code passes the message to the model. |

`Stop` is a turn boundary and `SessionEnd` is a final boundary; see [Turn and final boundaries](/hooks/#turn-and-final-boundaries). Wake limits are in [Direct-message wake](/hooks/#direct-message-wake).

The `Stop` hook runs in the background, so it never delays or blocks a turn, and a reply can be recorded after the next prompt. In print mode (`claude -p`), Claude Code stops unfinished background hooks when it exits, so the last reply can be missing.

The connector does not register `SubagentStop`, so subagent replies are not recorded as turns of the main session.

## Configuration

The connector reads two timeout variables when it writes `settings.json`:

- `SIGNET_SESSION_START_TIMEOUT` (or the older `SIGNET_FETCH_TIMEOUT`) sets the `SessionStart` timeout.
- `SIGNET_PROMPT_SUBMIT_TIMEOUT` sets the `UserPromptSubmit` and `PreToolUse` timeouts.

The hook commands do not carry these variables. `signet hook` reads them again when it runs, so set them in the environment Claude Code starts from as well, then run `signet connect claude-code` again to rewrite the timeouts. Defaults and ranges are on [Environment variables](/configuration/environment/#hook-timeouts).

`SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1` in Claude Code's environment makes every Signet hook exit before it contacts the daemon. See [Bypass](/hooks/#bypass).

To use a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

### Claude Code memory files

Separately from the connector, the daemon indexes Claude Code's own memory files under `~/.claude` (`projects/*/memory/`, `session-memory/`, `agent-memory/`, and `agent-memory-local/`) as a source. Recall can return them with Claude Code as their source. Signet does not rewrite these files.

## Check that it works

1. Run `claude mcp get signet`. It shows the stdio server with `connector mcp claude-code` in its arguments.
2. In a Claude Code session, run `/hooks` and look for the `signet hook` entries on `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PreCompact`, `SessionEnd`, and `Stop`.
3. Start a new session. It opens with Signet context. If it opens with the identity files and a status line only, the local daemon was offline or slow.
4. Run `signet connector doctor`. It reports connector credentials, key files, and session uploads still waiting.

## Disconnect

```bash
signet disconnect claude-code
```

Disconnect removes the Signet hook entries from `~/.claude/settings.json` and `mcpServers.signet` from `~/.claude.json`. It leaves your own hooks, the skill symlinks in `~/.claude/skills`, and captured session evidence. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

When `~/.claude/settings.json` exists, the command removes those entries and then fails with "Harness integration removal could not be verified; registry state was retained", so the stored connector entry stays ([#2481](https://github.com/Signet-AI/signetai/issues/2481)). Disconnecting from the dashboard's harness list does not have this problem.

## Troubleshooting

**Signet hooks come back after you disconnect.** `signet update install` reinstalls the Claude Code hooks whenever `~/.claude/settings.json` exists ([#2482](https://github.com/Signet-AI/signetai/issues/2482)). `signet sync` reinstalls every harness listed under `harnesses` in `agent.yaml`, so remove `claude-code` from that list before you disconnect.

**The `signet` MCP server is missing.** If `~/.claude.json` is not valid JSON, connect skips the MCP entry and still reports success ([#2483](https://github.com/Signet-AI/signetai/issues/2483)). Fix the file and run `signet connect claude-code` again.

**Session-start context is cut off by the timeout.** The hook timeout is fixed when the connector writes `settings.json`. After you change a timeout variable, run `signet connect claude-code` again.

**Connect fails with "Refusing to modify".** `~/.claude/settings.json` is not valid JSON or its `hooks` value is not an object. Fix the file and run the command again.
