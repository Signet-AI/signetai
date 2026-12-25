---
title: "Architecture"
description: "Contributor-facing package, data, and runtime architecture."
---

This section is for contributors. It describes the current runtime and persistence boundaries. For product concepts, start with [What Is Signet](/what-is-signet/), [Memory and recall](/memory/), and [Knowledge architecture](/knowledge-architecture/).

Signet has one canonical state layer: agent-scoped SQLite rows and user-facing workspace artifacts. Search indexes, embeddings, caches, and projections are derived from that state. The daemon owns writes and exposes the HTTP surface; the CLI, dashboard, and harness integrations are clients of that daemon.

## In this section

- [Packages and data flow](/architecture/packages-data-flow/): repository layout, the Rust core, how data moves, agent scope, data lifecycle, and daemon services.
- [Pipeline and storage](/architecture/pipeline-storage/): workers, persistence, search indexes, and migrations.
- [DB owner protocol](/architecture/db-owner-protocol/): jobs, limits, wire messages, cancellation, and failure.

## Database owner boundary

The daemon sends database work to one owner process through an asynchronous protocol. SQLite calls are synchronous, so keeping them in a separate process means a stuck query can be killed without wedging the daemon. If a running job stays stuck past its deadline, the daemon kills the owner, and a replacement must initialize before health becomes ready. Uncommitted transactions roll back, and interrupted jobs are not replayed.

## Execution boundaries

`async` and `await` do not move work off the daemon's thread: synchronous CPU work still blocks its event loop. Use a `node:worker_threads` `Worker` for CPU-heavy work. It runs in the same process and can be terminated on its own. Do not start one runtime per queued task; workers have bounded admission.

Separate processes are kept for work that needs hard containment:

- the database owner;
- database integrity checks and repairs, and transcript recovery;
- external provider commands.

Native embedding runs in its own worker because the model is memory-heavy. The worker is evicted when idle.
