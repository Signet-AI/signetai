---
title: "Additional route inventory"
description: "Support, dashboard, repair, marketplace, and runtime routes not expanded in the main API reference."
---

Support, dashboard, repair, marketplace, and runtime routes not expanded in the main API reference.

[Back to HTTP API overview](/api/).

## Local core maintenance

`POST /api/maintenance/core` accepts `{ "op": "offline.inspect", "payload": { "scope": { "kind": "workspaceBackup" }, "includeMemoryCount": true } }` and returns the operation's generated response. It requires administrator authorization over the local Unix socket or a direct loopback peer with a loopback Host. Remote administrator sessions and forwarded requests are refused. In a claimed organization, the signed-in user must also be the organization owner (`claimed_by`); administrator role alone does not grant workspace backup authority. The daemon derives the maintenance principal from authentication and transport; payload identities do not grant authority. Claimed-organization exports in every scope, including `agent` and `workspaceBackup`, apply the authenticated owner's classification audience, including pending classification changes, to memories, entities, and both relation endpoints. They are not full-workspace backups: `offline.exportOpen` returns `audienceScoped: true`, recorded in the portable manifest. The route replaces caller-supplied audience identity; personal and unclaimed workspaces retain full export behavior. A claimed organization's agent-scoped export additionally omits other users' non-global memories, even if the owner can read them. Claimed-owner export requires a signed-in session over direct loopback: the host socket resolves to an OS principal without a `userId`, so it cannot authorize that export. Internal CLI telemetry quarantines invalid queue rows from delivery and deletes them at the next enqueue.

The allowlist is `offline.inspect`, `offline.vectorInspect`, `storage.snapshot`, `offline.exportOpen`, `offline.exportPage`, `offline.exportClose`, and the internal CLI telemetry operations `telemetry.cliEnqueue`, `telemetry.cliClaim`, and `telemetry.cliFinish`. Import and mutating vector migration remain offline-only. An unavailable owner returns a structured error; the daemon does not open another workspace writer.

Import resources are offline-only: `offline.importOpen`, `offline.importChunk`, `offline.importCommit`, and `offline.importAbort` hold one atomic transaction under the workspace lock. Successful chunks renew a five-minute idle timeout; the hard lifetime is six hours from open. Both native admission and the offline host's cleanup timer enforce these limits. Commit is the durable acknowledgment; abort, failure, expiry, and process termination roll back provisional chunks. Unrelated calls during an open import return a structured rejection without aborting it.

Snapshot requests omit `destination`. In a claimed organization, `storage.snapshot` is host-only: it requires the host-private Unix socket with the daemon user's peer UID and a local OS principal, never a session credential. Run the CLI on the instance host; dashboard sessions cannot request a physical backup. If a private socket is unavailable, stop the daemon explicitly and use an offline workspace snapshot instead. The daemon also replaces caller-supplied `freeBytes` with the destination filesystem's available space. The native binding requires `freeBytes` and admits the larger of physical database size and logical page size, plus the live WAL and a 16 MiB margin, before creating an artifact. The daemon allocates a new file below the workspace's `backups/core` directory and returns `snapshotPath` only after native verification. Files are private (`0600` on Unix); `backups/core` is repaired to `0700` even when it already exists. Arbitrary server paths are rejected. The native copy and verification share a maximum 30-second deadline and a 1 GiB size limit; a failed copy leaves no partial artifact.

`DELETE /api/maintenance/core/snapshots/:id` releases a successful allocation, where `id` is the UUID filename without `.db`. It requires the same authenticated maintenance principal that allocated it, accepts no filesystem path, and returns `{ "released": true }` after removal. An unknown or foreign allocation returns `403`; filesystem cleanup failures return `503` and keep the allocation available for retry. The CLI releases on host close after its copy succeeds or fails. Up to 64 allocations can be outstanding. Allocations expire five minutes after the completed snapshot becomes available or its last successful `POST /api/maintenance/core/snapshots/:id` renewal. Renewal requires the allocating principal and returns `{ "renewed": true }`; expired renewal or release returns `409 SNAPSHOT_EXPIRED`. Expiry receipts remain principal-bound for six hours in the current daemon process; unknown IDs, foreign principals, and receipts lost on restart still return `403`. At most 4,096 live allocations and expiry receipts are retained together; receipt exhaustion refuses new allocations until retention expires. Renewals never extend the six-hour ceiling from snapshot completion. A failed renewal warns with its allocation ID without skipping other allocations. Releasing an already reclaimed snapshot warns without invalidating a completed client copy. The CLI renews while asynchronously copying and releases afterward, so creation and an active copy do not consume an absolute five-minute lifetime. Abandoned allocations release their slots even if a crashed client never closes its host. The daemon records each allocation before creating its database; restart cleanup removes only those recorded allocations, not arbitrary UUID-named files. A malformed record or cleanup failure is logged and skipped without disabling inspection, telemetry, export, or later snapshot attempts. Workspace snapshots never include `backups/core`.

Inspection returns `current`, `schemaKind`, `userVersion`, `latestVersion`, and the requested memory count. Asking for a count when `memories` is absent is an error, not `0`. The route returns structured `{ "error": { "code", "message" } }` failures: invalid bodies or exceeded request limits return `400`, denied operations or principals return `403`, and unavailable owner or native operation failures return `503`. Payloads are limited to 16 MiB.

Export opens return a scope- and client-bound snapshot token with a five-minute idle timeout and a six-hour hard lifetime. Each successful page renews the idle timeout, never the hard deadline. Send a fresh `clientNonce` (1–128 bytes) for each CLI invocation and carry the same nonce on open, page, and close. The CLI host supplies it automatically. One snapshot per invocation and up to four per principal can be open; concurrency exhaustion returns retryable `429` with `Retry-After: 1`. Omitting the nonce retains one legacy invocation slot, not a separate principal. Pages use a dedicated read-only transaction pinned at open, so every page sees the same database version without copying a database file. Online export requires WAL mode; offline exports also support rollback journals while the host holds the core workspace lock. Agent-scoped exports contain only memories of the requested visibility, project, and session; entities and relations lack visibility provenance and are exported only in an authorized `workspaceBackup`.

Close is idempotent until owner restart. Expired snapshots return `SNAPSHOT_EXPIRED`; well-formed tokens from another owner generation return `RESTART_REQUIRED`, so start a new export. Unknown, foreign-scope, foreign-principal, or wrong-invocation tokens return `400 INVALID_REQUEST` with `unknown export token`. Close rolls back the read transaction and closes its connection. The owner's 500 ms expiry sweep releases idle readers after five minutes even without another request; active bounded pages defer the sweep. There is no export scratch directory, physical-copy verification, or temporary-byte admission. Export readers can delay WAL checkpoint progress; routine checkpoints are nonblocking and report incomplete progress, while writes remain available. Closing or expiring the reader lets later checkpoints reclaim the WAL. Page row, byte, work, and deadline limits apply, with no total record or bundle-byte cap; export pages accept up to 10,000 rows with a normal 1 MiB encoded-byte budget (`maxExportPageRows` in maintenance capabilities). A page may contain one larger record up to `maxPortableRecordBytes` (16 MiB minus 64 KiB); the importer applies the same record ceiling. Oversize and malformed records fail with the table and row identity. Failures never claim a partial export is complete.

## Additional Route Inventory

The sections above document the primary public contracts. The daemon also
exposes these support, dashboard, repair, marketplace, and runtime routes.
This inventory records additional registered route paths. Dynamic handlers are
expanded only when their finite actions are explicit in source; this is not a
generated runtime route dump.

| Method | Path | Source |
|--------|------|--------|
| POST | `/api/maintenance/core` | platform/daemon/src/http/routes/core-maintenance.ts |
| POST | `/api/maintenance/core/snapshots/:id` | platform/daemon/src/http/routes/core-maintenance.ts |
| DELETE | `/api/maintenance/core/snapshots/:id` | platform/daemon/src/http/routes/core-maintenance.ts |
| GET | `/api/changelog` | platform/daemon/src/http/routes/changelog.ts |
| GET | `/api/roadmap` | platform/daemon/src/http/routes/changelog.ts |
| GET | `/api/readme` | platform/daemon/src/http/routes/changelog.ts |
| GET | `/health/live` | platform/daemon/src/http/routes/health.ts |
| GET | `/health/ready` | platform/daemon/src/http/routes/health.ts |
| GET | `/api/mode` | platform/daemon/src/http/routes/health.ts |
| POST | `/api/connectors/resync` | platform/daemon/src/http/routes/connectors-routes.ts |
| GET | `/api/graphiq/status` | platform/daemon/src/http/routes/graphiq-routes.ts |
| POST | `/api/graphiq/install` | platform/daemon/src/http/routes/graphiq-routes.ts |
| POST | `/api/graphiq/update` | platform/daemon/src/http/routes/graphiq-routes.ts |
| POST | `/api/graphiq/uninstall` | platform/daemon/src/http/routes/graphiq-routes.ts |
| POST | `/api/graphiq/index` | platform/daemon/src/http/routes/graphiq-routes.ts |
| POST | `/api/hooks/notifications` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/cross-agent/presence` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/cross-agent/presence` | platform/daemon/src/http/routes/hooks-routes.ts |
| DELETE | `/api/cross-agent/presence/:sessionKey` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/cross-agent/sessions/:sessionKey/context` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/cross-agent/messages` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/cross-agent/messages` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/cross-agent/messages/:messageId/ack` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/cross-agent/messages/:messageId/retry` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/cross-agent/stream` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/cross-agent/wake` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/cross-agent/wake/release` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/board/topics` | platform/daemon/src/http/routes/board-routes.ts |
| POST | `/api/board/topics` | platform/daemon/src/http/routes/board-routes.ts |
| GET | `/api/board/threads` | platform/daemon/src/http/routes/board-routes.ts |
| POST | `/api/board/threads` | platform/daemon/src/http/routes/board-routes.ts |
| GET | `/api/board/threads/:threadId` | platform/daemon/src/http/routes/board-routes.ts |
| PATCH | `/api/board/threads/:threadId` | platform/daemon/src/http/routes/board-routes.ts |
| DELETE | `/api/board/threads/:threadId` | platform/daemon/src/http/routes/board-routes.ts |
| POST | `/api/board/threads/:threadId/posts` | platform/daemon/src/http/routes/board-routes.ts |
| POST | `/api/board/threads/:threadId/read` | platform/daemon/src/http/routes/board-routes.ts |
| GET | `/api/board/stream` | platform/daemon/src/http/routes/board-routes.ts |
| POST | `/api/synthesis/trigger` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/synthesis/status` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/sources` | platform/daemon/src/http/routes/sources-routes.ts |
| POST | `/api/sources/pick-directory` | platform/daemon/src/http/routes/sources-routes.ts |
| POST | `/api/sources/pick-files` | platform/daemon/src/http/routes/sources-routes.ts (loopback-only; returns local paths for a subsequent paths-based import) |
| POST | `/api/sources/obsidian` | platform/daemon/src/http/routes/sources-routes.ts |
| POST | `/api/sources/discord` | platform/daemon/src/http/routes/sources-routes.ts |
| POST | `/api/sources/import` | platform/daemon/src/http/routes/import-routes.ts |
| POST | `/api/sources/web` | platform/daemon/src/http/routes/sources-routes.ts |
| GET | `/api/sources/:sourceId/health` | platform/daemon/src/http/routes/sources-routes.ts |
| GET | `/api/sources/:sourceId/snapshot` | platform/daemon/src/http/routes/sources-routes.ts |
| POST | `/api/sources/:sourceId/snapshot/import` | platform/daemon/src/http/routes/sources-routes.ts |
| DELETE | `/api/sources/:sourceId` | platform/daemon/src/http/routes/sources-routes.ts |
| GET | `/api/knowledge/entities` | platform/daemon/src/http/routes/knowledge-routes.ts |
| POST | `/api/knowledge/entities/:id/pin` | platform/daemon/src/http/routes/knowledge-routes.ts |
| DELETE | `/api/knowledge/entities/:id/pin` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/entities/pinned` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/entities/health` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/entities/:id` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/entities/:id/aspects` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/entities/:id/aspects/:aspectId/attributes` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/entities/:id/dependencies` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/stats` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/communities` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/traversal/status` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/knowledge/constellation` | platform/daemon/src/http/routes/knowledge-routes.ts |
| POST | `/api/knowledge/expand` | platform/daemon/src/http/routes/knowledge-routes.ts |
| POST | `/api/knowledge/expand/session` | platform/daemon/src/http/routes/knowledge-routes.ts |
| POST | `/api/graph/impact` | platform/daemon/src/http/routes/knowledge-routes.ts |
| GET | `/api/ontology/claims/versions` | platform/daemon/src/http/routes/ontology-routes.ts |
| GET | `/api/ontology/claims/explain` | platform/daemon/src/http/routes/ontology-routes.ts |
| GET | `/api/ontology/claims/version` | platform/daemon/src/http/routes/ontology-routes.ts |
| POST | `/api/ontology/operations/apply` | platform/daemon/src/http/routes/ontology-routes.ts |
| POST | `/api/ontology/operations/batch` | platform/daemon/src/http/routes/ontology-routes.ts |
| POST | `/api/ontology/proposals/repair/merge-plan` | platform/daemon/src/http/routes/ontology-routes.ts |
| GET | `/api/marketplace/reviews` | platform/daemon/src/http/routes/marketplace-reviews.ts |
| POST | `/api/marketplace/reviews` | platform/daemon/src/http/routes/marketplace-reviews.ts |
| PATCH | `/api/marketplace/reviews/config` | platform/daemon/src/http/routes/marketplace-reviews.ts |
| PATCH | `/api/marketplace/reviews/:id` | platform/daemon/src/http/routes/marketplace-reviews.ts |
| DELETE | `/api/marketplace/reviews/:id` | platform/daemon/src/http/routes/marketplace-reviews.ts |
| GET | `/api/marketplace/reviews/config` | platform/daemon/src/http/routes/marketplace-reviews.ts |
| POST | `/api/marketplace/reviews/sync` | platform/daemon/src/http/routes/marketplace-reviews.ts |
| GET | `/api/memories/most-used` | platform/daemon/src/http/routes/memory-routes.ts |
| GET | `/api/memory/timeline` | platform/daemon/src/http/routes/memory-routes.ts |
| GET | `/api/memory/review-queue` | platform/daemon/src/http/routes/memory-routes.ts |
| GET | `/api/memory/jobs/:id` | platform/daemon/src/http/routes/memory-routes.ts |
| POST | `/api/memory/feedback` | platform/daemon/src/http/routes/memory-routes.ts |
| GET | `/api/home/greeting` | platform/daemon/src/http/routes/pipeline-routes.ts |
| GET | `/api/reflections/today` | platform/daemon/src/http/routes/reflection-routes.ts |
| GET | `/api/reflections` | platform/daemon/src/http/routes/reflection-routes.ts |
| POST | `/api/reflections/generate` | platform/daemon/src/http/routes/reflection-routes.ts |
| POST | `/api/reflections/:id/answer` | platform/daemon/src/http/routes/reflection-routes.ts |
| GET | `/api/diagnostics/database/schema` | platform/daemon/src/http/routes/database-diagnostics.ts |
| GET | `/api/diagnostics/database/tables/:table/sample` | platform/daemon/src/http/routes/database-diagnostics.ts |
| POST | `/api/diagnostics/openclaw/heartbeat` | platform/daemon/src/http/routes/pipeline-routes.ts |
| GET | `/api/diagnostics/openclaw` | platform/daemon/src/http/routes/pipeline-routes.ts |
| GET | `/api/diagnostics/transcripts` | platform/daemon/src/http/routes/pipeline-routes.ts |
| GET | `/api/diagnostics/workloads` | platform/daemon/src/http/routes/pipeline-routes.ts |
| GET | `/api/pipeline/models` | platform/daemon/src/http/routes/pipeline-routes.ts |
| GET | `/api/pipeline/models/by-provider` | platform/daemon/src/http/routes/pipeline-routes.ts |
| POST | `/api/pipeline/models/refresh` | platform/daemon/src/http/routes/pipeline-routes.ts |
| POST | `/api/repair/resync-vec` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/clean-orphans` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/backfill-skipped` | platform/daemon/src/http/routes/repair-routes.ts (retired; returns HTTP 410; direct completed transcripts are consumed by Dreaming) |
| POST | `/api/repair/prune-chunk-groups` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/prune-singleton-entities` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/prune-generic-entities` | platform/daemon/src/http/routes/repair-routes.ts |
| GET | `/api/repair/cold-stats` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/cluster-entities` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/relink-entities` | platform/daemon/src/http/routes/repair-routes.ts |
| GET | `/api/repair/integrity-check` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/rebuild-indexes` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/backfill-hints` | platform/daemon/src/http/routes/repair-routes.ts |
| GET | `/api/repair/dead-memories` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/repair/dead-memories/forget` | platform/daemon/src/http/routes/repair-routes.ts |
| GET | `/api/troubleshoot/commands` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/troubleshoot/exec` | platform/daemon/src/http/routes/repair-routes.ts |
| POST | `/api/sessions/:key/renew` | platform/daemon/src/http/routes/session-routes.ts |
| GET | `/api/skills/browse` | platform/daemon/src/http/routes/skills.ts |
| GET | `/api/telemetry/memory-search` | platform/daemon/src/http/routes/telemetry-routes.ts |
| GET | `/api/telemetry/health` | platform/daemon/src/http/routes/telemetry-routes.ts |
| GET | `/api/telemetry/memory-search/export` | platform/daemon/src/http/routes/telemetry-routes.ts |

## Workspace and harness lifecycle

| Method | Path | Source |
|--------|------|--------|
| GET | `/api/hooks/transcript-capture/:jobId` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/hooks/stop` | platform/daemon/src/http/routes/hooks-routes.ts |
| POST | `/api/hooks/skill-invocation` | platform/daemon/src/http/routes/hooks-routes.ts |
| GET | `/api/memories/curator-slices` | platform/daemon/src/http/routes/memory-routes.ts |
| POST | `/api/memories/:id/tombstone` | platform/daemon/src/http/routes/memory-routes.ts |
| POST | `/api/memories/:id/supersede` | platform/daemon/src/http/routes/memory-routes.ts |
| PATCH | `/api/agents/:name` | platform/daemon/src/http/routes/misc-routes.ts |

`POST /api/sources/web` adds a public web source and queues indexing.

## Transcript import upload routes

Transcript import jobs are agent-scoped and require `modify` permission. Create
a job with `POST /api/sources/imports`, then upload each listed file. A direct
`PUT` sends the raw JSONL body and requires `upload-length` or `content-length`.
Resumable `PATCH` requires `upload-length`, `upload-offset`, and
`upload-checksum`; finalize seals a completed upload. The job status is available
from `GET /api/sources/imports/:jobId`. Up to 25 files are admitted per job;
duplicate mode is `skip` (default), `replace`, or `reimport`.

| Method | Path | Source |
|--------|------|--------|
| PUT | `/api/sources/imports/:jobId/files/:fileId` | platform/daemon/src/http/routes/transcript-import-routes.ts |
| PATCH | `/api/sources/imports/:jobId/files/:fileId` | platform/daemon/src/http/routes/transcript-import-routes.ts |
| POST | `/api/sources/imports/:jobId/files/:fileId/finalize` | platform/daemon/src/http/routes/transcript-import-routes.ts |
| POST | `/api/sources/imports/:jobId/files/:fileId/reset` | platform/daemon/src/http/routes/transcript-import-routes.ts |
| GET | `/api/sources/imports/:jobId/files/:fileId/content` | platform/daemon/src/http/routes/transcript-import-routes.ts |


## Dashboard

### GET /

Serves the React/Vite dashboard as a generic single-page application. Static
assets are served from the built dashboard directory or, when available, the
packaged embedded dashboard assets. The dashboard handler passes `/api/*`,
`/health`, and `/sse` through; remaining paths without a file extension fall
back to `index.html` for client-side routing.

If the dashboard build is not found, a minimal HTML fallback page is served
with links to key API endpoints.
