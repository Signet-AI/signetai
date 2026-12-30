# Evidence and derived state

## Stored evidence is never rewritten

Credential redaction (`redactCredentials` in
`platform/core/src/credential-detection.ts`) runs on output paths such as
recall and search, not on stored data. The stored content, source path, timestamps,
ownership, and provenance of memories, transcripts, and source artifacts stay
intact. Derived text written for delivery, such as session checkpoints and the
generated `MEMORY.md` body, is redacted when it is written, because it is not
evidence and can be rebuilt.

Why: redacting at rest would destroy the only copy of user-owned evidence and make the redaction itself unauditable.

## Proposals reference evidence; they do not own it

Ontology proposals point at evidence through `evidence` and `source_*` columns. The proposal table never holds transcript or source-artifact content. Raw artifacts remain the source of truth.

Owner: `platform/daemon/src/ontology/proposals/proposals.ts`, `platform/daemon/src/ontology/evidence/evidence.ts`.

## Native harness memory is indexed, not adopted

When a harness has its own memory system, Signet indexes that harness's memory files as external, provenance-bearing artifacts. It does not rewrite or claim ownership of them.

Why: Signet offers one portable memory interface across harnesses without becoming a second writer of another tool's state.

Owner: `platform/daemon/src/sources/providers/native-memory/provider.ts`.

## One admission runs every configured source

Startup, scheduled, and requested runs of a configured source all start through `SourceRuns`. It joins a request with the same settings to the live run, replaces a run whose settings changed, and gives removal and snapshot import a hold that cancels the live run and blocks new ones. Code that writes source artifacts outside an admitted run can write rows after a removal has reported success.

The admission is in-process only. After a restart, startup admission and the deletion tombstones reconstruct what is still owed.

A removal writes its deletion tombstone, takes the source out of `sources.json`, purges, then clears the tombstone. After the second step it never writes `sources.json` again, so a source added by any writer, including the CLI writing the file directly, is a new generation the old removal cannot delete; the add functions skip a marked entry, so this also holds while the second step is still outstanding. A newer entry ends the old removal and clears its tombstone only when it runs under the same agent, because every purge step is limited to the removal's agent. A failed step is retried in-process from the tombstone, the only durable state. Check the tombstone and the configured generation before taking a run hold: a hold cancels the live run, which may belong to the newer source. A tombstone file that cannot be read is an error to writers, never an empty list; listing, lease checks and adding a source treat it as empty so one bad file does not disable every source. A run hold does not cover document uploads: they hold the source lease from before the entry is added until its rows are written, because a document uploaded again reuses the removed source's id.

Owner: `platform/daemon/src/sources/lifecycle/source-runs.ts`, `source-removal.ts`.

## Only a complete scan proves an item is gone

A source item is removed only when a scan that started at the root read everything and did not see it. For vaults that is not enough: an unmounted drive can leave an empty folder or only `.obsidian`, so a scan that finds no notes removes no missing note, and each note is checked on disk before its removal. A blank file is proof on its own. An exclusion is a setting, not scan evidence, so it applies after an incomplete scan too. Notion looks up each page a complete search did not return, and removes it only if it is gone or falls outside the newest `maxPages` pages. Keeping a note that is gone is a smaller error than dropping one that exists. Removed items keep a tombstone with no text or metadata; health warns only when text or chunks remain.

Artifacts are unique by agent and path, so two vaults can never both hold a note. A note belongs to the innermost enabled vault around it, and every other vault treats that root as excluded. The inner vault skips a note while another enabled vault still holds its row and never takes the row over; that vault's next scan lets go. Do not add shared ownership or a handover: chunks and graph entries are keyed by source, and each attempt left some behind.

Owner: `platform/daemon/src/sources/lifecycle/item-purge.ts`, `platform/daemon/src/sources/providers/native-memory/absent-files.ts`.

## Claim premises must resolve to real evidence

A claim premise is accepted only when it names a canonical episodic source kind (`memory`, `artifact`, `transcript`, or `summary`) and the row exists for the same agent. A supplied quote must occur in the immutable source content. A missing source or mismatched quote is a conflict; a source owned by another agent or outside the authorized project or session is forbidden. Session-scoped calls fail closed when the source's session cannot be proven.

Owner: `platform/daemon/src/ontology/claims/trace.ts`.

## Contradictions are advisory

Contradiction state records that two observations conflict. It is not a third truth value: both claims keep their status and lineage, and nothing picks a winner by source kind or confidence. Claim governance stays with the existing set, supersede, archive, and restore rules.

The only persisted detector is the deterministic lexical guard (`detectProspectiveContradictionRisk`: negation mismatch and supported antonym pairs). It requires lexical overlap, excludes constraints, calls no inference provider, and creates no edges or entities.

Why: graph noise and inference cost stay bounded, and nothing automatic resolves a conflict the evidence does not resolve.

Owner: `platform/daemon/src/ontology/contradictions/state.ts`, `platform/daemon/src/ontology/contradictions/antonyms.ts`.

## Attention is not evidence

Dreaming attention records, including `surprisal` hints about unusual embedding regions, say where to look. They are never claims, evidence records, or confidence scores. Only hygiene operations (flag, archive, merge) cite `attention:<id>`, as the provenance of the structural change it prompted. Content-bearing operations cite canonical evidence with exact quotes; a pass never creates an entity or claim from geometry alone and never bypasses the evidence cursor and resolver.

Owner: `platform/daemon/src/dreaming/passes/policies.ts`, `platform/daemon/src/dreaming/operations/operations.ts`.

## `MEMORY.md` is a projection

`MEMORY.md` is derived and rebuildable from the database; it is not canonical history. If a process dies between replacing the file and committing the transaction, the database wins, and delivery never trusts the file as committed state. Projection replaces an existing file only when it recognizes it as its own output: the content matches a stored projection, or the file carries Signet's generated marker and is not an edited copy of a stored revision. Any other file is treated as user-authored: projection refuses to overwrite it and reports the conflict.

Owner: `platform/daemon/src/dreaming/head/owner.ts`.

## Deletion leaves tombstones

Privacy-driven removal writes a tombstone and removes the linked rows. Reindexing filters tombstoned sessions so deleted content is not resurrected.

Trap: if the `memory_artifact_tombstones` table is missing, native source reindex logs a warning and proceeds without the filter. Anything that can drop or skip that table can resurrect deleted content.

Owner: `platform/daemon/src/sources/lifecycle/memory-lineage.ts`.

The replay fence of a session stored as rows is built in a worker from pages
(`platform/daemon/src/transcripts/content/deletion-fence.ts`), so that neither the
daemon's event loop nor its memory depends on the session. It repeats the turn rules of
`evidenceTurns` on a stream. The two must change together: a fence with other hashes lets
deleted text back in. Only a line that starts with `{` or `[` is held as a whole, because
JSON can be parsed only complete.

A purge of stored turns removes a row, its search entry, its member row and its journal row in one
statement, so "complete" covers the index. This holds only for statements of at most 100 rows
(`HIDDEN_DELETE.stepRows` in `turn-rows.ts`): `synchronize` in `fts_writer.rs` leaves larger ones to
the background journal. A search stops finding removed words at once, but their terms, never the
text, stay in FTS5 segments until the next maintenance cycle merges them away: 30 minutes by
default plus the merge, longer under system pressure, and for as long as autonomous maintenance is
off or frozen. After that no segment holds them. The older indexes of whole-text sessions
and of artifacts, `session_transcripts_fts` and `memory_artifacts_fts`, have no such step and keep
their terms until FTS5 happens to merge that segment. This includes text that moved to turn rows.
Freed pages are not overwritten in either case (`secure_delete` is off).

## Dependency history belongs to triggers

SQLite triggers on `entity_dependencies` (insert, update, delete) write `entity_dependency_history`. Application code must not write those rows. Application code removes them in two places: history compaction, which prunes trigger-written delete-and-recreate pairs that changed nothing, and agent purge, which deletes every row of the purged agent (`platform/daemon/src/agents/identity/removal.ts`).

Why: only triggers see foreign-key cascades and direct SQL, so they are the only writer that can guarantee complete history.

Owner: `platform/core/crates/signet-core/src/migrations/v050_related_to_audit.rs`, `platform/daemon/src/ontology/history/compaction.ts`.

## Supersede links never narrow their audience

Owner: `platform/core/crates/signet-core/src/isolation_classifications.rs`; covering relation:
`readAudienceCoversSql` in `platform/core/src/read-scope.ts`.

A memory may point at a successor only when every reader of the memory can read
the successor. Reads can redact a hidden `superseded_by`, but a mutation cannot:
refusing to supersede a row that looks current reveals the hidden successor, and
accepting it forks the chain for readers who see both heads. So the narrowing
link must not exist. Supersede refuses it, classification publication detaches
it in the same transaction, and a resumable repair job clears pre-existing
links. Detach and restore are recorded as `supersede_detached` and
`supersede_restored` history on the successor, which is the only record of the
link while it is detached, so retention keeps those rows. Never add a second
covering check; derive it from the read predicate so the two cannot drift.

Traps in restore:

- Restore only considers the newest detach record for a predecessor. A
  predecessor holds one `superseded_by`, so after a detach it can be superseded
  again; reviving an older successor would leave two heads in the chain.
- Record ids are random, not per-predecessor sequences, because a sequence tells
  one successor's readers how many other successors were detached.
- "Newest" and the resumable restore cursor are `rowid` order (indexed by
  migration 192). `VACUUM` (the one-time auto-vacuum conversion in
  `platform/daemon/src/db/maintenance/vacuum.ts`) renumbers rowids only in a
  table with neither an `INTEGER PRIMARY KEY` nor any index, which would make a
  resumed cursor skip rows. A schema test in
  `platform/daemon/src/memory/classifications/inheritance.test.ts` fails if such
  a table appears.
- In-flight classification labels also detach links. Every transition that stops
  a job's labels from applying without publishing them (cancel, reversal
  admission, failed admission) re-evaluates the detach records written since the
  job was created, on that job's own target memories only, so other agents'
  records cannot change what a cancel writes or how long it takes. The
  transition restores one bounded batch and hands the rest to a resumable
  `supersede-restore` job so the DB owner never holds one long transaction. A
  failed restore job fails the cancel. Org job reads expose only a done flag for
  these kinds, because their counts and cursors span hidden rows.
- Detach metadata copies the predecessor's reason and time onto the successor,
  so the read-pointer redactor nulls every field derived from a pointer
  (`derivedFields` in `platform/daemon/src/recall/scope/pointers.ts`) whenever
  that pointer is unreadable.

Currentness reads (`readScopeSql` with `current`) treat a superseded row as
current only when the successor's labels are outside the labels the scope
holds. For a principal's label-closed compartment list that is the same as "the
successor is unreadable"; for a Dreaming partition scope (one exact compartment)
it keeps the predecessor superseded. Lineage reports live `superseded_by` state
and does not render detached links, because showing a detached predecessor
there would contradict recall and mutation answers that treat it as current.

## Capture parsing runs in the content compute worker

The content worker reads local transcript files in 256 KiB chunks. It checks the open file before and after reading, hashes the original bytes, and parses one JSONL record at a time. It keeps bounded normalized candidates until it can choose the Codex conversation, the generic JSON-object conversation, or plain text. Plain-text fallback rereads the same open handle and verifies the same hash. Memory-context fences are removed across the complete conversation, not independently on each line. No raw local file is sent back to the daemon. The worker returns the snapshot, fingerprint, normalized evidence turns for deletion replay, and skill scan results. The existing 50 MiB limit on optional skill scans is unchanged.

Local capture has no whole-file size limit. A line (excluding the LF or CRLF terminator) over 64 MiB, or a normalized conversation (including the replay candidate when a deletion watermark requires it) over 256 MiB, the same as for uploads, is refused as `too_large`. A refused capture is not retried; the reason is stored on the job and shown in capture status.

Canonical JSONL writes, artifact body preparation, and large DB owner serialization also run in the content worker; small non-file inputs can run inline. Cancelling a running request replaces the thread and fails only that request. Bun ignores worker `resourceLimits`, so the client also terminates the thread when process RSS grows by more than half of system memory (at most 8 GiB) over its value at the start of the request. This is a growth limit, not a cap on total process memory.

Trap: Bun copies a string that sits below the top level of a `postMessage` payload on the sending thread. A string that is a direct property of a payload whose values are all primitives crosses without a copy. Strings over 64 Ki characters therefore travel in their own flat `strings` frame and are reattached by placeholder. Do not post transcript text inside nested request or result objects.

Owner: `platform/daemon/src/transcripts/content/source.ts` (capture parsing), `platform/daemon/src/transcripts/capture/client-file.ts` (file validation and limits), `platform/daemon/src/transcripts/content/client.ts` (worker lifecycle).

## Clean interruptions are free; crashes are bounded

A capture attempt stopped by Signet's own stop signal, including one waiting for a held source lock, releases its lease back to `pending` and refunds the attempt. Lock contention is also refunded.

A row still `processing` at boot was interrupted by a kill or crash. Recovery charges that attempt and records the consecutive crash count in `error` as `crashed_daemon (n/2)`; the second consecutive crash, or a crash on the last allowed attempt, sets `quarantined`. Never retry a quarantined row automatically: without the bound, a capture that kills the daemon crash-loops it for every harness. A quarantined row stays outside every lease, upload settlement, and retention path until an operator requeues it or the session is deleted. The boot path cannot tell the OOM killer from an operator `kill -9`, so both count.

A capture row's `transcript` and `raw_transcript` are the only durable copy of a live turn until it commits, and of an inline snapshot until it completes. Boot cleanup therefore clears payloads of `completed` rows only, and retention purges only `completed`, `dead`, and `dropped` rows.

Owner: `platform/daemon/src/transcripts/capture/owner.ts` (recovery, quarantine, cleanup), `platform/daemon/src/transcripts/capture/worker.ts` (lease and release), `platform/daemon/src/workers/retention.ts`.

## Background agent runs are not evidence

Harnesses write a session file for the agent runs the daemon starts itself, in the same directories transcript recovery reads. The only proof that a session is one of those runs is the exact directory the daemon creates for them: `acpx-background` in the current runtime directory, or in the older `.daemon` directory of the same workspace. Recovery refuses a file only when a `cwd` in the part it reads (100 lines, 256 KB) is one of those paths, and the operator purge selects only stored sessions whose `project` is one. A session without a recorded directory is kept by both, even when it was a background run: recovery on older versions stored Claude Code runs that way, and a first prompt larger than the read hides the `cwd`.

The purge selects stored sessions and its own unfinished deletions, because a deletion drops the transcript row before it has cleaned the files. The transcript owner checks the project and generation again when it admits each deletion, so a session that changed after the selection is kept.

Do not match on the last part of a path, on a harness's folder name for it, on prompt text, or on `entrypoint` and `originator`: a person's own sessions can share all of them, and the purge is permanent. Keep every session that is in doubt. A target with its own `cwd`, or with `hooks: inherit` or `hooks: enabled`, is the operator's choice and its runs are kept unless that directory is one of those paths.

Owner: `platform/daemon/src/inference/router/background-run.ts` (the paths), `platform/daemon/src/transcripts/recovery/transcript-recovery-worker.ts` (refusal), `platform/daemon/src/transcripts/recovery/background-run-repair.ts` (operator purge).

## Live turns commit in capture order; a stuck turn leaves a gap

Every live turn is recorded as a `live-turns:` capture row (`record-turn`) before its JSONL append. A prompt row is queued and committed by the worker; a Stop records its row as `processing`, appends, and commits in the same request. A crash between the append and the commit transaction leaves the row `processing`, so boot recovery retries it. Once the append has returned, a failed commit never abandons the row: it becomes `pending` (`defer-turn`), the worker finishes it, and the hook answers `202` with `captured: "pending"`. Only a failure before the append abandons it (`abandon-turn`), so the harness retry stays the only replay.

The worker leases a live turn only when no earlier row of the same session can still make progress, so a session's turns commit in creation order. Rows that cannot progress (`quarantined`, `dead`, exhausted `failed`) do not hold later turns; the next commit writes a durable gap record (`synthetic: "capture_gap"`) at the stuck turn's position. A gap is a position, not evidence: it never reaches `session_transcripts`, so search, recall, Dreaming, and exports never see it, and every reader that turns JSONL into text (`canonicalSessionText`, snapshot merge) skips synthetic records. An operator requeue fills the gap in place (`appendCanonicalLiveTurns`) unless a later snapshot already holds the turn.

Limits and budgets:

- The 32-per-session and 128-per-agent live-turn limits bound how many rows progress at once, not how many are recorded. Harnesses do not retry prompt hooks, so a turn over a limit is stored as a `deferred` row in session order and promoted as capacity frees (`promoteDeferredLiveTurnsInTx`). Promotion is per agent, so one blocked agent or session cannot hide other agents' deferred turns. A deferred row counts as unfinished: it never becomes a gap and later turns never pass it.
- The only hard limit is a 64 MiB inline payload budget per agent, counting only rows that can still progress. A turn past it is recorded without its text, marked `dropped: "backlog_full"`, and becomes a gap; the hook answers `captured: "dropped"`. Losing the text is deliberate: past the budget there is nowhere bounded to keep it, and the gap and the count keep the loss visible.
- A turn whose row author differs from its session's speaker is dropped the same way (`speaker_conflict`) instead of being retried into a dead row.

Authorship: the live-turn commit takes its author from the capture row, never from the worker's copy of the payload. Conversion rewrites the author of queued local-mode turns to the claimant in its claim transaction, and revert rewrites them back in the transaction that switches authority (see `docs/organization.md`); otherwise queued turns fail the speaker check forever. Capture health counts scoped to a principal (`captureScopeSql`) use that authorship record, so they cannot change with another principal's captures.

The session barrier counts only rows that can still progress, in exactly the sessions the caller names. A Stop waits for its own session and ignores its own row. A clear boundary waits for its new session and the one session it completes.

Replay dedupe: a prompt row replays only when the session's trailing JSONL records carry its own capture time, which the owner keeps distinct within a session, so two identical prompts in a row are two turns. A Stop keeps content dedupe because the harness may resend the same reply. Both scan only a bounded tail of the harness JSONL (at least 256 KiB); a replay after more traffic than that appends the turn again.

Owner: `platform/daemon/src/transcripts/capture/owner.ts` (`record-turn`, `plan-turn`, `commit-turn`, `defer-turn`, `abandon-turn`), `platform/daemon/src/transcripts/store/lifecycle.ts` (`commitLiveTurns`), `platform/daemon/src/transcripts/store/jsonl.ts` (gaps, fills, tail scan), `platform/daemon/src/transcripts/capture/worker.ts` (lease order).

## A session is stored one row per turn

New sessions keep their text in `session_transcript_turns`; `session_transcripts` is the head. `turn_storage` on the head says where the text is: `0` in `content` (sessions stored before turn rows, still written that way), `1` in rows, `2` hidden. A head is hidden while it is being deleted, and also from the first stage of a new session until that stage publishes (`turn_revision` 0). Hiding is what keeps a capture that never finished from showing up as an empty session. A retry takes the hidden head over; maintenance removes it when its job is gone. Deleting a hidden head must first raise its revision, otherwise an open stage could publish what the deletion left.

A live turn is appended in the transaction that deletes its capture row. If it does not fit one bounded write, or a filled gap moves it into the middle, its rows are staged at the next revision, and the publish transaction deletes the capture row. An end snapshot is always planned in the content worker, staged, and published in the transaction that completes its capture row. A stage belongs to one capture lease and one deletion generation. A live turn that commits meanwhile wins: the snapshot is planned again, three times at most, and then waits like a contended capture.

An uploaded snapshot replaces what was stored, because a client may correct or shorten its transcript (compaction does). It decides only about the time up to its declaration. A stored turn captured later stays, behind the turns of the snapshot, both in the rows and in the canonical file. It is dropped only if the snapshot itself has a new turn with the same words, which means the client already had it. What counts as new is measured against the turns captured before the declaration, so words that are said again are kept.

Checkpoint extract, `remember` with a transcript, and other whole-text writes have no capture row. A write of up to 1 MiB onto up to 1 MiB of stored text runs in one transaction. A larger one, or one that touches many turns, answers `stage`: its rows are staged in bounded jobs, and the same transaction that would have written them (for `remember`, the one that saves the memory) publishes the stage. Such a stage has no lease that maintenance could check, so the daemon names its open writes (`open-turn-writes.ts`) on every cleanup. Sessions that are still text are written in one job, as before.

Trap: the artifact row, the audit file, and the skill scan of an end snapshot run before the publish, because the publish completes the capture. If one of them fails, the turns are still published, without completing the capture, and a retry publishes them before it tries the rest again.

Trap: rows left by an abandoned stage carry the next revision. A live append must check for them even when no stage is recorded on the head, because cleanup clears the stage before it has removed all its rows.

Owner: `platform/daemon/src/transcripts/store/turn-rows.ts`, `platform/daemon/src/transcripts/store/session-transcripts.ts` (`openRowTranscriptInTx`, `commitLiveTurnRowsInTx`), `platform/daemon/src/transcripts/capture/turn-stage.ts`, `platform/daemon/src/transcripts/capture/owner.ts` (`transitionTurnCaptureStageInTx`).

## A session's text is stored once

Two tables used to hold the whole text of a session again: `memory_artifacts` (`source_kind` `transcript`) and `session_summaries` (`source_type` `transcript`). Their rows stay, because citations, `MEMORY.md`, purges, and the temporal index refer to them, with their hash, times, scope, and short sentence. Their `content` is empty, and `source_sha256` is still the hash of the normalized text.

- **An empty copy is not an empty document.** A reader that needs its text uses `copyTextSql`, `readKnowledgeCopy`, or `readCopiedNode`, which read the session under the reader's own scope and apply the form the copy had (`copyText`). It has no full-text document. Recall finds the session in the transcript index and takes path, time, and project from the artifact row, so a session without that row is not recall evidence.
- **Text is written only when there is no session to read it from:** a capture without a session key, or a Dreaming manifest whose session is gone.
- **Older copies are emptied by the conversion job, one row at a time.** Only a copy that equals its session's text in the same form, or is the start of it up to a line end, is emptied, and only when agent, compartment, and project match. `copy_kept` marks a copy that was compared and holds other text, so that it is not read again. It is a column of its own because changing it does not rewrite a large row. Every other copy keeps its text, stays searchable, and is counted with a reason in the capture diagnostics.
- **Emptying is not a change of evidence.** The freshness triggers ignore it, and they ignore the switch of a session to rows, or every conversion would mark `MEMORY.md` stale and stop a running Dreaming pass. For a session stored as rows they compare `content_hash`.

Trap: a Markdown transcript from an older version is still on disk and is read again on every reindex. The upsert keeps an emptied row empty while the file's hash is the same.

Trap: a released older build reads a session stored as rows as empty and would then store the hash of an empty text. The trigger `memory_artifacts_keep_transcript_hash` skips that update.

Owner: `platform/daemon/src/transcripts/store/transcript-copy.ts` (the form and the comparison), `transcript-reader.ts` (reading), `turn-conversion.ts` (emptying), `platform/core/crates/signet-core/src/isolation_content/evidence.rs` (`transcript_fts_candidates`).

## A stored session is never merged with itself

A session that ends without a transcript file is finished from its stored text. That text is not a new snapshot: the row keeps its content unchanged, and only its completion is recorded. Normalizing it and merging it back made the two copies differ in one turn, and the merge then stored both. The session doubled on every end.

A real snapshot is merged turn by turn (`mergeTranscriptContent`). Every stored turn and every snapshot turn stays, in order, and a turn both hold is stored once. A snapshot whose turns are all stored already, in the same order, changes nothing, so merging it again is safe. Otherwise a turn counts as the same only when a neighboring turn matches too, because a short reply such as "done" can occur in two different places. The start of the session counts as a neighbor. Extra turns that only one of the copies has between two neighbors do not count; if both have different turns there, the neighbors do not match. When it is unclear, both stay. Two replies that differ only in line breaks are the same turn, and the one with line breaks is kept.

Text before the first role label has no label of its own, so it is merged separately and stays at the top. Anywhere else it would become part of the turn above it when the row is read again.

Tool output is not part of the conversation. Claude Code stores it in user messages, so storing it would make it look like something the user said (`extractMessageText` skips `tool_result` blocks). A session captured before this rule keeps its form: when its canonical records do not match the new form, the worker reads the source again with tool output (`toolOutput`). Otherwise such a session could never store a new turn. A stored turn may also continue: lines without a user or assistant label, such as a system message, belong to the turn above them, so the last stored turn can be longer in the next snapshot. Receipts of deleted sessions may include it too, so the deletion filter compares each turn both with and without its tool output (`deletedTurnsWithToolOutput`). Without that, a replayed source without timestamps would bring deleted text back.

Trap: never fall back to appending a whole snapshot. One differing turn is then enough to double the session, and the next merge starts from the doubled text.

Owner: `platform/daemon/src/transcripts/store/turn-merge.ts`, `platform/daemon/src/transcripts/capture/worker.ts` (`fromStoredContent`).

## Live sessions are indexed when they go idle, not per prompt

A live turn's `commit-turn` transaction upserts the session's live-index row (`live-index:<sessionKey>`), the durable record that the stored transcript has turns its artifact row does not cover. The worker leases it once the session has been quiet (`LIVE_INDEX_IDLE_MS`, or `LIVE_INDEX_UNANSWERED_MS` while the last turn is unanswered), or once the row is `LIVE_INDEX_MAX_WAIT_MS` old even if the session is still active, and refreshes the session's artifact row once for all covered turns. Search does not wait for it: the turns are indexed when they are stored. The session barrier never waits for an index.

Trap: a turn can commit while the row is being indexed. The upsert therefore moves a `processing` row back to `pending`, so the running pass's completion no longer matches and a second pass indexes the newer turn.

Trap: a session-end capture indexes the session from its own snapshot. A later live-index pass would replace that artifact with the stored live transcript and drop its end time, so completing such a capture deletes the live-index row when its last turn predates that capture's lease.

Owner: `platform/daemon/src/transcripts/capture/owner.ts`, `platform/daemon/src/transcripts/capture/worker.ts` (lease eligibility).

## Live turns are admitted once

A Stop's live turns are admitted inside the canonical transcript lock (`performCanonicalCapture`) and recorded with `admit: false`; a prompt turn is admitted in the owner transaction that records it (`admit: true`). Snapshot, backfill, and promotion captures keep their pre-queue admission.

A single admission is enough only because live admission is monotone: once a live turn with a given `capturedAt` is refused, no later lifecycle transition admits it. Every transition that clears `blocked` or `ended` sets `opened_at` to the current time, which is after any `capturedAt` stamped earlier. A new transition that reopens a session without moving `opened_at`, or a `capturedAt` taken after admission, breaks that property. `platform/daemon/src/transcripts/store/session-transcript-review.test.ts` enumerates start, end, and delete sequences to hold it.

Owner: `platform/daemon/src/transcripts/store/lifecycle.ts`, `platform/daemon/src/transcripts/store/session-transcripts.ts` (`admitSessionTranscriptInDb`).

## Older sessions become rows once, and only byte for byte

The maintenance worker converts sessions stored as one text
(`session_transcripts.turn_storage` 0) into turn rows, one session at a time.

- **The split loses nothing.** `splitTranscriptText` keeps line endings, blank lines and
  other label spellings in the turn they belong to. The snapshot planner uses the same
  split, because a stored row must read back as the text the string merge would have
  written. Do not use `transcriptTextToTurns` for stored text: it normalizes.
- **Nothing is written to the head while a session is staged.** SQLite rewrites the whole
  record on every update, so a progress marker on the head of a 250 MB session costs
  seconds and its size in WAL each time. The fence is instead the number of staged parts
  and their highest id, which `AUTOINCREMENT` never reuses.
- **`content_hash` and `updated_at` do not change.** Dreaming compares them with what it
  consumed. A conversion that touched either would make every session look new.
- **Staged parts belong to the text head.** Every deletion path deletes that head, and a
  trigger removes the staged parts with it. A newer write leaves them behind; they are
  discarded because the text is checked again before the switch. The row cleanup
  also deletes them, and has no lease on the head to look at, so the worker tells it which
  session it is converting (`converting` in `cleanTurnRowsBatch`).
- **A session with an unfinished hook upload is not converted.** An upload replaces only
  what was said before it was declared. Converted rows have no capture times, so an upload
  delivered after the switch would erase live turns stored since its declaration. This is
  checked when a session is chosen and again in every step, including the switch.
  Unlike other capture jobs, there is no limit after which the worker tries anyway.
- **A refused session keeps its text.** The reason is a part without a role, tied to the
  hash and time of the text, so it is tried again only after the text changed. Text over
  the 256 MiB limit is refused, because the row writers accept no turn above it and the
  text writer does.

Owners: `platform/daemon/src/transcripts/store/turn-conversion.ts` (the job),
`turn-conversion-owner.ts` (its owner operations),
`platform/daemon/src/transcripts/content/turn-conversion.ts` (split and comparison).
