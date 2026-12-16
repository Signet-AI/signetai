# Database integrity repair ownership

Owner: `platform/daemon/src/db/integrity/integrity.ts`.

The inline `REPAIR_WORKER_SOURCE` and `runKillableTelemetryRepair` repair child
are retired. Do not restore a second writable database opener for telemetry
repair: reindexing and its audit share the DB owner's transaction and epoch.
The retired `dbPath`, `repairWorkerPath`, and `repairRuntimePath` repair options
fail explicitly. The separate read-only integrity checker remains killable.
