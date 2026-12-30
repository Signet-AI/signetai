# Classified search must use separate corpora

Owners, all in `platform/core/crates/signet-core/src/`: `isolation_search.rs` decides which
shards a reader searches (`fts_tables`, `admission_filter`, and the vector partition
selection); `isolation_shards.rs` owns projections, partition repair, fences and the
`shards.*` bridge; `isolation_index_profile.rs` decides which projection each embedding
store feeds; `fts_writer.rs` and `compartments.rs` journal and move rows. Schema
installation: `migrations/v177_classifications.rs`; atomic transitions:
`isolation_classifications.rs`. `platform/core/src/compartment-shards.ts` only wraps
these operations for TypeScript callers.
The daemon submits these operations through the DB owner (`db/owner/runtime.ts`
and `embeddings/vectors/projection.ts`).

## Shared indexes leak ranking

A SQL visibility condition on a shared FTS index does not isolate BM25 scores:
hidden documents still change corpus statistics. A join after a shared vec0 KNN
search is also too late: hidden vectors already consumed the global top-k. Both
can change visible ranks and result counts without returning hidden text.

The base indexes therefore hold only unclassified rows. Each nonempty set of
classifications has its own FTS and vector shards. A read searches the base plus
only the compartments the reader can access and merges scores as-is. Never
replace this with a shared index and a final authorization filter. Repair and
embedding-profile rotation must keep the same partition rather than rebuilding
every row into the base.

## A row missing from the base projection may be classified

Because a classified vector lives only in its compartment's shard, a row absent
from the base projection is not necessarily missing. Every "which vectors still
need projecting" check, including the owner's backfill probe, must use the
compartment-aware predicate (`missing_vector_predicate` in `fts_writer.rs`); a
base-only check reports every classified row as missing forever and turns the
backfill into an endless corpus scan.

## Each embedding store feeds one projection

Each embedding store feeds exactly one projection. `ActiveIndex` in
`isolation_index_profile.rs` derives the pairing from `embedding_index_state`: the
active projection takes the active store and the other projection the other store.
The write path (`sync_embedding_compartment`), search and `index.project` all ask it,
so a corrupt profile fails writes and searches for the same reason, and
`index.project` refuses a sync or reset that would write one store's rows into the
other store's projection. Repair derives its store from the same pairing and
ignores the request's store.

## Classification never builds the vector projection

Whether the vector admission projection is ready decides whether recall is
hybrid or keyword-only for every reader. Readiness is instance maintenance:
`platform/daemon/src/embeddings/vectors/projection-maintenance.ts` runs its first
pass once the DB owner has a writable database, then every ten seconds. A
classification fence never builds, resets, or steps a projection that is not
ready; it reports `waiting-vector-projection` and waits. If an
audience-restricted action could build it, an outsider would see their recall
switch from keyword to hybrid at the moment of a classification they cannot
read.

## Pending classifications hide content before rows move

The in-flight read restriction (`inFlightClassification*` in
`platform/core/src/read-scope.ts`, built in
`platform/core/crates/signet-core/src/read_scope.rs`) hides matching content as
soon as an apply job is pending or running. Index isolation between
classifications holds once the job completes and its batches have moved the
rows. While they move, base BM25 statistics and vec0 top-k can still include
unmoved rows. A job that exhausts its batch retries after applying an assignment keeps the read
restriction until the classification is retried or removed, rather than
re-exposing unmoved evidence. It no longer holds the agent’s queue.

## Label pages are not atomic, so reads wait

Relabeling runs in deadline-bound pages, so between publication and the last page
the rows of one job carry mixed labels. `isolation_relabel.rs` refuses reads in
that window, but only for readers entitled to the job's label. Everyone else must
get the same answer as before, so removals and cancellations keep their rows in
the in-flight label set (`read_scope.rs`) until they finish. Refusing an outsider
instead would reveal the job.

The barrier and the unfinished-job index see `running` and `failed` only. A
transition that retries or rearms a job with committed pages (`started_at` set)
must leave it `running`; `pending` would open the barrier until the next worker
turn.

An unfinished job holds reads until something drives it, and a route can lose
the reply to a mutation that committed. `startClassificationResumption`
(`memory/classifications/classifications.ts`) sweeps for undriven jobs at boot,
on an interval and after an unknown outcome. Every driver goes through
`executeClassificationJob`, which admits one per job. A sweep releases a job
that answers `pending` instead of polling it, so a queued job is not failed by
the pending timeout.

The owner belongs to the daemon, not to the pipeline: a pause or an embedding
promotion restarts the pipeline and must not stop it. Its `stop` waits for every
driver, because the DB owner closes next; the daemon shutdown deadline bounds
that wait. Driver turns share four slots, held only while an owner call runs, so
a driver waiting on a queued job cannot block the job it waits for.

Core search and content reads call the check themselves.

The daemon gate and watches cost no owner call while nothing changes. Every DB
owner result carries the latest job event sequence and whether any job is
unfinished (`isolation.relabel_state`). A gate takes its marker from that when
no job is unfinished, and the recheck is skipped while the sequence has not
moved. Otherwise each is one marker read. The skip is only sound because the
insert and update triggers on `org_jobs` record every change that can start a
barrier, and because job rows are written through the owner. Daemon reads that run
their own SQL do not inherit it: they must resolve their scope through
`resolveRouteReadScope` or `resolvePrincipalReadScope`, or call
`gateRelabelRead`, `gateMessageRead`, or `watchRelabel`. A response assembled
from several reads must compare the marker after its last read, because a whole
job can run between two of them. The marker is the latest `org_job_events`
sequence, written by triggers on `org_jobs`; comparing it examines only later
events, with the same target filter as the pending check, so its cost does not
grow with job history. Write paths must stay outside the barrier, or
evidence capture stops while a job runs.

Matching rows against removals costs every admitted row, so persisted and
temporary admission triggers carry that arm only while a removal or cancellation
is unsettled. A transition that makes one unsettled must call
`sync_removal_writers_in_tx` in the same transaction
(`isolation_classifications/jobs.rs`), or outsiders see relabeled rows early. A
stale removal arm only costs time. Temporary writers are not told of the change:
they rebuild because reinstalling the persisted triggers moves `schema_version`.

## Keyword admission is journaled by schema triggers

Keyword admission partitions are journaled by triggers
(`installFtsAdmissionTriggers`, installed by migration 190 and re-checked when a
writer opens), not by the connection wrapper. Offline CLI writers open the
database directly, so a wrapper-only journal would let their rows go silently
unindexed. The triggers record changed rows in `fts_shard_dirty` and their
partition in `fts_shard_pending`; readers of that partition fail with
`fts_shard_repair_pending` until the owner's repair worker drains the backlog in bounded batches.

- A migration that rebuilds a keyword source table must reinstall these triggers.
- The per-row pending-job lookup must stay on `idx_org_jobs_classification_target`.
  A scan of `org_jobs` makes every write cost grow with the classification queue.

## Transcripts stored as rows have one index, journaled by session

`session_transcripts_fts` indexes a session whose text is one value, and
`session_transcript_turns_fts` one whose text is rows (`turn_storage` decides, so
a session is in exactly one). The turn base differs from the others in four ways:

- It has admission partitions only. The table itself stays empty and is the schema
  for its partitions; there are no `__cN` shards. Local readers search the
  partitions too. A second physical copy would double the index work of every
  publish and add nothing: the ranking no longer depends on partition statistics.
- The journal entry of a publish or a relabel is the session, not its rows, so
  either costs the same for one row and for 100,000. In `fts_shard_dirty` and
  `fts_shard_pending_rows` a negative rowid is a session head and a positive one a
  part to remove. The repair worker walks the parts behind
  `turn_indexed_revision` and `turn_indexed_part` on the head. That position is
  only sound because part ids are never reused (`AUTOINCREMENT`) and a part that
  was invisible at its revision never becomes visible later.
- Staged parts are not indexed. Retired and canceled parts are hidden by the
  visibility check in the query and leave the index when cleanup deletes the row.
- Its partitions are contentless, so they cannot be compared with the text. Verify
  one by rebuilding the base.

A long turn without spaces is cut into parts inside a word. The stored parts stay as
they are; `turn_text.rs` decides what the index sees. A word belongs to the part it
starts in, and that part is completed from the following ones, so every word of a
session is indexed once and whole. FTS5's own tokenizer says where a word ends; a
second set of rules would drift from the index. Two cases are left out: a query word
of several tokens (`foo-bar.ts`) is not found where a part boundary separates its
tokens, and more than 32 KiB of nothing but combining marks counts as the end of a word.

Readers do not fail while a session of up to 16 MiB waits for its index work:
`isolation_content/transcript_search.rs` reads the unindexed parts itself, with the
same text and the same tokenizer as the index, so the answer does not change when the
work is done. The limit is on text only: a turn has at least six bytes, which bounds
the number of parts. Above that they get `fts_shard_repair_pending` like readers of
the other bases. A search that names one session, or leaves one out, counts only the text it
asks for. A job that
converts stored sessions to rows must wait for the index to drain before it takes the
next session, so that a normal workspace does not reach this limit.

## Transcript ranking takes its statistics from the reader's sessions

`bm25()` of the two transcript bases cannot be compared: one counts sessions, the
other parts, and a word is rarer among parts. The search therefore takes only the
term frequency from FTS5 and computes the weight of a word from the sessions the
reader may see. The frequency of a word is its sum over the visible parts of a session;
saturation and length damping are applied once, with the length of the session, as for
a whole text. The excerpt comes from the best part. FTS5 does not report a term frequency to SQL, so `signet-core-sqlite/src/phrase_counts.rs`
registers an FTS5 function that does. One query per partition asks for all words of a
prompt at once.

Recall matches the text of a stored transcript copy, not its path: path words such as `transcript`
matched every session.

Common words match most turns, and recall runs for every prompt, so the search must not
do any work per match that reads the turn or its session:

- Index matches are only part ids and counts. Scope and visibility are decided once per
  query, in one SQL statement over the sessions in scope, and a match that is not in its
  result is dropped. A few matches are looked up by id with the same conditions. Do not
  add a check outside that statement.
- That pass stays off the turn text because `idx_session_transcript_turns_revision` ends
  in `id, retired`. `id` must come before `retired`: the drain reads parts in the order
  of revision and id.
- During a relabel a part can be found both unindexed and in its old partition, so
  matches are made unique by part before they are counted.
- An index on an expression has no text affinity. Joining
  `idx_memory_artifacts_transcript_session` with a column needs `+column`; without it
  SQLite silently uses only the agent and reads every artifact for every candidate.

`signet-core-sqlite/tests/vector_shard_plan.rs` holds these query plans.

## Deleted words leave the turn index in a separate step

FTS5 can rewrite segments while entries are deleted (`deletemerge`). With varied text that
made a purge of 250 MB take two minutes, so partitions of `session_transcript_turns_fts` are
created with it off, and the maintenance worker merges before it returns free pages
(`forget_deleted_words` in `fts_writer.rs`). Nothing records that work is due: the structure
record of a partition (`_data`, id 10) lists the tombstone pages of each segment, and the
step ends when there are none.

- `'merge'` with a negative number starts over whenever a write has added a segment, so
  alone it need not end. A started merge is continued with the positive form, which needs
  `usermerge=2` to get past small segments in lower levels.
- FTS5 checks the page limit of a merge only when it writes a page. Where little text is
  left, one call would read the whole deleted index, so a small partition is emptied and
  indexed again from its member rows instead.
- One deleted turn in the oldest segment costs a rewrite of the whole partition, at most once
  per cycle.

## Duplicate memberships are repaired once, from evidence

Rows with more than one published membership, left by an old SQLite null-miss
bug, are found by a bounded scan whose cursor and completion live in the
`fts_shard_repairs` row keyed `<base>:duplicate_scan`, written in the same
transaction as the batch it covers. An interrupted scan resumes at its cursor;
classification fences never run this cross-agent maintenance scan. The repair worker rebuilds membership from
evidence and never picks one conflicting partition as authority. A completed
scan never reruns, which is sound only while nothing creates new duplicates:
every journaled write removes all of a row's live memberships before admitting
one, and a fence that rebuilds a row enrolls and then retires its live
partition. Code that adds rows to `fts_shard_repairs` must keep `base` filters on
every query of that table.

## FTS5 trigger writes fail on a stale schema in SQLite 3.53

The bundled SQLite (3.53.x; see `docs/sqlite-query-compatibility.md`) fails to
compile a write whose trigger program writes an FTS5 table when another
connection changed the schema since this connection last read it and this
connection has not yet connected that FTS5 table. Connecting it runs FTS5's
config query, which resets the stale schema mid-compile, and the prepare fails
with `no such table: <target>` instead of retrying. `ALTER TABLE ... ADD COLUMN`
migrations and runtime shard creation both change the schema, so any daemon
writer can hit this after an upgrade or after another connection admits a
shard.

`withFtsAdmissionWrites` therefore reads the schema before it compiles any write
on every compile entry point (`exec`, `run`, `prepare`, `query`) and synchronizes
admission on execution, including statements returned by chained methods. A
new entry point the proxy does not intercept bypasses both. SQLite 3.54.1 does
not reproduce the stale-schema failure.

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

The DB owner bypasses the wrapper for temporary-table writes, using a local
savepoint (`writeTemporary`) without taking the main database write lock.

## Write statements are cached per connection, with bounded bindings

The journal triggers make compiling a keyword write cost more than running it,
so the wrapper keeps each compiled write statement per connection (at most 128,
finalized on eviction and on close) and drains `iterate`, so a kept statement
holds no cursor or lock between callbacks. The admission statements and
classification lookups also reuse statements per connection. The core binding's `Statement`
(`platform/core/binding/index.ts`) follows Bun's API: a call with no arguments
reuses the previous bindings, and `as()` changes the row class of the statement
itself. Such calls therefore get a statement of their own.

A kept statement holds its last bound values until its next call. A statement
whose last call bound more than 64 KiB is finalized and dropped from the cache
after that call, so a large transcript binding does not stay resident.

On the accessor's write connection the wrapper compiles outside the accessor's
borrow tracking, so cached statements survive a write callback. The handle the
caller received still ends with the callback and throws if retained.

## Raw writers must not overlap a schema-changing connection

The migration runner and the CLI's offline writers use unwrapped connections.
That is safe only because no other connection changes the schema while they
run. The daemon migrates inside the DB owner's serialized `initialize` job and
wraps the owner connection afterwards
(`platform/daemon/src/db/owner/db-owner-worker.ts`). A path that lets a raw
writer overlap another schema-changing connection must wrap it.

## Admission tables must be dropped through the owner

Each `fts_shard_keys` row owns a virtual table named `<base>__admission_<id>`,
and key ids are reused once the highest key is gone. Removing keys outside
`shards.fts_purge_agent` (`purge_fts_agent_in_tx` in `isolation_shards.rs`)
leaves that table behind, and the next partition that gets the reused id fails
every keyword write with `table ... already exists`. Agent purge
(`platform/daemon/src/agents/identity/removal.ts`) therefore leaves `fts_shard_keys` out
of its generic `agent_id` sweep and drops the agent's partitions through the
owner.

## Creating partitions gets slower as partitions accumulate

Every distinct admission fingerprint (agent, visibility, project, compartments,
in-flight jobs) creates one admission table plus its FTS5 shadow tables. DDL
scans the whole schema and makes every cached statement on the connection
recompile, so creating a partition costs time that grows with the partitions
already present, and a batch that introduces N new fingerprints costs O(N²). In the Bun 1.4
measurement, 2,500 memories in distinct projects took 16 s versus 0.6 s in
one project.
Writes into existing partitions do not pay it. A test fixture that needs many
rows should not give each row its own project unless partition creation is what
it measures.
