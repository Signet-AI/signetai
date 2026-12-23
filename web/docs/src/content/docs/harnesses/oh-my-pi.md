---
title: "Oh My Pi"
description: "Install the Signet extension for Oh My Pi to get session context, prompt recall, and transcript capture."
---

The Signet connector for Oh My Pi installs one extension file into Oh My Pi's extensions directory. The extension:

- Requests Signet context at session start and recall on each prompt, and returns them as a hidden message.
- Adds unread agent messages to the same hidden message when you send a prompt.
- Sends the transcript when a session ends, switches, or branches.
- Returns Signet's compaction guidance when Oh My Pi compacts a session.

It adds no commands, no tools, and no direct-message wake. The connector registers no MCP server for Oh My Pi, and it does not write `AGENTS.md` or other identity files into Oh My Pi. The extension sends transcripts and hook events to the daemon; memories come from Dreaming.

For a Pi integration with commands, memory tools, and agent messaging tools, see [Pi](/harnesses/pi/).

## Requirements

- Oh My Pi installed.
- Signet installed and its daemon running. See [Install](/getting-started/install/).

The connector does not check Oh My Pi's version.

## Connect

```bash
signet connect oh-my-pi
```

`signet setup --harness oh-my-pi` installs the same extension during setup. For a daemon on another machine, see [Remote connectors](/remote-connectors/). Flags for `signet connect` are listed in [CLI: integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

The connector writes these files:

| File | Purpose |
|---|---|
| `<agent dir>/extensions/signet-oh-my-pi.js` | The extension. Signet owns this file and rewrites it on `signet connect`, and on `signet sync` when `oh-my-pi` is listed under `harnesses` in `agent.yaml`. Do not edit it. |
| `~/.config/signet/oh-my-pi.json` | Records the agent directory Signet installed into, so later syncs and disconnect find it. Uses `$XDG_CONFIG_HOME` when set. |

The agent directory is, in order: `PI_CODING_AGENT_DIR`, the directory recorded in `oh-my-pi.json`, then `~/.omp/agent`. If a managed `signet-oh-my-pi.js` is left in another of those directories, connect removes it. It also removes managed `signet-oh-my-pi.mjs` files from older Signet versions.

If your workspace `AGENTS.md` still has a Signet block from an older version, connect removes that block and keeps the rest of the file.

The extension file is written with mode `0600`, and a broader mode is reset on every write. It holds no API key. When your workspace is not `~/.agents` and its directory exists, the file records the workspace path as a default `SIGNET_PATH`; a `SIGNET_PATH` set in Oh My Pi's environment wins.

Other extensions are left alone. If a `signet-oh-my-pi.js` that Signet did not write already exists at the target path, connect stops with `Refusing to overwrite unmanaged Oh My Pi extension`.

The connector is also published on npm as `@signetai/connector-oh-my-pi`. `npx -y @signetai/connector-oh-my-pi install` installs the extension without `signet connect`. With `--url`, it runs `signet connect oh-my-pi` instead, so the Signet CLI must be installed.

Start a new Oh My Pi process after connecting.

## What happens during a session

| Event the extension handles | Extension action | Daemon route |
|---|---|---|
| `session_start` | Requests session context. | [`session-start`](/api/sessions-hooks/#post-apihookssession-start) |
| `input` | Starts the prompt-submit request without delaying input. | [`user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) |
| `before_agent_start` | Waits once for prompt submit, checks for agent messages, then returns one hidden message with any session context, recall, messages, and clock line. | [`notifications`](/api/sessions-hooks/#post-apihooksnotifications) |
| `session.compacting` | Reports the compaction and passes Signet's guidelines and summary prompt to the compaction. | [`pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) |
| `session_compact` | Sends the compaction summary. | [`compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete) |
| `session_switch`, `session_branch` | Ends the previous session with the transcript from its session file, then starts the new one. | [`session-end`](/api/sessions-hooks/#post-apihookssession-end), `session-start` |
| `session_shutdown` | Ends the current session with its transcript. | `session-end` |

How these events count as turn and final boundaries is in [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

Context details:

- The hidden message has `display: false` and `attribution: "agent"`. Its custom type is `signet-oh-my-pi-session-context`, `signet-oh-my-pi-hidden-recall`, or `signet-oh-my-pi-clock-context`, depending on what it carries. Session context and recall are wrapped in a `<signet-memory source="auto-recall">` block.
- A failed or timed-out prompt-submit request is not retried for that prompt.
- Transcripts include user, assistant, tool, and other custom messages. Signet's hidden messages are left out.
- If the previous session file cannot be read after a switch or branch, the session end is sent without a transcript and retried with the file later in the same process.
- If the daemon is offline or times out at session start on a local connection, the extension adds the identity files from your workspace (such as `AGENTS.md`, `SOUL.md`, and `USER.md`) as context instead. After a timeout, a status line says so. It does not do this for a remote daemon or a rejected credential.

## Configuration

Oh My Pi reads no Signet config file. Use environment variables in the environment Oh My Pi starts from:

| Variable | Effect |
|---|---|
| `SIGNET_ENABLED=false` | Loads nothing from Signet for this process. |
| `SIGNET_BYPASS=1` | Same as `SIGNET_ENABLED=false` for this extension. |
| `SIGNET_SESSION_START_TIMEOUT` | Session-start wait, in ms. Default `15000`. `SIGNET_FETCH_TIMEOUT` is used when it is unset. |
| `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long `before_agent_start` waits for prompt submit, in ms. Default `5000`. |
| `SIGNET_AGENT_ID` | Agent the extension acts for. |
| `PI_CODING_AGENT_DIR` | Agent directory, used by the connector to find the extensions directory. |

Exact value rules and the full list are in [Environment variables](/configuration/environment/).

The extension sends requests to the daemon saved by `signet connect oh-my-pi`. Without a saved connection, it uses `SIGNET_DAEMON_URL`, then `http://127.0.0.1:3850`.

On a local daemon, `signet connect oh-my-pi --agent <id>` records the agent, but the extension does not use it. Requests go to the agent in `SIGNET_AGENT_ID`, or to the default agent when that is unset ([#2494](https://github.com/Signet-AI/signetai/issues/2494)). Set `SIGNET_AGENT_ID` to choose another agent.

## Check that it works

The extension shows no notices in Oh My Pi. To check it:

1. Run `signet status` and confirm the daemon is running.
2. Run `signet connector list` and look for the `oh-my-pi` entry.
3. Check that `signet-oh-my-pi.js` exists in `<agent dir>/extensions/`.
4. Start Oh My Pi and send a prompt. `signet session list` should then show a session.

## Disconnect

```bash
signet disconnect oh-my-pi
```

Disconnect removes every Signet-managed `signet-oh-my-pi.js` and `signet-oh-my-pi.mjs` from the possible agent directories, deletes `~/.config/signet/oh-my-pi.json`, removes the saved connection and its key file, and requests revocation of the connector key.

It leaves your other extensions and everything stored in Signet. Session evidence still waiting to upload is kept unless you pass `--purge-outbox`.

## Troubleshooting

**`Refusing to overwrite unmanaged Oh My Pi extension`.** A `signet-oh-my-pi.js` that Signet did not write is in the extensions directory. Move or delete it, then run `signet connect oh-my-pi` again.

**No context in Oh My Pi.** Check that `SIGNET_ENABLED` is not `false` and `SIGNET_BYPASS` is not `1` in Oh My Pi's environment. Check that the extension is in the agent directory Oh My Pi uses. If you set `PI_CODING_AGENT_DIR` for Oh My Pi, set it when you run `signet connect oh-my-pi` too.

**`Signet session expired, run signet login`** in Oh My Pi's output. The daemon rejected the saved credential. Run `signet login`, then `signet connect oh-my-pi` again.
