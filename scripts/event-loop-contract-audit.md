# Event-loop synchronous contract audit

This report is generated from the deterministic migration ledger in `scripts/event-loop-contract-baseline.json`. Phase A enforces the type boundary structurally: production code receives an async-only `DbAccessor`, while the synchronous compatibility module lives outside the daemon production `src/` tree and is rejected by the production TypeScript project's `rootDir`. The AST import and call checks remain belt-and-suspenders diagnostics, and new synchronous DB call sites fail closed through exact ledger matching. Migrated DB sites use unique `db:domain.operation.action` IDs as their durable identity; file and line remain diagnostic metadata.

## Current inventory

- Exact ledger inventory: 688 sites
- Synchronous `withWriteTx()` sites: 41
- Synchronous `withReadDb()` sites: 45
- Async-named DB sites: 113
- Async-named ON-PARENT DB sites: 111
- Async-named OFF-PARENT DB sites: 2
- Synchronous filesystem/process sites: 489
- Compile-visible legacy DB sites remaining: 86
  - `withWriteTx`: 41
  - `withReadDb`: 45

The 688-site inventory excludes test, benchmark, generated, and `__tests__` fixtures and includes every synchronous filesystem, process, and database call, including async-named DB callbacks. The 41 synchronous writes, 45 synchronous reads, and 113 async-named DB sites are the complete database-call inventory; 86 compatibility DB operations remain transitional callers for the later migration phase. The async-named DB counts above separate the 111 ON-PARENT callbacks from the 2 OFF-PARENT callbacks. Those compatibility calls are marked with `@ts-expect-error LEGACY_SYNC_DB_ACCESS`, so the compiler reports every remaining site without forcing this phase to migrate them.

## Execution-home inventory

- Database accessor sites classified: 199
- ON-PARENT callback execution: 197
- OFF-PARENT callback execution: 2
- Ratchet: new ON-PARENT async-named sites fail the audit; the campaign target is ON-PARENT → 0

The classifier follows execution home, not API spelling. A direct accessor callback is ON-PARENT unless its source is the explicit DB-owner process entrypoint; shared modules remain ON-PARENT when they can also be reached from the HTTP daemon. Owner IPC helpers named dbOwner, owner, or ThroughDbOwner are already off-parent by construction because their SQL statements execute in the owner child rather than through a local accessor callback.

### ON-PARENT sites

- `db:cross-agent.acp-delivery.claim` (withWriteTx)
- `db:cross-agent.acp-delivery.complete` (withWriteTx)
- `db:cross-agent.message-delivery.update` (withWriteTx)
- `db:cross-agent.message-page.read` (withReadDb)
- `db:cross-agent.message.acknowledge` (withWriteTx)
- `db:cross-agent.test-state.reset` (withWriteTx)
- `db:auth.key.create` (withWriteTx)
- `db:auth.key.list` (withReadDb)
- `db:auth.key.revoke` (withWriteTx)
- `db/maintenance/repair-actions.ts:241` (withWriteTxAsync)
- `db:repair.fts-consistency.read` (withReadDbAsync)
- `db:repair.embedding-gap.read` (withReadDbAsync)
- `db:repair.embedding-migration.read` (withReadDbAsync)
- `db:repair.orphaned-embeddings.read` (withReadDbAsync)
- `db:repair.missing-memory-selection.read` (withReadDbAsync)
- `db:repair.active-embedding-config.read` (withReadDbAsync)
- `db:repair.embedding-migration-selection.read` (withReadDbAsync)
- `db:repair.dedup-stats.read` (withReadDbAsync)
- `db:repair.exact-duplicate-candidates.read` (withReadDbAsync)
- `db:repair.semantic-duplicates.candidates.read` (withReadDbAsync)
- `db:repair.semantic-duplicates.neighbors.read` (withReadDbAsync)
- `db:repair.chunk-group-count.read` (withReadDbAsync)
- `db:repair.singleton-entity-candidates.read` (withReadDbAsync)
- `db:repair.generic-entity-candidates.read` (withReadDbAsync)
- `db:repair.integrity-check.read` (withReadDbAsync)
- `db/maintenance/vacuum.ts:303` (withReadDb)
- `db/maintenance/vacuum.ts:309` (withReadDbAsync)
- `db/maintenance/vacuum.ts:315` (withWriteTxAsync)
- `db/maintenance/vacuum.ts:333` (withWriteTxAsync)
- `db/maintenance/vacuum.ts:350` (withWriteTxAsync)
- `db/maintenance/yielding-writes.ts:62` (withWriteTxAsync)
- `db/maintenance/yielding-writes.ts:69` (withWriteTx)
- `db/maintenance/yielding-writes.ts:92` (withReadDb)
- `db/owner/accessor.ts:2650` (withWriteTxAsync)
- `db:dreaming.operations.cite-evidence.read` (withReadDb)
- `db:dreaming.operations.duplicate-group.read` (withReadDb)
- `db:dreaming.operations.entity-name.read` (withReadDb)
- `db:dreaming.operations.aspect-name.read` (withReadDb)
- `db:dreaming.operations.aspect-entity.read` (withReadDb)
- `db:dreaming.operations.active-claim.read` (withReadDb)
- `db:dreaming.operations.pending-attention.read` (withReadDb)
- `db:dreaming.attention.read` (withReadDb)
- `db:dreaming.attention.workload` (withReadDb)
- `db:dreaming.attention.by-id` (withReadDb)
- `db:dreaming.attention.snapshots` (withReadDb)
- `db:dreaming.runbook.write` (withWriteTx)
- `db:dreaming.worker.sweep-deferral.read` (withReadDbAsync)
- `db:dreaming.worker.agent-ids.read` (withReadDbAsync)
- `db:embedding.index.projection-cursor` (withReadDbAsync)
- `db:embedding.index.rebuild-vector-batch` (withReadDbAsync)
- `db:embedding.index.stage-read-state` (withReadDbAsync)
- `db:embedding.index.stage-read-batch` (withReadDbAsync)
- `db:embedding.index.stage-coverage` (withReadDbAsync)
- `db:embedding.index.promote-incremental-vacuum` (incrementalVacuumAsync)
- `db:repair.checkpoint.read` (withReadDbAsync)
- `db:repair.checkpoint.ensure` (withWriteTxAsync)
- `db:repair.checkpoint.update` (withWriteTxAsync)
- `db:repair.lease.acquire` (withWriteTxAsync)
- `db:repair.state.read` (withReadDbAsync)
- `db:repair.backoff.read` (withReadDbAsync)
- `db:repair.lease.finish` (withWriteTxAsync)
- `db:repair.lease.release-after-error` (withWriteTxAsync)
- `db:embedding-tracker.stale-rows.read` (withReadDbAsync)
- `db:embedding-tracker.persist.write` (withWriteTxAsync)
- `embeddings/usage/usage.ts:57` (withWriteTxAsync)
- `embeddings/usage/usage.ts:94` (withReadDbAsync)
- `db:hooks.session-start.inheritance` (withReadDbAsync)
- `db:hooks.session-transcript.project.read` (withReadDb)
- `db:recall.route.aliases` (withReadDbAsync)
- `db:memory.embeddings.index-status.read` (withReadDbAsync)
- `db:memory.embeddings.health.read` (withReadDbAsync)
- `db:pipeline.queue-diagnostics.snapshot.read` (withReadDb)
- `db:repair.cold-stats.read` (withReadDb)
- `db:repair.cluster-entities.write` (withWriteTx)
- `db:repair.dead-memories.read` (withReadDb)
- `http/routes/skill-analytics.ts:121` (withReadDb)
- `db:diagnostics.cached.read` (withReadDb)
- `db:embedding.fetch.resolve-active-config` (withReadDbAsync)
- `db:ontology.assertion.create.write` (withWriteTx)
- `db:ontology.assertion.link-claim.write` (withWriteTx)
- `db:ontology.assertion.archive.write` (withWriteTx)
- `db:ontology.assertion.supersede.write` (withWriteTx)
- `db:ontology.extract.source.read` (withReadDb)
- `db:ontology.extract.proposals.write` (withWriteTx)
- `ontology/proposals/aspect-feedback.ts:79` (withWriteTx)
- `ontology/proposals/aspect-feedback.ts:165` (withWriteTx)
- `db:ontology.duplicate-merges.read` (withReadDbAsync)
- `db:ontology.duplicate-merge-candidates.read` (withReadDbAsync)
- `db:ontology.entity-merge-plan.read` (withReadDbAsync)
- `db:recall.ledger.claim.sync` (withWriteTx)
- `db:recall.ledger.claim.async` (withWriteTxAsync)
- `db:recall.ledger.apply.async` (withWriteTxAsync)
- `db:recall.ledger.apply.sync` (withWriteTx)
- `db:path-feedback.site.613` (withWriteTx)
- `recall/graph/traversal.ts:245` (withReadDbAsync)
- `db:aggregate-recall.site.720` (withReadDbAsync)
- `db:aggregate-recall.site.726` (withWriteTxAsync)
- `db:aggregate-recall.site.987` (withWriteTxAsync)
- `db:recall.temporal-topic.content` (withReadDbAsync)
- `db:recall.facet-coverage.content` (withReadDbAsync)
- `db:recall.reranker.content` (withReadDbAsync)
- `db:recall.dampening.metadata` (withReadDbAsync)
- `db:recall.final-candidates.hydrate` (withReadDbAsync)
- `recall/search/session-memories.ts:108` (withWriteTx)
- `recall/search/session-memories.ts:192` (withWriteTx)
- `recall/temporal/fallback.ts:36` (withReadDb)
- `recall/temporal/fallback.ts:153` (withReadDb)
- `recall/temporal/fallback.ts:202` (withReadDb)
- `recall/temporal/recall.ts:461` (withReadDb)
- `db:session-checkpoints.site.247` (withReadDb)
- `db:session-checkpoints.site.262` (withReadDb)
- `db:session-checkpoints.site.276` (withReadDb)
- `db:session-checkpoints.site.290` (withReadDbAsync)
- `db:session-checkpoints.site.308` (withReadDb)
- `db:session-checkpoints.site.323` (withWriteTx)
- `db:session-checkpoints.site.338` (withWriteTxAsync)
- `sessions/claims.ts:74` (withWriteTx)
- `sessions/claims.ts:92` (withWriteTx)
- `sessions/claims.ts:115` (withWriteTx)
- `sessions/claims.ts:142` (withWriteTx)
- `sessions/claims.ts:154` (withReadDb)
- `db:session-ttl-finalizer.site.56` (withReadDbAsync)
- `db:session-ttl-finalizer.site.71` (withWriteTxAsync)
- `db:source-graph.artifact.purge.write` (withWriteTx)
- `db:source-graph.artifact.index.write` (withWriteTx)
- `sources/lifecycle/imported-lifecycle.ts:31` (withWriteTx)
- `db:sources.import-outcome.write` (withWriteTx)
- `db:sources.import-outcome.read` (withReadDb)
- `db:memory.reindex.schema` (withReadDbAsync)
- `db:memory.reindex.paths` (withReadDbAsync)
- `db:memory.manifest.find` (withReadDbAsync)
- `db:memory.session.paths` (withReadDbAsync)
- `db:memory.noise.sessions` (withReadDbAsync)
- `db:sources.snapshot.export.read` (withReadDb)
- `sources/providers/discord/desktop-cache-source.ts:484` (withReadDbAsync)
- `sources/providers/discord/desktop-cache-source.ts:500` (withWriteTxAsync)
- `db:discord-source-provider.site.573` (withReadDbAsync)
- `db:discord-source-provider.site.587` (withWriteTxAsync)
- `db:discord-source-provider.site.630` (withReadDbAsync)
- `db:discord-source-provider.site.875` (withReadDbAsync)
- `db:discord-source-provider.site.959` (withReadDbAsync)
- `db:discord-source-provider.site.974` (withWriteTxAsync)
- `db:github-source-provider.site.460` (withReadDbAsync)
- `db:github-source-provider.site.502` (withWriteTxAsync)
- `db:obsidian-source.initial-profile` (withReadDb)
- `db:obsidian-source.write-profile` (withReadDb)
- `db:obsidian-source.persist-chunk` (withWriteTx)
- `db:obsidian-source.prune-chunks` (withWriteTx)
- `db:obsidian-source.existing-chunk` (withReadDb)
- `db:obsidian-source.purge-prefix` (withWriteTx)
- `db:source-graph.obsidian.index.write` (withWriteTx)
- `db:source-graph.obsidian.file-purge.write` (withWriteTx)
- `db:source-graph.obsidian.source-purge.write` (withWriteTx)
- `telemetry/search/memory-search.ts:270` (withWriteTxAsync)
- `telemetry/usage/telemetry.ts:504` (withWriteTx)
- `telemetry/usage/telemetry.ts:511` (withWriteTx)
- `db:transcript.capture.current` (withReadDbAsync)
- `db:transcript.capture.status` (withReadDbAsync)
- `db:transcript.capture.receipt` (withReadDbAsync)
- `db:session-end.recovery.clear` (withWriteTxAsync)
- `db:transcript-recovery.scan.load-frontiers` (withReadDbAsync)
- `db:transcript-recovery.scan.load-fingerprints` (withReadDbAsync)
- `db:transcript-recovery.scan.save-frontier` (withWriteTxAsync)
- `db:transcript-recovery.scan.clear-frontiers` (withWriteTxAsync)
- `db:transcript-recovery.scan.mark-invalid` (withWriteTxAsync)
- `db:transcript-recovery.scan.mark-enqueued` (withWriteTxAsync)
- `db:transcript-recovery.scan.capture-receipt` (withReadDbAsync)
- `db:transcript.health.session-store` (withReadDbAsync)
- `db:transcript.health.artifacts` (withReadDbAsync)
- `db:transcript.table.exists` (withReadDb)
- `db:transcript.column.exists` (withReadDb)
- `db:transcript.backfill.page` (withReadDb)
- `db:transcript.updated-at.exists` (withReadDb)
- `db:transcript.row.upsert` (withWriteTx)
- `db:transcript.row.complete` (withWriteTx)
- `db:transcript.info.read` (withReadDb)
- `db:transcript.info.read-async` (withReadDbAsync)
- `db:transcript.content.read` (withReadDb)
- `db:transcript.stale.list` (withReadDb)
- `db:pipeline.document-worker.site.236` (withReadDbAsync)
- `db:pipeline.document-worker.site.531` (withReadDbAsync)
- `db:pipeline.document-worker.site.559` (withReadDbAsync)
- `db:pipeline.document-worker.site.573` (withReadDbAsync)
- `db:maintenance.graph-agent-scopes.read` (withReadDbAsync)
- `workers/maintenance.ts:334` (withReadDbAsync)
- `db:maintenance.dead-memory-count.read` (withReadDbAsync)
- `db:pipeline.skill-graph.site.55` (withReadDbAsync)
- `db:pipeline.skill-graph.site.145` (withWriteTxAsync)
- `db:pipeline.skill-graph.site.251` (withReadDbAsync)
- `db:pipeline.skill-graph.site.264` (withWriteTxAsync)
- `db:pipeline.skill-graph.site.319` (withWriteTxAsync)
- `db:pipeline.skill-graph.site.332` (withWriteTxAsync)
- `workers/skills/reconciler.ts:107` (withReadDbAsync)
- `workers/skills/reconciler.ts:174` (withReadDbAsync)
- `workers/skills/reconciler.ts:183` (withReadDbAsync)
- `workers/synthesis/worker.ts:91` (withReadDb)
- `workers/synthesis/worker.ts:117` (withReadDb)

### OFF-PARENT sites

- `db:recall.embedding.config.read` (withReadDbAsync)
- `db:recall.vector.search.read` (withReadDbAsync)

## A3 Slice 2 migration notes

The converted async sites are distributed as follows: document-worker (18), dreaming (28), retention (6), repair-actions (31), and source-lifecycle-telemetry (8), for 91 sites total.

## Enforcement boundary

- Statically-resolved production imports of the compatibility module fail the daemon TypeScript project because the module is outside its source rootDir. The AST import scan remains a supplementary diagnostic for source-tree execution.
- DbAccessor exports only asynchronous transaction and read primitives.
- db-accessor-sync.ts is the explicit compatibility surface for test/bootstrap-only code. Its module documentation records the pre-readiness bootstrap, CLI, and isolated-worker rationale.
- The migration ledger is an allowlist for existing synchronous DB callers. It may shrink, but a new synchronous DB call is a violation even when its type error is suppressed.

## Risk and follow-up

The structural boundary makes statically-resolved imports from the production source tree impossible: TypeScript reports TS6059 before aliases or computed member calls can use the compatibility type. The production bundle also only starts from source entrypoints, so this compatibility module is not a shipped production artifact.

A runtime-computed require() or import() can still reach a source-tree file when a development process deliberately constructs the path. TypeScript cannot prove an unresolved runtime string, and the AST audit remains the supplementary guard for that source-execution residual. This Phase A boundary intentionally leaves the synchronous methods on the runtime accessor so the 86 transitional callers keep working. The deferred final cleanup is explicit: first land the six A3 caller-migration slices that convert all 41 write and 45 read markers to async, then remove the runtime synchronous methods and compatibility module in a follow-up.
