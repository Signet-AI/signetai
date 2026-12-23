---
title: "Pipeline and storage"
description: "How Signet keeps evidence, runs Dreaming and background workers, ranks recall, and lays out its SQLite schema."
---

Signet keeps canonical evidence separate from the structures it derives for retrieval and maintenance.

Evidence is the canonical JSONL transcripts and their `session_transcripts` index, memory rows, source artifacts, and imported documents. Embeddings, full-text indexes, hints, graph projections, and `MEMORY.md` are derived: each one stays attributable to its evidence, can be rebuilt from it, and is purged with it. Normal capture does not write Markdown transcript copies. See [Workspace v2](/workspace-v2/) for where these files live.

The runtime has four parts:

- capture paths for sessions, imports, and sources, which record evidence;
- Dreaming, which makes bounded semantic changes through audited operations;
- non-semantic background workers for document ingest, retention, maintenance, embeddings, and hints;
- SQLite tables and indexes behind all of it.

No provider call runs inside a SQLite write transaction. Model calls, embeddings, URL fetches, and agent runs finish first; a separate transaction applies the result.

## Semantic processing: Dreaming

Dreaming is the only automatic writer of semantic claims. It replaced the old extraction and decision workers, which are retired; see [Extraction and decisions](/pipeline/extraction-decisions/) for the user-facing model. The `memory.pipelineV2` configuration block remains because it still configures the non-semantic workers and retrieval features. Turning it on does not bring extraction back, and the config loader rejects the retired extraction keys instead of ignoring them.

The Dreaming worker checks known agent scopes on a schedule. A pass runs when there is pending attention or enough new episodic evidence to justify the inference cost. Scheduled passes defer under queue or resource pressure, and failed passes back off. See [When Dreaming runs](/pipeline/extraction-decisions/#when-dreaming-runs).

A pass:

1. selects scoped evidence: completed transcripts, finished memory artifacts, summaries, memories, and pending attention (a transcript or artifact still being written is not evidence yet);
2. builds an evidence window and a runbook for its mode;
3. runs one bounded agent through the configured inference workload, with tools to search evidence and read or create attention records;
4. applies the agent's operations through `applyDreamingOperations` in `dreaming/operations/operations.ts`;
5. records the pass, tool calls, usage, mutations, failures, and excluded evidence.

The apply step is deliberately narrower than a database API. Content operations must quote scoped episodic evidence exactly. Hygiene archive and merge operations must cite an `attention:<id>` record whose target matches the operation. The applier checks agent scope, provenance, operation schemas, and write caps before it opens a write transaction.

Pass modes are `incremental` and `compact` (the full runbook), `incremental-hygiene` (structural cleanup), and `incremental-content` (evidence-linked content work). Default limits are a 100,000-token episodic threshold, a six-hour maximum interval, a 20-minute pass timeout, and a 128,000-token input budget (`config/memory-config.ts`). These are ceilings, not amounts every pass uses.

### Remember does not write the graph

The remember path saves an episodic row. It does not link entities or write graph rows. Entity and aspect suggestions in a `structured` payload stay on the row as evidence metadata for Dreaming to read. Hints in that payload that are 5 to 300 characters long are saved as retrieval hints on a best-effort basis, so a failed hint write does not fail the remember. A deduplicated remember stores neither. The remember path never writes mention links in `memory_entity_mentions`.

### Prospective hints

When `memory.pipelineV2.hints.enabled` is on, the hints worker (`workers/prospective-index.ts`) generates questions a future prompt might ask about a memory. It stores them in `memory_hints`, which the `memory_hints_fts` index searches. Hints help retrieval; they are not graph assertions. Generation runs outside any write transaction.

## Session transcripts and lineage

Canonical transcripts are JSONL files, one per harness, at `transcripts/<harness>/transcript.jsonl` in a v2 workspace. A v1 workspace keeps them at `memory/<harness>/transcripts/transcript.jsonl`, and a layout override can move them (see [Workspace v2](/workspace-v2/)). The `session_transcripts` table indexes them per agent and session for search, recall, and Dreaming. Session end, recovery, and TTL expiry mark a row complete directly; there is no summary job. Completed rows are the episodic input for Dreaming's content pass.

Imported transcripts keep their source identity, so removing a source purges the imported evidence and marks the claims derived from it for review. Markdown transcripts, summaries, and compaction files from earlier versions remain readable for provenance.

Recall can return bounded transcript excerpts as separate results. It does not attach whole transcripts to memories. See [Continuity and lineage](/pipeline/continuity-lineage/) for checkpoints, transcripts, and `MEMORY.md`.

## Background workers

`memory_jobs` is a durable queue. A worker leases a job in a short write transaction, does the slow work (fetching, chunking, embedding) outside it, and writes the result in another transaction. Stale leases are released, failed jobs retry up to a limit and then go `dead`, and terminal rows are pruned by retention.

Document ingest is the main queue consumer. A document moves through `queued`, `extracting`, `chunking`, `embedding`, `indexing`, and `done` or `failed`. Here `extracting` means reading or fetching the document's content, not the retired fact extraction. Each chunk becomes a `document_chunk` memory linked to its document through `document_memories`.

[Workers and maintenance](/pipeline/workers-maintenance/) documents every worker, its limits, and the queue repair commands.

## Knowledge graph and retrieval

The graph adds structure to recall. Plain episodic recall still works when traversal is off or no entity matches.

Only explicit ontology operations, Dreaming's apply step, and reviewed repair paths write semantic graph state. Retention removes orphaned mention and graph rows when it purges a tombstoned memory. It also compacts `entity_dependency_history` in bounded, resumable batches through the DB owner. It removes only the delete-and-create pairs that triggers wrote when a dependency was rebuilt without any recorded change.

With traversal on (the default), `hybridRecall` in `recall/search/memory-search.ts` resolves focal entities from the query, walks their aspects, attributes, and dependency hops, and merges that pool with keyword and vector hits. Keyword and vector candidates keep a reserved share of the budget, so a highly connected entity cannot push out every direct match. With traversal off or without a match, recall uses keyword and vector results, plus an optional graph boost when `graph.boostWeight` is above 0. Dampening (`recall/text/dampening.ts`) then applies gravity, hub, and resolution corrections before the final sort.

Hook recall, HTTP recall, the search aliases, and MCP memory search all call `hybridRecall`. Prompt-submit context uses a narrower entity lookup.

### How recall ranks candidates

Keyword and vector hits are fused by rank, not raw score. Each list is ordered after the `min_score` cut. Each hit adds `1 / (60 + position)` for every list it appears in, and the sum is scaled by `61 / 2`. A hit first in both lists scores 1, and a hit first in one list scores 0.5, so BM25 and cosine values never compete on one scale. Hint, structured, and temporal evidence replace the fused score only when they are stronger. A hit found only through hints is capped at 0.75. That lets a hint rescue a memory whose words differ from the query, while staying below the best hits found by both lists. A hint can still outrank a lower dual-list hit: a hit 30th in both lists scores about 0.68. Source: `platform/daemon/src/recall/search/rank-fusion.ts`.

With traversal on, the merged order fills a bounded candidate budget, and a quarter of that budget is reserved for the top vector hits. A long keyword list or graph walk cannot crowd out the best semantic matches before reranking.

Next, every candidate ID is checked against the caller's visibility before any stage reads content. After that check, recall compares channels so graph-only hits do not outweigh direct evidence. It prefers rows that cover more of the query, applies an optional rehearsal boost, and reranks the top `reranker.topN` candidates (see [Speed up recall](/recall-acceleration/)). It then dampens low-overlap and hub-heavy hits and lowers memories backed only by superseded facts. Each stage records its time in `meta.timings`.

Vector search excludes deleted, superseded, stale, and out-of-scope memories before it applies its candidate limit. Without the `sqlite-vec` extension, the DB owner scans the newest canonical embeddings instead, at most 10,000 rows. When more rows are eligible, the response sets `meta.vectorCompleteness: "recent-window"` and `meta.searchedWindow`, so the result is visibly partial.

## Database Schema

The core opens the database in WAL mode on local filesystems and in rollback-journal mode on network filesystems (`crates/signet-core-sqlite/src/policy.rs`). Migrations are numbered Rust files in `platform/core/crates/signet-core/src/migrations/`. They run in order and are recorded in `schema_migrations`, with checksums and durations in `schema_migrations_audit`. Each migration commits atomically; after an interruption, restart repeats only the version that did not commit.

The latest migration is `v203_projection_cursor_generation.rs`, which records the projection generation a resumable vector projection rebuild was running under; a rebuild resumed after that generation moved, or recorded for another projection slot, starts over instead of trusting its cursor. Cursors written before 203 carry no generation, so a projection rebuild that is in progress when you upgrade restarts once from the beginning; nothing is lost, but the vectors are projected again. Migration 202 adds a durable authority version that triggers on every table reader-scope resolution reads change whenever an authority row changes; the native core caches resolved reader scopes against it. The migration runner re-runs it whenever one of its triggers is missing or differs from its definition, or the version row was deleted, including after it repairs a dropped authority table; until then `/health/ready` reports pending migrations. Migration 201 stops content changes to unfinished memory artifacts from marking the memory head stale and invalidates some current heads that cite unfinished artifacts. Migration 200 gives capture jobs non-reused lifecycle tokens. Migration 199 persists resumable integrity-scan checkpoints.
Migration 192 indexes supersede detach history by predecessor and by time so restore and cancel windows never scan all history. Migration 191 retains the durable finalized-history guard across resumed hook sessions. Migration 190 installs schema triggers that journal keyword-source writes from any connection, including offline CLI writers, and indexes the in-flight classification lookup. Migration 189 converts legacy keyword repair markers to admission-partition journals. Index repair runs in bounded owner batches after migration and after each daemon start.
Migration 187 backfills cold-memory ownership and classification provenance and partitions transcript import identity by compartment.

A schema change needs a new numbered migration. Applied versions do not rerun on upgrade unless artifact verification explicitly detects damage, so editing an existing migration does not deliver a schema change to existing workspaces. A pull request that touches a migration must fill in the template's migration notes; the Migration Guard workflow checks this. New SQL outside migrations belongs in the owner modules listed in `scripts/sql-owners.json`.

Classification is part of the schema. New evidence inherits its agent, session, and source classifications before indexing. The base full-text and vector indexes hold only unclassified rows; each set of classifications has its own shards, and a read searches only the shards the reader can access. Deduplication reuses a row only when it is readable and in the same agent and compartment, inside the owner transaction. Content-key indexes are non-unique: classification changes can leave equal evidence coexisting without merging it. Purge removes citations atomically and unsupported derivatives are removed; a recoverable recompute job relabels surviving derivatives. Telemetry citations expire with their telemetry rows.

### Evidence and semantic state

- **`memories`**: the central memory table: content, type, scope, provenance, importance, timestamps, and lifecycle state, including tombstones. Content-hash and idempotency indexes support deduplication.
- **`memories_cold`**: memories moved out by retention before they are hard-deleted.
- **`memory_history`**: the append-only audit trail of memory lifecycle events, with actor, reason, and request identifiers.
- **`session_transcripts`**: the per-agent index of canonical transcripts.
- **`memory_artifacts`** and **`memory_artifact_tombstones`**: the index of Markdown artifacts, and the tombstones that stop removed sessions from coming back on reindex.
- **`source_sync_checkpoints`** and **`source_sync_failures`**: bounded sync cursors for native memory sources, and per-item failures that become eligible again when the item's fingerprint changes.
- **`session_summaries`** and **`summary_jobs`**: kept for history and provenance only. Nothing enqueues summary work.

### Retrieval projections

- **`embeddings`**: canonical vectors with their content and source metadata. **`vec_embeddings`** is the rebuildable sqlite-vec mirror.
- **`memories_fts`**: an FTS5 external-content index over memory text, kept in sync by triggers. It uses the `porter unicode61` tokenizer, so a word matches its inflections ("bake" matches "baked" and "baking"). Stemming can also join unrelated words with a shared stem ("celebrate" and "celebrity"); the vector channel and reranker cover meaning.
- **`memory_hints`** and **`memory_hints_fts`**: prospective hints and their full-text index.
- **`memory_search_telemetry`**: a local recall QA ledger, written only when `telemetry.memorySearchQaEnabled` is on. It can hold query text and result snapshots. Its routes are in [Telemetry and logs](/api/telemetry-logs/).
- **`umap_cache`**: replaceable embedding projections for the dashboard.

### Queue, documents, and sources

- **`memory_jobs`**: durable work items with type, status, payload, retry counters, leases, and errors. Rows from the retired extraction worker remain as history and are excluded from queue diagnostics.
- **`transcript_capture_jobs`**: staged transcript captures waiting to commit.
- **`documents`** and **`document_memories`**: ingested documents with their processing status, and the ordered links to their chunk memories.
- **`connectors`**: registered connectors with configuration, sync cursor, status, and last error.

### Dreaming and ontology control plane

Dreaming keeps its state in tables, not logs:

- `dreaming_state`: per-agent and per-compartment cursor, failure count, and last pass;
- `dreaming_passes`: mode, status, usage, mutation counts, summaries, errors, and the evidence window and runbook each pass used;
- `dreaming_attention`: bounded hygiene, review, evidence-retry, and surprisal work;
- `dreaming_tool_calls`: the ordered tool-call trace of each pass;
- `dreaming_evidence_exclusions` and `dreaming_evidence_reviews`: evidence a pass rejected or deferred, and reviewed outcomes for immutable source revisions;
- `ontology_proposals` and the provenance tables: structured mutation proposals and whether they were applied;
- `ontology_contradictions`: scoped observations that two claims conflict, kept without replacing either claim.

Graph state lives in `entities`, `entity_aspects`, `entity_attributes`, `entity_dependencies` (with trigger-written `entity_dependency_history`), `relations`, and `memory_entity_mentions`. The agent's reasoning is never stored as graph state; only validated operations, their evidence, and audit metadata are applied.

## Data ownership rules

- Canonical transcripts, Markdown artifacts, source files, and memory rows are the evidence.
- Graph claims, embeddings, full-text rows, UMAP data, and `MEMORY.md` are derived or controlled semantic state.
- Reindexing and repair keep agent scope, project scope, source attribution, classification, and tombstones.
- Removing a source purges what it indexed. It never changes the external source and never silently deletes unrelated Dreaming history.
- Source sync writes structure only: source, folder, and document entities and their links, never aspects or claims. Reindexing an edited source replaces only those rows. Dreaming claims that cite the source stay. If the cited quote is gone or the file was deleted, the claim is flagged for review with a `contested_claim` attention record.
- Every semantic change is attributable to a scoped actor, an exact evidence quote, or a validated hygiene attention record.
