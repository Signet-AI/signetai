# Recall

## Candidates are authorized before content is read

Vector search and graph traversal can return memory IDs outside the caller's view, because neither channel can apply every agent, project, and scope filter in SQL. Recall re-queries those IDs through the shared visibility filter before any stage reads memory content, sends text to a model, builds a summary, or updates access counts. The structured-path candidate query reads entity attribute content earlier, but it applies the same filter in SQL and returns only IDs and scores. A new stage that only produces IDs and scores may run before the check; a stage that reads content must apply the same filter in SQL or run after it.

Why: high-recall channels are deliberately broad. Reading content first would leak other agents' memories into reranker prompts, summaries, and access statistics even when the final result list is filtered.

Owner: `authorizeScoredCandidates` in `platform/daemon/src/recall/search/memory-search.ts`.

## Source rescue rows never claim a scope they can't prove

Source chunks and native memory artifacts join recall as synthetic rows, not `memories` records. Memory-only filters (`type`, `tags`, `who`, `pinned`, `importance_min`, `scope`; `hasMemoryOnlyFilters`) switch these paths off. Source-chunk vector fallback is also off for project-scoped recall, for read scopes restricted to projects, and under date bounds, because chunk embeddings carry neither a project binding nor the content's own date.

Why: a source row that cannot satisfy a filter must not be returned as if it did.

Owner: `platform/daemon/src/recall/search/memory-search.ts` (`buildSourceChunkVectorHits`), `platform/daemon/src/recall/search/filters.ts`.
