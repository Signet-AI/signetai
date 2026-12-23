# Rust core SQLite ownership

The DB owner child holds the workspace file lock and opens the native core connection. It advances the durable owner epoch; writes check that epoch in their transaction. The transitional daemon parent writer joins that epoch under external lock ownership rather than acquiring a second workspace lock or advancing the epoch. On owner replacement it must close and rejoin before admitting writes. Offline maintenance must obtain the file lock and must not race the daemon.

Why: a file lock excludes competing local owners, while the transaction epoch fences stale writers, including the joined parent. The parent writer is transitional debt, not authority to open an independent writer when the owner fails.

Do not mix independently linked SQLite libraries against the same database in one process. Their process-local lock accounting can disagree, and closing a connection in one copy can cancel locks held by the other, risking corruption. See https://www.sqlite.org/howtocorrupt.html#_multiple_links_to_the_same_sqlite and section 2.2.1. Use the core binding for workspace connections, including test fixtures sharing a process.

Before a native integrity check, enter each relevant FTS5 table's read cursor inside the check's existing snapshot and work budget. SQLite's FTS5 integrity callback can otherwise compare cached totals from an earlier read with index pages committed by the joined writer, falsely reporting a checksum mismatch and blocking healthy workspace writes. A one-row cursor refreshes that connection-local state; the subsequent integrity check still reports actual corruption. A fresh connection can hide this defect, so the regression must retain the reader across another admitted connection's commit.

Owner: `platform/core/crates/signet-core-sqlite/src/instance.rs`, `platform/core/crates/signet-core-sqlite/src/storage.rs`, `platform/core/crates/signet-core/src/ordering.rs`, and `platform/daemon/src/db/owner/` (the joined parent writer is `initDbAccessorLite` in `accessor.ts`, opened with `lock: "external"` and `joinEpoch`).
