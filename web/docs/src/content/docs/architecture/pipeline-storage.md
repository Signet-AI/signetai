---
title: "Pipeline and storage"
description: "How Signet keeps evidence, runs Dreaming and background workers, ranks recall, and lays out its SQLite schema."
---

Signet keeps canonical evidence separate from the structures it derives for retrieval and maintenance.

Evidence is the canonical JSONL transcripts and their `session_transcripts` index, memory rows, source artifacts, and imported documents. Embeddings, full-text indexes, hints, graph projections, and `MEMORY.md` are derived: each one stays attributable to its evidence, can be rebuilt from it, and is purged with it. See [Workspace v2](/workspace-v2/) for where these files live.

No provider call runs inside a SQLite write transaction. Model calls, embeddings, URL fetches, and agent runs finish first; a separate transaction applies the result.

## Semantic processing: Dreaming

Dreaming is the only automatic writer of semantic claims. The `memory.pipelineV2` configuration block configures the non-semantic workers and retrieval features. See [Extraction and decisions](/pipeline/extraction-decisions/) for the user-facing model and [when Dreaming runs](/pipeline/extraction-decisions/#when-dreaming-runs).

A pass:

1. selects scoped evidence: completed transcripts, finished memory artifacts, summaries, memories, and pending attention;
2. builds an evidence window and a runbook for its mode;
3. runs one bounded agent through the configured inference workload, with tools to search evidence and read or create attention records;
4. applies the agent's operations;
5. records the pass, tool calls, usage, mutations, failures, and excluded evidence.

The apply step is deliberately narrower than a database API. Content operations must quote scoped episodic evidence exactly. Hygiene archive and merge operations must cite an `attention:<id>` record whose target matches the operation. The applier checks agent scope, provenance, operation schemas, and write caps before it opens a write transaction.

Pass modes are `incremental` and `compact` (the full runbook), `incremental-hygiene` (structural cleanup), and `incremental-content` (evidence-linked content work).

### Remember does not write the graph

The remember path saves an episodic row. It does not link entities or write graph rows. Entity and aspect suggestions in a `structured` payload stay on the row as evidence metadata for Dreaming to read. Hints in that payload are saved as retrieval hints on a best-effort basis, so a failed hint write does not fail the remember. A deduplicated remember stores neither.

### Prospective hints

When `memory.pipelineV2.hints.enabled` is on, a worker generates questions a future prompt might ask about a memory and indexes them for search. Hints help retrieval; they are not graph assertions.

## Session transcripts and lineage

Canonical transcripts are JSONL files, one per harness. The `session_transcripts` table indexes them per agent and session for search, recall, and Dreaming. Completed rows are the episodic input for Dreaming's content pass.

Imported transcripts keep their source identity, so removing a source purges the imported evidence and marks the claims derived from it for review.

Recall can return bounded transcript excerpts as separate results. It does not attach whole transcripts to memories. See [Continuity and lineage](/pipeline/continuity-lineage/) for checkpoints, transcripts, and `MEMORY.md`.

## Background workers

`memory_jobs` is a durable queue. A worker leases a job in a short write transaction, does the slow work (fetching, chunking, embedding) outside it, and writes the result in another transaction. Failed jobs retry up to a limit and then go `dead`.

Document ingest is the main queue consumer. A document moves through `queued`, `extracting`, `chunking`, `embedding`, `indexing`, and `done` or `failed`. Here `extracting` means reading or fetching the document's content. Each chunk becomes a `document_chunk` memory linked to its document.

[Workers and maintenance](/pipeline/workers-maintenance/) documents every worker and the queue repair commands.

## Knowledge graph and retrieval

The graph adds structure to recall. Plain episodic recall still works when traversal is off or no entity matches.

Only explicit ontology operations, Dreaming's apply step, and reviewed repair paths write semantic graph state. When retention purges a tombstoned memory, it removes that memory's entity mentions; the entities and their ontology content stay.

With traversal on (the default), recall finds entities named in the query, walks their aspects, attributes, and dependencies, and merges what it finds with keyword and vector hits. With traversal off or without a match, recall uses keyword and vector results, plus an optional graph boost when `graph.boostWeight` is above 0.

Hook recall, HTTP recall, the search aliases, and MCP memory search share one recall function. Prompt-submit context uses a narrower entity lookup.

### How recall ranks candidates

1. **Fuse.** Keyword and vector hits that pass `min_score` are combined by rank, not raw score, so BM25 and cosine values never compete on one scale. A hit first in both lists scores 1, and a hit first in only one scores 0.5. Hint, structured, and temporal evidence can raise a score. A hit found only through hints is capped at 0.75.
2. **Merge.** Graph candidates join the list. Part of the candidate budget is reserved for the top vector hits, so a highly connected entity or a long keyword list cannot crowd them out.
3. **Authorize.** Every candidate ID is checked against the caller's visibility before any stage reads content.
4. **Refine.** Recall prefers rows that cover more of the query, reranks the top `reranker.topN` candidates (see [Speed up recall](/recall-acceleration/)), and lowers low-overlap hits, hub-heavy hits, and memories backed only by superseded facts.

Vector search excludes deleted, superseded, stale, and out-of-scope memories before it applies its candidate limit. Without the `sqlite-vec` extension, it scans only the newest embeddings. When that leaves rows out, the response sets `meta.vectorCompleteness: "recent-window"` and `meta.searchedWindow`.

## Database Schema

The core opens the database in WAL mode on local filesystems and in rollback-journal mode on network filesystems. Migrations are numbered Rust files in `platform/core/crates/signet-core/src/migrations/`. They run in order and are recorded in `schema_migrations`. Each one commits atomically; after an interruption, restart repeats only the version that did not commit. The latest migration is `v201_artifact_head_freshness.rs`.

A schema change needs a new numbered migration. A database never reruns a version it has recorded, so editing an existing migration does not reach existing workspaces. A pull request that touches a migration must fill in the template's migration notes. New SQL outside migrations belongs in the owner modules listed in `scripts/sql-owners.json`.

Classification is part of the schema. New evidence inherits its agent, session, and source classifications before indexing. The base full-text and vector indexes hold only unclassified rows; each set of classifications has its own shards, and a read searches only the shards the reader can access. Deduplication reuses a row only when it is readable and in the same agent and compartment.

### Evidence and semantic state

- **`memories`**: the central memory table: content, type, scope, provenance, importance, timestamps, and lifecycle state, including tombstones.
- **`memories_cold`**: memories moved out by retention before they are hard-deleted.
- **`memory_history`**: the append-only audit trail of memory lifecycle events.
- **`session_transcripts`**: the per-agent index of canonical transcripts.
- **`memory_artifacts`** and **`memory_artifact_tombstones`**: the index of Markdown artifacts, and the tombstones that stop removed sessions from coming back on reindex.
- **`source_sync_checkpoints`** and **`source_sync_failures`**: sync cursors and per-item failures for native memory sources.

### Retrieval projections

- **`embeddings`**: canonical vectors with their content and source metadata. **`vec_embeddings`** is the rebuildable sqlite-vec mirror.
- **`memories_fts`**: the full-text index over memory text. It stems words, so "bake" matches "baked" and "baking".
- **`memory_hints`** and **`memory_hints_fts`**: prospective hints and their full-text index.
- **`memory_search_telemetry`**: a local recall QA ledger, written only when `telemetry.memorySearchQaEnabled` is on. It can hold query text and result snapshots. Its routes are in [Telemetry and logs](/api/telemetry-logs/).
- **`umap_cache`**: replaceable embedding projections for the dashboard.

### Queue, documents, and sources

- **`memory_jobs`**: durable work items with type, status, payload, retry counters, leases, and errors.
- **`transcript_capture_jobs`**: staged transcript captures waiting to commit.
- **`documents`** and **`document_memories`**: ingested documents with their processing status, and the ordered links to their chunk memories.
- **`connectors`**: registered connectors with configuration, sync cursor, status, and last error.

### Dreaming and ontology control plane

Dreaming keeps its state in tables, not logs:

- **`dreaming_state`**: per-agent and per-compartment cursor, failure count, and last pass.
- **`dreaming_passes`** and **`dreaming_tool_calls`**: each pass with its mode, status, usage, evidence window, and runbook, and its ordered tool calls.
- **`dreaming_attention`**: hygiene, review, evidence-retry, and surprisal work.
- **`dreaming_evidence_exclusions`** and **`dreaming_evidence_reviews`**: evidence a pass rejected or deferred, and reviewed outcomes.
- **`ontology_proposals`** and the provenance tables: structured mutation proposals and whether they were applied.
- **`ontology_contradictions`**: observations that two claims conflict, kept without replacing either claim.

Graph state lives in `entities`, `entity_aspects`, `entity_attributes`, `entity_dependencies`, `relations`, and `memory_entity_mentions`. The agent's reasoning is never stored as graph state.

## Data ownership rules

- Reindexing and repair keep agent scope, project scope, source attribution, classification, and tombstones.
- Removing a source purges what it indexed. It never changes the external source and never silently deletes unrelated Dreaming history.
- Source sync writes structure only: source, folder, and document entities and their links, never aspects or claims. Dreaming claims that cite an edited source stay. If the cited quote is gone or the file was deleted, the claim is flagged for review.
- Every semantic change is attributable to a scoped actor, an exact evidence quote, or a validated hygiene attention record.
