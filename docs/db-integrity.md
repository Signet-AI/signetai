# Database integrity

## Unbounded checks are reported, not run

The background sweep checks large tables with bounded index lookups. Before it uses a lookup, it reads the query plan. An index whose plan needs a temporary sort, or whose seek is not driven by the saved cursor, is recorded as unverified and leaves integrity `degraded`. Each page also runs under a work allowance sized to its rows and key width; a page that exceeds it, or that does not move past the saved position, marks that index unverified. Do not relax either check or report such a sweep as healthy.

Why: an unbounded query holds the DB owner past its slice, and a sweep that skips an index silently would claim coverage it does not have.

Trap: a `SEARCH` plan is not proof of a bounded page. SQLite can seek from a constant in a partial index's `WHERE` (`dup_count > 1`, or each value of `status IN (...)`) and apply the cursor only as a filter, so every page rescans from the start. Page queries walk finite `IN` and OR-equality terms one value at a time, and the gate checks that the cursor column drives the seek.

Owner: `platform/core/crates/signet-core/src/integrity_index.rs`, `platform/core/crates/signet-core/src/integrity_ops.rs`.

## A slice ends at its deadline, even inside one row

Maintenance reads run behind a fence on the database and WAL file handles. Once the slice deadline passes, the next page read fails with `SQLITE_INTERRUPT`, and the step checkpoints. Scan and commit share one deadline with an eighth reserved for the commit, and the owner worker lowers it by the time the job spent queued. A step that lost more than half of its deadline to the queue is refused without touching the checkpoint.

A row chunk keeps the rows it read before the deadline. Row chunks and index pages that run out of time or work are halved, then doubled after a slice that used less than half of its whole budget. A single row, or the smallest index page, that cannot finish in 16 attempts is recorded as unverified, so the sweep still reaches the end. The index lookups of a single row can take several slices: the checkpoint stores the row and how many indexes are done, and a slice that finished at least one of them is not a failed attempt. What these lookups found stays with that row until it is finished or given up. If the row is gone in the next slice, or an older build that does not know the field runs in between, the row starts again and nothing is counted twice. The checkpoint stores the size each stall was counted at, so a stall at a larger size never counts against the smallest one.

An attempt counts only if queue wait took at most 10% of the granted deadline; load on the owner must not degrade a healthy table. The owner worker measures that wait and passes it beside the payload, as `admission` in the call envelope. It is not part of the payload because the payload is the replay identity: the same request must return its first result whatever the queue delay was.

The sweep repairs telemetry indexes one per slice: the slice that finds the damage only records it, each later slice runs one `REINDEX` with its audit event, and a last slice checks the table again. A `REINDEX` that does not fit rolls back and is retried under the same 16-attempt limit, then skipped, and the last check reports the table as failed. Only `PRAGMA integrity_check` clears the recorded damage, whatever the table's size by then. If that check does not fit a slice in 16 attempts, index probes run instead; they cannot see `CHECK` or `NOT NULL` damage, so the table is reported as unverified at best.

A failed check of any table that can switch to index probes, whether by `PRAGMA integrity_check` or by the probes, is also saved in the checkpoint as a finding, and it outlives the sweep. A probe sees only part of the damage, so its messages are added to the finding and never replace it. When a sweep restarts, for any reason including a schema change, each table with a finding starts as unverified, and its turn runs `PRAGMA integrity_check` again before any probe. Only a passing check that covers that table removes the finding. A name or a root page does not identify a table over time: a rename moves the damage to another name, and `auto_vacuum` gives a dropped root page to the next new table. Each finding therefore also stores the schema cookie (`PRAGMA schema_version`). The sweep clears a finding with its own table check only while the cookie is unchanged, which proves that no table was created, dropped, renamed, or vacuumed since. `REINDEX` does not change the cookie, so telemetry repair still recovers by itself. A finding keeps its first cookie when the table fails again, because a new failure says nothing about where the old damage went.

There is one finding per table and at most 64 in all. When the list is full, further tables share one `(other tables)` entry that only a full check clears.

The sweep alone cannot clear a finding whose table has outgrown a slice, or any finding after a schema change. The way out is an operator check: `POST /api/repair/integrity-check` (`integrity.fullCheck`) or a passing `signet repair migration-verify`. Each runs the full `PRAGMA integrity_check` in one owner job with a deadline sized to the database. If the whole database passes, the same job deletes every sweep checkpoint that holds a finding, a failure count, or incomplete coverage, and a new sweep starts from nothing. An index or row that never fits a slice is listed again by that sweep. Deleting the checkpoint keeps its counts, cursor, and findings from disagreeing. If the check fails or does not finish, nothing is cleared, even for a table that is now fixed.

Trap: the owner can commit that deletion after the caller gave up on the reply. The daemon therefore also starts a sweep when a check that was sent to the owner fails or loses its reply. If nothing was committed, the extra sweep only repeats work. A check that never reached the owner starts none.

A new sweep starts with a failure count of zero, which is not evidence that the damage is gone. `/health` therefore keeps a corrupt verdict until the new sweep ends or a full check passes.

Trap: the check reads its replay receipt first, and that table can be the damaged one. A corrupt receipt lookup counts as no receipt, so the check still runs and reports the damage. After SQLite reports corruption inside a transaction, its `COMMIT` fails too, so the lookup and the scan use separate transactions.

The sweep checkpoint key is versioned (`INTEGRITY_SWEEP_CHECKPOINT_KEY`). Builds before it use `database.quick-check`, would read a finding as an ordinary cursor, and would overwrite it. After a downgrade, the older build sweeps under its own key and leaves the findings alone; after the next upgrade, the sweep resumes with them. The current build never resumes from the old key, so the first sweep after an upgrade starts from the beginning. Change the key again whenever an older build could misread the checkpoint.

The sweep does not split the check across slices, because `PRAGMA integrity_check` cannot resume. A sliced imitation would cover less than the check that found the damage.

Trap: a read-only connection cannot run this check. SQLite drops `CHECK` constraints when it parses the schema of a database opened read-only, so `PRAGMA integrity_check` there reports `ok` on a table that violates one. Run it on the owner's writable connection.

The operator full check and the parked verification follow the same rule. `JobWindow` fixes one end time from what queue wait left of the owner job. The scan stops an eighth earlier, at most 5 seconds, to leave time for the write. The write's budget covers the wait for the write lock and the `COMMIT`, not only the statements between them: a budget around the statements alone let a lock wait run `busy_timeout` past the hard deadline.

Why: a slice that outlives the owner's hard deadline retires the owner, and every queued foreground job fails with it.

Trap: a lookup can cost as much as reading the row. SQLite reads a column that is stored after a large value by following that value's overflow chain, so each index on such a column can walk the chain again. On a compact copy the same lookups are much faster, so a copy made with `VACUUM INTO` does not show the problem.

Trap: SQLite's progress handler does not bound `PRAGMA integrity_check`. It counts B-tree pages, not the overflow pages behind them, so one row with a long overflow chain is read to the end without a callback. `sqlite3_interrupt` is polled at the same points.

Trap: the read fence and the owner write fence (`maintenance_io.rs`) both replace the file's method table, and the read fence copies whichever table it finds. A wrapper must therefore keep its own state beside the file, as the owner fence does, and never look it up through `pMethods`. Doing that made the owner's file control call itself forever on the first fenced `PRAGMA`.

Trap: the fence is not installed inside a write transaction, except around the integrity `PRAGMA`, because a failed read there can roll the transaction back. A fenced connection refuses every statement that SQLite does not report as read-only. That covers `BEGIN IMMEDIATE` and any `PRAGMA journal_mode`, even a query: leaving WAL frees the file handle that the fence must restore. Read the journal mode before opening a maintenance budget.

Trap: a new connection has no WAL file handle until its first read, so a fence installed before that read would miss the WAL. Opening a fenced scope outside a transaction therefore reads the database header first. SQLite then keeps the WAL open until the connection closes or its journal mode changes, and the fence refuses the latter. That read counts against the deadline, and it waits for another connection's lock no longer than the deadline. It is not fenced, so recovering a WAL left by a crash is not bounded by the slice.

Owner: `platform/core/crates/signet-core-sqlite/src/read_fence.rs`, `platform/core/crates/signet-core/src/integrity_ops.rs`, `platform/daemon/src/db/owner/db-owner-worker.ts`.

## Only the owner's own check releases a parked backup

A parked migration verification leaves that state only through `integrity.checkpointResolveParked`, which runs the full check, changes the checkpoint, and writes the audit event in one owner job. No caller supplies a verdict. A deadline leaves the checkpoint parked. When the daemon refuses to start because of the parked backup, the CLI runs the same operation through its offline core host under the workspace lock. The daemon writes the parked verdict file before the checkpoint, so the CLI first parks a checkpoint that an interruption left running. The verdict file never releases a backup.

Why: the retained backup is the rollback point for that migration, so a stale or caller-supplied pass must not be able to delete it.

Trap: the owner's reply can be lost after the job commits. Read the checkpoint again before deciding the result, and let a later run finish deleting the backup of a `complete` checkpoint.

Owner: `platform/daemon/src/db/integrity/migration-verify.ts`, `platform/core/crates/signet-core/src/integrity_ops.rs`.

## Telemetry repair ownership

Owner: `platform/daemon/src/db/integrity/integrity.ts`.

The inline `REPAIR_WORKER_SOURCE` and `runKillableTelemetryRepair` repair child
are retired. Do not restore a second writable database opener for telemetry
repair: reindexing and its audit share the DB owner's transaction and epoch.
The retired `dbPath`, `repairWorkerPath`, and `repairRuntimePath` repair options
fail explicitly.
