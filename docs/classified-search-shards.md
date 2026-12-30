# Classified search must use separate corpora

Rust files named without a path are in `platform/core/crates/signet-core/src/`.

## Shared indexes leak ranking

The base indexes hold only unclassified rows. Each nonempty set of classifications has its own FTS and vector shards. A read searches the base plus only the compartments the reader can access and merges scores as-is. Never replace this with a shared index and a final authorization filter. Repair and embedding-profile rotation must keep the same partition rather than rebuild every row into the base.

Why: a visibility condition on a shared FTS index does not isolate BM25 scores, because hidden documents still change corpus statistics. A join after a shared vec0 KNN search is too late, because hidden vectors already consumed the global top-k. Both change visible ranks and result counts without returning hidden text.

Trap: a row absent from the base projection may be classified, not missing. Every "which vectors still need projecting" check must use `missing_vector_predicate`. A base-only check reports classified rows as missing forever and turns the backfill into an endless corpus scan.

Owner: `isolation_search.rs`, `isolation_shards.rs`, `fts_writer.rs`.

## Each embedding store feeds one projection

`ActiveIndex` derives the pairing from `embedding_index_state`. Writes, search, `index.project`, and repair must all ask it, and repair ignores the store named in the request.

Why: a corrupt profile must fail writes and searches for the same reason, and a sync or reset must not write one store's rows into the other store's projection.

Owner: `isolation_index_profile.rs`.

## Classification never builds the vector projection

A classification fence never builds, resets, or steps a projection that is not ready. It reports `waiting-vector-projection` and waits for instance maintenance.

Why: readiness decides whether recall is hybrid or keyword-only for every reader. If an audience-restricted action could build the projection, an outsider would see their recall change at the moment of a classification they cannot read.

Owner: `platform/daemon/src/embeddings/vectors/projection-maintenance.ts`, `isolation_classifications.rs`.

## Pending classifications hide content before rows move

The in-flight read restriction hides matching content as soon as an apply job is pending or running. A job that exhausts its retries after applying an assignment keeps the restriction until the classification is retried or removed.

Why: rows move in batches, so content would stay readable under its old label until the job reached it.

Owner: `read_scope.rs`, `platform/core/src/read-scope.ts`.

## Label pages are not atomic, so reads wait

Relabeling runs in deadline-bound pages, so the rows of one job carry mixed labels until the last page. Reads are refused in that window, but only for readers entitled to the job's label. Removals and cancellations instead keep their rows in the in-flight label set until they finish. Write paths must stay outside the barrier.

Why: refusing an outsider would reveal the job, and blocking writes would stop evidence capture while a job runs.

Traps:

- The barrier sees `running` and `failed` jobs only. A transition that retries or rearms a job with committed pages (`started_at` set) must leave it `running`; `pending` would open the barrier until the next worker turn.
- Daemon reads that run their own SQL must resolve their scope through `resolveRouteReadScope` or `resolvePrincipalReadScope`, or call `gateRelabelRead`, `gateMessageRead`, or `watchRelabel`. A response assembled from several reads must compare the marker after its last read, because a whole job can run between two of them.
- The daemon skips the marker read when the DB owner's job event sequence is unchanged. That is sound only while triggers on `org_jobs` record every change that can start a barrier and job rows are written through the owner.
- A transition that makes a removal or cancellation unsettled must call `sync_removal_writers_in_tx` in the same transaction, because admission triggers match rows against removals only while one is unsettled.
- An unfinished job holds reads until something drives it, and a route can lose the reply to a mutation that committed. `startClassificationResumption` sweeps for such jobs. It belongs to the daemon, not to the pipeline, which restarts on a pause or an embedding promotion. A sweep must release a `pending` job instead of polling it, or the pending timeout fails a job that is only queued.

Owner: `isolation_relabel.rs`, `isolation_classifications/jobs.rs`, `platform/daemon/src/recall/scope/read-scope.ts`, `platform/daemon/src/memory/classifications/classifications.ts`.

## Keyword admission is journaled by schema triggers

Triggers, not the connection wrapper, record changed rows. Readers of a dirty partition fail with `fts_shard_repair_pending` until the owner's repair worker drains it.

Why: offline CLI writers open the database directly, so a wrapper-only journal would leave their rows silently unindexed.

Traps:

- A migration that rebuilds a keyword source table must reinstall these triggers.
- The per-row pending-job lookup must stay on `idx_org_jobs_classification_target`. A scan of `org_jobs` makes every write cost grow with the classification queue.

Owner: `compartments.rs`, `platform/core/binding/compartments.ts`.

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

A bounded, resumable scan finds rows with more than one published membership, left by an old SQLite null-miss bug. Repair rebuilds membership from evidence and never picks one conflicting partition as authority. Classification fences never run this cross-agent scan.

Trap: a completed scan never reruns, which is sound only while nothing creates new duplicates. Every journaled write must remove all of a row's live memberships before it admits one.

Trap: the scan's cursor shares the `fts_shard_repairs` table, so every query of it must filter by `base` or `job_id`.

Owner: `fts_writer.rs`.

## FTS5 trigger writes fail on a stale schema in SQLite 3.53

`withFtsAdmissionWrites` reads the schema before it compiles any write. A new compile entry point that the proxy does not intercept bypasses this and admission synchronization.

Why: the bundled SQLite (see `docs/sqlite-query-compatibility.md`) fails to compile a write whose trigger writes an FTS5 table when another connection changed the schema and this connection has not yet connected that FTS5 table. The error is `no such table: <target>`. Column migrations and runtime shard creation both change the schema, so any daemon writer can hit this. SQLite 3.54.1 does not reproduce it.

Trap: outside a caller's transaction the wrapper must open `BEGIN IMMEDIATE`, not a savepoint. It reads the data and schema versions first, and SQLite returns `SQLITE_BUSY` at once, without the busy timeout, when a read transaction tries to write while another connection holds the write lock. A deferred caller transaction that reads before it writes has the same exposure.

Owner: `platform/core/src/compartment-shards.ts`.

## Cached write statements must not share bindings

The wrapper caches compiled write statements per connection, because the journal triggers make compiling a keyword write cost more than running it.

Trap: the binding's `Statement` follows Bun's API. A call with no arguments reuses the previous bindings, and `as()` changes the row class of the statement itself. Such calls need a statement of their own.

Trap: a cached statement holds its last bound values, so one that bound a large value must be dropped after the call, or a transcript stays resident.

Owner: `platform/core/src/compartment-shards.ts`, `platform/core/binding/index.ts`.

## Raw writers must not overlap a schema-changing connection

The migration runner and the CLI's offline writers use unwrapped connections. A path that lets a raw writer overlap another schema-changing connection must wrap it.

Why: unwrapped connections are safe only because no other connection changes the schema while they run. The daemon migrates inside the DB owner's serialized `initialize` job and wraps the owner connection afterwards.

Owner: `platform/daemon/src/db/owner/db-owner-worker.ts`.

## Admission tables must be dropped through the owner

Remove `fts_shard_keys` rows only through `shards.fts_purge_agent`. Agent purge leaves that table out of its generic `agent_id` sweep.

Why: each key owns a virtual table named `<base>__admission_<id>`, and key ids are reused. Deleting only the key leaves the table behind, and the next partition with that id fails every keyword write with `table ... already exists`.

Owner: `isolation_shards.rs`, `platform/daemon/src/agents/identity/removal.ts`.

## Deletion triggers run once per row, so their plans must not depend on statistics

A daemon that boots with small tables keeps those statistics while the tables
grow. With them, or with none, SQLite answers `agent_id=old.agent_id AND
id IN (...)` by walking every row of the agent, and joins
`fts_shard_members` by scanning it. That turns deleting N rows into N² work;
an agent purge then exhausts the owner's work budget and reports
`purge_incomplete`. The unary plus on `agent_id` and `derived_kind`, the
`CROSS JOIN` order, and the `WHEN EXISTS` guard on the `*_evidence_purge`
triggers keep each lookup on its key. They look redundant and are not: check a
change with an agent that owns about 10,000 rows, with and without `ANALYZE`.

Owner: `fts_pending_rows_sql` in `compartments.rs` and
`install_evidence_purge_lifecycle` in `migrations/v177_classifications.rs`.

## Creating partitions gets slower as partitions accumulate

Every distinct admission fingerprint (agent, visibility, project, compartments, in-flight jobs) creates one admission table plus its FTS5 shadow tables. A test fixture that needs many rows should not give each row its own project unless partition creation is what it measures.

Why: DDL scans the whole schema and makes cached statements recompile, so a batch that introduces N new fingerprints costs O(N²). Writes into existing partitions do not pay it.

Owner: `isolation_shards.rs`.
