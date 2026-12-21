# Classified search must use separate corpora

Owners, all in `platform/core/crates/signet-core/src/`: `isolation_search.rs` decides which
shards a reader searches (`fts_tables`, `admission_filter`, and the vector partition
selection); `isolation_shards.rs` owns projections, partition repair, fences and the
`shards.*` bridge; `isolation_index_profile.rs` decides which projection each embedding
store feeds; `fts_writer.rs` and `compartments.rs` journal and move rows. Schema
installation: `migrations/v177_classifications.rs`; atomic transitions:
`isolation_classifications.rs`. `platform/core/src/compartment-shards.ts` only wraps
these operations for TypeScript callers.

A SQL visibility condition on a shared FTS index does not isolate BM25 scores:
hidden documents still change corpus statistics. A join after a shared vec0 KNN
search is also too late: hidden vectors already consumed the global top-k. Both
can change visible ranks and result counts without returning hidden text.

The base indexes therefore contain only unclassified rows. Each nonempty set of
classifications has its own FTS and vector shards. A read searches the base plus
only the compartments the reader can access and merges scores as-is. Never
replace this with a shared index and a final authorization filter. FTS moves use
conditional old/new triggers; each classification batch commits vector moves,
row labels, and derived copies together. Repair and embedding-profile rotation must
preserve the same partition rather than rebuilding every row into the base.

Because a classified vector lives only in its compartment's shard, a row absent
from the base projection is not necessarily missing. Every "which vectors still
need projecting" check, including the owner's backfill probe, must use the
compartment-aware predicate (`missing_vector_predicate` in `fts_writer.rs`); a
base-only check reports every classified row as missing forever and turns the
backfill into an endless corpus scan.

Each embedding store feeds exactly one projection. `ActiveIndex` in
`isolation_index_profile.rs` derives the pairing from `embedding_index_state`: the
active projection takes the active store and the other projection the other store.
The write path (`sync_embedding_compartment`), search and `index.project` all ask it,
so a corrupt profile fails writes and searches for the same reason, and
`index.project` refuses a sync or reset that would write one store's rows into the
other store's projection. Repair derives its store from the same pairing and
ignores the request's store.

Whether the vector admission projection is ready decides whether recall is
hybrid or keyword-only for every reader. Its readiness is instance maintenance:
`platform/daemon/src/embeddings/vectors/projection-maintenance.ts` runs its
first pass as soon as the DB owner has initialized a writable database, then
every ten seconds. Classifications right after boot wait only for that first
pass, not for the deferred post-ready runtime. A classification fence
never builds, resets, or steps a projection that is not ready; it reports
`waiting-vector-projection` and waits. If an audience-restricted action could
build it, an outsider would see their recall switch from keyword to hybrid at
the moment of a classification they cannot read.

`platform/daemon/src/recall/scope/read-scope.ts` hides matching content immediately while an
apply job is pending or running. Until its batches move those rows, the base
index can still include their BM25 corpus statistics and vec0 top-k candidates.
This temporary ranking-statistics window closes when the job completes; the
steady-state non-interference guarantee does not describe that transition.
If a job exhausts its batch retries after applying an assignment, the read
restriction remains until the classification is retried or removed, rather than
re-exposing unmoved evidence. A failed job no longer holds the agent's queue.

Keyword admission partitions are journaled by schema triggers, not by the
connection wrapper (`installFtsAdmissionTriggers`, installed by migration 190
and re-checked when a writer opens). Offline CLI writers open the database
directly, so a wrapper-only journal would let their rows go silently unindexed.
The triggers record each changed row in `fts_shard_dirty` and its admission
partition in `fts_shard_pending`; readers of that partition fail with
`fts_shard_repair_pending` and the owner's repair worker drains the backlog in
bounded batches after it starts. A migration that rebuilds a keyword source
table must reinstall these triggers. The pending-job lookup they evaluate per row
must stay on `idx_org_jobs_classification_target`; a scan of `org_jobs` makes
every write cost grow with the classification queue.

The same core owner runs an indexed, bounded scan for rows with multiple
published memberships left by the old SQLite null-miss bug. The repair worker
journals those rows and reconstructs their membership from evidence; it never
chooses one conflicting partition as authority. The scan's cursor and completion
live in an `fts_shard_repairs` row keyed `<base>:duplicate_scan`, written in the
same transaction as the batch it covers. An interrupted scan resumes from its
cursor, and a completed scan never reruns, so a database copied from a build
that predates the marker is scanned once. That is sound only while nothing
creates new duplicates. Every journaled write removes all of the row's live
memberships before it admits one, so a write to an affected row also repairs
it. A fence that rebuilds a row enrolls the row's live partition in its cohort,
and publication retires that partition. Code that adds rows to
`fts_shard_repairs` must keep `base` filters on every query of that table.
Classification fences do not run this cross-agent maintenance scan.

The SQLite bundled with Bun 1.4 (3.53.x) fails to compile a write whose
trigger program writes an FTS5 table when two things are true: another
connection changed the schema since this connection last read it, and this
connection has not yet connected that FTS5 table. Connecting it runs FTS5's
config query, which resets the stale schema in the middle of the outer compile,
and the prepare fails with `no such table: <target>` instead of retrying. An
`ALTER TABLE ... ADD COLUMN` migration disconnects every virtual table on the
migrating connection, and FTS shard creation changes the schema at runtime, so
any daemon writer can hit this after an upgrade or after another connection
admits a shard. `withFtsAdmissionWrites` therefore runs a schema-cookie read
before it compiles any write, on every compile entry point the driver exposes
(`exec`, `run`, `prepare`, `query`), and synchronizes every statement execution
method, including statements returned by chained methods such as `as()`. A new
entry point the proxy does not intercept bypasses both. Inside `BEGIN
IMMEDIATE` that read cannot race another writer; an autocommit write keeps a
window between the read and the compile. SQLite 3.54.1 does not reproduce the
failure.

Each synchronized write first reads the connection's data and schema versions to
decide whether the vector admission writers need rebinding. Outside a caller's
transaction the wrapper therefore opens `BEGIN IMMEDIATE`, not a savepoint. A
savepoint starts a deferred transaction, the version read makes it a read
transaction, and SQLite returns `SQLITE_BUSY` at once, without the busy timeout,
when a read transaction tries to write while another connection holds the write
lock. The DB owner and the daemon's joined writer are two such connections, so
under load the denial bookkeeping of a refused request failed with `database is
locked` and the request answered 500. Inside a caller's transaction the wrapper
still uses a savepoint, and a deferred caller transaction that reads before it
writes has the same exposure.

The journal triggers make compiling a keyword write cost more than running
it (about 0.5 ms for a memory insert under Bun 1.4), so the wrapper keeps each
write statement it compiles and hands the same compiled statement to later
`prepare` and `query` calls on that connection. The admission step keeps its
own statements per connection the same way, and so do the classification
lookups that decide a write's compartment. A reused statement still runs
the schema-cookie read first, and SQLite recompiles it from the reloaded schema
when another connection changed it. Bun keeps the previous bindings when a
statement runs with no arguments and `as()` changes the row class of the
statement itself, so such a call uses a statement of its own.

On the accessor's write connection the wrapper compiles its statements outside
the accessor's borrow tracking, so they survive the end of a write callback.
What the caller received is a handle the accessor still ends with the callback;
a retained handle throws afterwards. The cache holds at most 128 statements per
kind, finalizes what it evicts, and finalizes the rest when the connection
closes. Bun resets a statement after `run`, `get`, `all` and `values`, and the
wrapper drains `iterate`, so a kept statement holds no cursor or lock between
callbacks. Bun has no way to clear bindings, and SQLite keeps its own copy of
every bound string, so a kept statement would hold its last arguments until its
next call; a 250 MiB transcript bound by the session write and its admission
insert stayed resident that way. A kept statement whose last call bound more
than 64 KiB is therefore finalized and dropped from the cache after that call,
and the next call compiles it again. Smaller bindings stay; they are
unreachable because a call with no arguments uses a fresh statement.

The migration runner and the CLI's offline writers use raw connections. That
is safe only because no other connection changes the schema while they run.
The daemon migrates on a fresh connection inside the DB owner's `initialize`
job. The owner's own connection is idle behind that serialized job and is
rewrapped afterwards. The CLI's offline writers refuse to run while a daemon
owns the workspace (`vector`, `import`), stop it first (`migrate`), or create
the database before the daemon starts (`setup`). Setup does not itself check
for a daemon that is already running against an existing workspace. A path
that lets a raw writer overlap another schema-changing connection must wrap it.

Each `fts_shard_keys` row owns a virtual table named `<base>__admission_<id>`,
and key ids are reused once the highest key is gone. Removing keys outside
`shards.fts_purge_agent` (`purge_fts_agent_in_tx` in `isolation_shards.rs`)
leaves that table behind, and the next partition that gets the reused id fails
every keyword write with `table ... already exists`. Agent purge
(`platform/daemon/src/agents/identity/removal.ts`) therefore leaves `fts_shard_keys` out
of its generic `agent_id` sweep and drops the agent's partitions through the
owner.

Every distinct admission fingerprint (agent, visibility, project, compartments,
in-flight jobs) creates one of those tables with its FTS5 shadow tables.
SQLite's DDL scans the whole schema, and the new schema makes every cached
statement on the connection recompile, so creating a partition costs time that
grows with the partitions already present: about 2 ms at 500 and 12 ms at 2,500
under Bun 1.4, against 0.6 and 4.5 ms for bare FTS5 tables. A write batch that
introduces N new fingerprints therefore costs O(N²): 2,500 memories in 2,500
distinct projects took 16 s, against 0.6 s in one project. Writes into existing
partitions do not pay it. A fixture that needs many rows should not give each
row its own project unless partition creation is what it measures.
