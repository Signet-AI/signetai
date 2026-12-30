# Hermes Agent Integration

Signet connector for [Hermes Agent](https://github.com/NousResearch/hermes-agent) -- installs Signet as a pluggable memory provider.

## What It Does

Integrates Signet's memory system into Hermes Agent as a native plugin.

- Installs the Signet memory plugin into the Hermes plugin directory
- Registers memory tools: `memory_search`, `memory_store`, `memory_get`, `memory_list`, `memory_modify`, `memory_forget`, `signet_session_search`, `recall`, and `remember`
- Supplies bounded, metadata-bearing Session Continuity previews plus identity and working memory at session start
- Backs up existing provider configuration for safe uninstallation
- Uses content hashing to detect when the plugin needs updating
- Uses Signet's canonical recall request defaults and bounds (`10`, `1..100`); `score_min` is applied at the daemon response boundary and checked defensively by the plugin
- Preserves Hermes's explicit `agent_scoped` opt-in instead of silently restricting shared recall

## Installation

```bash
signet setup --harness hermes-agent
```

Interactive setup can also detect Hermes Agent and offer to configure it.

## Uninstallation

`signet disconnect hermes-agent` removes the plugin and restores the previous memory provider configuration. Your memories are preserved in the Signet daemon.

## Package

| Field | Value |
|-------|-------|
| Package | `@signetai/connector-hermes-agent` |
| License | Apache-2.0 |

## Architecture

```
<hermes-home>/plugins/signet/   <-- plugin files installed here
<hermes-home>/plugins/signet/signet.install.json <-- install marker with metadata
~/.agents/                       <-- agent workspace (identity, skills, memories)
```

The connector extends `BaseConnector` from `@signet/connector-base` and ships a bundled Python plugin (`__init__.py`, `client.py`, `plugin.yaml`).

## Built-in memory mirror

Committed Hermes built-in memory writes are synchronized into Signet: adds
create episodic evidence, replacements create a new row that supersedes the
old mirrored row, and removals soft-delete it. Historical rows remain
auditable, while superseded/deleted rows are excluded from current recall.
Callbacks are processed FIFO after Hermes's atomic batch commit and carry
agent, project, session, source, visibility, and deterministic idempotency
provenance so retries cannot recreate stale current context.
