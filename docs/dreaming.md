# Dreaming writes

## Batches are ordered, not atomic

The daemon validates every input, evidence citation, and resolvable target before it writes anything. It then applies operations in input order, one write transaction and savepoint per operation. An operation that fails is reported without blocking later operations.

The request as a whole is not one transaction. If a writer transaction fails after earlier ones committed, the response returns the committed items with `retryable` and `retryFrom`.

Trap: callers resume from `retryFrom` with only the uncommitted suffix. Replaying the full request duplicates semantic writes.

Why: one all-or-nothing transaction would hold the writer for the whole batch. Bounding each hold to one operation lets unrelated daemon work run between them.

## Ontology writes run in the DB owner as bounded background steps

`apply_ontology_ops` never touches SQLite from the daemon's event loop. The request is split into DB-owner jobs of the `maintenance` workload class: scope resolution, validation and preflight slices of about 50 ms (at least one operation each), flag minting, and one job per write. Interactive owner jobs such as prompt recall are scheduled ahead of maintenance jobs, so they wait for at most one step.

Trap: citation checks render the whole cited source, so a single operation citing a multi-megabyte transcript can still take a few hundred milliseconds. That is the smallest unit the owner can interleave. Do not merge steps back into one job or move them onto the daemon loop: a 100-operation batch citing large transcripts blocked every hook for seconds when it ran there.

Owner: `platform/daemon/src/dreaming/operations/operations.ts` (`applyDreamingOperations`, `runDreamingOperationsStep`), `platform/daemon/src/db/owner/db-owner-worker.ts`.

Owner: `platform/daemon/src/dreaming/operations/operations.ts`, `surfaces/cli/src/commands/dream.ts`.

## The daemon owns the head fence

`memory_head_commit` is the only Dreaming tool that publishes the memory head, and only a running content pass may call it. A trigger snapshots the head revision of the pass's agent and compartment into `dreaming_passes.head_base_revision` when the pass is inserted. Evidence changes visible to that partition mark the head stale and set a running pass's base to `-1`. A transcript or memory artifact that has not finished (`completed_at` or `ended_at` is NULL) is still being written and is not evidence yet: Dreaming does not list, search, or read it, and the head commit refuses it as support. Appending to it therefore changes nothing. Reassigning or deleting either kind, and rewriting or reopening a finished one, does; the pass's own writes advance its base (`withContentPassWrites`). Publication fails with `STALE_HEAD` unless the head is still at the base. Callers never submit a base revision or hash, and reading a newer head cannot make an older pass eligible to publish.

Why: a caller-supplied fence can be refreshed past the work it is meant to protect.

Owner: `platform/daemon/src/dreaming/head/owner.ts`; triggers in `platform/core/crates/signet-core/src/migrations/v179_dreaming_evidence_leases.rs`.

## A content pass runs as the scope it curates

The memory head is per agent, and a content pass can publish only its own agent's head. The worker therefore starts every `incremental-content` pass, scheduled or manual, with exactly one scope: the agent it runs as. `startPass` narrows a content pass to `[runAgentId]`, so no caller can group another scope's content into it. Hygiene, compact, and incremental passes may still span several scopes.

Trap: running a content pass as `default` over another agent's backlog cannot finalize, because the head commit for that scope is not the pass's own. Before this rule the scope that triggered such a pass was never charged the failure and retried on every check.

A failed pass records `consecutive_failures` against every scope it covered, so each of them backs off. A successful pass clears that state for every scope it covered, except a failure recorded after the pass started. `last_failure_at` and `dreaming_passes.started_at` share one millisecond format so that comparison holds within a second.

Trap: with one scope per content pass, the scheduled check must choose its scope after it picks the focus. Choosing the first due scope in agent-id order let a scope with persistent hygiene attention starve every other scope's content. Content turns serve the due scope whose last content pass started longest ago.

Owner: `platform/daemon/src/dreaming/passes/worker.ts`; failure state in `recordDreamingFailure` (`platform/daemon/src/dreaming/passes/dreaming.ts`).
