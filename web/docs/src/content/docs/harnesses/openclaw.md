---
title: "OpenClaw"
description: "Install the Signet memory plugin in OpenClaw, see which OpenClaw events reach Signet, and check, configure, or remove the integration."
---

In OpenClaw, Signet runs as a memory plugin, `signet-memory-openclaw`. The plugin returns Signet session context and recall for prompts, records each turn with the daemon, sends compaction summaries, and registers memory tools. The connector can also point OpenClaw's agent workspace at your Signet workspace. OpenClaw gets no Signet MCP server; the plugin's tools take that role.

The plugin does not write memories from transcripts. Dreaming does that later, after the transcript is complete. The `memory_store` tool saves a memory when the agent calls it.

## Requirements

- A running Signet daemon. See [Install](/getting-started/install/).
- OpenClaw with at least one config file on disk. Signet patches only config files that already exist.
- The plugin package declares `openclaw` 2026.7.1 or later as a peer dependency. The connector does not check the OpenClaw version.

## Connect

Install the integration and the plugin package:

```bash
signet setup --non-interactive --harness openclaw
```

On an existing workspace this keeps your other settings and configures OpenClaw. If OpenClaw has only the legacy hook enabled, setup keeps the [legacy hook path](#legacy-hook-path) and installs no plugin; run `signet sync` to move to the plugin. On a fresh setup, `--openclaw-runtime-path legacy` selects the [legacy hook path](#legacy-hook-path) and `--configure-openclaw-workspace` sets OpenClaw's workspace to the Signet workspace. See [Headless setup](/getting-started/setup/#headless-setup) for the other flags.

`signet connect openclaw` writes the same OpenClaw config entries, always sets OpenClaw's workspace, and stores the connector target. On a fresh setup it does not install the plugin package ([#2491](https://github.com/Signet-AI/signetai/issues/2491)). Run the `signet setup` command above after it. See [`signet connect`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector) for its flags.

Restart OpenClaw after either command.

### What changes

Signet installs the npm package `@signetai/signet-memory-openclaw` globally with your package manager, at the same version as the Signet CLI. It then links `<state dir>/extensions/signet-memory-openclaw` to the installed package. The state directory is `$OPENCLAW_STATE_DIR`, `$CLAWDBOT_STATE_DIR`, or `$OPENCLAW_STATE_HOME` when set, plus each of `~/.openclaw`, `~/.clawdbot`, `~/.moldbot`, and `~/.moltbot` that exists. If none of these exist, it uses `~/.openclaw`.

Signet patches every OpenClaw config file it finds. It looks in `$OPENCLAW_CONFIG_PATH` and `$CLAWDBOT_CONFIG_PATH`, the OpenClaw-family state and home variables, `~/.openclaw/openclaw.json`, `~/.clawdbot/clawdbot.json`, `~/.moldbot/moldbot.json`, `~/.moltbot/moltbot.json`, and the same names under `$XDG_CONFIG_HOME` and `$XDG_STATE_HOME`. Each file gets these keys:

| Key | Value |
|---|---|
| `plugins.slots.memory` | `signet-memory-openclaw` |
| `plugins.entries.signet-memory-openclaw.enabled` | `true` |
| `plugins.entries.signet-memory-openclaw.hooks.allowConversationAccess` | `true` |
| `plugins.entries.signet-memory-openclaw.config.daemonUrl` | The daemon URL (default `http://127.0.0.1:3850`) |
| `plugins.allow` | Adds `signet-memory-openclaw` |
| `plugins.load.paths` | Adds the directory that holds the global package (`signet setup` only) |
| `agents.defaults.memorySearch.enabled` | `false`, so OpenClaw's own memory search does not run beside Signet |
| `hooks.internal.entries.signet-memory.enabled` | `false` on the plugin path, `true` on the legacy path |
| `agents.defaults.workspace` | The Signet workspace. `signet connect` always sets it; `signet setup` sets it only when asked |

Before each write, Signet tries to save the previous configuration as `<config>.signet-backup`. Keep the backup as private as the config itself. It can leave out Signet's own plugin credentials. After you restore it, run `signet connect openclaw` to add them back; this also sets the Signet workspace and plugin settings again. If the backup fails, the config write still goes ahead without a warning ([#2523](https://github.com/Signet-AI/signetai/issues/2523)). Signet also renames an old `signet-memory` plugin entry to `signet-memory-openclaw` and moves a top-level `signet.daemonUrl` into the plugin config. On the plugin path, Signet then replaces that value with the daemon URL it connects to, so check `config.daemonUrl` after migrating.

Signet writes `HOOK.md`, `handler.js`, `package.json`, and `MIGRATION.md` to `<workspace>/hooks/agent-memory/` on every install. These files serve only the legacy hook path. If the workspace `AGENTS.md` has an old Signet-generated block, Signet removes it.

`signet sync` re-registers OpenClaw when it is one of your configured harnesses, and moves a config that has only the legacy hook enabled to the plugin path.

## What happens during a session

| OpenClaw event | Signet route | What the plugin does |
|---|---|---|
| `before_prompt_build` or `before_agent_start`, first after the session starts or after each `agent_end` | [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start) | Fetches session context and returns it to prepend to the prompt. The plugin clears this cache at each `agent_end`, so it runs again on the next turn |
| `before_prompt_build`, `before_agent_start` | [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit) | Sends the latest user message and returns recall for the turn. Prompts of three characters or fewer are not sent |
| `message_received`, `before_tool_call` | [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications) | Fetches agent messages and holds them for the next prompt |
| `before_prompt_build`, `before_agent_start`, after a count of 20 prompt hooks; the count resets at `agent_end` and compaction | [`POST /api/hooks/session-checkpoint-extract`](/api/sessions-hooks/#post-apihookssession-checkpoint-extract) | Records a checkpoint |
| `before_compaction` | [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction) | Adds Signet's summary guidance to the compaction |
| `after_compaction` | [`POST /api/hooks/compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete) | Sends the summary. If the event carries no summary text, the plugin reads the latest one from the session file |
| `agent_end` | [`POST /api/hooks/session-end`](/api/sessions-hooks/#post-apihookssession-end) | Records the turn and sends the session file path, or the messages when there is no session file |

`agent_end` is a turn boundary, not the end of the session. The plugin sends no final session event, so Signet closes OpenClaw sessions through its own final reasons or the stale-session sweep. See [Turn and final boundaries](/hooks/#turn-and-final-boundaries).

The plugin registers these tools: `memory_search`, `memory_store`, `memory_get`, `memory_list`, `memory_modify`, `memory_forget`, and `session_search`. It also adds a short memory section to OpenClaw's system prompt that tells the agent to use `memory_search` and `memory_get` before it answers about past work.

The plugin checks daemon health at startup and once a minute. While the daemon is down or not ready, the plugin adds no context and skips the notification and compaction hooks. When the daemon is healthy, the plugin sends it a heartbeat, which `signet doctor` reads.

## Configuration

The plugin's only config key is `daemonUrl`, under `plugins.entries.signet-memory-openclaw.config`. To turn the plugin off, set `plugins.entries.signet-memory-openclaw.enabled` to `false`.

The published plugin, version 1.0.1, sends no Signet credential, so it works only with a daemon on the same machine that does not require one ([#2341](https://github.com/Signet-AI/signetai/issues/2341)). `signet setup` installs the plugin at the same version as the Signet CLI.

To move the Signet workspace and update `agents.defaults.workspace` in every OpenClaw config, run:

```bash
signet workspace set <path>
```

Add `--no-patch-openclaw` to leave the OpenClaw configs alone.

The plugin reads `SIGNET_SESSION_START_TIMEOUT` and `SIGNET_WORKSPACE` from the OpenClaw process. See [Environment variables](/configuration/environment/).

### Legacy hook path

The legacy path enables the `signet-memory` internal hook instead of the plugin. Its `handler.js` handles three commands by running `signet hook`:

- `/remember <content>` saves a memory.
- `/recall <query>` searches memories.
- `/context` prints session-start context.

The legacy path sends no session-start, prompt, compaction, or session-end events. `signet doctor` warns when a config uses it, and `signet sync` moves it to the plugin path. `SIGNET_RUNTIME_PATH=plugin` in OpenClaw's environment turns the legacy handler off.

## Check that it works

```bash
signet doctor
```

On the plugin path, `signet doctor` warns when the daemon has never received a plugin heartbeat, when the heartbeat is stale, or when the plugin reported an error. It reports an error when the legacy hook and the plugin are both enabled.

In OpenClaw's log, a loaded plugin prints `signet-memory: registered (daemon: <url>)`. If the daemon cannot be reached, it prints `signet-memory: daemon unreachable at <url>`.

## Disconnect

```bash
signet disconnect openclaw
```

In every OpenClaw config file, this:

- sets `plugins.slots.memory` to `memory-core`
- disables the `signet-memory-openclaw` and `signet-memory` plugin entries and the `signet-memory` internal hook
- sets `agents.defaults.memorySearch.enabled` back to `true`
- removes `signet-memory-openclaw` from `plugins.allow`

It removes `HOOK.md`, `handler.js`, and `package.json` from `~/.agents/hooks/agent-memory/`, even when your workspace is elsewhere, and it leaves `MIGRATION.md` ([#2492](https://github.com/Signet-AI/signetai/issues/2492)). It then deletes the stored connector credential, if any, and requests its revocation.

It leaves the global plugin package, the extension link, `plugins.load.paths`, `agents.defaults.workspace`, and the `.signet-backup` files. Memories and transcripts stay in Signet. Session evidence that has not been uploaded is kept unless you pass `--purge-outbox`.

## Troubleshooting

**Nothing changed in OpenClaw.** Signet patches only config files that already exist. Start OpenClaw once so it creates its config, or set `OPENCLAW_CONFIG_PATH`, then run the setup command again.

**Setup stops with "OpenClaw workspace is linked to this Signet path without an origin remote".** When OpenClaw uses the Signet workspace, headless setup wants that workspace protected. Add a git `origin` remote to the workspace, or run setup again with `--create-local-backup` to take a local snapshot first, or with `--allow-unprotected-workspace` to continue without one.

**OpenClaw cannot find the plugin.** If you used `signet connect openclaw`, run `signet setup --non-interactive --harness openclaw` to install the package. After a failed package install, Signet waits 10 minutes before it tries again. A warning that the package is missing `dist/index.js` means the published package was not built; it cannot be fixed locally.

**`signet doctor` reports a dual-system conflict.** The legacy hook and the plugin are both enabled. Run `signet setup --non-interactive --harness openclaw`, or set `hooks.internal.entries["signet-memory"].enabled` to `false` in the OpenClaw config.

**`signet doctor` reports no plugin heartbeat.** Restart OpenClaw so the plugin registers. If it still fails, check OpenClaw's log for `signet-memory` lines.

**The plugin cannot reach a daemon on another machine.** Plugin version 1.0.1 sends no credential; see [#2341](https://github.com/Signet-AI/signetai/issues/2341). Use a daemon on the same machine.

**A warning says a config was skipped.** Signet could not parse that file, or `plugins`, `plugins.allow`, or `plugins.load` has an unexpected shape. Fix the file and run the setup command again.
