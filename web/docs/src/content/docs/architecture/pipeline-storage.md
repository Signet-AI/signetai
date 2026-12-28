---
title: "Pipeline and storage"
description: "How a Dreaming pass runs, how background jobs and recall ranking work, and how the SQLite schema is laid out."
---

This page covers the code and tables behind the [memory pipeline](/pipeline/). For where evidence and derived state sit in the system, see [Packages and data flow](/architecture/packages-data-flow/#evidence-and-derived-state).

Do not call a provider inside a SQLite write transaction. Finish model calls, embeddings, URL fetches, and agent runs first, then apply the result in a separate transaction.

## Semantic processing: Dreaming

[Dreaming and semantic writes](/pipeline/extraction-decisions/) describes what passes do and when they run. In code, a pass:

1. builds a prompt from the policy text for its mode, the pass history, and the pending attention records;
2. runs one agent through the `memory_extraction` inference workload, with tools to page through evidence, read the graph, and submit operations;
3. validates each batch of operations the agent submits, then applies it;
4. on success, records the evidence it reviewed, publishes the memory head of a content pass, and completes the pass row in one transaction.

| Mode | Work |
|---|---|
| `incremental-content` | New evidence and claims due for review |
| `incremental-hygiene` | Structural cleanup |
| `incremental`, `compact` | Both, with the `combined` policy |

The apply step is deliberately narrower than a database API:

- Content operations must quote evidence from the same agent exactly.
- Archives and entity merges must cite matching hygiene attention.
- Merging or renaming aspects needs only a reason.

The applier checks agent scope, provenance, and operation schemas before it writes anything.

The remember path never writes the graph. Entity and aspect suggestions in a `structured` payload stay on the memory row as evidence metadata.

### Prospective hints

Hints are questions a future prompt might ask about a memory, indexed for search. They help retrieval; they are not graph assertions. A write can supply them, and the hints worker generates them for memories queued by [`POST /api/repair/backfill-hints`](/api/operations/#post-apirepairbackfill-hints).

## Session transcripts and lineage

Canonical transcripts are JSONL files, one per harness. The `session_transcripts` table indexes them per agent and session for search, recall, and Dreaming. Dreaming reads only completed rows.

Imported transcripts keep their source identity, so removing a source purges the imported evidence and marks the claims derived from it for review.

## Background workers

`memory_jobs` is a durable queue. A worker leases a job in a short write transaction, does the slow work outside it, and writes the result in another transaction. Failed jobs retry up to a limit and then go `dead`.

Document ingest and hint generation use the queue. Each document chunk becomes a `document_chunk` memory linked to its document.

[Workers and maintenance](/pipeline/workers-maintenance/) covers the other workers and the queue repair commands.

## Knowledge graph and retrieval

Hook recall, HTTP recall, the search aliases, and MCP memory search share one recall function. Prompt-submit recall uses it too, but only when the prompt names an entity the agent knows.

With [traversal](/knowledge-graph/#traversal) on (the default), recall merges what it finds in the graph with keyword and vector hits. If no entity matches, recall still returns the other hits.

### How recall ranks candidates

1. **Fuse.** Keyword and vector hits that pass `min_score` are combined by rank, not raw score, so BM25 and cosine values never compete on one scale. Hint, structured, and temporal evidence can raise a score.
2. **Merge.** Graph candidates join the list.
3. **Authorize.** Every candidate ID is checked against the caller's visibility before any stage reads content.
4. **Refine.** Recall prefers rows that cover more of the query, reranks the top `reranker.topN` candidates (see [Speed up recall](/recall-acceleration/)), and lowers low-overlap hits, hub-heavy hits, and memories backed only by superseded facts.

Vector search applies visibility and lifecycle filters before its candidate limit. Without the `sqlite-vec` extension, it scans only the newest embeddings. When that leaves rows out, the response sets `meta.vectorCompleteness: "recent-window"`.

## Database Schema

The core opens the database in WAL mode on local filesystems and in rollback-journal mode on network filesystems. Migrations are numbered Rust files in `platform/core/crates/signet-core/src/migrations/`. They run in order and are recorded in `schema_migrations`. Each one commits atomically; after an interruption, restart repeats only the version that did not commit. The latest migration is `v207_capture_waiting_index.rs`, which indexes waiting transcript capture jobs so the status count reads only index pages. It keeps stored data. Before it, `v206_domain_lifecycle.rs` adds durable job leases and agent purge progress. It keeps stored content and marks an older agent purge without a checkpoint `incomplete`; an administrator can purge that agent again. `v205_transcript_turn_rows.rs` adds storage for transcript turns. It does not move existing text; the daemon does that later in the background.

A schema change needs a new numbered migration. A database normally skips versions it has recorded, so editing an existing migration does not deliver schema changes to existing workspaces. A pull request that touches a migration must fill in the template's migration notes. New SQL outside migrations belongs in the owner modules listed in `scripts/sql-owners.json`.

Classification is part of the schema. New evidence inherits its agent, session, and source classifications before indexing. The base full-text and vector indexes hold only unclassified rows; each set of classifications has its own shards, and a read searches only the shards the reader can access.

### Evidence and semantic state

- **`memories`**: the central memory table: content, type, scope, provenance, importance, timestamps, and lifecycle state, including tombstones.
- **`memories_cold`**: copies of memories that retention removed from `memories`.
- **`memory_history`**: the audit trail of memory lifecycle events.
- **`session_transcripts`**: the per-agent index of canonical transcripts.
- **`session_checkpoints`**: the digests described in [Continuity and lineage](/pipeline/continuity-lineage/).
- **`memory_artifacts`** and **`memory_artifact_tombstones`**: the index of source and session artifacts, and the tombstones that stop removed sessions from coming back on reindex. The row of a captured session has no text; the text is in the session's transcript.
- **`source_sync_checkpoints`** and **`source_sync_failures`**: sync cursors and per-item failures for sources.

### Retrieval projections

- **`embeddings`**: canonical vectors for memories and source chunks, with their content and source metadata. **`vec_embeddings`** is the rebuildable sqlite-vec mirror.
- **`memories_fts`**: the full-text index over memory text. It stems words, so "bake" matches "baked" and "baking".
- **`memory_hints`** and **`memory_hints_fts`**: prospective hints and their full-text index.
- **`memory_search_telemetry`**: a local recall QA ledger, written only when `telemetry.memorySearchQaEnabled` is on. It can hold query text and result snapshots. Its routes are in [Telemetry and logs](/api/telemetry-logs/).

### Queue, documents, and sources

- **`memory_jobs`**: durable work items with type, status, payload, retry counters, leases, and errors.
- **`transcript_capture_jobs`**: staged transcript captures waiting to commit.
- **`documents`** and **`document_memories`**: ingested documents with their processing status, and the ordered links to their chunk memories.

### Dreaming and ontology control plane

- **`dreaming_state`**: per-agent and per-compartment cursor, failure count, and last pass.
- **`dreaming_passes`** and **`dreaming_tool_calls`**: each pass with its mode, status, usage, and runbook, and its ordered tool calls.
- **`dreaming_attention`**: hygiene, claim review, evidence-retry, and surprisal work.
- **`dreaming_evidence_exclusions`** and **`dreaming_evidence_reviews`**: evidence a pass rejected, and reviewed outcomes.
- **`ontology_proposals`**: structured mutation proposals and whether they were applied.
- **`ontology_contradictions`**: observations that two claims conflict, kept without replacing either claim.

Graph state lives in `entities`, `entity_aspects`, `entity_attributes`, `entity_dependencies`, `relations`, and `memory_entity_mentions`.

## Data ownership rules

- Reindexing and repair keep agent scope, project scope, source attribution, classification, and tombstones.
- Removing a source purges what it indexed and never changes the external source. The daemon retries a failed removal until it finishes.
- Source sync writes structure only: source, folder, and document entities and their links, never aspects or claims. Dreaming claims that cite an edited source stay and can be flagged for review.
- Every semantic change is attributable to a scoped actor, an exact evidence quote, or a validated hygiene attention record.
