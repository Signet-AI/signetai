# Dreaming writes

## Batches are ordered, not atomic

The daemon validates every input, evidence citation, and resolvable target before it writes anything. It then applies operations in input order, one write transaction and savepoint per operation. An operation that fails is reported without blocking later operations.

The request as a whole is not one transaction. If a write was not applied (its submission was refused, its transaction rolled back, or reconciliation found nothing committed), the response returns the items so far with `retryable: true` and `retryFrom`. Items always form a contiguous prefix, so `retryFrom` never covers committed state. Only when a write's reply is lost and the readback also fails is the response `retryable: false` with `outcomeUnknown` and no `retryFrom`.

Trap: callers resume from `retryFrom` with only the uncommitted suffix. Replaying the full request duplicates semantic writes. Never turn an unknown outcome into `retryFrom`: a committed write whose reply was lost would be applied twice.

Why: one all-or-nothing transaction would hold the writer for the whole batch. Bounding each hold to one operation lets unrelated daemon work run between them.

Owner: `platform/daemon/src/dreaming/operations/operations.ts`, `surfaces/cli/src/commands/dream.ts`.

## Ontology writes run in the DB owner as bounded background steps

`apply_ontology_ops` never touches SQLite from the daemon's event loop. The request is split into DB-owner jobs of the `maintenance` workload class: scope resolution, then check, preflight and validation slices of about 50 ms (at least one operation each), then one job per operation in input order. Flags are minted by their own operation's job; a later `attention:$<index>` operation resolves the minted attention inside its own write transaction. Duplicate groups are read once per step and reused for every reference to them. Interactive owner jobs such as prompt recall are scheduled ahead of maintenance jobs, so they wait for at most one step.

Every check that can fail the whole request runs before any write. Evidence or attention that changes after validation fails only its own operation at write time, and every committed flag is in the response.

The worker supplies each step's transaction and marks a write job committed only after that transaction commits, so a committed write is never reported as cancelled. Each write carries an id chosen before dispatch: semantic operations use it as their proposal id, and flags and declines record it in `dreaming_attention.write_id` (migration v205). An upsert without a write id keeps the last one. When the reply is lost (owner death, hard deadline, abandoned dispatch), a reconcile job reads the write back across every compartment of the agent, because classification can move a row after it commits. A row carrying this write's id that is visible in the request's read scope means the write applied. Our row outside that scope, or another row for the same subject (a different or missing write id, because a later upsert replaced it), is an unknown outcome, reported as non-retryable without its content. Only a subject with no row anywhere means the write did not apply: absence from the original partition is not proof. A cancellation known to have happened before dispatch is not applied and retryable without a readback. A review operation that deduplicated reconciles to the proposal it converged to.

The pass holds every source cited by an operation that was not confirmed applied (unknown, or at or after `retryFrom`): those sources are deferred at finalization even if a successful operation cited the same quote, and no evidence rejection is recorded for them. Each hold counts as a stalled delivery, so a source held pass after pass reaches the normal `evidence-stalled` requeue attention; a later pass that reviews it advances the cursor and resolves that attention. The finalize job builds the summary note from the same held set and returns the summary it stored, and the pass result and the live `pass_completed` event carry that text.

Trap: citation checks render the whole cited source, so a single operation citing a multi-megabyte transcript can still take a few hundred milliseconds. That is the smallest unit the owner can interleave. Do not merge steps back into one job or move them onto the daemon loop: a 100-operation batch citing large transcripts blocked every hook for seconds when it ran there, and one job that minted 50 flags against a 50,000-member duplicate group held the owner for 1.8 s.

Owner: `platform/daemon/src/dreaming/operations/operations.ts` (`applyDreamingOperations`, `runDreamingOperationsStep`), `platform/daemon/src/db/owner/db-owner-worker.ts`.

## The daemon owns the head fence

`memory_head_commit` is the only Dreaming tool that publishes the memory head, and only a running content pass may call it. A trigger snapshots the head revision of the pass's agent and compartment into `dreaming_passes.head_base_revision` when the pass is inserted. Evidence changes visible to that partition mark the head stale and set a running pass's base to `-1`. A transcript or memory artifact that has not finished (`completed_at` or `ended_at` is NULL) is still being written and is not evidence yet: Dreaming does not list, search, or read it, and the head commit refuses it as support. Appending to it therefore changes nothing. Reassigning or deleting either kind, and rewriting or reopening a finished one, does; the pass's own writes advance its base (`withContentPassWrites`). Publication fails with `STALE_HEAD` unless the head is still at the base. Callers never submit a base revision or hash, and reading a newer head cannot make an older pass eligible to publish.

Why: a caller-supplied fence can be refreshed past the work it is meant to protect.

Owner: `platform/daemon/src/dreaming/head/owner.ts`; triggers in `platform/core/crates/signet-core/src/migrations/v179_dreaming_evidence_leases.rs`.

## A content pass runs as the scope it curates

The memory head is per agent, and a content pass can publish only its own agent's head. The worker therefore starts every `incremental-content` pass, scheduled or manual, with exactly one scope: the agent it runs as. `startPass` narrows a content pass to `[runAgentId]`, so no caller can group another scope's content into it. Hygiene, compact, and incremental passes may still span several scopes.

Trap: running a content pass as `default` over another agent's backlog cannot finalize, because the head commit for that scope is not the pass's own. Before this rule the scope that triggered such a pass was never charged the failure and retried on every check.

A failed pass records `consecutive_failures` against every scope it covered, so each of them backs off. A successful pass clears that state for every scope it covered, except a failure recorded after the pass started. `last_failure_at` and `dreaming_passes.started_at` share one millisecond format so that comparison holds within a second.

Trap: with one scope per content pass, the scheduled check must choose its scope after it picks the focus. Choosing the first due scope in agent-id order let a scope with persistent hygiene attention starve every other scope's content. Content turns serve the due scope whose last content pass started longest ago.

Trap: a scheduled check must not do per-scope database work for every agent. It reads one snapshot (`readDreamingScheduleSnapshot`) for all partitions, probes backlog for a bounded number of scopes in rotation order, scans a bounded number of scopes for new hygiene attention, and stops at a whole-check deadline. Halted and backed-off scopes are left out of every scheduled pass, because a pass's success clears the failures of every scope it covered.

The deadline starts with the check and bounds every owner request the check makes; `stop()` aborts the same signal, so a stopped worker starts no pass. An expired check starts no pass and reports `deferred` with reason `check_deadline`. A scope whose attention scan fails is skipped for that check and listed in the scheduler's `scanFailures`; scan failures are not pass failures and never back off or halt a scope. Probe rotation is ordered by each scope's last content pass and its `dreaming_state.updated_at`, which a probe that finds no content work refreshes, so the rotation survives restarts.

Known cost: the snapshot finds each scope's last content pass through `idx_dreaming_passes_agent (agent_id, created_at)`, so it walks that scope's newer non-content passes. With very long pass histories this costs hundreds of milliseconds per check. A partial index on content passes would remove it and needs a migration.

Owner: `platform/daemon/src/dreaming/passes/worker.ts`; failure state in `recordDreamingFailure` (`platform/daemon/src/dreaming/passes/dreaming.ts`).
