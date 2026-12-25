---
title: "OpenClaw"
description: "Install the Signet memory plugin in OpenClaw, see which OpenClaw events reach Signet, and check, configure, or remove the integration."
---

In OpenClaw, Signet runs as a memory plugin, `signet-memory-openclaw`. The plugin adds Signet context and recall to prompts, records each turn, sends compaction summaries, and registers memory tools. OpenClaw gets no Signet MCP server; the plugin's tools take that role.

The plugin captures transcripts and sends hook events. It does not write memories from them. [Dreaming](/pipeline/) does that later. The `memory_store` tool saves a memory when the agent calls it.

## Requirements

- A running Signet daemon. See [Install](/getting-started/install/).
- OpenClaw 2026.7.1 or later, started at least once. Signet changes only OpenClaw config files that already exist.

## Connect

1. Install the plugin package and configure OpenClaw:

   ```bash
   signet setup --non-interactive --harness openclaw
   ```

   On an existing workspace this keeps your other settings. See [Headless setup](/getting-started/setup/#headless-setup) for the other flags.

2. To make your Signet workspace OpenClaw's agent workspace, or to use a daemon on another machine, also run:

   ```bash
   signet connect openclaw
   ```

   For another machine, sign in and add `--url <daemon-url>` as described in [Remote harness connectors](/remote-connectors/). This command does not install the plugin package, so run step 1 first. Its flags are on [Integrations and security](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector).

3. Restart OpenClaw.

### What changes

Signet installs the npm package `@signetai/signet-memory-openclaw` globally and links it as `extensions/signet-memory-openclaw` in OpenClaw's state directory (`~/.openclaw` by default).

It then sets these keys in every OpenClaw config file it finds, such as `~/.openclaw/openclaw.json` or the file in `$OPENCLAW_CONFIG_PATH`:

| Key | Value |
|---|---|
| `plugins.slots.memory` | `signet-memory-openclaw` |
| `plugins.entries.signet-memory-openclaw.enabled` | `true` |
| `plugins.entries.signet-memory-openclaw.hooks.allowConversationAccess` | `true` |
| `plugins.entries.signet-memory-openclaw.config.daemonUrl` | The daemon URL (default `http://127.0.0.1:3850`) |
| `plugins.allow` | Adds `signet-memory-openclaw` |
| `plugins.load.paths` | Adds the directory that holds the global package (`signet setup` only) |
| `agents.defaults.memorySearch.enabled` | `false`, so OpenClaw's own memory search does not run beside Signet |
| `hooks.internal.entries.signet-memory.enabled` | `false`, unless you use the [legacy hook path](#legacy-hook-path) |
| `agents.defaults.workspace` | The Signet workspace. `signet connect` always sets it; `signet setup` sets it only when asked |

Signet saves the previous configuration as `<config>.signet-backup`. Keep it as private as the config itself.

Signet also writes hook files to `<workspace>/hooks/agent-memory/`. Only the legacy hook path uses them.

## What happens during a session

| OpenClaw event | Signet route | What the plugin does |
|---|---|---|
| `before_prompt_build` or `before_agent_start`, first in each turn | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Adds session context to the prompt |
| `before_prompt_build`, `before_agent_start` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Sends the latest user message and adds recall for the turn |
| `message_received`, `before_tool_call` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Fetches agent messages for the next prompt |
| `before_prompt_build`, `before_agent_start`, during long turns | [`POST /api/hooks/session-checkpoint-extract`](/api/sessions-hooks/#post-apihookssession-checkpoint-extract) | Records a checkpoint |
| `before_compaction` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Adds Signet's summary guidance to the compaction |
| `after_compaction` | [`POST /api/hooks/compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete) | Sends the summary |
| `agent_end` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Records the turn |

`agent_end` is a turn boundary, not the end of the session. See [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

The plugin registers these tools: `memory_search`, `memory_store`, `memory_get`, `memory_list`, `memory_modify`, `memory_forget`, and `session_search`.

## Configuration

The plugin uses the daemon and credential saved by `signet connect openclaw`. Without a saved connection, it uses `SIGNET_DAEMON_URL`, then `daemonUrl` under `plugins.entries.signet-memory-openclaw.config`.

To turn the plugin off, set `plugins.entries.signet-memory-openclaw.enabled` to `false`.

To move the Signet workspace and update `agents.defaults.workspace` in every OpenClaw config, run:

```bash
signet workspace set <path>
```

Add `--no-patch-openclaw` to leave the OpenClaw configs alone.

The plugin reads `SIGNET_SESSION_START_TIMEOUT` and `SIGNET_WORKSPACE` from the OpenClaw process. See [Environment variables](/configuration/environment/).

### Legacy hook path

The legacy path replaces the plugin with an internal hook that adds three commands: `/remember <content>`, `/recall <query>`, and `/context`. It sends no session events, so there is no automatic context, recall, or transcript capture.

On a fresh setup, `--openclaw-runtime-path legacy` selects it. To move a legacy install to the plugin, run `signet sync` with `openclaw` listed under `harnesses` in `agent.yaml`.

## Check that it works

```bash
signet doctor
```

`signet doctor` warns when the daemon has received no recent heartbeat from the plugin or when the plugin reported an error.

In OpenClaw's log, a loaded plugin prints `signet-memory: registered (daemon: <url>)`.

## Disconnect

```bash
signet disconnect openclaw
```

In every OpenClaw config file, this:

- sets `plugins.slots.memory` to `memory-core`
- disables the Signet plugin entries and the legacy hook
- sets `agents.defaults.memorySearch.enabled` back to `true`
- removes `signet-memory-openclaw` from `plugins.allow`

It then deletes the stored connector credential, if any, and requests its revocation.

It leaves the global plugin package and its link, `plugins.load.paths`, `agents.defaults.workspace`, and the `.signet-backup` files. Memories and transcripts stay in Signet. Session evidence that has not been uploaded is kept unless you pass `--purge-outbox`.

## Troubleshooting

**Nothing changed in OpenClaw.** Start OpenClaw once so it creates its config, or set `OPENCLAW_CONFIG_PATH`, then run the setup command again.

**Setup stops with "OpenClaw workspace is linked to this Signet path without an origin remote".** Add a git `origin` remote to the workspace, or run setup again with `--create-local-backup` to take a local snapshot first, or with `--allow-unprotected-workspace` to continue without one.

**OpenClaw cannot find the plugin.** Run `signet setup --non-interactive --harness openclaw` to install the package, then restart OpenClaw.

**`signet doctor` reports a dual-system conflict.** The legacy hook and the plugin are both enabled. Set `hooks.internal.entries["signet-memory"].enabled` to `false` in the OpenClaw config.

**`signet doctor` reports no plugin heartbeat.** Restart OpenClaw so the plugin registers. If it still fails, check OpenClaw's log for `signet-memory` lines.

**A warning says a config was skipped.** Signet could not parse that file, or its `plugins` section has an unexpected shape. Fix the file and run the setup command again.
