---
title: "OpenCode"
description: "Install the Signet plugin and MCP server into OpenCode, and see which OpenCode events reach the daemon."
---

The OpenCode connector installs a Signet plugin and Signet's MCP server. The plugin adds Signet context when a session starts, recall on each prompt, messages from other agents, compaction guidance, and memory tools, and it records each user turn. The connector also writes your identity into OpenCode's global `AGENTS.md`.

The plugin captures transcripts and sends hook events. It does not write memories from them. [Dreaming](/pipeline/) does that later from completed transcripts.

## Requirements

- OpenCode.
- A running Signet daemon. See [Install](/getting-started/install/).

## Connect

```bash
signet connect opencode
```

`signet setup --harness opencode` installs the same files during setup. See [Headless setup](/getting-started/setup/#headless-setup). Flags for `signet connect` are in [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector). For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

`npx -y @signetai/connector-opencode install` runs the same connector. It still needs the Signet CLI.

The connector writes to `~/.config/opencode`:

| Path | Change |
|---|---|
| `plugins/signet.mjs` | The plugin. Overwritten on every connect |
| `opencode.jsonc`, `opencode.json`, or `config.json` | Adds the plugin, `mcp.signet`, and a hidden `agent.signet-pipeline` entry to the first of these files that exists. Creates `opencode.jsonc` if there is none. Comments and other settings stay |
| `AGENTS.md` | Generated from your workspace identity. See [Identity file sync](/harnesses/#identity-file-sync) |
| `skills/<name>` | One link per folder in the workspace `skills/` folder. Your own skills are kept |

The MCP entry looks like this. `signet` may be an absolute path or a Node or Bun command; see [Installed hook and MCP launchers](/hooks/#installed-hook-and-mcp-launchers).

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

## What happens during a session

| OpenCode event or hook | Signet route | What it does |
|---|---|---|
| Plugin load, and the start of each turn | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Fetches identity and memory context |
| `chat.message` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Records the user turn and fetches recall and the current time |
| `experimental.chat.system.transform`, `tool.execute.before` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Fetches unread messages from other agents |
| `tool.execute.after` for the `skill` tool | `POST /api/hooks/skill-invocation` | Records the skill use |
| `experimental.session.compacting` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Adds Signet's summary guidelines to the compaction prompt |
| `session.idle` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Reports the end of a turn. With a remote daemon, also uploads a transcript snapshot |
| `session.deleted` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Closes the session. The daemon queues capture of the turns it recorded |

`session.idle` is a turn boundary, not a session end. See [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

Stable context and agent messages go into the system prompt. Recall and other changing context are added to the user message sent to the model provider.

The plugin adds these tools, separate from the [MCP tools](/mcp/): `memory_search`, `memory_store`, `session_search`, `memory_get`, `memory_list`, `memory_modify`, `memory_forget`, `remember` (same as `memory_store`), and `recall` (same as `memory_search`).

## Configuration

The plugin reads these variables from the environment OpenCode starts in:

| Variable | Effect |
|---|---|
| `SIGNET_ENABLED` | `false` turns off the whole plugin, including its tools |
| `SIGNET_NO_HOOKS` | `1` turns off the whole plugin, including its tools |
| `SIGNET_DAEMON_URL` | Daemon URL, used only when `signet connect` has stored none for OpenCode. Default `http://127.0.0.1:3850` |
| `SIGNET_AGENT_ID` | Agent sent with each request |
| `SIGNET_PATH` | Workspace whose identity files are used when a local daemon is offline at startup |
| `SIGNET_SESSION_START_TIMEOUT`, `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long session start and prompt submit wait. See [Hook timeouts](/configuration/environment/#hook-timeouts) |

Other variables are listed in [Environment variables](/configuration/environment/).

## Check that it works

```bash
signet connector list
```

The output should include `opencode`. Your OpenCode config file should list `./plugins/signet.mjs` under `plugin` and contain `mcp.signet`. Start OpenCode and ask what it knows about you from Signet. The answer should draw on your identity files.

## Disconnect

```bash
signet disconnect opencode
```

Disconnect removes the plugin, the generated `AGENTS.md`, and Signet's config entries. It then deletes the stored connector key, if there is one, and requests its revocation.

It leaves the links in `~/.config/opencode/skills`, everything already in Signet, and any session evidence still waiting to upload. Pass `--purge-outbox` to delete that evidence.

## Troubleshooting

**Connect fails with "Cannot update OpenCode config".** One of `opencode.jsonc`, `opencode.json`, or `config.json` in `~/.config/opencode` cannot be parsed. Fix or remove it, then connect again.

**OpenCode does not load Signet.** Check that the plugin entry is in the config file OpenCode reads.

**No Signet context at startup.** The plugin reached no daemon. Check `signet status`. Run `signet connector list` to see the daemon stored for `opencode`, and run `signet connect opencode --url <url>` if it is wrong.
