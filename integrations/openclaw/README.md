# OpenClaw Integration

Signet connector for [OpenClaw](https://github.com/openclaw/openclaw) (and its earlier names: clawdbot, moltbot).

## What It Does

Integrates Signet's memory system with OpenClaw as a memory plugin.

- Installs the runtime plugin package `@signetai/signet-memory-openclaw` and links it into `<state dir>/extensions/signet-memory-openclaw`
- Patches every OpenClaw config file it finds (`openclaw.json`, `clawdbot.json`, `moldbot.json`, `moltbot.json`) to enable the plugin and fill the memory slot
- Can set `agents.defaults.workspace` to the Signet workspace, so OpenClaw reads its `AGENTS.md` directly
- Writes legacy hook handler files to `<workspace>/hooks/agent-memory/` for the legacy hook path
- Parses JSON5 config, and tries to save `<config>.signet-backup` before each write. Keep the backup as private as the config itself. The write goes ahead if the backup fails ([#2523](https://github.com/Signet-AI/signetai/issues/2523))

## Installation

```bash
signet setup --non-interactive --harness openclaw
```

Interactive setup can also detect OpenClaw and offer to configure it. If an existing setup has only the legacy hook enabled, setup keeps it and installs no plugin; run `signet sync` to move to the plugin. Restart OpenClaw afterward so it loads the plugin.

## Uninstallation

`signet disconnect openclaw` disables the plugin entries and restores OpenClaw's own memory slot and search. Your memories are preserved in the Signet daemon.

## Packages

| Field | Value |
|-------|-------|
| Setup package | `@signetai/connector-openclaw` |
| Runtime plugin | `@signetai/signet-memory-openclaw` |
| License | Apache-2.0 |

## Architecture

```
<state dir>/extensions/signet-memory-openclaw  <-- link to the runtime plugin
~/.openclaw/openclaw.json                      <-- plugin config patched here (and other found configs)
<workspace>/hooks/agent-memory/                <-- legacy hook handler files
<workspace>/AGENTS.md                          <-- read directly when OpenClaw's workspace is set
```

The connector extends `BaseConnector` from `@signet/connector-base` and implements deep-merge config patching with `json5` for JSONC support.
