# Database integrity

## Unbounded checks are reported, not run

The background sweep checks large tables with bounded index lookups. Before it uses a lookup, it reads the query plan. An index whose plan needs a temporary sort, or does not prove that each lookup is bounded, is recorded as unverified and leaves integrity `degraded`. Do not relax that gate or report such a sweep as healthy.

Why: an unbounded query holds the DB owner past its slice, and a sweep that skips an index silently would claim coverage it does not have.

Owner: `platform/core/crates/signet-core/src/integrity_index.rs`, `platform/core/crates/signet-core/src/integrity_ops.rs`.

## Only the owner's own check releases a parked backup

A parked migration verification leaves that state only through `integrity.checkpointResolveParked`, which runs the full check, changes the checkpoint, and writes the audit event in one owner job. No caller supplies a verdict. A deadline leaves the checkpoint parked.

Why: the retained backup is the rollback point for that migration, so a stale or caller-supplied pass must not be able to delete it.

Trap: the owner's reply can be lost after the job commits. Read the checkpoint again before deciding the result, and let a later run finish deleting the backup of a `complete` checkpoint.

Owner: `platform/daemon/src/db/integrity/migration-verify.ts`, `platform/core/crates/signet-core/src/integrity_ops.rs`.

## Telemetry repair ownership

Owner: `platform/daemon/src/db/integrity/integrity.ts`.

The inline `REPAIR_WORKER_SOURCE` and `runKillableTelemetryRepair` repair child
are retired. Do not restore a second writable database opener for telemetry
repair: reindexing and its audit share the DB owner's transaction and epoch.
The retired `dbPath`, `repairWorkerPath`, and `repairRuntimePath` repair options
fail explicitly. The separate read-only integrity checker remains killable.
