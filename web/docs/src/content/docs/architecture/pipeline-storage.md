---
title: "Pipeline and storage"
description: "How Signet preserves evidence, runs Dreaming, indexes documents, and stores retrieval projections."
---

Signet separates canonical evidence from the derived structures used for
retrieval and maintenance.

Conversation transcripts, memory rows, imported documents, and canonical JSONL
transcripts are evidence. Embeddings, FTS indexes, graph projections, and
`MEMORY.md` are derived or rebuildable surfaces.
Normal capture does not create Markdown transcript copies; Markdown is an
explicit export or view. See [Workspace v2](/workspace-v2/) for storage
ownership and migration.
Semantic changes must retain provenance back to the evidence that justified
them.

The main runtime pieces are:

- the session and source paths, which capture evidence;
- Dreaming, which performs bounded semantic consolidation through audited
  operations;
- non-semantic pipeline workers for document indexing, retention, maintenance,
  synthesis, and prospective hints;
- SQLite tables and indexes, which provide durable state and retrieval speed.

No provider call runs inside a SQLite write transaction. Providers, embeddings,
URL fetches, and agent execution happen before the transaction that applies the
result.

## Semantic processing: Dreaming

Dreaming is the semantic writer. It replaced the former Pipeline V2 extraction,
decision, and autonomous graph-writing workers. The `memory.pipelineV2`
configuration namespace remains because it still owns non-semantic workers and
retrieval features; enabling it does not restore the retired extraction runtime.

The daemon's Dreaming worker periodically checks all known agent scopes. A pass
runs only when there is pending attention or enough episodic evidence to justify
the inference cost. Scheduled sweeps defer while the system is under queue or
resource pressure, and failed passes use bounded backoff.

A pass:

1. selects scoped evidence from completed transcripts, memory artifacts,
   summaries, memories, and pending Dreaming attention;
2. builds an evidence window and a runbook for the selected pass mode;
3. runs one bounded agent through the configured inference workload;
4. lets the agent search evidence and inspect or create attention records through
   the Dreaming tool surface;
5. applies the agent's ontology and memory operations through the daemon-owned
   `applyDreamingOperations` seam;
6. records the pass, tool calls, usage, mutations, failures, and evidence
   exclusions for later inspection.

The apply seam is deliberately narrower than a general database API. Content
operations must cite exact quotes from scoped episodic evidence. Hygiene archive
and merge operations must cite an `attention:<id>` record whose target matches
the operation. The applicator enforces agent scope, provenance, operation
schemas, and write caps before entering its write transactions.

Dreaming supports combined and focused pass modes:

- `incremental` and `compact` cover the normal full runbook;
- `incremental-hygiene` handles bounded structural cleanup;
- `incremental-content` handles evidence-linked content work.

The default Dreaming configuration uses a 100,000-token episodic threshold, a
six-hour maximum interval, a 20-minute pass timeout, and a 128,000-token input
budget. These are configuration defaults, not guarantees that every pass will
consume those limits.

### What Pipeline V2 still owns

Pipeline V2 still provides configuration and supporting workers for:

- document ingest;
- retention and queue maintenance;
- `MEMORY.md` and related projection work;
- prospective hint indexing;
- graph-aware retrieval, traversal, reranking, and dampening;
- embedding tracking and migration;
- operational repair and diagnostics.

The following are retired and must not be described or configured as active
semantic stages:

- the old `extraction.ts` fact/entity extraction contract;
- the per-fact `decision.ts` stage;
- `applyPhaseCWrites` and the old controlled-write worker;
- the old inline LLM graph extraction and `txPersistEntities` path;
- the old summary worker as the session-end delivery mechanism.

The config loader rejects legacy extraction provider/model/command settings and
old write-gate or durability settings rather than silently selecting a fallback.

### Remember does not write the graph

The normal remember path saves an episodic row and does not link entities or
write graph rows. A `structured` payload's entity and aspect suggestions are
kept as evidence metadata on the row for Dreaming to read; its hints of 5 to
300 characters are written as retrieval hints on a best-effort basis, so a
failed hint write does not fail the remember. A deduplicated remember stores
neither. Mechanical mention-linking into `memory_entity_mentions`
runs only on explicit repair paths. Semantic graph authorship belongs to
explicit ontology operations, Dreaming, and reviewed repair passes.

### Prospective hints

When `memory.pipelineV2.hints.enabled` is enabled, the hints worker generates
hypothetical future queries for memories and indexes them in `memories_fts`.
Hints are retrieval aids, not semantic graph assertions. Their generation is
performed outside write locks; the resulting index update is applied separately.

## Session transcripts and lineage

As of workspace v2, canonical transcript files live under
`$SIGNET_WORKSPACE/transcripts/{harness}/transcript.jsonl`. The daemon renames
v1's `$SIGNET_WORKSPACE/memory/{harness}/transcripts/transcript.jsonl` there
when it upgrades the workspace in place. The indexed `session_transcripts` table remains available to
episodic evidence and Dreaming; it does not make Markdown a competing
authority.

Session-end, recovery, and TTL paths mark rows complete directly. They do not
create a summary job or wait for a summary worker. Completed transcript rows are
the direct episodic input for the Dreaming content pass.

The table includes `session_key`, `content`, `harness`, `project`, `agent_id`,
`created_at`, `updated_at`, `completed_at`, and `content_hash`. Reads and writes
are agent-scoped.

Imported completed transcripts additionally carry `source_id`,
`source_record_id`, and bounded `source_meta_json`. The importer writes a
lossless typed message representation directly; it does not round-trip through
role-prefixed text. Its managed staged JSONL is immutable evidence, while
SQLite stores offsets, hashes, outcomes, and counters for restart. Canonical
filesystem append happens before DB-owner finalization and is idempotent, so a
restart after either inventory interruption or filesystem write recovery cannot
create duplicate session, record, or turn IDs. Source removal purges imported
evidence and consumption/review rows but retains bounded audit tombstones;
derived ontology is marked unsupported/stale for normal Dreaming review.

The legacy `expand` recall parameter is still accepted but does not attach
whole transcripts to recalled memories. Ordinary recall can return bounded
transcript excerpts as separate results; read a session's
conversation through `GET /api/sessions/:key/transcript`.

Normal capture writes canonical JSONL and the scoped transcript index, not
Markdown transcript copies. Markdown transcript, summary, and compaction
artifacts from earlier versions remain readable for provenance, and the
`compaction-complete` hook can still write a compaction artifact. `MEMORY.md`
is a credential-redacted projection of the head that a Dreaming content pass
curates and commits; it is not rendered from memory rows or the artifact
ledger.

## Job queue

`memory_jobs` is a durable SQLite queue. Jobs survive daemon restarts and carry
an explicit `job_type`, payload, retry counters, lease timestamps, completion
state, and error information.

The active document-ingest lifecycle is:

```text
pending -> leased -> completed
                   \-> pending (retry)
                   \-> dead (max attempts)
```

A document worker leases only `document_ingest` jobs. Leasing is performed in a
write transaction: the oldest eligible pending job is selected, marked leased,
and its attempt count is incremented atomically. URL fetching, chunking, and
embedding happen outside that transaction. A stale-lease recovery path returns
interrupted jobs to a processable state, and terminal jobs are retained until
maintenance or retention policy removes them.

The old `extract` job type may still exist in historical databases and repair
fixtures, but the semantic extraction worker that consumed it is retired. The
queue is generic rather than limited to the two-worker model described by the
old documentation. Current diagnostics deliberately exclude retired
extraction rows from their bounded queue indexes.

Queue repair actions can requeue dead jobs, release stale leases, cancel
obsolete work, and prune terminal history. These actions are scoped, rate
limited, and dry-run by default at their diagnostic HTTP surface.

## Document ingest

Document ingest handles URLs, raw content, and configured source connectors. A
document row moves through visible processing states:

```text
queued -> extracting -> chunking -> embedding -> indexing -> done
                                                        \-> failed
```

Here, `extracting` means obtaining or preparing document content. It is not the
retired semantic fact-extraction stage.

For a URL source, the worker fetches content with the configured byte limit and
stores a fetched title when one is not already present. Raw content is split
into overlapping chunks using the configured `chunkSize` and `chunkOverlap`.
Each accepted chunk becomes a `document_chunk` memory and is linked to its
source through `document_memories(document_id, memory_id, chunk_index)`.

Embedding calls happen before the write transaction. Chunks are normalized and
hashed; an identical chunk already linked to the same document is skipped.
Canonical vectors are stored in `embeddings`, with the sqlite-vec table serving
as a derived ANN mirror when the extension is available. Core bundles SQLite
and sqlite-vec. If vector search is unavailable, semantic recall uses a bounded
cosine scan over the newest canonical vectors instead. This fallback is
explicitly partial: recall responses identify `vectorCompleteness` as
`"recent-window"` and report the `searchedWindow` size (10,000 rows by default).
It preserves a useful semantic channel without claiming complete workspace
coverage, and the scan runs in the dedicated recall owner process.

A failed document updates the document row with an error and follows the same
retry budget as its queue job. Deleting a document while work is in flight
cancels the remaining operation instead of recreating source-owned rows.

## Knowledge graph and retrieval

The graph is an augmentation and structured-retrieval layer. Core episodic
recall remains available when graph traversal is disabled or has no matching
entities.

The graph-related storage includes:

- `entities`, with canonical names and scoped identity;
- `entity_aspects` and `entity_attributes`, which store structured knowledge;
- `entity_dependencies`, which stores structural links used by ontology
  traversal;
- `relations` and `memory_entity_mentions`, retained for semantic relation and
  mention projections;
- ontology proposal, provenance, attention, contradiction, and Dreaming pass
  tables that record how graph state was inspected or changed.

Semantic graph writes do not come from an unconstrained LLM extraction trigger
or from remember. Explicit ontology operations, Dreaming's audited apply seam,
and reviewed repair paths are the writers; a structured remember payload is
retained as evidence, not applied. Retention removes orphaned mention
and graph rows when a tombstoned memory is permanently purged. It also compacts
`entity_dependency_history` in bounded, resumable batches through the DB owner,
removing only trigger-written delete/create pairs that rebuilt a dependency
without changing any recorded field.

When graph traversal is enabled, `hybridRecall` resolves focal entities from the
query, traverses aspects, attributes, and dependency hops, and blends that
candidate pool with flat lexical and vector retrieval. Flat FTS5/vector
candidates retain a reserved share of the result budget so a highly connected
entity cannot displace every direct match. Evidence channels remain separate:
lexical, semantic, prospective-hint, and traversal evidence are shaped before
final ranking.

When traversal is disabled or produces no match, recall falls back to flat BM25
and vector retrieval with the legacy graph boost available as an optional
augmentation. Post-fusion dampening can independently apply gravity, hub, and
resolution corrections before the final sort.

### How recall ranks candidates

Keyword and vector hits are fused by rank, not raw score. Each list is ordered
after the `min_score` cut, each hit adds `1 / (60 + position)` for every list
it appears in, and the sum is scaled by `61 / 2`. A hit first in both lists
scores 1 and a hit first in one list scores 0.5, so BM25 and cosine magnitudes
never compete on one scale. Hint, structured, and temporal evidence replace
the fused score only when they are stronger. A hit found only through hints is
capped at 0.75, which lets a hint rescue a memory whose words differ from the
query while staying below the strongest matches found by both lists. A hint can
still outrank a lower-ranked dual-list hit: a hit 30th in both lists scores
about 0.68. Source:
`platform/daemon/src/recall/search/rank-fusion.ts` and
`platform/daemon/src/recall/graph/structured-evidence.ts`.

In traversal-primary mode the merged order fills a bounded candidate budget,
and a quarter of that budget is reserved for the top vector hits so a long
keyword list or graph walk cannot crowd out the best semantic matches before
reranking.

Candidate IDs from every channel are then authorized against the caller's
visibility filter before any stage reads content (see `docs/recall.md` in the
repository). After authorization, recall shapes the evidence: it compares
channels so graph-only hits don't dominate direct evidence, prefers rows that
cover more of the query's facets, applies an optional rehearsal boost, reranks
the top `reranker.topN` candidates (see [Speed up recall](/recall-acceleration/)),
dampens low-overlap and hub-dominated hits, and lowers memories backed only by
superseded structured facts. Each of these stages records its time in
`meta.timings`.

Without the `sqlite-vec` extension, vector search scans the newest canonical
embeddings, at most 10,000 rows. When eligible rows exceed that window the
response sets `meta.vectorCompleteness: "recent-window"` and
`meta.searchedWindow`.

All explicit recall surfaces should use the same daemon recall implementation or
preserve this evidence-channel contract. Vector admission excludes deleted,
superseded, stale, and nonmatching memory scopes before its candidate limit,
so obsolete neighbors do not force repeated recall-owner searches. Hook recall, HTTP recall, search
aliases, and MCP memory search share `hybridRecall`. Prompt-submit context is a
deliberately narrower ontology/entity lookup, not an independent general recall
implementation.

## Database Schema

Signet uses SQLite in WAL mode on local filesystems and rollback journaling on network filesystems. Migrations are numbered sequentially under
`platform/core/crates/signet-core/src/migrations/`, run in order, and recorded in
`schema_migrations` with checksum and timing data in
`schema_migrations_audit`. The latest migration is `v202_projection_cursor_generation.rs`, which records the projection generation a resumable vector projection rebuild was running under; a rebuild resumed after that generation moved, or recorded for another projection slot, starts over instead of trusting its cursor. Cursors written before 202 carry no generation, so a projection rebuild that is in progress when you upgrade restarts once from the beginning; nothing is lost, but the vectors are projected again. Migration 201 adds a durable authority version that triggers on every table reader-scope resolution reads change whenever an authority row changes; the native core caches resolved reader scopes against it. The migration runner re-runs it whenever one of its triggers is missing or differs from its definition, or the version row was deleted, including after it repairs a dropped authority table; until then `/health/ready` reports pending migrations. Migration 200 gives capture jobs non-reused lifecycle tokens. Migration 199 persists resumable integrity-scan checkpoints.
Migration 192 indexes supersede detach history by predecessor and by time so restore and cancel windows never scan all history. Migration 191 retains the durable finalized-history guard across resumed hook sessions. Migration 190 installs schema triggers that journal keyword-source writes from any connection, including offline CLI writers, and indexes the in-flight classification lookup. Migration 189 converts legacy keyword repair markers to admission-partition journals. Index repair runs in bounded owner batches after migration and after each daemon start.
Migration 187 backfills cold-memory ownership and classification provenance and partitions transcript import identity by compartment.

New evidence inherits its agent, session, and source classifications before
indexing. A principal must be able to read the destination compartment to write
there. Write deduplication only reuses readable evidence in the same agent and
compartment, inside the owner transaction. Content-key indexes are non-unique:
classification changes can leave equal evidence coexisting without merging it.
Purging evidence removes its citations atomically. Unsupported derived rows are
removed; surviving derivatives are relabeled by a recoverable recompute job.
Telemetry citations expire with their telemetry rows.

### Evidence and semantic state

**`memories`** is the central durable memory table. It stores content, type,
source identity, agent/project scope, confidence, importance, tags, timestamps,
provenance fields, and lifecycle state. Pipeline-era columns such as
`content_hash`, `normalized_content`, `is_deleted`, `deleted_at`,
`extraction_status`, embedding/extraction model metadata, and update counters
remain part of the schema for compatibility and lifecycle management. Scoped
content-hash and idempotency indexes support transactional deduplication without
preventing equal evidence from surviving reclassification. The
`(agent_id, memory_kind)` index supports bounded episodic-source candidate scans.

**`memory_history`** is the immutable audit trail for memory lifecycle events,
including created, updated, deleted, recovered, and proposal/observation events.
It stores old and new content where applicable, the actor, reason, metadata,
session, and request identifiers.

**`session_transcripts`** stores the canonical retained conversation index. Its
current lifecycle fields include completion and content-hash metadata, in
addition to session, harness, project, agent, content, and timestamps.

**`memory_artifacts`** indexes canonical Markdown history, including source path,
content hash, artifact kind, session identity, project, harness, timing, and
memory-sentence metadata. It is rebuildable from the Markdown artifacts.

**`source_sync_checkpoints`** stores bounded traversal cursors and frontiers for
native memory sources. **`source_sync_failures`** records deterministic per-item
failures with their source, path, fingerprint, code, observation count, and
resolution state. A rejected item advances the checkpoint atomically with its
failure record, reports degraded sync status, and becomes eligible for indexing
again when its fingerprint changes.

**`memory_artifact_tombstones`** prevents removed canonical artifact sessions
from being reintroduced during re-indexing.

**`session_summaries`** and **`summary_jobs`** are historical/provenance surfaces.
The summary queue is retained for migration compatibility; new session-end
transcript delivery does not enqueue summary work. Legacy payloads are promoted
into `session_transcripts` during migration where possible.

### Retrieval projections

**`embeddings`** stores canonical embedding vectors and their content/source
metadata. **`vec_embeddings`** is the sqlite-vec ANN mirror and is rebuildable.

**`memories_fts`** is an FTS5 external-content index over memory text and
prospective hints. Its triggers keep it synchronized with the canonical memory
rows. It uses the `porter unicode61` tokenizer, so a query word matches its
inflections ("bake" matches "baked" and "baking"; "albums" matches "album").
Stemming can also join unrelated words that share a stem ("celebrate" and
"celebrity"); the vector lane and reranker carry meaning beyond that.

**`memory_search_telemetry`** is an opt-in, local-only recall QA ledger. It may
contain query text and result snapshots, so routes that expose it enforce
analytics permission and agent/project scope. It is not sent through anonymous
telemetry sinks.

**`umap_cache`** stores replaceable embedding projections keyed by embedding
count and dimension.

### Queue, documents, and sources

**`memory_jobs`** stores durable work items, including job type, status, payload,
result, retry counters, lease and terminal timestamps, errors, and document
identity where applicable. Retired extraction rows are preserved as historical
state but excluded from current bounded queue diagnostics.

**`documents`** stores source URL/type, content metadata and hash, raw content,
visible processing status, errors, connector identity, chunk/memory counts, and
completion metadata.

**`document_memories`** links source documents to generated chunk memories and
preserves chunk ordering.

**`connectors`** stores external source registrations, provider configuration,
incremental cursor state, status, and synchronization errors. Connector data is
scoped and its indexed rows remain purgeable when a source is disconnected.

### Dreaming and ontology control plane

The Dreaming subsystem persists its own state rather than hiding it in logs:

- `dreaming_state` stores per-agent cursor, failure, and last-pass state;
- `dreaming_passes` stores mode, status, usage, mutation counts, summaries, and
  errors. The pass ID is allocated once per creation attempt and reused for
  owner retries and reconciliation after a late or lost reply;
- `dreaming_attention` stores bounded hygiene, review, evidence-retry, and
  surprisal work;
- `dreaming_tool_calls` stores the ordered tool-call trace for a pass;
- `dreaming_evidence_exclusions` records evidence rejected or deferred by a
  pass, including retry state;
- `dreaming_evidence_reviews` records terminal reviewed dispositions for
  immutable source revisions without changing the underlying evidence;
- `dreaming_runbook` and evidence-window columns preserve the pass context used
  for later inspection;
- `ontology_proposals` and related provenance tables preserve structured
  mutation proposals and their application state;
- `ontology_contradictions` stores scoped contradiction observations as
  evidence-backed derived records rather than replacing either claim.

The graph and ontology tables are durable state. The agent's reasoning is not
stored as an unscoped replacement for that state; only validated operations,
evidence, provenance, and audit metadata are applied.

## Data ownership rules

The ownership boundary is the important part of the schema:

- canonical transcript, Markdown, source, and memory rows remain the evidence;
- graph claims, embeddings, FTS rows, UMAP data, safety decisions, and
  `MEMORY.md` are derived projections or controlled semantic state;
- re-indexing and repair must preserve agent scope, project scope, source
  attribution, and deletion/tombstone state;
- removing a source purges its source-owned projections without mutating the
  external source or silently deleting unrelated Dreaming-derived history;
- source sync writes topology only (source, folder, and document entities and
  their links), never aspects or claims. Re-indexing an edited source replaces
  only those rows. Dreaming claims that cite the source stay, and the ones whose
  cited quote is gone, or whose file was deleted, are flagged for review with a
  `contested_claim` attention record;
- every semantic mutation must be attributable to a scoped actor, an exact
  evidence citation, or a validated hygiene-attention record.
