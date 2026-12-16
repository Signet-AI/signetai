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

The connector registers no MCP server for Pi, and it does not write `AGENTS.md` or other identity files into Pi. The extension sends transcripts and hook events to the daemon. Memories come from Dreaming, or from an explicit `/remember` or `signet_remember` call.

The extension works with current Pi (`@earendil-works/pi-coding-agent`) and with the older pi-mono package (`@mariozechner/pi-coding-agent`).

## Requirements

- Pi installed.
- Signet installed and its daemon running. See [Install](/getting-started/install/).

The connector does not check Pi's version.

## Connect

```bash
signet connect pi
```

`signet setup --harness pi` installs the same extension during setup. For a daemon on another machine, see [Remote connectors](/remote-connectors/). Flags for `signet connect` are listed in [CLI: integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

The connector writes two files:

| File | Purpose |
|---|---|
| `<agent dir>/extensions/signet-pi.js` | The extension. Signet owns this file and rewrites it on `signet connect`, and on `signet sync` when `pi` is listed under `harnesses` in `agent.yaml`. Do not edit it. |
| `~/.config/signet/pi.json` | Records the Pi agent directory Signet installed into, so later syncs and disconnect find it. Uses `$XDG_CONFIG_HOME` when set. |

The agent directory is, in order: `PI_CODING_AGENT_DIR`, the directory recorded in `pi.json`, then `~/.pi/agent`. If a managed `signet-pi.js` is left in another of those directories, connect removes it.

The extension file is written with mode `0600`, and a broader mode is reset on every write. It holds no API key. When your workspace is not `~/.agents`, the file records the workspace path as a default `SIGNET_PATH`; a `SIGNET_PATH` set in Pi's environment wins.

Other Pi extensions are left alone. If a `signet-pi.js` that Signet did not write already exists at the target path, connect stops with `Refusing to overwrite unmanaged pi extension`.

The connector is also published on npm as `@signetai/connector-pi`. `npx -y @signetai/connector-pi install` installs the extension without `signet connect`. With `--url`, it runs `signet connect pi` instead, so the Signet CLI must be installed.

Start a new Pi process after connecting so it loads the extension.

## What happens during a session

| Pi event | Extension action | Daemon route |
|---|---|---|
| `session_start` | Checks the daemon, shows a status notice, and requests session context. | [`session-start`](/api/sessions-hooks/#post-apihookssession-start) |
| `input` | Starts the prompt-submit request without delaying input. | [`user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) |
| `before_agent_start` | Waits once for prompt submit, then returns one hidden message with any session context, recall, and clock line. | None |
| `context` | Checks for agent messages when no recall is waiting and queues them for the next prompt. | [`notifications`](/api/sessions-hooks/#post-apihooksnotifications) |
| `session_before_compact` | Removes Signet's hidden messages from the text Pi summarizes, then reports the compaction. | [`pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) |
| `session_compact` | Sends the compaction summary and requests fresh session context. | [`compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete), `session-start` |
| `session_before_switch`, `session_before_fork` | Ends the previous session with its transcript. | [`session-end`](/api/sessions-hooks/#post-apihookssession-end) |
| `session_switch`, `session_fork` | Starts the new session. pi-mono does not send these events, so the new session starts at its next `session_start` or prompt. | `session-start` |
| `session_shutdown` | Ends the current session with its transcript. | `session-end` |

How these events count as turn and final boundaries is in [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

Context details:

- The hidden message has custom type `signet-pi-context` and `display: false`. Pi adds it to the conversation next to your prompt, so later model requests in the session see the same text.
- A failed or timed-out prompt-submit request is not retried for that prompt.
- Agent messages found during a run are queued with Pi's `nextTurn` delivery. They reach the model with your next prompt and never start a turn on their own.
- Session context is not added again after resume, switch, or fork when the conversation already contains it. After compaction, it is added again only if compaction removed it.
- Transcripts include user, assistant, tool, and other custom messages. Signet's hidden messages are left out of the transcript and out of compaction input.
- If the daemon is offline or times out at session start on a local connection, the extension adds the identity files from your workspace (such as `AGENTS.md`, `SOUL.md`, and `USER.md`) as context instead. It does not do this for a remote daemon or a rejected credential.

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
| `signet_recall` | Searches memory. Results, including memory IDs, are returned to the model. `aggregate: true` runs several follow-up queries and returns a combined answer. |
| `signet_source_search` | Searches source-backed artifacts, such as indexed notes and documents, separately from memory. |
| `signet_session_search` | Searches active or completed session transcripts. |
| `signet_remember` | Saves a memory. `critical: true` pins it. |
| `agent_peers`, `agent_context_update`, `agent_session_inspect` | List peer sessions, and publish or inspect session context. |
| `agent_message_send`, `agent_message_inbox`, `agent_message_ack` | Send, read, and acknowledge agent messages. |
| `board_list`, `board_read`, `board_post`, `board_update` | Use the [message board](/board/). |

How agent messages are delivered and acknowledged is in [Cross-agent notifications](/hooks/#cross-agent-notifications).

### Wake

In Pi's interactive and RPC modes, the extension holds a wake request open. When a direct message arrives for the session, it sends the message to Pi as a follow-up user message. See [Direct-message wake](/hooks/#direct-message-wake).

## Configuration

The extension reads an optional file at `<agent dir>/extensions/signet.json`:

```json
{
  "enabled": false
}
```

`enabled` defaults to `true`. `SIGNET_ENABLED` in Pi's environment overrides the file.

| Variable | Effect |
|---|---|
| `SIGNET_ENABLED=false` | Loads nothing from Signet for this Pi process. |
| `SIGNET_BYPASS=1` | Turns off lifecycle events, recall, wake, and the messaging tools. The commands and the four `signet_*` tools stay available. |
| `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long `before_agent_start` waits for prompt submit, in ms. Default `5000`. Session start always waits up to 5000 ms. |
| `SIGNET_AGENT_ID` | Agent the extension acts for. |
| `PI_CODING_AGENT_DIR` | Pi agent directory, used by the connector and the extension. |

Exact value rules and the full list are in [Environment variables](/configuration/environment/).

The extension sends requests to the daemon saved by `signet connect pi`. Without a saved connection, it uses `SIGNET_DAEMON_URL`, then `http://127.0.0.1:3850`.

On a local daemon, `signet connect pi --agent <id>` records the agent, but the extension does not use it. Requests go to the agent in `SIGNET_AGENT_ID`, or to the default agent when that is unset (BUGREF-PIAGENT). Set `SIGNET_AGENT_ID` in the environment Pi starts from to choose another agent.

```bash
# Turn Signet off for one session
SIGNET_ENABLED=false pi
```

## Check that it works

1. Run `signet status` and confirm the daemon is running.
2. Start Pi. You should see the notice `SignetAI memory connected` and `signet:ready` in the status area.
3. Run `/signet-status`. It should report `Signet daemon is running` and the session ID.
4. Run `/recall` with a topic you have worked on. Results appear as a notice.
5. Run `signet connector list` and look for the `pi` entry.

## Disconnect

```bash
signet disconnect pi
```

Disconnect removes every Signet-managed `signet-pi.js` from the possible agent directories, deletes `~/.config/signet/pi.json`, removes the saved connection and its key file, and requests revocation of the connector key.

It leaves `<agent dir>/extensions/signet.json`, your other Pi extensions, and everything stored in Signet. Session evidence still waiting to upload is kept unless you pass `--purge-outbox`.

## Troubleshooting

**`SignetAI daemon not running. Memory features disabled.`** Pi could not reach the daemon at session start. Start it with `signet daemon start`, then start a new Pi session. If the notice says the daemon is starting or migrating the database, wait until it is ready.

**`Refusing to overwrite unmanaged pi extension`.** A `signet-pi.js` that Signet did not write is in the extensions directory. Move or delete it, then run `signet connect pi` again.

**No recall or context in Pi.** Check that `SIGNET_ENABLED` is not `false` and `SIGNET_BYPASS` is not `1` in Pi's environment, and that `signet.json` does not set `"enabled": false`. Check that the extension is in the agent directory Pi uses. If you set `PI_CODING_AGENT_DIR` for Pi, set it when you run `signet connect pi` too.

**`Signet session expired, run signet login`** in Pi's output. The daemon rejected the saved credential. Run `signet login`, then `signet connect pi` again.
