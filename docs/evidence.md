# Evidence and derived state

## Stored evidence is never rewritten

Content-safety redaction happens on the way out of recall, search, and tools. The original content, source path, timestamps, ownership, and provenance stay intact and remain available to user-facing inspection.

Why: redacting at rest would destroy the only copy of user-owned evidence and make the redaction itself unauditable.

## Proposals reference evidence; they do not own it

Ontology proposals point at evidence through `evidence` and `source_*` columns. The proposal table never holds transcript or source-artifact content. Raw artifacts remain the source of truth.

Owner: `platform/daemon/src/ontology/proposals/proposals.ts`, `platform/daemon/src/ontology/evidence/evidence.ts`.

## Native harness memory is indexed, not adopted

When a harness has its own memory system, Signet indexes that harness's memory files as external, provenance-bearing artifacts. It does not re-extract, rewrite, or claim ownership of them.

Why: Signet offers one portable memory interface across harnesses without becoming a second writer of another tool's state.

Owner: `platform/daemon/src/sources/providers/native-memory/provider.ts`.

## Claim premises must resolve to real evidence

A claim premise is accepted only when it names a canonical episodic source kind (`memory`, `artifact`, `transcript`, or `summary`) and the row exists for the same agent. A supplied quote must occur in the immutable source content. A missing source or mismatched quote is a conflict; a source owned by another agent or outside the authorized project or session is forbidden. Session-scoped calls fail closed when the source's session cannot be proven.

Owner: `platform/daemon/src/ontology/claims/trace.ts`.

## Contradictions are advisory

Contradiction state records that two observations conflict. It is not a third truth value: both claims keep their status and lineage, and the contradiction endpoint never picks a winner by source kind or confidence. Claim governance stays with the existing set, supersede, archive, and restore rules.

The only persisted detector is the deterministic lexical guard (negation mismatch and supported antonym pairs). It requires lexical overlap, excludes constraints, calls no inference provider, and creates no edges or entities.

Why: graph noise and inference cost stay bounded, and nothing automatic resolves a conflict the evidence does not resolve.

Owner: `platform/daemon/src/ontology/contradictions/state.ts`.

## Attention is not evidence

Dreaming attention signals, including the opt-in `surprisal` hint about unusual embedding regions, are hints for where to look. They are never claims, evidence records, or confidence scores. A pass never cites `attention:<id>` as provenance, never creates an entity or claim from geometry alone, and never bypasses the evidence cursor and resolver.

Owner: `platform/daemon/src/dreaming/passes/policies.ts`.

## `MEMORY.md` is a projection

`MEMORY.md` is derived and rebuildable from the database; it is not canonical history. If a process dies between replacing the file and committing the transaction, the database wins, and delivery never trusts the file as committed state. A user-authored file blocks projection with an explicit pending result; Signet reports the conflict and never overwrites it.

Owner: `platform/daemon/src/dreaming/head/owner.ts`, `platform/daemon/src/sources/lifecycle/memory-lineage.ts`.

## Deletion leaves tombstones

Privacy-driven removal writes a tombstone and removes the linked rows. Reindexing filters tombstoned sessions so deleted content is not resurrected.

Trap: if the `memory_artifact_tombstones` table is missing, native source reindex logs a warning and proceeds without the filter. Anything that can drop or skip that table can resurrect deleted content.

Owner: `platform/daemon/src/sources/lifecycle/memory-lineage.ts`.

## Dependency history belongs to triggers

SQLite triggers on `entity_dependencies` (insert, update, delete) write the dependency audit rows. Application code must not write those rows.

Why: only triggers see foreign-key cascades and direct SQL, so they are the only writer that can guarantee complete history.

Owner: `platform/core/crates/signet-core/src/migrations/v050_related_to_audit.rs`.

## Supersede links never narrow their audience

Owner: `platform/core/crates/signet-core/src/isolation_classifications.rs`; covering relation:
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
these kinds; their counts and cursors span hidden rows. The restore cursor and
the "newest" order are `rowid`s. `VACUUM` (the one-time auto-vacuum conversion
in `db/maintenance/vacuum.ts`) renumbers rowids only in a table with neither an `INTEGER
PRIMARY KEY` nor any index, which would make a resumed cursor skip rows. Every
table has one; a schema test in `memory/classifications/inheritance.test.ts` fails if a
table without either appears. Detach metadata copies
the predecessor's reason and time onto the successor, so the read-pointer
redactor nulls every field it derives from a pointer (`derivedFields` in
`recall/scope/pointers.ts`) whenever that pointer is unreadable.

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

Owner: `platform/daemon/src/transcripts/content/compute.ts`, `platform/daemon/src/transcripts/content/client.ts`, `platform/daemon/src/transcripts/content/content-compute-worker.ts`.

## Clean interruptions are free; crashes are bounded

A capture attempt stopped by our own stop signal releases its lease back to `pending` and refunds the attempt before the capture worker stops. That includes waiting for a held source lock, which observes the stop signal. Lock contention is also refunded and backed off in memory.

A row still `processing` at boot had no clean release, so the daemon was killed or crashed while it ran. Recovery charges that attempt and records the consecutive crash count in `error` as `crashed_daemon (n/2)`. The count lives in `error` rather than a column to avoid a migration. Leases, clean releases and new source generations preserve the marker; a completion or a real failure overwrites it. The second consecutive crash, or a crash on the last allowed attempt, sets `quarantined`. Never retry a quarantined row automatically: without the bound, a capture that kills the daemon crash-loops it for every harness. `quarantined` is outside every lease, upload settlement and retention path, so its staged evidence stays until an operator requeues it (`requeue` with the `capture` table) or the session is deleted. Enqueuing a new generation of the same source leaves the row quarantined. The boot path cannot tell the OOM killer from an operator `kill -9`, so both count.

A capture row's `transcript` and `raw_transcript` are the only durable copy of a live turn until it commits, and of any inline snapshot until it completes. Boot cleanup therefore clears payloads of `completed` rows only. Retention purges `completed` and `dead` rows after their windows and never touches `pending`, `processing`, `failed` or `quarantined` rows; deleting a session removes its rows with the rest of its evidence.

Owner: `platform/daemon/src/transcripts/capture/owner.ts` (recovery, quarantine, requeue, cleanup), `platform/daemon/src/transcripts/capture/worker.ts` (lease and release).

## Live turns commit in capture order; a stuck turn leaves a gap

Every live turn is a `live-turns:` capture row before its JSONL append. A prompt is enqueued by the prompt hook and committed by the worker. A Stop records its intent under the canonical lock (`open-turn`, a row that is already `processing` with no attempt charged), appends, and commits in the same request. Both commit through `commit-turn`, which writes the session transcript, deletes the row and marks the live index in one transaction. A crash between the JSONL append and that transaction leaves the row `processing`, so boot recovery turns it into a retry; a Stop that fails without crashing abandons its intent (`abandon-turn`) and returns the error, so the harness retry stays the only replay.

The worker leases a live turn only when no earlier row of the same session can still make progress (`processing`, or `pending`/`failed` with attempts left), so a session's turns commit in creation order. Rows that cannot make progress (`quarantined`, `dead`, `failed` with no attempts left) do not hold later turns. The next commit in the session writes a durable gap at the stuck turn's position instead: one JSONL record per turn of the stuck row, with its role, its capture time, `synthetic: "capture_gap"`, its `capture_id`, and the content `[signet: turn not captured (capture <id>)]`. A gap is a position, not evidence: it is never written to `session_transcripts`, so search, recall, Dreaming and exports never see it, and every reader that turns JSONL records into text (`canonicalSessionText`, snapshot merge) skips synthetic records. A source snapshot drops gap records, because the harness's transcript is the authority for that session. When an operator requeues a quarantined row, the replay resolves against the whole session (`appendCanonicalLiveTurns` in `transcripts/store/jsonl.ts`): it fills its gap records in place with the same `seq` and rebuilds the session transcript from the JSONL when the stored text is still that projection; when a later snapshot already holds the turn, it is superseded and writes nothing; only a turn that is absent everywhere is appended. A `dead` row is not requeued, so its gap stays.

A Stop records its intent, appends the JSONL, then commits the projection (`commitLiveTurns` in `transcripts/store/lifecycle.ts`). Once the JSONL append has returned, a failed commit never abandons the intent: the row becomes `pending` (`defer-turn`) and the worker completes it like a crash-recovered turn, and the hook answers `202` with `captured: "pending"`. Only a failure before the append abandons the intent.

The 32-per-session and 128-per-agent live-turn limits bound how many rows progress at once, not how many are recorded. A turn over a limit, or behind an earlier `deferred` turn of its session, is inserted as a `deferred` row with its payload and capture time in session order; `promoteDeferredLiveTurnsInTx` (owner: `transcripts/capture/owner.ts`) turns the oldest deferred rows `pending` as capacity frees, before every lease and every new turn. Promotion is per agent: a pass walks the agents that have deferred rows and free capacity, oldest deferred row first, and promotes at most 32 rows each in per-session order. A single global window of the oldest deferred rows let one blocked agent (or one blocked session) hide every other agent's deferred turns until its own backlog drained. The barrier, the lease order and the gap planner treat a deferred row as unfinished, so it never becomes a gap and later turns never pass it. Harnesses do not retry prompt hooks, so refusing a turn at a limit lost it; a stop whose barrier times out is queued the same way instead of failing. Quarantined, dead and exhausted rows do not count toward the limits; a session holding 32 or more of them is surfaced as `stuckSessions`.

The only hard limit is the 64 MiB inline payload budget, counted per agent so one agent's backlog cannot drop another agent's turns (total inline bytes are therefore bounded by agents × 64 MiB). It counts only rows that can still progress (`pending`, `deferred`, `processing`, `failed` with attempts left). Terminal rows keep their payload outside it: `dead` and `dropped` rows age out through retention, and `quarantined` rows are bounded by the crash quarantine and wait for an operator. Counting them let a few stuck snapshots drop every new turn. A live turn past it is still inserted in order, but without its text: the row keeps only the author and turn roles, marked `dropped: "backlog_full"`. When the worker reaches it, `plan-turn` adds the row's own gap, the JSONL receives a synthetic `[signet: turn not captured (backlog full)]` record per turn, the store is untouched, and the row ends `dropped`. Later turns skip dropped rows when planning gaps, and dropped rows age out with dead rows. The hook answers `captured: "dropped"`. Losing the text is deliberate: past the budget there is nowhere bounded to keep it, and the gap plus the count keep the loss visible.

Capture health counts (`quarantined`, `stuckSessions`, `waiting`, `dropped`) can be limited to the captures a principal authored (`captureScopeSql`): live turns by `raw_transcript.author.userId`, uploaded snapshots by the upload principal, and rows with neither by the owner of their agent. There is no author column, so those three sources are the authorship record. A member's organization status shows only their own counts; the diagnostics view shows what the caller may read under the transcript read predicate or authored. Neither can change with another principal's captures the caller cannot read. The worker leases a live turn ahead of older jobs from other sessions (never ahead of an older unfinished job in its own session), and a failed job backs off and does not end the drain: before that, one turn that could not commit stalled every session behind a 30-second poll, so a modest backlog looked like a capture that never drained. Conversion rewrites the author of queued local-mode turns to the claimant in its claim transaction; otherwise the first post-conversion turn binds the session's speaker and the queued turns fail the speaker check forever (owner: `platform/daemon/src/workspace/conversion-owner.ts`). Revert is the symmetric transition in the transaction that switches authority (see `docs/organization.md`): it clears the claimant's `session_transcripts.speaker_user_id` bindings and rewrites the claimant's queued live-turn authors back to the local principal, so local turns in sessions that crossed the conversion keep landing. Hook requests admitted under the organization finish before that transaction runs, so no turn can bind a session to the claimant after it. The live-turn commit takes its author from the capture row, which these transitions rewrite, never from the worker's copy of the payload. A turn whose row author still differs from its session's speaker is not retried into a dead row: `plan-turn` strips its text and marks it `dropped: "speaker_conflict"` before the JSONL append, so the transcript gets a `[signet: turn not captured (speaker conflict)]` gap, the row ends `dropped` and is counted, and an inline Stop answers `captured: "dropped"` with that reason.

The session barrier counts only rows that can still make progress, in exactly the sessions the caller names. A Stop waits for its own session and ignores the intent its own request is writing. A clear boundary waits for its new session and for the one session it is about to complete: the stored or queued session with the most recent activity in that harness and project. It never waits for other sessions.

Replay dedupe: a prompt row replays only when the session's trailing JSONL records carry its own capture time, which the capture owner keeps distinct within a session, so two identical prompts in a row are two turns. A Stop keeps content dedupe, because the harness may resend the same reply. Both look only at the last 256 KiB of the shared harness JSONL; a replay after more than that much other traffic appends the turn again. Gap fills scan the whole file.

Owner: `platform/daemon/src/transcripts/capture/owner.ts` (`open-turn`, `plan-turn`, `commit-turn`, `abandon-turn`, `session-pending`), `platform/daemon/src/transcripts/store/lifecycle.ts` (`commitLiveTurns`), `platform/daemon/src/transcripts/store/jsonl.ts` (gap records and fills), `platform/daemon/src/transcripts/capture/worker.ts` (per-session lease order).

## Live sessions are indexed when they go idle, not per prompt

A live turn's `commit-turn` transaction upserts the session's live-index row. The session barrier counts only unfinished `live-turns:` rows, so a Stop, a session-end assistant append and a clear boundary wait for the prompt turn's commit and never for an index.

The live-index row (`source_identity = 'live-index:<sessionKey>'`, one per agent and session) is the durable record that the stored transcript has turns the search index does not. The capture worker leases it only after the session has been quiet for `LIVE_INDEX_IDLE_MS` after an assistant reply, `LIVE_INDEX_UNANSWERED_MS` after a prompt without one, or `LIVE_INDEX_MAX_WAIT_MS` after its first unindexed turn, and then indexes the stored transcript once for all the turns it covers. Because the row is durable, a restart or crash re-leases it; leases, crash counting, quarantine and operator requeue are the capture jobs' own.

Trap: a turn can commit while the row is being indexed, after the index read the transcript. The upsert therefore moves a `processing` row back to `pending`, so the running pass's completion no longer matches it and a second pass indexes the newer turn. The worker drains serially, so the two passes never overlap.

Trap: a session-end capture indexes the session from its own snapshot. A live-index pass that ran after it would replace that artifact with the stored live transcript and drop its end time, which per-prompt indexing never did because prompt jobs were always older. Completing a capture that indexed the session deletes the live-index row when its last turn predates that capture's lease.

Owner: `platform/daemon/src/transcripts/capture/owner.ts` (`commit-turn`, `session-pending`, `complete`), `platform/daemon/src/transcripts/capture/worker.ts` (lease eligibility and wake-up).

## Live turns pass one admission, under the canonical lock

A `turns` capture is admitted only inside the canonical transcript lock; snapshot, backfill and promotion captures keep their pre-queue admission. Queue key and lock path come from `resolve(basePath)`, which is the root the owner's admission binds, and the capture refuses to write if the admitted root differs.

This is equivalent to the former admit-then-admit only because live admission is monotone: once a live turn with a given `capturedAt` is refused, no later lifecycle transition admits it. Every transition that clears `blocked` or `ended` sets `opened_at` to the current time, which is after any `capturedAt` stamped before the first admission. A new transition that reopens a session without moving `opened_at`, or a `capturedAt` taken after admission, breaks that and needs the earlier admission back. `session-transcript-review.test.ts` enumerates start, end and delete sequences to hold the property.

Owner: `platform/daemon/src/transcripts/store/lifecycle.ts` (`captureTranscriptOwned`, `performCanonicalCapture`), `platform/daemon/src/transcripts/store/session-transcripts.ts` (`admitSessionTranscriptInDb`).
