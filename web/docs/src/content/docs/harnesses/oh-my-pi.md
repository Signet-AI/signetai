---
title: "Oh My Pi"
description: "Install the Signet extension for Oh My Pi to get session context, prompt recall, and transcript capture."
---

The Signet connector for Oh My Pi installs one extension file into Oh My Pi's extensions directory. The extension:

- Adds Signet context at session start and recall on each prompt, as a hidden message the model sees.
- Adds unread agent messages to the same hidden message.
- Captures the transcript when a session ends, switches, or branches.
- Adds Signet's compaction guidance when Oh My Pi compacts a session.

It adds no commands, tools, MCP server, identity files, or direct-message wake. For an integration with commands and tools, see [Pi](/harnesses/pi/).

The extension captures transcripts and sends hook events. It does not write memories. [Dreaming](/pipeline/) does that later.

## Requirements

- Oh My Pi installed.
- Signet installed and its daemon running. See [Install](/getting-started/install/).

## Connect

```bash
signet connect oh-my-pi
```

`signet setup --non-interactive --harness oh-my-pi` installs the same extension during setup. For a daemon on another machine, see [Remote connectors](/remote-connectors/). Flags for `signet connect` are listed in [CLI: integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

The connector writes these files:

| File | Purpose |
|---|---|
| `<agent dir>/extensions/signet-oh-my-pi.js` | The extension. Signet rewrites it on `signet connect`, and on `signet sync` when `oh-my-pi` is listed under `harnesses` in `agent.yaml`. Do not edit it. |
| `~/.config/signet/oh-my-pi.json` | Records the agent directory Signet installed into. Uses `$XDG_CONFIG_HOME` when set. |

The agent directory is `PI_CODING_AGENT_DIR` when set, then the directory recorded in `oh-my-pi.json`, then `~/.omp/agent`. Other extensions are left alone.

`npx -y @signetai/connector-oh-my-pi install` installs the same extension without `signet connect`.

Start a new Oh My Pi process after connecting.

## What happens during a session

| Oh My Pi event | Extension action | Daemon route |
|---|---|---|
| `session_start` | Requests session context. | [`session-start`](/api/sessions-hooks/#post-apihookssession-start) |
| `input` | Sends the prompt and requests recall. | [`user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) |
| `before_agent_start` | Checks for agent messages, then adds one hidden message with any session context, recall, messages, and the current time. | [`notifications`](/api/sessions-hooks/#post-apihooksnotifications) |
| `session.compacting` | Reports the compaction and adds Signet's guidelines to it. | [`pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) |
| `session_compact` | Sends the compaction summary. | [`compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete) |
| `session_switch`, `session_branch` | Ends the previous session with its transcript, then starts the new one. | [`session-end`](/api/sessions-hooks/#post-apihookssession-end), `session-start` |
| `session_shutdown` | Ends the current session with its transcript. | `session-end` |

How these events count as turn and final boundaries is in [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

Signet's hidden messages are left out of transcripts. If a local daemon is offline or times out at session start, the extension adds the identity files from your workspace as context instead.

## Configuration

Set these variables in the environment Oh My Pi starts from:

| Variable | Effect |
|---|---|
| `SIGNET_ENABLED=false` or `SIGNET_BYPASS=1` | Loads nothing from Signet for this process. |
| `SIGNET_SESSION_START_TIMEOUT` | How long Oh My Pi waits for session context, in ms. Default `15000`. |
| `SIGNET_PROMPT_SUBMIT_TIMEOUT` | How long Oh My Pi waits for recall on each prompt, in ms. Default `5000`. |
| `SIGNET_AGENT_ID` | Agent the extension acts for. Defaults to the daemon's default agent. |
| `PI_CODING_AGENT_DIR` | Agent directory, used by the connector to find the extensions directory. |

The full list is in [Environment variables](/configuration/environment/).

The extension uses the daemon saved by `signet connect oh-my-pi`. Without a saved connection, it uses `SIGNET_DAEMON_URL`, then `http://127.0.0.1:3850`.

## Check that it works

The extension shows no notices in Oh My Pi. To check it:

1. Run `signet status` and confirm the daemon is running.
2. Run `signet connector list` and look for the `oh-my-pi` entry.
3. Start Oh My Pi and send a prompt. `signet session list` should then show a session.

## Disconnect

```bash
signet disconnect oh-my-pi
```

Disconnect removes the extension and `~/.config/signet/oh-my-pi.json`. It then deletes the saved connection and its key file, and requests revocation of the key.

It leaves your other extensions and everything stored in Signet. Session evidence still waiting to upload is kept unless you pass `--purge-outbox`.

## Troubleshooting

**`Refusing to overwrite unmanaged Oh My Pi extension`.** A `signet-oh-my-pi.js` that Signet did not write is in the extensions directory. Move or delete it, then run `signet connect oh-my-pi` again.

**No context in Oh My Pi.** Check that `SIGNET_ENABLED` is not `false` and `SIGNET_BYPASS` is not `1` in Oh My Pi's environment. If you set `PI_CODING_AGENT_DIR` for Oh My Pi, set it when you run `signet connect oh-my-pi` too.

**`Signet session expired, run signet login`** in Oh My Pi's output. The daemon rejected the saved credential. Run `signet login`, then `signet connect oh-my-pi` again.
