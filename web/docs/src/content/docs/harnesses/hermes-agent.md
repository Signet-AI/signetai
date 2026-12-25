---
title: "Hermes Agent"
description: "Install Signet as the Hermes Agent memory provider, see which Hermes callbacks reach Signet, and check, configure, or remove the integration."
---

In Hermes Agent, Signet runs as a memory provider plugin named `signet`. The provider adds Signet context at session start and recall to each prompt, records each turn, copies writes from Hermes's built-in memory into Signet, and registers memory and agent-messaging tools. Hermes gets no Signet MCP server; the provider's tools take that role.

The provider captures transcripts and sends hook events. It does not write memories from transcripts. [Dreaming](/pipeline/) does that later. The `memory_store` and `remember` tools save a memory when the agent calls them.

## Requirements

- A running Signet daemon. See [Install](/getting-started/install/).
- Hermes Agent with memory provider plugins.

## Connect

```bash
signet connect hermes-agent
```

Add `--profile <name>` to install into a Hermes profile instead of the main Hermes home. Add `--agent <id-or-name>` to choose the Signet agent the provider uses. See [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector) for the other flags. For a daemon on another machine, see [Remote harness connectors](/remote-connectors/).

`signet setup --non-interactive --harness hermes-agent` installs the same files. See [Headless setup](/getting-started/setup/#headless-setup).

Restart Hermes after either command so it loads the provider.

### What changes

The Hermes home is `$HERMES_HOME`, or `~/.hermes` when it is unset.

| Path | Change |
|---|---|
| `<hermes home>/plugins/signet/` | The provider |
| `<hermes checkout>/plugins/memory/signet/` | A second copy, when Signet finds a Hermes source checkout. Hermes loads this copy first. Not used with `--profile` |
| `<hermes home>/config.yaml` | Sets `memory.provider: signet` |
| `<hermes home>/signet.provider.backup.json` | The provider that was set before, so disconnect can restore it |
| `<hermes home>/.env` | Sets the provider's `SIGNET_*` variables and removes any `SIGNET_API_KEY` and `SIGNET_TOKEN` lines |

Signet rewrites both plugin directories on every install and on `signet sync`, so do not edit them. If Signet does not find your Hermes checkout, set `HERMES_REPO` to its path.

## What happens during a session

| Hermes callback | Signet route | What the provider does |
|---|---|---|
| `initialize` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Fetches session context. Skipped for cron runs |
| Session switch (`/new`, `/resume`, `/branch`, compression) | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Starts the new session |
| `prefetch`, before each turn | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Sends the prompt and adds recall |
| `sync_turn`, after each turn | [`POST /api/hooks/stop`](/api/sessions-hooks/#post-apihooksstop) | Records the assistant reply |
| `on_turn_start`, periodically | [`POST /api/hooks/session-checkpoint-extract`](/api/sessions-hooks/#post-apihookssession-checkpoint-extract) | Records a checkpoint |
| `on_pre_compress` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Gives Signet's summary guidance to the Hermes compressor |
| `on_compaction_complete` | [`POST /api/hooks/compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete) | Sends the summary |
| `on_delegation` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Fetches agent messages for the next prompt |
| `on_memory_write` | Memory routes | Copies a built-in memory write into Signet |
| `on_session_end` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Sends the session transcript |

See [Turn and final boundaries](/hooks/#turn-and-final-boundaries) for how Signet treats `on_session_end`.

When Hermes lets plugins inject messages, a direct message from another agent also wakes an idle session. See [Direct-message wake](/hooks/#direct-message-wake).

### Built-in memory

When Hermes's built-in memory tool writes, the provider repeats the change in Signet:

- `add` saves a new memory.
- `replace` saves a new memory that supersedes the matching Signet copy.
- `remove` deletes the matching Signet copy. Deleted memories stay in history.

Copies are tagged `hermes-builtin` plus `memory` or `user`, and use `global` visibility.

The daemon also reads `MEMORY.md` and `USER.md` from `<hermes home>/memories/`, so recall can return them. It never changes these files. To read a profile's files, start the daemon with `HERMES_HOME` set to that profile.

### Tools

| Tool | Purpose |
|---|---|
| `memory_search`, `recall` | Search memories |
| `signet_session_search` | Search Signet session transcripts |
| `memory_store`, `remember` | Save a memory |
| `memory_get`, `memory_list` | Read memories |
| `memory_modify`, `memory_forget` | Edit or delete a memory |
| `agent_peers`, `agent_context_update`, `agent_session_inspect` | See and describe other agent sessions |
| `agent_message_send`, `agent_message_inbox`, `agent_message_ack` | Send and read agent messages |
| `board_list`, `board_read`, `board_post`, `board_update` | Use the [board](/board/) |

## Configuration

The provider uses the daemon, credential, and agent saved by `signet connect`. Without a saved connection, it uses `SIGNET_DAEMON_URL`, then `http://127.0.0.1:3850`. Without a saved agent, it uses the daemon's default agent. To change the agent, run `signet connect hermes-agent --agent <id-or-name>` again.

`SIGNET_AGENT_WORKSPACE` sets the project the provider reports for a session. When it is unset, the provider uses the agent's workspace directory if there is one, and otherwise the Hermes working directory.

Installer variables such as `SIGNET_AGENT_READ_POLICY` are listed in [Environment variables](/configuration/environment/).

## Check that it works

```bash
signet doctor hermes
```

It checks the provider files, the daemon, the `memory.provider` setting, and the Signet tools in Hermes, and ends with `Hermes Signet integration is healthy` or `Hermes Signet integration needs repair`. It checks the Hermes home from `HERMES_HOME`, not a `--profile` install.

## Disconnect

```bash
signet disconnect hermes-agent
```

Add `--profile <name>` for a profile install. This:

- removes the provider copies that Signet installed
- restores the previous `memory.provider`
- removes Signet's lines from `.env`
- deletes the stored connector credential, if any, and requests its revocation

Memories, transcripts, and the copies of Hermes memory files stay in Signet. Session evidence that has not been uploaded is kept unless you pass `--purge-outbox`.

## Troubleshooting

**Install warns that it could not safely patch `memory.provider`.** Run `hermes config set memory.provider signet`, then connect again.

**Hermes reports an unknown tool for `memory_search` or another Signet tool.** The provider copy is stale or Hermes was not restarted. Run `signet connect hermes-agent` again, restart Hermes, and run `signet doctor hermes`.

**Install fails with a group policy error.** `SIGNET_AGENT_READ_POLICY` is `group` but no group is set. Set `SIGNET_AGENT_POLICY_GROUP`, or create the agent first with `signet agent create`.

**`signet doctor hermes` suggests a setup command that fails.** On an existing workspace, `signet setup --harness hermes-agent` stops and asks for `--non-interactive`. Run `signet connect hermes-agent` instead ([#2277](https://github.com/Signet-AI/signetai/issues/2277)).

**Prompt recall shows up one turn late.** The daemon was slow to answer, so Hermes went ahead without it. Check `signet status`.
