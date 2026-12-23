---
title: "Packages and data flow"
description: "Where Signet's code lives, how evidence becomes recall, how agent scope is kept, and which daemon services surround that path."
---

Signet is one daemon with many clients. The daemon owns every core transition: writes, authorization, background work, and the HTTP, hook, and MCP surfaces. The CLI, dashboard, desktop app, tray, SDK, and harness connectors ask the daemon to act. They do not implement their own memory or authorization logic.

## Repository layout

| Path | What it holds |
|---|---|
| `platform/core` | The Rust core and its TypeScript binding. See [The Rust core](#the-rust-core). |
| `platform/daemon` | `@signet/daemon`: HTTP routes, hooks, MCP, background workers, and the DB owner. |
| `platform/native` | `@signet/native`: Rust accelerators used by the daemon, such as the vector scan. |
| `surfaces/` | `cli`, `dashboard` (React), `desktop` (Electron), `tray`, and `app`, the graph layout compiled to WebAssembly. |
| `integrations/<harness>/` | Connectors, plugins, and extensions for each harness. Harness-specific paths, install, and detection belong here. |
| `libs/` | `sdk`, `connector-base` (the base every connector extends), and `lifecycle-proof`. |
| `dist/` | The published `signetai` package and its per-platform packages. |
| `web/` | This docs site and the marketing site. |
| `memorybench/` | The memory benchmark harness. |
| `scripts/` | Build, release, and CI audit scripts. |
| `tests/integration/` | Tests that span packages or boot a real daemon. Other tests sit beside their code. |

The daemon has one folder per feature under `platform/daemon/src`: `memory/`, `recall/`, `ontology/`, `dreaming/`, `sources/`, `transcripts/`, `sessions/`, `agents/`, `embeddings/`, `inference/`, and others. Shared plumbing lives in `http/` (routes, hooks, and MCP), `db/` (the DB owner and database maintenance), `runtime/`, and `workers/`. Only the entry points `daemon.ts`, `dev-daemon.ts`, and `index.ts` sit at the root.

### The Rust core

`platform/core` holds the storage layer:

- `crates/signet-core`: storage-agnostic logic and the numbered schema migrations in `src/migrations`.
- `crates/signet-core-sqlite`: the bundled SQLite build, connection settings, and the workspace file lock.
- `crates/signet-core-ffi`: the C ABI.
- `crates/signet-core-napi`: the Node addon that the daemon and CLI load.
- `crates/signet-core-types`: generates TypeScript declarations and JSON schemas from core types.
- `binding/`: `@signet/core-binding`, the TypeScript wrapper over the addon.
- `spec/`: a TLA+ model of workspace ordering.

`platform/core/src` is the older TypeScript package `@signet/core`. It still exports shared types and helpers, but new storage logic goes into the Rust crates.

Only one SQLite library may open a workspace database in a process. Two separately linked SQLite copies keep separate lock state and can corrupt the file, so every workspace connection, including test fixtures, goes through the core binding.

## How data moves

```text
harness hook, CLI, dashboard, MCP tool, or source sync
  -> daemon HTTP boundary (resolves agent and scope)
  -> DB owner process
  -> evidence: transcripts, memories, source artifacts
  -> derived indexes: full-text, embeddings, hints, source chunks
  -> recall: authorize candidates, rank, return context

completed evidence
  -> Dreaming pass
  -> audited ontology operations
  -> entities, claims, links, and the MEMORY.md head
```

Capture and semantic work are separate paths. A harness captures transcripts and sends hook events. A saved memory or source file stays attributable evidence. Dreaming is the only automatic writer of semantic claims. Source sync may maintain structural entities for sources, folders, and documents and the links between them, but it never writes claims.

Daemon database work goes through the [DB owner protocol](/architecture/db-owner-protocol/), except call sites that still use the daemon's transitional parent connection. The CLI opens the database directly only for work that must run without a daemon, such as setup, migration, restore, and offline import or export.

[Pipeline and storage](/architecture/pipeline-storage/) covers each stage and the tables behind it.

## Agent scope

Memory belongs to an agent (`agent_id`), not to a harness. A harness name is provenance. Routes resolve an agent before a read or write, and that agent travels with the work into the DB owner, background jobs, and derived rows.

Several agents can share one daemon and database. Each agent's read policy is `isolated`, `shared`, or a named group, and controls whose memories it can see. Project, session, and classification scope narrow reads further.

Recall gathers candidate IDs from broad channels such as vector search and graph traversal. It then checks every candidate against the caller's visibility before any stage reads content, sends text to a model, or counts an access. Classified rows live in their own full-text and vector shards, so hidden rows cannot change the rank of visible ones. See [Memory and recall](/memory/) and [Knowledge graph](/knowledge-graph/#agent-scope).

## Data lifecycle

### Evidence and derived state

Transcripts, source files, and memories the user wrote are evidence. Signet stores evidence before deriving anything from it. Full-text rows, embeddings, hints, caches, graph projections, and `MEMORY.md` are derived. They stay attributable to their evidence, can be rebuilt from it, and are purged with it.

`MEMORY.md` is a projection of the memory head stored in the database. If the file and the database disagree, the database wins. A user-authored `MEMORY.md` blocks the projection instead of being overwritten.

### Content normalization

Before storing a memory, Signet converts line endings to `\n` and trims leading and trailing whitespace. Internal whitespace is kept. A separate normalized form lowercases the text, collapses runs of whitespace, and drops trailing `.,!?;:`. That form feeds the content hash used for deduplication, so two inputs can match without either stored copy being rewritten. See [Content normalization and deduplication](/pipeline/extraction-decisions/#content-normalization-and-deduplication).

### Retention

Retention removes expired tombstones and the rows derived from them in bounded batches. It does not rewrite evidence that is still live. The windows and batch sizes are in [Retention](/pipeline/workers-maintenance/#retention).

### Workspace

A workspace holds identity files, skills, configuration, transcripts, source artifacts, and the SQLite database. The daemon is the supported writer; editing the database by hand is not supported. See [Workspace and identity](/configuration/workspace-identity/) and [Workspace v2](/workspace-v2/) for the layout.

## Daemon services

These services surround the evidence path. Each one has an owning page.

- **Authentication.** The daemon enforces auth mode, roles, scopes, and rate limits in its HTTP middleware. See [Modes](/auth/#modes), [Roles and scopes](/auth/#roles-and-scopes), and [Rate limits](/auth/#rate-limits).
- **Usage analytics.** `telemetry/usage/analytics.ts` keeps in-memory counters per endpoint, actor, provider, and connector, a ring buffer of recent errors, and latency histograms. They reset when the daemon restarts. Durable history lives in `memory_history` and the logs. Routes are in [Telemetry and logs](/api/telemetry-logs/).
- **Sources.** Source providers (Obsidian, GitHub, Notion, Discord, web pages, and harness memory files) live under `sources/providers/`, and file imports under `sources/imports/`. Providers index external content in place. `sources/lifecycle/` owns what every kind shares: settings changes, index jobs, health, and removal, which purges what a source indexed. See [Sources](/sources/).
- **Diagnostics.** `telemetry/diagnostics/diagnostics.ts` reads health signals for the queue, storage, index, provider, mutation, duplicate, connector, update, and graph domains and combines them into a weighted score from 0 to 1. A score of 0.8 or more is `healthy`, 0.5 or more is `degraded`, and anything lower is `unhealthy`. Routes are in [Operations API](/api/operations/).
- **Repair and maintenance.** Repair actions in `db/maintenance/repair-actions.ts` pass a gate that checks the `autonomous` settings and, for agent callers, cooldowns and hourly budgets. The maintenance worker reads diagnostics on a timer and runs or logs the recommended repairs. See [Maintenance](/pipeline/workers-maintenance/#maintenance) and [Repair gate and audit](/diagnostics/#repair-gate-and-audit).

For routes and request schemas, see the [HTTP API reference](/api/).
