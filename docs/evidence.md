# Evidence and derived state

## Stored evidence is never rewritten

Credential redaction (`redactCredentials`) runs on output paths such as recall and search, not on stored data. Derived text written for delivery, such as session checkpoints and the generated `MEMORY.md` body, is redacted when it is written, because it is not evidence and can be rebuilt.

Why: redacting at rest would destroy the only copy of user-owned evidence and make the redaction itself unauditable.

Owner: `platform/core/src/credential-detection.ts`.

## Proposals reference evidence; they do not own it

Ontology proposals point at evidence through `evidence` and `source_*` columns. The proposal table never holds transcript or source-artifact content. Raw artifacts remain the source of truth.

Owner: `platform/daemon/src/ontology/proposals/proposals.ts`, `platform/daemon/src/ontology/evidence/evidence.ts`.

## Native harness memory is indexed, not adopted

When a harness has its own memory system, Signet indexes that harness's memory files as external, provenance-bearing artifacts. It does not rewrite or claim ownership of them.

Why: Signet offers one portable memory interface across harnesses without becoming a second writer of another tool's state.

Owner: `platform/daemon/src/sources/providers/native-memory/provider.ts`.

## One admission runs every configured source

Startup, scheduled, and requested runs of a configured source all start through `SourceRuns`, which gives removal and snapshot import a hold that cancels the live run and blocks new ones. Code that writes source artifacts outside an admitted run can write rows after a removal has reported success.

The admission is in-process only. After a restart, startup admission and the deletion tombstones reconstruct what is still owed.

Once a removal has taken the source out of `sources.json`, it must never write that file again: a source added later, by any writer, is a new generation that the old removal may not delete. A newer entry ends the old removal only when it runs under the same agent, because every purge step is limited to the removal's agent. Check the tombstone and the configured generation before taking a run hold: a hold cancels the live run, which may belong to the newer source.

An unreadable tombstone file is an error to tombstone writers, never an empty list.

A run hold does not cover document uploads. They hold the source lease until their rows are written, because a document uploaded again reuses the removed source's id.

Owner: `platform/daemon/src/sources/lifecycle/source-runs.ts`, `platform/daemon/src/sources/lifecycle/source-removal.ts`.

## Only a complete scan proves an item is gone

A source item is removed only when a scan that started at the root read everything and did not see it. For vaults that is not enough: an unmounted drive can leave an empty folder or only `.obsidian`, so a scan that finds no notes removes no missing note, and each note is checked on disk before its removal. An exclusion is a setting, not scan evidence, so it applies after an incomplete scan too. Keeping a note that is gone is a smaller error than dropping one that exists.

Artifacts are unique by agent and path, so two vaults can never both hold a note. A note belongs to the innermost enabled vault around it. The inner vault skips a note while another enabled vault still holds its row and never takes the row over; that vault's next scan lets go. Do not add shared ownership or a handover: chunks and graph entries are keyed by source, and each attempt left some behind.

Owner: `platform/daemon/src/sources/lifecycle/item-purge.ts`, `platform/daemon/src/sources/providers/native-memory/absent-files.ts`.

## Claim premises must resolve to real evidence

A claim premise is accepted only when it names an existing episodic source row for the same agent, and a supplied quote must occur in the immutable source content. Session-scoped calls fail closed when the source's session cannot be proven.

Owner: `platform/daemon/src/ontology/claims/trace.ts`.

## Contradictions are advisory

Contradiction state records that two observations conflict. It is not a third truth value: both claims keep their status and lineage, and nothing picks a winner by source kind or confidence.

The only persisted detector is a deterministic lexical guard (`detectProspectiveContradictionRisk`). It calls no inference provider and creates no edges or entities.

Why: graph noise and inference cost stay bounded, and nothing automatic resolves a conflict the evidence does not resolve.

Owner: `platform/daemon/src/ontology/contradictions/state.ts`, `platform/daemon/src/ontology/contradictions/antonyms.ts`.

## Attention is not evidence

Dreaming attention records, including `surprisal` hints about unusual embedding regions, say where to look. They are never claims, evidence records, or confidence scores. Only hygiene operations (flag, archive, merge) cite `attention:<id>`, as the provenance of the structural change it prompted. A pass never creates an entity or claim from geometry alone and never bypasses the evidence cursor and resolver.

Owner: `platform/daemon/src/dreaming/passes/policies.ts`, `platform/daemon/src/dreaming/operations/operations.ts`.

## `MEMORY.md` is a projection

`MEMORY.md` is derived and rebuildable from the database; it is not canonical history. If a process dies between replacing the file and committing the transaction, the database wins, and delivery never trusts the file as committed state. Projection replaces an existing file only when it recognizes it as its own unedited output. Any other file is treated as user-authored: projection refuses to overwrite it and reports the conflict.

Owner: `platform/daemon/src/dreaming/head/owner.ts`.

## Deletion leaves tombstones

Privacy-driven removal writes a tombstone and removes the linked rows. Migrations and rebuilds must preserve the `memory_artifact_tombstones` table, because reindexing uses it to keep deleted sessions from being resurrected.

Owner: `platform/daemon/src/sources/lifecycle/memory-lineage.ts`.

## Dependency history belongs to triggers

SQLite triggers on `entity_dependencies` write `entity_dependency_history`. Application code must not write those rows, and removes them only in history compaction and agent purge.

Why: only triggers see foreign-key cascades and direct SQL, so they are the only writer that can guarantee complete history.

Owner: `platform/core/crates/signet-core/src/migrations/v050_related_to_audit.rs`, `platform/daemon/src/ontology/history/compaction.ts`, `platform/daemon/src/agents/identity/removal.ts`.

## Supersede links never narrow their audience

A memory may point at a successor only when every reader of the memory can read the successor. Reads can redact a hidden `superseded_by`, but a mutation cannot: refusing to supersede a row that looks current reveals the hidden successor, and accepting it forks the chain for readers who see both heads. So the narrowing link must not exist.

Detach and restore are recorded as `supersede_detached` and `supersede_restored` history on the successor. That is the only record of the link while it is detached, so retention must keep those rows. Never add a second covering check; derive it from the read predicate so the two cannot drift.

Traps in restore:

- Restore only considers the newest detach record for a predecessor. A predecessor holds one `superseded_by`, so after a detach it can be superseded again; reviving an older successor would leave two heads in the chain.
- Record ids are random, not per-predecessor sequences, because a sequence tells one successor's readers how many other successors were detached.
- The resumable restore cursor uses `rowid` order. `VACUUM` renumbers rowids in a table with neither an `INTEGER PRIMARY KEY` nor any index, which would make a resumed cursor skip rows. Do not add such a table.
- In-flight classification labels also detach links. Every transition that stops a job's labels from applying must re-evaluate the detach records written since the job was created, on that job's own target memories only, so other agents' records cannot change what a cancel writes or how long it takes. Org job reads expose only a done flag for restore jobs, because their counts and cursors span hidden rows.
- Detach metadata copies the predecessor's reason and time onto the successor, so the read-pointer redactor must null every field derived from an unreadable pointer.

Lineage reports live `superseded_by` state and does not render detached links, because showing a detached predecessor there would contradict recall and mutation answers that treat it as current.

Owner: `platform/core/crates/signet-core/src/isolation_classifications.rs`, `platform/core/src/read-scope.ts` (`readAudienceCoversSql`, the covering relation), `platform/daemon/src/recall/scope/pointers.ts` (redactor).

## Capture parsing runs in the content compute worker

The content worker reads, hashes, and parses local transcript files in chunks and returns only the results. Never send the raw file to the daemon thread: a local transcript has no whole-file size limit. Only a single line or the normalized conversation can be too large, and that refusal is permanent, because a retry reads the same file.

Remove memory-context fences across the complete conversation, not per line: a fence can span records.

Bun ignores worker `resourceLimits`, so the client terminates the thread when process RSS grows too far during a request.

Trap: Bun copies a string that sits below the top level of a `postMessage` payload on the sending thread. A string that is a direct property of a payload whose values are all primitives crosses without a copy. Large strings therefore travel in their own flat `strings` frame. Do not post transcript text inside nested request or result objects.

Owner: `platform/daemon/src/transcripts/content/source.ts` (capture parsing), `platform/daemon/src/transcripts/capture/client-file.ts` (file validation and limits), `platform/daemon/src/transcripts/content/client.ts` (worker lifecycle).

## Clean interruptions are free; crashes are bounded

A capture attempt stopped by Signet's own stop signal, or by lock contention, goes back to `pending` and its attempt is refunded.

A row still `processing` at boot was interrupted by a kill or crash. Recovery charges that attempt, and repeated crashes quarantine the row. Never retry a quarantined row automatically: without the bound, a capture that kills the daemon crash-loops it for every harness. The boot path cannot tell the OOM killer from an operator `kill -9`, so both count.

A capture row's `transcript` and `raw_transcript` are the only durable copy of a live turn until it commits, and of an inline snapshot until it completes. Boot cleanup must therefore clear payloads of `completed` rows only.

Owner: `platform/daemon/src/transcripts/capture/owner.ts` (recovery, quarantine, cleanup), `platform/daemon/src/transcripts/capture/worker.ts` (lease and release), `platform/daemon/src/workers/retention.ts`.

## Background agent runs are not evidence

Harnesses write a session file for agent runs the daemon starts itself, in the same directories transcript recovery reads. The only proof that a session is one of those runs is the exact directory the daemon creates for them: `acpx-background` in the current runtime directory, or in the older `.daemon` directory of the same workspace. Recovery and the operator purge must match only on those directories and their resolved paths. Both keep a session with no recorded directory, even a background run.

Do not match on the last part of a path, on a harness's folder name for it, on prompt text, or on `entrypoint` and `originator`: a person's own sessions can share all of them, and the purge is permanent. Keep every session that is in doubt.

Owner: `platform/daemon/src/inference/router/background-run.ts` (the paths), `platform/daemon/src/transcripts/recovery/transcript-recovery-worker.ts` (refusal), `platform/daemon/src/transcripts/recovery/background-run-repair.ts` (operator purge).

## Live turns commit in capture order; a stuck turn leaves a gap

Every live turn is recorded as a capture row before its JSONL append. Once the append has returned, a failed commit never abandons the row: it becomes `pending` and the worker finishes it. Only a failure before the append abandons it, so the harness retry stays the only replay.

The worker leases a live turn only when no earlier row of the same session can still make progress, so a session's turns commit in creation order. Rows that cannot progress do not hold later turns; the next commit writes a durable gap record (`synthetic: "capture_gap"`) at the stuck turn's position. A gap is a position, not evidence: every reader that turns JSONL into text must skip synthetic records.

Harnesses do not retry prompt hooks, so a turn over the live-turn limits is stored as `deferred` and promoted as capacity frees. Promotion is per agent, so one blocked agent or session cannot hide other agents' deferred turns. A deferred row counts as unfinished: it never becomes a gap and later turns never pass it. The only hard limit is an inline payload budget per agent. Past it there is nowhere bounded to keep the text, so the turn is recorded without it and becomes a gap that keeps the loss visible.

Authorship: the live-turn commit takes its author from the capture row, never from the worker's copy of the payload. Conversion and revert rewrite the author of queued local-mode turns in the transaction that switches authority (see `docs/organization.md`); otherwise queued turns fail the speaker check forever.

Replay dedupe: a prompt row replays only when the session's trailing JSONL records carry its own capture time, so two identical prompts in a row are two turns. A Stop keeps content dedupe because the harness may resend the same reply.

Owner: `platform/daemon/src/transcripts/capture/owner.ts`, `platform/daemon/src/transcripts/store/lifecycle.ts` (`commitLiveTurns`), `platform/daemon/src/transcripts/store/jsonl.ts` (gaps, fills, tail scan), `platform/daemon/src/transcripts/capture/worker.ts` (lease order).

## A stored session is never merged with itself

A session that ends without a transcript file is finished from its stored text. That text is not a new snapshot: only the completion is recorded. Normalizing it and merging it back can change one turn, and the merge then stores both copies, so the session doubles on every end.

When divergent snapshots are interleaved, a turn counts as the same only when a neighboring turn matches too, because a short reply such as "done" can occur in two places. When it is unclear, both stay. Never fall back to appending a whole snapshot: one differing turn is then enough to double the session.

Owner: `platform/daemon/src/transcripts/store/turn-merge.ts`, `platform/daemon/src/transcripts/capture/worker.ts` (`fromStoredContent`).

## Tool output is not conversation, but older records contain it

Claude Code stores tool output in user messages, so keeping it would make it look like something the user said. Sessions and deletion receipts written before this rule still include it, and both forms must keep matching. The worker reads a source again with tool output when the canonical records do not match, or an older session could never store a new turn. The deletion filter compares each turn in both forms, or a replayed source without timestamps would bring deleted text back.

Owner: `platform/daemon/src/transcripts/store/normalization.ts` (`extractMessageText`), `platform/daemon/src/transcripts/capture/worker.ts` (`toolOutput`), `platform/daemon/src/transcripts/store/session-transcripts.ts` (`deletedTurnsWithToolOutput`).

## Live sessions are indexed when they go idle, not per prompt

Committing a live turn also upserts the session's live-index row, the durable record that the stored transcript has turns the search index does not. The worker indexes all covered turns once the session is quiet, or after a maximum wait. The session barrier never waits for an index.

Trap: a turn can commit while the row is being indexed. The upsert therefore moves a `processing` row back to `pending`, so the running pass's completion no longer matches and a second pass indexes the newer turn.

Trap: a session-end capture indexes the session from its own snapshot. A later live-index pass would replace that artifact with the stored live transcript and drop its end time, so completing such a capture deletes the live-index row when its last turn predates that capture's lease.

Owner: `platform/daemon/src/transcripts/capture/owner.ts`, `platform/daemon/src/transcripts/capture/worker.ts` (lease eligibility).

## Live turns are admitted once

A Stop's live turns are admitted inside the canonical transcript lock, and a prompt turn in the owner transaction that records it.

A single admission is enough only because live admission is monotone: once a live turn with a given `capturedAt` is refused, no later lifecycle transition admits it. Every transition that clears `blocked` or `ended` sets `opened_at` to the current time, which is after any `capturedAt` stamped earlier. A new transition that reopens a session without moving `opened_at`, or a `capturedAt` taken after admission, breaks that property.

Owner: `platform/daemon/src/transcripts/store/lifecycle.ts`, `platform/daemon/src/transcripts/store/session-transcripts.ts` (`admitSessionTranscriptInDb`).
