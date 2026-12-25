# Recall

## Candidates are authorized before content is read

Vector search and graph traversal can return memory IDs outside the caller's view, because neither channel can apply every agent, project, and scope filter in SQL. Recall re-queries those IDs through the shared visibility filter before any stage reads memory content, sends text to a model, builds a summary, or updates access counts. The structured-path candidate query reads entity attribute content earlier, but it applies the same filter in SQL and returns only IDs and scores. A new stage that only produces IDs and scores may run before the check; a stage that reads content must apply the same filter in SQL or run after it.

Why: high-recall channels are deliberately broad. Reading content first would leak other agents' memories into reranker prompts, summaries, and access statistics even when the final result list is filtered.

Owner: `authorizeScoredCandidates` in `platform/daemon/src/recall/search/memory-search.ts`.

## Source rescue rows never claim a scope they can't prove

Source chunks and native memory artifacts join recall as synthetic rows, not `memories` records. Memory-only filters (`type`, `tags`, `who`, `pinned`, `importance_min`, `scope`; `hasMemoryOnlyFilters`) switch these paths off. Source-chunk vector fallback is also off for project-scoped recall, for read scopes restricted to projects, and under date bounds, because chunk embeddings carry neither a project binding nor the content's own date.

Why: a source row that cannot satisfy a filter must not be returned as if it did.

Owner: `platform/daemon/src/recall/search/memory-search.ts` (`buildSourceChunkVectorHits`), `platform/daemon/src/recall/search/filters.ts`.

## An owner recall never holds its read snapshot across a provider wait

The recall owner job runs `hybridRecall` inside one scoped read session: consecutive reads share a read transaction, and each scope token resolves once per transaction. Any wait on something outside the database (query embedding, LLM reranker or summary, cross-encoder) goes through `withoutReadSnapshot`, which ends that transaction first; reads while such a wait is pending commit when they return, and the next read after it opens a new transaction with fresh scope resolution. So reads in one contiguous phase see one snapshot, and a change committed during a provider wait is visible to the reads after it.

Why: a read transaction pins its WAL snapshot. Held across a slow or hung provider, it makes every `wal_checkpoint(TRUNCATE)` report busy and lets the WAL grow until the job's deadline replaces the worker. A new external call inside recall that is awaited without `withoutReadSnapshot` brings that back.

Owner: `withoutReadSnapshot` and `withScopedReadSessionAsync` in `platform/daemon/src/db/owner/accessor.ts`; call sites in `platform/daemon/src/recall/search/memory-search.ts`.
