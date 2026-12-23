---
title: "Muse Code"
description: "Connect Signet to Muse Code with hooks and an MCP server in Muse's settings.json."
---

The Muse Code connector adds Signet hooks and an MCP server to Muse's `settings.json`. The hooks print Signet identity and memory context at session start and recall on each prompt. They record each prompt and, at the end of each turn, the turn's final reply. MCP tools let the agent search and save memory when it decides to.

The hooks capture transcripts and send events. They do not write memories. [Dreaming](/pipeline/) reads captured transcripts later and decides what becomes memory. The connector installs no compaction hook, no notification hooks beyond session start and prompt submit, and no idle wake.

## Requirements

- Muse Code on macOS or Linux. Connect refuses on Windows.
- The Signet daemon is running. `signet connect` asks the daemon who you are before it changes any file.
- `SIGNET_AGENT_ID` is unset or `default` when you connect. Muse hooks cannot carry another agent yet, so connect refuses.
- The hooks can run a Signet launcher. See [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

## Connect

```bash
signet connect muse-code
```

`signet connector install muse-code` does the same thing. `signet setup` also installs the connector when you select Muse Code, and the dashboard's harness list can connect it on the daemon's machine. Options are listed under [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

### Settings file

The connector edits `$XDG_CONFIG_HOME/muse/settings.json` when `XDG_CONFIG_HOME` is an absolute path, and `~/.config/muse/settings.json` otherwise. It adds Signet hook groups under `hooks` and a `signet` entry under `mcp_servers`. Other settings, hooks, and MCP servers are kept. Each install replaces only the Signet entries.

If the file does not exist, the connector creates it with `"schema_version": 1` and file mode `0600`. A directory it has to create gets mode `0700`; an existing directory keeps its mode, and an existing file keeps its mode. If `settings.json` is a symlink, its target is updated.

The connector refuses to change an existing file, and says why, when:

- it is not valid JSON or not a JSON object;
- `schema_version` is not `1`;
- `hooks` or `mcp_servers` is not an object;
- an event under `hooks` is not an array of groups, a group has no `hooks` array of objects, or a handler `timeout` is not a non-negative integer.

Fix the file and connect again.

The connector also removes a legacy `<!-- SIGNET:START -->` … `<!-- SIGNET:END -->` block from `<workspace>/AGENTS.md`, if present.

### Hooks

| Event | Command | Timeout |
|---|---|---|
| `SessionStart` | `signet hook session-start -H muse-code --codex-json` | session-start budget + 5 s (20 s by default) |
| `UserPromptSubmit` | `signet hook user-prompt-submit -H muse-code --codex-json` | prompt-submit budget + 2 s (7 s by default) |
| `Stop` | `signet hook session-end -H muse-code` | 30 s |

`signet` stands for the resolved Signet launcher. Each command starts with environment assignments, for example:

```text
SIGNET_PATH=/home/you/.agents /usr/local/bin/signet hook session-start -H muse-code --codex-json
```

The connector writes these variables into every hook command and into the MCP entry's `env`, so the hooks and the MCP server use the same workspace and daemon:

- `SIGNET_PATH`: the absolute workspace path. Always set.
- `SIGNET_DAEMON_URL`: set when the daemon URL is not `http://127.0.0.1:3850`. During `signet connect` this is the URL you connect to.
- `SIGNET_SESSION_START_TIMEOUT`, `SIGNET_FETCH_TIMEOUT`, and `SIGNET_PROMPT_SUBMIT_TIMEOUT`: copied when set.

The hook commands carry no credential. `signet hook` uses the key stored for Muse Code when you connected.

### MCP server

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

`command` and any arguments before `connector` are the resolved Signet launcher. `signet connector mcp muse-code` relays MCP requests to the daemon with the credential stored for Muse Code. See the [MCP server reference](/mcp/) for the tools.

### Skills

The connector does not link skills. Muse Code finds skills in `~/.agents/skills`. When your Signet workspace is elsewhere, Muse does not see its skills. `signet setup` warns about this; `signet connect muse-code` currently does not.

## What happens during a session

| Muse event | Signet route | Effect |
|---|---|---|
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Prints identity and memory context as `hookSpecificOutput.additionalContext` JSON. With a local daemon that is offline or times out, the context is the workspace identity files. |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the prompt and prints recalled memory and the current time as `additionalContext` JSON. |
| `Stop` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Records the turn's final reply from `last_assistant_message` when the payload names no transcript file. On a local daemon it does not queue transcript capture. |

The connector hooks `Stop`, not `SessionEnd`. Signet declares `Stop` as a turn boundary for Muse Code and declares no final event; sessions close through Signet's own final reasons or the stale-session sweep. See [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

Signet records the prompt and the final reply of each turn. It does not record assistant text or tool calls in the middle of a turn.

## Configuration

The variables above are fixed when the connector writes `settings.json`. Run `signet connect muse-code` again after you change the workspace, the daemon URL, or a timeout variable. Defaults and ranges for the timeouts are on [Environment variables](/configuration/environment/#hook-timeouts).

To use a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

## Check that it works

1. Open the [settings file](#settings-file) and find the three `-H muse-code` hook commands and `mcp_servers.signet`.
2. Run `signet connector doctor`. It reports connector credentials, key files, and session uploads still waiting.

## Disconnect

```bash
signet disconnect muse-code
```

Disconnect removes the Signet hooks and `mcp_servers.signet` and keeps `schema_version` and the rest of the file. If the file fails the checks listed under [Settings file](#settings-file), disconnect stops with the reason. Captured session evidence stays. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

When the hook launcher is Node.js or Bun running `signet.js` instead of a `signet` executable, Signet does not recognize its own hook commands. Connecting again then adds a second set of hooks, and disconnect leaves the hooks in place while reporting success ([#2484](https://github.com/Signet-AI/signetai/issues/2484)). Remove those entries by hand.

## Troubleshooting

**Connect fails with "Refusing to modify".** The settings file failed one of the checks under [Settings file](#settings-file). The message names the problem.

**Connect refuses because of `SIGNET_AGENT_ID`.** Unset it, or set it to `default`, and connect again.

**Signet runs twice on each event.** See the launcher problem under [Disconnect](#disconnect). Delete the duplicate Signet hook groups, then connect again.

**Signet hooks come back after you disconnect.** `signet sync` reinstalls every harness listed under `harnesses` in `agent.yaml`. Remove `muse-code` from that list.

**The hooks reach the wrong workspace or daemon.** The workspace path and daemon URL are written into the hook commands. Run `signet connect muse-code` again from the environment you want.
