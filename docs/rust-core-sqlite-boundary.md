# Rust core SQLite ownership

The DB owner child holds the workspace file lock and opens the native core connection. It advances the durable owner epoch; writes check that epoch in their transaction. The transitional daemon parent writer joins that epoch under external lock ownership rather than acquiring a second workspace lock or advancing the epoch. On owner replacement it must close and rejoin before admitting writes. Offline maintenance must obtain the file lock and must not race the daemon.

Why: a file lock excludes competing local owners, while the transaction epoch fences stale writers, including the joined parent. The parent writer is transitional debt, not authority to open an independent writer when the owner fails.

Do not mix independently linked SQLite libraries against the same database in one process. Their process-local lock accounting can disagree, and closing a connection in one copy can cancel locks held by the other, risking corruption. See https://www.sqlite.org/howtocorrupt.html#_multiple_links_to_the_same_sqlite and section 2.2.1. Use the core binding for workspace connections, including test fixtures sharing a process.

Before a native integrity check, enter each relevant FTS5 table's read cursor inside the check's existing snapshot and work budget. SQLite's FTS5 integrity callback can otherwise compare cached totals from an earlier read with index pages committed by the joined writer, falsely reporting a checksum mismatch and blocking healthy workspace writes. A one-row cursor refreshes that connection-local state; the subsequent integrity check still reports actual corruption. A fresh connection can hide this defect, so the regression must retain the reader across another admitted connection's commit.

Owner: `platform/core/crates/signet-core-sqlite/src/instance.rs`, `platform/core/crates/signet-core-sqlite/src/storage.rs`, `platform/core/crates/signet-core/src/ordering.rs`, and `platform/daemon/src/db/owner/`.

## Reader scope resolution is cached against the authority version

`resolve_reader_in_tx` keeps a small process-wide LRU of resolved reader scopes, keyed by database file and the full reader input without `now`. An entry is served only when the `authority_version` row and `PRAGMA schema_version`, read inside the caller's transaction, equal the values it was resolved under, and `now` is still inside the validity window of every expiry the resolution compared (sessions, keys, ancestors, ceilings, the legacy key deadline). Migration 201 installs insert, delete and column-filtered update triggers that move the version on the tables and columns resolution reads. The list was derived by running the binding and owner suites with every resolution statement recorded and asking SQLite's authorizer which columns each statement reads; access tracking (`last_used_at`, `last_seen_at`, `updated_at`), job progress and content writes do not move it. The version is a random value, not a counter, so a rolled-back transaction, a restored backup or another database at the same path cannot repeat a version with different authority behind it.

Why: every scoped statement resolves its reader, and each search's own access-tracking write moved every connection's `data_version`, so a data-version fence re-resolved on every request.

Traps: a change that makes resolution read a new table or column must ship a migration adding it to the triggers, and a new expiry check must go through `expired_in`. A migration that rebuilds one of these tables drops its triggers. Migration 201 verifies its triggers by name and normalized SQL and its version row, so the runner re-runs it whenever a trigger is missing, has another body or sits on another table, or the row is gone, including after it repairs a dropped authority table; the re-run drops and re-creates every trigger and inserts a fresh random version. The cache refuses to serve or store while a trigger is missing or differs, checked once per database and schema version, and without the row it resolves uncached. `scope-cache.test.ts` fails when the triggers on a fresh database stop matching its table list, and `201-authority-version.test.ts` drops each authority table, rewrites a trigger and deletes the row, and checks that repair restores each.

A later migration that renames or drops a column referenced by a migration-201 authority trigger must also re-create the affected triggers, because the 201 repair re-creates them from 201's definitions.

Owner: `platform/core/crates/signet-core/src/scope_cache.rs` and `migrations/v201_authority_version.rs`.
