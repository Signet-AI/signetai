---
title: "OpenCode"
description: "Install the Signet plugin and MCP server into OpenCode, and see which OpenCode events reach the daemon."
---

The OpenCode connector installs a Signet plugin and Signet's MCP server. The plugin adds Signet context when a session starts, entity-gated recall on each prompt, cross-agent messages, and compaction guidance, and records each user turn. It also adds memory tools of its own. With a managed identity, the connector writes your identity into OpenCode's global `AGENTS.md`. OpenCode's `session.idle` marks the end of a turn, not of a session, so on a local daemon it captures nothing. Signet does not extract memories during a session. [Dreaming](/pipeline/) writes memory later from completed transcripts.

## Requirements

- OpenCode.
- A running Signet daemon. `signet connect` contacts it before it changes any file.

## Connect

```bash
signet connect opencode
```

`signet setup --harness opencode` installs the same files during setup. See [Headless setup](/getting-started/setup/#headless-setup). Flags for `signet connect` are documented in [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

`npx -y @signetai/connector-opencode install` runs the same connector. With `--url` or `--api-key-stdin`, it hands off to `signet connect opencode`. A local install also needs a Signet launcher for the MCP entry it writes; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

### What connect changes

Signet always uses `~/.config/opencode`. It does not follow `XDG_CONFIG_HOME` ([#2488](https://github.com/Signet-AI/signetai/issues/2488)).

| Path | Change |
|---|---|
| `~/.config/opencode/plugins/signet.mjs` | The bundled plugin. Overwritten on every connect |
| OpenCode config file | Adds `./plugins/signet.mjs` to `plugin`, adds `mcp.signet`, and adds a hidden `agent.signet-pipeline` entry with all permissions denied |
| `~/.config/opencode/AGENTS.md` | Generated from your workspace identity. Managed identity mode only |
| `~/.config/opencode/skills/<name>` | One link per folder in the workspace `skills/` folder. Existing non-link entries are kept |

The config file is the first that exists of `opencode.jsonc`, `opencode.json`, and `config.json` in `~/.config/opencode`. If none exists, Signet creates `opencode.jsonc`. Edits are targeted, so comments, trailing commas, and other settings stay. If any of those files cannot be parsed, connect stops with an error.

The MCP entry runs `signet connector mcp opencode`, which proxies to the daemon's `/mcp` endpoint with the credential stored for OpenCode:

```json
{
  "mcp": {
    "signet": {
      "type": "local",
      "command": ["signet", "connector", "mcp", "opencode"],
      "enabled": true
    }
  }
}
```

The launcher may be an absolute path or a Node or Bun invocation instead of `signet`; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

Connect also deletes the legacy `~/.config/opencode/memory.mjs` and its config entries, and an old `plugins/.signet-api-key` file. If the workspace `AGENTS.md` still contains an old Signet-generated block, connect removes that block.

`AGENTS.md` is built from the workspace `AGENTS.md`, then `SOUL.md`, `IDENTITY.md`, `USER.md`, and `MEMORY.md`, under a "do not edit" header. Signet owns it. While `opencode` is listed under `harnesses` in `agent.yaml`, the daemon rewrites it when those files change. In other [identity modes](/configuration/workspace-identity/#identity-files), connect deletes a previously generated copy and writes none. Without a valid local workspace, connect writes only the plugin and the config entries.

## What happens during a session

| OpenCode event or hook | Signet route | What it does |
|---|---|---|
| Plugin load | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Fetches the stable Signet prefix once, without a session key |
| First `chat.message` or `experimental.chat.system.transform` after the session starts or after each `session.idle` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Starts the Signet session and fetches its dynamic context. The plugin clears this cache at each `session.idle`, so it runs again on the next turn. Child sessions send their parent's ID |
| `chat.message` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the user turn and fetches recall and the current time |
| `experimental.chat.system.transform`, `tool.execute.before` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Fetches unread cross-agent messages |
| `tool.execute.after` for the `skill` tool | `POST /api/hooks/skill-invocation` | Records the skill use |
| `experimental.session.compacting` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Adds Signet's summary guidelines to the compaction prompt |
| `session.idle` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Turn boundary. Sends the transcript with `reason: "session.idle"` |
| `session.deleted` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Final boundary. The daemon queues capture of the turns it already recorded. The plugin also tries to send the transcript, but OpenCode has deleted the messages by then |

How the context reaches the model:

- The stable prefix and unread messages go into the system prompt.
- Dynamic context (identity, `MEMORY.md`, continuity) on the first turn, recall, and the current time are added to the user message sent to the model provider.
- The plugin strips Signet's context blocks from the model's reply text.

What OpenCode sessions do not send:

- **`session.idle` is not a session end.** It fires when OpenCode finishes responding. The daemon treats it as a turn: on a local daemon it captures nothing and returns `{ "memoriesSaved": 0, "queued": false }`. With a remote daemon, the connector uploads a transcript snapshot. See [Turn and final boundaries](/hooks/#turn-and-final-boundaries).
- **Assistant replies are not recorded.** The plugin never calls the stop hook, so on a local daemon Signet gets only the user turns ([#2487](https://github.com/Signet-AI/signetai/issues/2487)). Deleting the session does not add the replies, because OpenCode removes the messages before the plugin can read them. Sessions you never delete close through the daemon's stale-session sweep.
- **Compaction complete is never sent.** The plugin waits for a `summary` field on OpenCode's `session.compacted` event, and OpenCode does not send one, so no compaction summary is saved and the recall epoch does not reset ([#2486](https://github.com/Signet-AI/signetai/issues/2486)).

## Plugin tools

The plugin adds these tools to OpenCode, separate from the MCP server: `memory_search`, `memory_store`, `session_search`, `memory_get`, `memory_list`, `memory_modify`, `memory_forget`, `remember` (same as `memory_store`), and `recall` (same as `memory_search`). The MCP tools are listed on the [MCP page](/mcp/).

## Configuration

The plugin reads these variables from the environment OpenCode starts in:

| Variable | Effect |
|---|---|
| `SIGNET_ENABLED` | `false` turns off the whole plugin, including its tools |
| `SIGNET_NO_HOOKS` | `1` turns off the whole plugin, including its tools |
| `SIGNET_DAEMON_URL` | Daemon origin, used only when `signet connect` has stored no target for OpenCode. Default `http://127.0.0.1:3850` |
| `SIGNET_AGENT_ID` | Agent sent with each request |
| `SIGNET_PATH` | Workspace whose identity files are used when a local daemon is offline at startup |
| `SIGNET_SESSION_START_TIMEOUT`, `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long session start and prompt submit wait. See [Hook timeouts](/configuration/environment/#hook-timeouts) |

`SIGNET_BYPASS` does not affect the plugin. All other variables are listed in [Environment variables](/configuration/environment/).

## Check that it works

```bash
signet connector list
```

The output should include `opencode`. Your OpenCode config file should list `./plugins/signet.mjs` under `plugin` and contain `mcp.signet`. Start OpenCode and ask what it knows about you from Signet. The answer should draw on your identity files.

## Disconnect

```bash
signet disconnect opencode
```

Disconnect deletes `plugins/signet.mjs`, a generated `AGENTS.md`, and the legacy `memory.mjs`. From each OpenCode config file it removes the plugin entry, `mcp.signet`, and `agent.signet-pipeline`, and drops `mcp` or `agent` when nothing else is left. It also deletes the stored OpenCode connector key, if there is one, and requests its revocation.

It leaves the skill links in `~/.config/opencode/skills` ([#2489](https://github.com/Signet-AI/signetai/issues/2489)), any session evidence still waiting to upload (pass `--purge-outbox` to delete it), and everything already in Signet.

## Troubleshooting

**Connect fails with "Cannot update OpenCode config".** One of `opencode.jsonc`, `opencode.json`, or `config.json` in `~/.config/opencode` cannot be parsed. Fix or remove it, then connect again.

**OpenCode does not load Signet.** Check that the plugin entry is in the config file OpenCode reads. If you set `XDG_CONFIG_HOME`, OpenCode reads a different folder than the one Signet wrote to.

**No Signet context at startup.** The plugin reached no daemon. Run `signet connector list` to see the target stored for `opencode`, and run `signet connect opencode --url <url>` if it is wrong. On a local daemon, the system prompt still gets your identity files from disk.
