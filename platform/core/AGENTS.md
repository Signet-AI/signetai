# Core guidance

`@signet/core` owns shared types, SQLite access, migrations, search, manifests,
and identity primitives consumed by multiple runtimes. Read the owning source,
its consumers, and `web/docs/src/content/docs/architecture.md` or `web/docs/src/content/docs/sources.md` when the change
touches their contracts.

## SQLite and migrations

- Only `crates/signet-core-sqlite` links SQLite (bundled, with sqlite-vec and
  FTS5 statically linked). TypeScript reaches the database through
  `@signet/core-binding` (`binding/`); never open it with `bun:sqlite`,
  `better-sqlite3` or `node:sqlite` in a process that also loads the binding.
  Two SQLite libraries on one file in one process can corrupt it.
- Schema changes are append-only numbered files
  (`crates/signet-core/src/migrations/vNNN_<name>.rs`) registered at the end of
  the newest range file. Use the next contiguous version; do not renumber or
  reuse a shipped version. `up` takes the connection and a `Context` carrying
  the runtime-supplied `now`; core never reads the clock.
- Migration `up` functions need to tolerate the legacy and partially repaired
  schemas they can encounter. Declare verifiable tables and columns in
  `artifacts` so phantom-migration detection can check them.
- Cover a fresh database, a second idempotent run, and a representative upgrade
  or backfill path in `binding/test/migrations`, building earlier states with
  `migrate(path, { targetVersion, now })`. The frozen catalog in
  `schema/reference` must still match. Preserve existing user data, agent
  scope, visibility, and provenance while repairing uniqueness or
  deduplication.

## Shared data behavior

- Keep `agentId`/`agent_id`, project, scope, and visibility aligned in reads,
  writes, joins, uniqueness constraints, FTS synchronization, and derived
  records. Test isolation behavior rather than only checking returned shapes.
- Source-backed records retain stable source identifiers and attribution.
  Deletion and reindexing must not leave unscoped or orphaned derived rows.
- Treat SQLite rows as canonical state. Search indexes, vectors, caches, and
  generated ledgers are derived surfaces and should not become competing
  sources of truth.

## Public package proof

- Keep exports and types compatible with current consumers in the daemon, CLI,
  integrations, and SDK-facing packages. Avoid exporting helpers needed by
  only one internal caller.
- Run focused tests first, then build the binding when its exports or the
  native crates change:

```bash
bun scripts/build-core-binding.ts
bun scripts/run-hermetic-tests.ts platform/core/binding/test/<area>.test.ts
bun scripts/run-hermetic-tests.ts platform/core/binding/test/schema-parity.test.ts
```
