---
title: "Hermes Agent"
description: "Install Signet as the Hermes Agent memory provider, see which Hermes callbacks reach Signet, and check, configure, or remove the integration."
---

In Hermes Agent, Signet runs as a memory provider plugin named `signet`. The provider adds Signet context at session start, adds recall to each prompt, records each turn with the daemon, sends compaction summaries and the session transcript, copies writes from Hermes's built-in memory into Signet, and registers memory and agent-messaging tools. Hermes gets no Signet MCP server; the provider's tools take that role.

The provider does not write memories from transcripts. Dreaming does that later, after the transcript is complete. The `memory_store` and `remember` tools save a memory when the agent calls them.

## Requirements

- A running Signet daemon. See [Install](/getting-started/install/).
- Hermes Agent with memory provider plugins. The connector does not check the Hermes version.
- To verify the provider during install, Signet needs a Hermes checkout and Python. Without a checkout, install still works and the check is skipped.

## Connect

```bash
signet connect hermes-agent
```

`hermes` is accepted as a short name. Add `--profile <name>` to install into a Hermes profile at `$HERMES_HOME/profiles/<name>` instead of the main Hermes home. Add `--agent <id-or-name>` to choose the Signet agent the provider uses. See [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector) for the other flags.

`signet setup --non-interactive --harness hermes-agent` installs the same files without storing a connector target. See [Headless setup](/getting-started/setup/#headless-setup).

Restart Hermes after either command so it loads the provider.

### What changes

The Hermes home is `$HERMES_HOME`, or `~/.hermes` when it is unset.

| Path | Change |
|---|---|
| `<hermes home>/plugins/signet/` | Provider files: `__init__.py`, `client.py`, `signet_transport.py`, `hook-lifecycle.json`, `plugin.yaml`, `README.md`, and the install marker `signet.install.json` |
| `<hermes checkout>/plugins/memory/signet/` | The same files, when Signet finds a Hermes checkout. Not used with `--profile` |
| `<hermes home>/config.yaml` | Sets `memory.provider: signet`. Signet uses `cli-config.yaml` instead when only that file exists |
| `<hermes home>/signet.provider.backup.json` | The provider that was set before, so disconnect can restore it |
| `<hermes home>/.env` | Sets `SIGNET_AGENT_ID`, plus `SIGNET_DAEMON_URL`, `SIGNET_TRUSTED_DAEMON_ORIGINS`, and `SIGNET_AGENT_WORKSPACE` when they apply. Removes any `SIGNET_API_KEY` and `SIGNET_TOKEN` lines |

Signet looks for a Hermes checkout in `$HERMES_REPO`, `<hermes home>`, `<hermes home>/hermes-agent`, `~/hermes-agent`, `~/.local/share/hermes-agent`, `~/src/hermes-agent`, and the directory of the `hermes` command. A directory counts when it has `plugins/memory/`. Hermes loads its bundled providers before user plugins, so with a checkout the checkout copy is the one that runs.

Signet owns both plugin directories and rewrites them on every install and on `signet sync`. The install marker holds a hash of the bundled files, which `signet doctor hermes` uses to spot a stale copy.

If `SIGNET_AGENT_ID` is not set when you install, Signet writes the agent reported by the daemon, or `default`. When that agent is not `default` and does not exist yet, the installer registers it with the read policy from `SIGNET_AGENT_READ_POLICY` (default `shared`).

## What happens during a session

| Hermes callback | Signet route | What the provider does |
|---|---|---|
| `initialize` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Fetches session context. The stable part goes into the system prompt; the rest arrives with the first prompt. Skipped for cron and flush runs |
| Session switch (`/new`, `/resume`, `/branch`, compression) | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Starts the new session and clears the buffered transcript |
| `prefetch`, before each turn | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Sends the prompt and returns recall for the same turn. It waits up to 3 seconds; a slower answer arrives with the next turn |
| `sync_turn`, after each turn | [`POST /api/hooks/stop`](/api/sessions-hooks/#post-apihooksstop) | Records the assistant reply |
| `on_turn_start`, every 30 turns | [`POST /api/hooks/session-checkpoint-extract`](/api/sessions-hooks/#post-apihookssession-checkpoint-extract) | Records a checkpoint when the buffered transcript has at least 500 characters. A transcript over 4 MiB is uploaded in chunks first; a failed delivery is logged as a warning, and the outbox retries it when the failure is temporary |
| `on_pre_compress` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Returns Signet's summary guidance to the Hermes compressor |
| `on_compaction_complete` | [`POST /api/hooks/compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete) | Sends the summary |
| `on_delegation` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Fetches agent messages for the next prompt |
| `on_memory_write` | Memory routes | Copies a built-in memory write into Signet (see below) |
| `on_session_end` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Sends the transcript the provider buffered during the session, or Hermes's messages when the buffer is empty |

See [Turn and final boundaries](/hooks/#turn-and-final-boundaries) for how Signet treats `on_session_end`.

When Hermes lets plugins inject messages, the provider also runs a background waiter on [`POST /api/cross-agent/wake`](/api/sessions-hooks/#post-apicross-agentwake). It delivers agent messages into an idle Hermes session with `inject_message`.

### Built-in memory writes

Hermes calls `on_memory_write` after its built-in memory tool commits a write. The provider applies these writes to Signet one at a time, in the order Hermes made them:

- `add` saves a new memory.
- `replace` saves a new memory that supersedes the Signet copy matching Hermes's `old_text`.
- `remove` deletes the Signet copy matching `old_text`. Deleted memories stay in history.

Copies are tagged `hermes-builtin` plus `memory` or `user`, have source type `hermes-memory-write`, and use `global` visibility. Each write carries a key derived from its contents and context, so a retried write does not create a duplicate. If `old_text` matches no copy, or matches copies with different contents, the provider changes nothing.

### Hermes memory files

Separately from the provider, the daemon reads `MEMORY.md` and `USER.md` from `<hermes home>/memories/`. It uses the `HERMES_HOME` of the daemon process, so a Hermes profile is read only if the daemon starts with `HERMES_HOME` set to that profile. The daemon never writes these files. When a file changes, Signet updates its copy; when a file is deleted, Signet removes its copy from recall. Recall does not return a file entry that is the same as a current `hermes-memory-write` copy.

### Tools

| Tool | Purpose |
|---|---|
| `memory_search` | Search memories |
| `signet_session_search` | Search Signet session transcripts |
| `memory_store`, `remember` | Save a memory |
| `memory_get`, `memory_list` | Read memories |
| `memory_modify`, `memory_forget` | Edit or delete a memory |
| `recall` | Alias of `memory_search` |
| `agent_peers`, `agent_context_update`, `agent_session_inspect` | See and describe other agent sessions |
| `agent_message_send`, `agent_message_inbox`, `agent_message_ack` | Send and read agent messages |
| `board_list`, `board_read`, `board_post`, `board_update` | Use the [board](/board/) |

The transcript tool is named `signet_session_search` because Hermes already has a built-in `session_search` tool.

## Configuration

The provider reads its daemon URL and credential from the connector registry that `signet connect` writes. Without a registry entry, it uses `SIGNET_DAEMON_URL`, or `SIGNET_HOST` and `SIGNET_PORT`, and falls back to `http://127.0.0.1:3850`.

The provider uses the agent stored by `signet connect --agent`. Without one, it uses the daemon's default agent. It does not read the `SIGNET_AGENT_ID` that the installer writes to `.env` ([#2493](https://github.com/Signet-AI/signetai/issues/2493)).

The provider sends `SIGNET_AGENT_WORKSPACE` as the session project. When it is unset, it uses `$SIGNET_PATH/agents/<agent>` if that directory exists, and otherwise the Hermes working directory.

Installer variables (`SIGNET_AGENT_READ_POLICY`, `SIGNET_AGENT_POLICY_GROUP`, `SIGNET_SKIP_AGENT_REGISTER`) and the rest are listed in [Environment variables](/configuration/environment/).

## Check that it works

```bash
signet doctor hermes
```

The report shows the Hermes home and checkout it found, then these checks:

- the bundled plugin files are present in the Signet install
- the daemon is running
- the Hermes config sets `memory.provider` to `signet`
- the user plugin copy matches the bundled files
- the checkout copy matches, when there is a checkout
- Hermes exposes the Signet tools. Without a checkout, this check is skipped

It ends with `Hermes Signet integration is healthy` or `Hermes Signet integration needs repair`. `signet doctor hermes` checks the Hermes home from `HERMES_HOME`, not a `--profile` install.

Inside Hermes, the provider's system prompt section says that Signet memory is active.

## Disconnect

```bash
signet disconnect hermes-agent
```

Add `--profile <name>` for a profile install. This:

- removes `<hermes home>/plugins/signet/` and the checkout copy, if Signet installed them
- restores the previous `memory.provider` from the backup, or sets it to an empty value, then removes the backup
- removes the `SIGNET_DAEMON_URL`, `SIGNET_TRUSTED_DAEMON_ORIGINS`, `SIGNET_AGENT_ID`, `SIGNET_AGENT_WORKSPACE`, `SIGNET_API_KEY`, and `SIGNET_TOKEN` lines from `.env`
- deletes the stored connector credential, if any, and requests its revocation

The `memory.provider` restore and the `.env` cleanup run only after Signet removes its copy in `<hermes home>/plugins/signet/`. If that copy is missing or Signet does not recognize it, those settings stay.

Memories, transcripts, and the copies of Hermes memory files stay in Signet. Session evidence that has not been uploaded is kept unless you pass `--purge-outbox`.

## Troubleshooting

**Install warns that it could not safely patch `memory.provider`.** Signet edits only a simple `memory:` block or a `memory.provider:` line. Run `hermes config set memory.provider signet`, then connect again.

**Hermes reports an unknown tool for `memory_search` or another Signet tool.** The provider copy is stale or Hermes was not restarted. Run `signet connect hermes-agent` again, restart Hermes, and run `signet doctor hermes`.

**Install fails with a group policy error.** The installer is registering a new agent with `SIGNET_AGENT_READ_POLICY=group` and no group. Set `SIGNET_AGENT_POLICY_GROUP`, or create the agent first with `signet agent create`.

**The `doctor` fix says to run `signet setup --harness hermes-agent`.** On an existing workspace that command stops and asks for `--non-interactive` ([#2277](https://github.com/Signet-AI/signetai/issues/2277)). Run `signet setup --non-interactive --harness hermes-agent` or `signet connect hermes-agent`.

**Prompt recall shows up one turn late.** The daemon took longer than 3 seconds to answer. Hermes logs `Signet prompt recall took longer than 3.0s`. Check `signet status` for a slow or busy daemon.
