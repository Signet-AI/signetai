---
title: "Pi"
description: "Install the Signet extension for Pi to get session context, prompt recall, transcript capture, memory tools, and agent messaging."
---

The Signet connector for Pi installs one extension file into Pi's extensions directory. The extension gives Pi:

- Signet context at session start and recall on each prompt, added as a hidden message the model sees.
- Transcript capture when a session ends, switches, or forks.
- `/recall`, `/remember`, and `/signet-status` commands.
- Tools the model can call: memory recall and save, source and session search, and agent messaging.
- Direct-message wake in interactive and RPC sessions.

The connector registers no MCP server for Pi and writes no identity files into it. The extension captures transcripts and sends hook events. Memories come from [Dreaming](/pipeline/), or from an explicit `/remember` or `signet_remember` call.

## Requirements

- Pi installed.
- Signet installed and its daemon running. See [Install](/getting-started/install/).

## Connect

```bash
signet connect pi
```

`signet setup --non-interactive --harness pi` installs the same extension during setup. For a daemon on another machine, see [Remote connectors](/remote-connectors/). Flags for `signet connect` are listed in [CLI: integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

The connector writes two files:

| File | Purpose |
|---|---|
| `<agent dir>/extensions/signet-pi.js` | The extension. Signet rewrites it on `signet connect`, and on `signet sync` when `pi` is listed under `harnesses` in `agent.yaml`. Do not edit it. |
| `~/.config/signet/pi.json` | Records the Pi agent directory Signet installed into. Uses `$XDG_CONFIG_HOME` when set. |

The agent directory is `PI_CODING_AGENT_DIR` when set, then the directory recorded in `pi.json`, then `~/.pi/agent`. Other Pi extensions are left alone.

`npx -y @signetai/connector-pi install` installs the same extension without `signet connect`.

Start a new Pi process after connecting so it loads the extension.

## What happens during a session

| Pi event | Extension action | Daemon route |
|---|---|---|
| `session_start` | Checks the daemon, shows a status notice, and requests session context. | [`session-start`](/api/sessions-hooks/#post-apihookssession-start) |
| `input` | Sends the prompt and requests recall. | [`user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) |
| `before_agent_start` | Adds one hidden message with any session context, recall, and the current time. | None |
| `context` | Checks for agent messages and queues them for the next prompt. | [`notifications`](/api/sessions-hooks/#post-apihooksnotifications) |
| `session_before_compact` | Reports the compaction. | [`pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) |
| `session_compact` | Sends the compaction summary and requests fresh session context. | [`compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete), `session-start` |
| `session_before_switch`, `session_before_fork` | Ends the previous session with its transcript. | [`session-end`](/api/sessions-hooks/#post-apihookssession-end) |
| `session_switch`, `session_fork` | Starts the new session. | `session-start` |
| `session_shutdown` | Ends the current session with its transcript. | `session-end` |

How these events count as turn and final boundaries is in [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

Signet's hidden messages are left out of transcripts and compaction input. If a local daemon is offline or times out at session start, the extension adds the identity files from your workspace as context instead.

In interactive and RPC modes, a direct message from another agent wakes an idle session. See [Direct-message wake](/hooks/#direct-message-wake).

### Commands

| Command | What it does |
|---|---|
| `/recall <query>` | Searches memory and shows results in Pi's UI. Results are not added to the conversation. |
| `/remember <content>` | Saves a memory. |
| `/remember critical: <content>` | Saves a pinned memory. |
| `/remember [tag1, tag2]: <content>` | Saves a memory with tags. To pin it too, put `critical:` first. |
| `/signet-status` | Shows whether the daemon is reachable, the session ID, and memory stats. |

### Tools

| Tool | What it does |
|---|---|
| `signet_recall` | Searches memory. `aggregate: true` runs several follow-up queries and returns a combined answer. |
| `signet_source_search` | Searches source-backed artifacts, such as indexed notes and documents, separately from memory. |
| `signet_session_search` | Searches active or completed session transcripts. |
| `signet_remember` | Saves a memory. `critical: true` pins it. |
| `agent_peers`, `agent_context_update`, `agent_session_inspect` | List peer sessions, and publish or inspect session context. |
| `agent_message_send`, `agent_message_inbox`, `agent_message_ack` | Send, read, and acknowledge agent messages. |
| `board_list`, `board_read`, `board_post`, `board_update` | Use the [message board](/board/). |

How agent messages are delivered and acknowledged is in [Cross-agent notifications](/hooks/#cross-agent-notifications).

## Configuration

Set these variables in the environment Pi starts from:

| Variable | Effect |
|---|---|
| `SIGNET_ENABLED=false` | Loads nothing from Signet for this Pi process. |
| `SIGNET_BYPASS=1` | Turns off lifecycle events, recall, wake, and the messaging tools. The commands and the four `signet_*` tools stay available. |
| `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long Pi waits for recall on each prompt, in ms. Default `5000`. |
| `SIGNET_AGENT_ID` | Agent the extension acts for. Defaults to the daemon's default agent. |
| `PI_CODING_AGENT_DIR` | Pi agent directory, used by the connector and the extension. |

The full list is in [Environment variables](/configuration/environment/).

To turn Signet off for every Pi session, create `<agent dir>/extensions/signet.json`. `SIGNET_ENABLED` overrides it.

```json
{
  "enabled": false
}
```

The extension uses the daemon saved by `signet connect pi`. Without a saved connection, it uses `SIGNET_DAEMON_URL`, then `http://127.0.0.1:3850`.

## Check that it works

1. Run `signet status` and confirm the daemon is running.
2. Start Pi. You should see the notice `SignetAI memory connected` and `signet:ready` in the status area.
3. Run `/signet-status`. It should report `Signet daemon is running` and the session ID.
4. Run `/recall` with a topic you have worked on. Results appear as a notice.

## Disconnect

```bash
signet disconnect pi
```

Disconnect removes the extension and `~/.config/signet/pi.json`. It then deletes the saved connection and its key file, and requests revocation of the key.

It leaves `<agent dir>/extensions/signet.json`, your other Pi extensions, and everything stored in Signet. Session evidence still waiting to upload is kept unless you pass `--purge-outbox`.

## Troubleshooting

**`SignetAI daemon not running. Memory features disabled.`** Pi could not reach the daemon at session start. Start it with `signet daemon start`, then start a new Pi session. If the notice says the daemon is starting or migrating the database, wait until it is ready.

**`Refusing to overwrite unmanaged pi extension`.** A `signet-pi.js` that Signet did not write is in the extensions directory. Move or delete it, then run `signet connect pi` again.

**No recall or context in Pi.** Check that `SIGNET_ENABLED` is not `false` and `SIGNET_BYPASS` is not `1` in Pi's environment, and that `signet.json` does not set `"enabled": false`. If you set `PI_CODING_AGENT_DIR` for Pi, set it when you run `signet connect pi` too.

**`Signet session expired, run signet login`** in Pi's output. The daemon rejected the saved credential. Run `signet login`, then `signet connect pi` again.
