# Database integrity

## Unbounded checks are reported, not run

The background sweep reads the query plan before it uses an index lookup, and runs each page under a work allowance. An index whose lookup is not bounded, or whose page exceeds the allowance or does not advance, is recorded as unverified and leaves integrity `degraded`. Do not relax either check or report such a sweep as healthy.

Why: an unbounded query holds the DB owner past its slice, and a sweep that skips an index silently would claim coverage it does not have.

Trap: a `SEARCH` plan is not proof of a bounded page. SQLite can seek from a constant in a partial index's `WHERE` (`dup_count > 1`, or each value of `status IN (...)`) and apply the cursor only as a filter, so every page rescans from the start. The gate must check that the cursor column drives the seek.

Owner: `platform/core/crates/signet-core/src/integrity_index.rs`, `platform/core/crates/signet-core/src/integrity_ops.rs`.

## A slice ends at its deadline, even inside one row

Maintenance reads run behind a fence on the database and WAL file handles. After the deadline the next page read fails with `SQLITE_INTERRUPT`, and the step checkpoints. Scan and commit share one deadline, reduced by the time the job spent queued. A row or index page that never fits is recorded as unverified after a limited number of attempts, so the sweep still reaches the end.

Why: a slice that outlives the owner's hard deadline retires the owner, and every queued foreground job fails with it.

Traps:

- SQLite's progress handler and `sqlite3_interrupt` do not bound `PRAGMA integrity_check`. They are polled per B-tree page, not per overflow page, so one row with a long overflow chain is read to the end.
- A lookup can cost as much as reading the row. SQLite reaches a column stored after a large value through that value's overflow chain, and each index on such a column can walk it again.
- An attempt counts only if queue wait was a small part of the granted deadline, or load on the owner would degrade a healthy table. The wait travels as `admission` in the call envelope, not in the payload, because the payload is the replay identity.
- The commit budget must cover the wait for the write lock and the `COMMIT`, not only the statements between them. Otherwise a lock wait runs `busy_timeout` past the hard deadline.
- The read fence and the owner write fence both replace the file's method table. A wrapper must keep its own state beside the file and never look it up through `pMethods`, or the owner's file control calls itself forever.
- The fence is not installed inside a write transaction, except around the integrity `PRAGMA`, because a failed read there can roll the transaction back.
- A fenced connection refuses every statement that SQLite does not report as read-only, including `BEGIN IMMEDIATE` and any `PRAGMA journal_mode`. Read the journal mode before opening a maintenance budget.
- A new connection has no WAL file handle until its first read, so a fenced scope reads the database header first. That read is not fenced, so recovering a WAL left by a crash is not bounded by the slice.

Owner: `platform/core/crates/signet-core-sqlite/src/read_fence.rs`, `platform/core/crates/signet-core-sqlite/src/maintenance_io.rs`, `platform/core/crates/signet-core/src/integrity_ops.rs`, `platform/daemon/src/db/owner/db-owner-worker.ts`.

## Only a passing full check clears recorded damage

A failed check of a table that can switch to index probes is saved in the checkpoint as a finding that outlives the sweep. Only a passing `PRAGMA integrity_check` that covers the table removes it. Probe messages are added to a finding and never replace it.

Why: probes see only part of the damage. They cannot see `CHECK` or `NOT NULL` violations.

The sweep may clear a finding with its own table check only while the schema cookie stored with the finding is unchanged. A finding keeps its first cookie when the table fails again.

Why: neither a name nor a root page identifies a table over time. A rename moves the damage to another name, and `auto_vacuum` gives a dropped root page to the next new table. An unchanged cookie proves that no table was created, dropped, renamed, or vacuumed. `REINDEX` does not change it, so telemetry repair still recovers by itself.

A finding whose table has outgrown a slice, or that predates a schema change, needs an operator check: `POST /api/repair/integrity-check` or `signet repair migration-verify`. If the whole database passes, the same job deletes the affected sweep checkpoints and a new sweep starts. Otherwise nothing is cleared, even for a table that is now fixed.

Traps:

- The sweep must not split `PRAGMA integrity_check` across slices. It cannot resume, and a sliced imitation would cover less than the check that found the damage.
- SQLite drops `CHECK` constraints when it parses the schema of a database opened read-only, so a full check can report `ok` on a table that violates one. Full checks require a writable open, even when the connection subsequently enforces `PRAGMA query_only=ON`.
- The owner can commit the checkpoint deletion after the caller gave up on the reply. The daemon therefore also starts a sweep when a check that was sent to the owner fails or loses its reply.
- A new sweep's failure count of zero is not evidence that the damage is gone. `/health` keeps a corrupt verdict until the new sweep ends or a full check passes.
- The replay receipt table can be the damaged one, so a corrupt receipt lookup counts as no receipt. After SQLite reports corruption inside a transaction its `COMMIT` fails too, so the lookup and the scan use separate transactions.
- Change `INTEGRITY_SWEEP_CHECKPOINT_KEY` whenever an older build could misread the checkpoint. A downgraded build would otherwise read a finding as an ordinary cursor and overwrite it.

Owner: `platform/core/crates/signet-core/src/integrity_ops.rs`, `platform/daemon/src/db/integrity/incremental.ts`.

## An unchecked rollback copy does not hold back the next migration

A start with pending migrations makes its own rollback copy and migrates, even when copies of earlier upgrades were never checked. There is at most one unchecked copy per schema version. A repeated start replaces it only after the new copy is complete, and it does not compare what the two contain. A failed check, or a check that gave up, releases none and refuses the next migration.

A copy belongs to the database it lies next to. The path stored in its cursor file never decides that, because a moved or symlinked workspace would then lose sight of a failed check.

The running daemon releases all copies after one passed full check. On WAL, the DB owner records a unique check ID in the migrated database and the daemon starts one query-only core reader in a separate process. The reader pins a snapshot that sees the committed migration and matches the checkpoint cursor, admission schema version, and owner epoch. The live schema cookie may change before or during the scan (for example, a save can create a search partition); it is not the identity of the check. The scan reports the schema version it actually read. Only the live check can commit a verdict; the owner consumes its ID in the same transaction as the checkpoint update and audit event. Rollback-journal databases and the eighth attempt check in the owner. The eighth attempt clears any previous verifier cursor so WAL growth alone cannot park the workspace.

The offline repair can run while an upgrade is unfinished, and then the copy is the only way back to the earlier release. It deletes a copy only with proof that its upgrade finished: `upgradeFinished` in the cursor file, or a stored check status or attempt.

Why: the check takes several times as long as the copy. Waiting for it, or serving the old schema until it passes, left workspaces that no start could open after two quick updates. Running it in the owner also held up unrelated database requests for minutes.

Traps:

- A pinned WAL snapshot delays checkpoint reuse. The supervisor limits growth to the larger of 256 MiB or one eighth of the database, capped at half of the free space on the database filesystem. The cap is sampled before launch and can only shrink during the scan. A commit between samples can overshoot it. Once the reader exits, ordinary checkpoints can reclaim its frames again.
- Loss of the helper or its output is an incomplete attempt, not a passing verdict. A completed damage finding, or a SQLite corruption error in the helper, blocks application writes before verdict persistence; a failed checkpoint commit cannot turn that finding into an incomplete attempt. EOF on the daemon's private pipe stops an orphaned helper even inside native work. Owner retirement waits for the helper to exit before opening a replacement owner.
- The offline check needs a writable connection, for the reason given under the sweep above. A read-only host would pass a damaged database and delete its copies.

Owner: `platform/daemon/src/db/integrity/migration-verify.ts`, `platform/core/crates/signet-core/src/integrity_ops.rs`, `surfaces/cli/src/lib/offline-migration-verify.ts`.

## Only the owner's own check releases a parked backup

A parked migration verification leaves that state only through `integrity.checkpointResolveParked`, which runs the full check, changes the checkpoint, and writes the audit event in one owner job. No caller supplies a verdict, and the verdict file never releases a backup. When the daemon refuses to start because of the parked backup, the CLI runs the same operation through its offline core host under the workspace lock. A schema from before the owner tables cannot store that result: there the offline command runs the full check itself, writes no audit event, and releases backups by the rule for unfinished upgrades above.

Why: the retained backup is the rollback point for that migration, so a stale or caller-supplied pass must not be able to delete it.

Trap: the owner's reply can be lost after the job commits. Read the checkpoint again before deciding the result, and let a later run finish deleting the backup of a `complete` checkpoint.

Trap: the daemon writes the parked verdict file before the checkpoint, so the CLI must first park a checkpoint that an interruption left running.

Owner: `platform/daemon/src/db/integrity/migration-verify.ts`, `platform/core/crates/signet-core/src/integrity_ops.rs`.

## Telemetry repair stays in the DB owner

Do not restore a second writable database opener for telemetry repair. The retired `dbPath`, `repairWorkerPath`, and `repairRuntimePath` options fail explicitly.

Why: reindexing and its audit event must share the DB owner's transaction and epoch.

Owner: `platform/daemon/src/db/integrity/integrity.ts`.
