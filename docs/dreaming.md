# Dreaming writes

## Batches are ordered, not atomic

The daemon validates every input, evidence citation, and resolvable target before it writes anything. It then applies operations in input order through bounded, yielding write transactions, each operation under its own savepoint. An operation that fails is reported without blocking later operations.

The request as a whole is not one transaction. If a writer transaction fails after earlier ones committed, the response returns the committed items with `retryable` and `retryFrom`.

Trap: callers resume from `retryFrom` with only the uncommitted suffix. Replaying the full request duplicates semantic writes.

Why: one all-or-nothing transaction would hold the writer for the whole batch. Bounding each hold by operation count and elapsed time lets unrelated daemon work run between chunks.

Owner: `platform/daemon/src/dreaming/operations/operations.ts`, `surfaces/cli/src/commands/dream.ts`.

## The daemon owns the head fence

`memory_head_commit` is the only Dreaming tool that publishes the memory head, and only a running content pass may call it. A trigger snapshots the head revision of the pass's agent and compartment into `dreaming_passes.head_base_revision` when the pass is inserted. Evidence changes visible to that partition mark the head stale and set a running pass's base to `-1`. A transcript or memory artifact that has not finished (`completed_at` or `ended_at` is NULL) is still being written and is not evidence yet: Dreaming does not list, search, or read it, and the head commit refuses it as support. Appending to it therefore changes nothing. Reassigning or deleting either kind, and rewriting or reopening a finished one, does; the pass's own writes advance its base (`withContentPassWrites`). Publication fails with `STALE_HEAD` unless the head is still at the base. Callers never submit a base revision or hash, and reading a newer head cannot make an older pass eligible to publish.

Why: a caller-supplied fence can be refreshed past the work it is meant to protect.

Owner: `platform/daemon/src/dreaming/head/owner.ts`; triggers in `platform/core/crates/signet-core/src/migrations/v179_dreaming_evidence_leases.rs`.
