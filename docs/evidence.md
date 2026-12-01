# Evidence and derived state

## Stored evidence is never rewritten

Content-safety redaction happens on the way out of recall, search, and tools. The original content, source path, timestamps, ownership, and provenance stay intact and remain available to user-facing inspection.

Why: redacting at rest would destroy the only copy of user-owned evidence and make the redaction itself unauditable.

## Proposals reference evidence; they do not own it

Ontology proposals point at evidence through `evidence` and `source_*` columns. The proposal table never holds transcript or source-artifact content. Raw artifacts remain the source of truth.

Owner: `platform/daemon/src/ontology-proposals.ts`, `platform/daemon/src/ontology-evidence.ts`.

## Native harness memory is indexed, not adopted

When a harness has its own memory system, Signet indexes that harness's memory files as external, provenance-bearing artifacts. It does not re-extract, rewrite, or claim ownership of them.

Why: Signet offers one portable memory interface across harnesses without becoming a second writer of another tool's state.

Owner: `platform/daemon/src/native-memory-sources.ts`.

## Claim premises must resolve to real evidence

A claim premise is accepted only when it names a canonical episodic source kind (`memory`, `artifact`, `transcript`, or `summary`) and the row exists for the same agent. A supplied quote must occur in the immutable source content. A missing source or mismatched quote is a conflict; a source owned by another agent or outside the authorized project or session is forbidden. Session-scoped calls fail closed when the source's session cannot be proven.

Owner: `platform/daemon/src/ontology-claim-trace.ts`.

## Contradictions are advisory

Contradiction state records that two observations conflict. It is not a third truth value: both claims keep their status and lineage, and the contradiction endpoint never picks a winner by source kind or confidence. Claim governance stays with the existing set, supersede, archive, and restore rules.

The only persisted detector is the deterministic lexical guard (negation mismatch and supported antonym pairs). It requires lexical overlap, excludes constraints, calls no inference provider, and creates no edges or entities.

Why: graph noise and inference cost stay bounded, and nothing automatic resolves a conflict the evidence does not resolve.

Owner: `platform/daemon/src/ontology-contradictions.ts`.

## Attention is not evidence

Dreaming attention signals, including the opt-in `surprisal` hint about unusual embedding regions, are hints for where to look. They are never claims, evidence records, or confidence scores. A pass never cites `attention:<id>` as provenance, never creates an entity or claim from geometry alone, and never bypasses the evidence cursor and resolver.

Owner: `platform/daemon/src/pipeline/dreaming-policies.ts`.

## `MEMORY.md` is a projection

`MEMORY.md` is derived and rebuildable from the database; it is not canonical history. If a process dies between replacing the file and committing the transaction, the database wins, and delivery never trusts the file as committed state. A user-authored file blocks projection with an explicit pending result; Signet reports the conflict and never overwrites it.

Owner: `platform/daemon/src/memory-head-owner.ts`, `platform/daemon/src/memory-lineage.ts`.

## Deletion leaves tombstones

Privacy-driven removal writes a tombstone and removes the linked rows. Reindexing filters tombstoned sessions so deleted content is not resurrected.

Trap: if the `memory_artifact_tombstones` table is missing, native source reindex logs a warning and proceeds without the filter. Anything that can drop or skip that table can resurrect deleted content.

Owner: `platform/daemon/src/memory-lineage.ts`.

## Dependency history belongs to triggers

SQLite triggers on `entity_dependencies` (insert, update, delete) write the dependency audit rows. Application code must not write those rows.

Why: only triggers see foreign-key cascades and direct SQL, so they are the only writer that can guarantee complete history.

Owner: `platform/core/src/migrations/050-related-to-audit.ts`.

## Supersede links never narrow their audience

Owner: `platform/daemon/src/classification-owner.ts`; covering relation:
`readAudienceCoversSql` in `platform/core/src/read-scope.ts`.

A memory may point at a successor only when every reader of the memory can read
the successor. Reads can redact a hidden `superseded_by`, but a mutation cannot:
refusing to supersede a row that looks current reveals the hidden successor, and
accepting it forks the chain for readers who see both heads. So the narrowing
link must not exist. Supersede refuses it, classification publication detaches
it in the same transaction, and a resumable repair (an `org_jobs` marker) clears
pre-existing links. Detach and restore are recorded as `supersede_detached` and
`supersede_restored` history on the successor, which is the only record of the
link while it is detached. Retention keeps those rows. Never add a second
covering check; derive it from the read predicate so the two cannot drift.

Restore only considers the newest detach record for a predecessor. A
predecessor holds one `superseded_by`, so after a detach it can be superseded
again; reviving an older successor would leave the newer one stranded with two
heads in the chain. Record ids are random like other history ids: a
per-predecessor sequence collided after a purge and told one successor's readers
how many other successors had been detached. "Newest" is insertion order
(`rowid`), which no read route returns; migration 192 indexes the predecessor
and the time window. In-flight classification labels also detach links. Every
transition that stops a job's labels from applying without publishing them
(cancel, reversal admission, failed admission) re-evaluates the detach records
written since the job was created on that job's own target memories in its
agent, because no publish will reconcile those rows. The scan walks the target
memories, not the global window, so other agents' records cannot change what a
cancel writes, how long it takes, or whether a restore job exists. A failed
restore job fails the cancel instead of letting it report `cancelled`. The transition restores one bounded batch and hands the rest of the window
to a resumable `supersede-restore` job, so a long-pending job cannot make the
DB owner hold one long transaction. Org job reads expose only a done flag for
these kinds; their counts and cursors span hidden rows. Detach metadata copies
the predecessor's reason and time onto the successor, so the read-pointer
redactor nulls every field it derives from a pointer (`derivedFields` in
`read-pointers.ts`) whenever that pointer is unreadable.

Currentness reads (`readScopeSql` with `current`) treat a superseded row as
current only when the successor's labels are outside the labels the scope
holds. For a principal's label-closed compartment list that is the same as
"the successor is readable"; for a Dreaming partition scope (one exact
compartment) it keeps the predecessor superseded, as it is for every user who
can read both. Lineage deliberately does not render detached links: it
reports live `superseded_by` state, and showing a detached predecessor there
would contradict the recall and mutation answers that treat it as current.

## Capture parsing runs in the content compute worker

Reading a captured transcript, normalizing it, writing canonical JSONL, preparing its artifact body, scanning skills, and serializing large DB owner requests run in one worker thread. The event loop only routes results. Inputs under 1 Mi characters run inline through the same functions. The client runs one request at a time from its own queue. Cancelling a queued request removes it; cancelling the running one replaces the thread and fails only that request, so a stopping capture never fails an unrelated DB owner serialization. A thread whose request grows process memory past its limit (half of system memory, at most 8 GiB) is terminated the same way and the request fails; Bun ignores worker `resourceLimits`, so the client samples RSS while a request runs.

Trap: Bun copies a string that sits below the top level of a `postMessage` payload, at about 1.5 ms per MiB on the sending thread, and deserializes it on the receiving thread. A string that is a direct property of a payload whose values are all primitives crosses without a copy. Strings over 64 Ki characters therefore travel in their own flat `strings` frame and are reattached by placeholder on the other side. Do not post transcript text inside nested request or result objects.

Owner: `platform/daemon/src/content-compute.ts`, `platform/daemon/src/content-compute-client.ts`, `platform/daemon/src/content-compute-worker.ts`.

## Clean interruptions are free; crashes are bounded

A capture attempt stopped by our own stop signal releases its lease back to `pending` and refunds the attempt before the capture worker stops. That includes waiting for a held source lock, which observes the stop signal. Lock contention is also refunded and backed off in memory.

A row still `processing` at boot had no clean release, so the daemon was killed or crashed while it ran. Recovery charges that attempt and records the consecutive crash count in `error` as `crashed_daemon (n/2)`. The count lives in `error` rather than a column to avoid a migration. Leases, clean releases and new source generations preserve the marker; a completion or a real failure overwrites it. The second consecutive crash, or a crash on the last allowed attempt, sets `quarantined`. Never retry a quarantined row automatically: without the bound, a capture that kills the daemon crash-loops it for every harness. `quarantined` is outside every lease, upload settlement and retention path, so its staged evidence stays until an operator requeues it (`requeue` with the `capture` table) or the session is deleted. Enqueuing a new generation of the same source leaves the row quarantined. The boot path cannot tell the OOM killer from an operator `kill -9`, so both count.

Owner: `platform/daemon/src/transcript-capture-owner.ts` (recovery, quarantine, requeue), `platform/daemon/src/transcript-capture-worker.ts` (lease and release).

## Stop waits for the prompt turn, not the whole prompt capture

A Stop hook, a session-end assistant append and a clear boundary wait until every admitted prompt turn of the session is committed, not until its capture job completes. A live prompt job commits its turn in one owner transaction: the session transcript append and `source_format = 'live'` on the job row. The session barrier counts only live jobs without that marker. The job then indexes the stored transcript and completes.

Trap: once a turn is committed, the Stop's assistant turn can follow it, so a retried job can no longer detect its own turn by looking at the session's last turns. A job that finds the marker therefore skips the canonical append and the projection and only reindexes. Without the marker, nothing can have been appended after its turn, because the barrier still holds, so the trailing-turn check stays exact. Clean releases, crash recovery, quarantine and operator requeue all keep the marker; a crash after the commit counts toward quarantine like any other crash, and a quarantined job with a committed turn does not block the barrier.

Owner: `platform/daemon/src/transcript-capture-owner.ts` (`commit-turn`, `session-pending`), `platform/daemon/src/transcript-capture-worker.ts`.
