---
title: "Kimi Code (Kimi CLI)"
description: "Connect Signet to Kimi Code with hook entries in config.toml and an MCP server in mcp.json."
---

The Kimi connector adds Signet lifecycle hooks to Kimi's `config.toml`, registers the Signet MCP server in Kimi's `mcp.json`, and links the workspace skills into the Kimi home. The hooks are meant to give each Kimi session Signet context at session start and recall on each prompt, and to close the session at session end. MCP tools let the agent search and save memory when it decides to.

The session-start and prompt-submit hooks do not work today. Signet installs them with a `--kimi-json` flag that `signet hook` does not accept, so they exit with an error before they reach the daemon ([#2350](https://github.com/Signet-AI/signetai/issues/2350)). Until that is fixed, Kimi sessions get no automatic context or recall, and prompts are not recorded. Signet also installs a `SessionEnd` hook and an MCP server entry.

The Kimi connector installs no turn hook, so Signet does not record replies as they happen. The hooks never write memories; [Dreaming](/pipeline/) decides later what becomes memory.

## Requirements

- Kimi Code is installed.
- The Signet daemon is running. `signet connect` asks the daemon who you are before it changes any file.
- The hooks can run a Signet launcher. See [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

## Connect

```bash
signet connect kimi
```

`signet connector install kimi` does the same thing. `signet setup` also installs the connector when you select Kimi, and the dashboard's harness list can connect it on the daemon's machine. Options are listed under [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

### Kimi home

The connector uses the first of these that applies:

1. `KIMI_SHARE_DIR`, if set.
2. `KIMI_CODE_HOME`, if set.
3. `~/.kimi`, if it exists.
4. `~/.kimi-code` (the older Kimi Code home), if it exists.
5. `~/.kimi`.

Set the same variable for `signet connect` that Kimi uses, or the connector writes to a different home.

### Files

| Path in the Kimi home | Change |
|---|---|
| `config.toml` | Adds three `[[hooks]]` entries, each after a `# Signet lifecycle hook (managed by signet)` comment. |
| `mcp.json` | Sets `mcpServers.signet`. |
| `skills` | A symlink to `<workspace>/skills`. Setup also creates other symlinks into the workspace. |

The connector also removes a legacy `<!-- SIGNET:START -->` … `<!-- SIGNET:END -->` block from `<workspace>/AGENTS.md`, if present.

Each install first removes `[[hooks]]` blocks whose command runs `hook session-start`, `hook user-prompt-submit`, or `hook session-end` with `-H kimi`, then adds new ones at the end of the file. Other TOML sections and your own hooks are kept.

### Hooks

Each command starts with the resolved Signet launcher, shown here as `signet`.

| Event | Command | Timeout |
|---|---|---|
| `SessionStart` | `signet hook session-start -H kimi --kimi-json` | session-start budget + 5 s (20 s by default) |
| `UserPromptSubmit` | `signet hook user-prompt-submit -H kimi --kimi-json` | prompt-submit budget + 2 s (7 s by default) |
| `SessionEnd` | `signet hook session-end -H kimi` | 30 s |

The hook commands carry no daemon URL or credential. `signet hook` uses the target and key stored for Kimi when you connected.

### MCP server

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

`command` and any arguments before `connector` are the resolved Signet launcher. `signet connector mcp kimi` relays MCP requests to the daemon with the credential stored for Kimi. Other servers are kept. If `mcp.json` is not valid JSON, connect skips the MCP entry and prints a warning. See the [MCP server reference](/mcp/) for the tools.

## What happens during a session

| Kimi event | Signet route | Effect |
|---|---|---|
| `SessionStart` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Fails before the request today ([#2350](https://github.com/Signet-AI/signetai/issues/2350)). |
| `UserPromptSubmit` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Fails before the request today ([#2350](https://github.com/Signet-AI/signetai/issues/2350)). |
| `SessionEnd` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Ends the session. On a local daemon it returns `"queued": false` and captures no transcript file ([#2014](https://github.com/Signet-AI/signetai/issues/2014)). |

Signet declares `SessionEnd` as Kimi's final boundary and declares no turn boundary; see [Turn and final boundaries](/hooks/#turn-and-final-boundaries). The connector installs no notification hooks beyond session start and prompt submit, and no idle wake; see [Harness capabilities](/hooks/#harness-capabilities).

## Configuration

`SIGNET_SESSION_START_TIMEOUT` (or the older `SIGNET_FETCH_TIMEOUT`) and `SIGNET_PROMPT_SUBMIT_TIMEOUT` set the hook timeouts when the connector writes `config.toml`. The hook commands do not carry them, and `signet hook` reads them again when it runs, so also set them in the environment the hooks run with. Then run `signet connect kimi` again. Defaults are on [Environment variables](/configuration/environment/#hook-timeouts).

When `SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1` is set for the hook process, `signet hook` exits before it contacts the daemon. See [Bypass](/hooks/#bypass).

Signet can also use Kimi as an ACPX agent for its own background model calls. That is set in `agent.yaml`, not by the connector; see [ACPX targets](/configuration/inference-routing/#acpx-targets).

## Check that it works

1. Open `config.toml` in the Kimi home and find the three `-H kimi` hook entries.
2. Open `mcp.json` and find `mcpServers.signet` with `connector mcp kimi` in its arguments.
3. Run `signet connector doctor`. It reports connector credentials, key files, and session uploads still waiting.

## Disconnect

```bash
signet disconnect kimi
```

Disconnect removes the Signet `[[hooks]]` blocks from `config.toml`, `mcpServers.signet` from `mcp.json`, and `skills` from the Kimi home. Other symlinks that setup created in the Kimi home stay, and a `skills` entry is deleted whether or not Signet created it ([#2485](https://github.com/Signet-AI/signetai/issues/2485)). Captured session evidence stays. Add `--purge-outbox` to also delete session evidence that has not been delivered yet.

## Troubleshooting

**No Signet context in Kimi sessions.** This is [#2350](https://github.com/Signet-AI/signetai/issues/2350): `signet hook` rejects the `--kimi-json` flag, so the session-start and prompt-submit hooks exit with an error.

**The hooks went to the wrong Kimi home.** The connector picks the home from `KIMI_SHARE_DIR`, `KIMI_CODE_HOME`, and which of `~/.kimi` and `~/.kimi-code` exist. Disconnect, set the variable Kimi uses, and connect again.

**Signet hooks come back after you disconnect.** `signet sync` reinstalls every harness listed under `harnesses` in `agent.yaml`. Remove `kimi` from that list.

**Disconnect fails on `skills`.** If `skills` in the Kimi home is a real directory, disconnect cannot remove it and stops with an error ([#2485](https://github.com/Signet-AI/signetai/issues/2485)). Move that directory aside and run the command again.
