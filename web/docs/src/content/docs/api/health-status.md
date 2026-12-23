---
title: "Health and status API"
description: "Health probes, daemon status, queue diagnostics, runtime features, and dashboard support endpoints."
---

Health probes, daemon status, queue diagnostics, runtime features, and
dashboard support endpoints.

[Back to HTTP API overview](/api/).

Other diagnostics routes (`GET /api/diagnostics`, workloads, transcripts,
OpenClaw, and the database explorer) are documented in the
[Operations API](/api/operations/#diagnostics).

## Health & Status

`GET /health`, `GET /health/live`, `GET /health/ready`, and `GET /api/mode`
require no credential. The other routes on this page use standard daemon
authentication unless a permission is listed.

While the daemon is starting, before application routes are mounted, a
bootstrap handler answers every request:

| Path | Status | Body |
|---|---|---|
| `GET /health/live`, `GET /api/status` | `200` | `status`, `pid`, `agentsDir`, `db: false`, `dbOwner` |
| `GET /health`, `GET /health/ready` | `503` | same fields |
| any other request | `503` | same fields plus `error: "database_initializing"`; a request with an `Authorization` or `Cookie` header gets only `{ "error": "database_initializing" }` (an authentication error can be returned first) |

`status` is `starting`, `migrating`, `failed`, or `shutting_down`. `dbOwner`
is the DB-owner health object described under [`GET /health`](#get-health);
while migrating, `dbOwner.migration` reports progress.

After startup, three global conditions apply to every route except where
noted:

- While shutting down, every path except `/health*` returns
  `503 { "error": "shutting down" }`.
- When the DB owner state is `retired` (another owner took over the workspace)
  and no owner process is running, every path except `/health*` and
  `/api/status` returns `503` with `code: "STALE_EPOCH"` and
  `retryable: false`. Restart the daemon.
- While writes are blocked by [migration verification](/diagnostics/#database-integrity-checks),
  every request other than `GET`, `HEAD`, and `OPTIONS` returns
  `503 { "error", "repairGuidance" }`, including searches sent as `POST`.

### GET /health

Legacy combined health check. New integrations should use `GET /health/live`
for liveness and `GET /health/ready` for readiness.

Returns `200` once application routes are mounted (see the bootstrap table
above for earlier responses). The `status` field carries the result:

| `status` | When |
|---|---|
| `shutting_down` | Shutdown has begun. |
| `migrating` | The DB owner is running migrations. |
| `degraded` | DB owner maintenance is closing or unavailable, `db` is `false`, the workspace is `missing` or `incomplete`, `databaseIntegrity.state` is `corrupt`, `unavailable`, or `degraded`, or `organizationMode.blocked` is `true`. |
| `healthy` | None of the above. |

**Response fields**

| Field | Description |
|---|---|
| `status` | See above. |
| `uptime` | Process uptime in seconds. |
| `pid`, `version`, `runtime`, `port`, `agentsDir` | Process and install identity. `runtime` is `compiled` or `bun-js`; omitted when it cannot be resolved. |
| `binding` | Listener plan: `{ addresses, status, reason }`, plus `unbound` when a planned address was not bound. `null` before planning. |
| `localEndpoint` | `{ status: "available", path }` or `{ status: "unavailable", reason }` for the local Unix socket. |
| `organizationMode` | `{ requiresTeam, blocked, refusedMode }`. |
| `remoteFeatures` | Remote host feature policy status string: `ignored`, `valid`, or `invalid(<reason>)`. |
| `workspace` | `{ status, path, source, reasons }`, captured when the routes were mounted. `status` is `fresh`, `ready`, `missing`, or `incomplete`; `source` is `env`, `config`, or `default`. `GET /health/ready` re-checks the workspace on each request. |
| `db` | `true` when the DB owner state is `ready`, the database is ready, and the owner liveness sample is not stale. |
| `workers.dreaming.registered` | `true` once the Dreaming worker is registered. It reports registration, not an active pass, and stays `false` while the pipeline is paused. |
| `dbWriter` | Write queue pressure: `queued`, `maxQueue`, `oldestWaitMs`, `lastDurationMs`, `active`, `oldestOperation`, `rejected`, `cancelled`, `timedOut`, `lastQueueWaitMs`. `null` when unavailable. |
| `dbReader` | Read admission pressure: `activeLeases`, `maxConnections`, `queued`, `maxQueue`, `oldestWaitMs`, `lastWaitMs`, `rejected`, `syncRejected`, `cancelled`, `timedOut`. `null` when unavailable. |
| `dbRuntime` | Database operation metrics: `version`, `operations` and `queueWait` percentiles for `read` and `write`, current `queue` depths, counters (`cancelled`, `rejected`, `timedOut`, `failed`, `completed`), `eventLoopLag` percentiles, and `syncDb` attribution. |
| `dbOwner` | DB-owner health, or `null` when no owner maintenance is registered. See below. |
| `dbOwnerLiveness` | `{ checkedAtMs, ageMs, stale }`. `stale` is `true` when the owner has not been measured or the last sample is older than 5 seconds. |
| `databaseIntegrity` | Integrity check status. See below. |
| `eventLoop` | Event-loop liveness. See below. |
| `shuttingDown` | Boolean. |
| `updateAvailable` | From the last update check; `false` if none ran. |
| `pendingRestart` | `true` when an installed update waits for a restart. |
| `resources` | Resource snapshot. See below. |

**`dbOwner`**

| Field | Description |
|---|---|
| `state` | `starting`, `ready`, `dead`, `failed`, `closed`, or `retired`. `retired` means another DB owner took over the workspace (`STALE_EPOCH`). |
| `initialization` | `not_started`, `running`, `migrating`, `ready`, or `failed`. |
| `migration` | Migration progress while migrating, otherwise `null`. |
| `databaseReady` | `true` when initialization is `ready` and the owner is not retired. |
| `staleEpoch` | `true` after another owner took over. |
| `coreEpoch` | Present while `state` is `ready`. |
| `generation` | Owner lifecycle generation; changes when the owner is replaced or restarted. |
| `pid`, `lastMeasuredAtMs`, `lastError` | Owner process, last liveness sample, last error. |
| `queuedJobs`, `foregroundQueuedJobs`, `maintenanceQueuedJobs`, `foregroundOldestAgeMs`, `maintenanceOldestAgeMs`, `activeJobId`, `activeWorkloadClass` | Owner job queue state. |
| `lanes` | Optional per-lane (`read`, `write`, `maintenance`) health with the same queue fields. |

**`databaseIntegrity`**

| Field | Description |
|---|---|
| `state` | `unknown`, `healthy`, `repaired`, `corrupt`, `unavailable`, or `degraded`. |
| `phase` | `pending`, `running`, `complete`, `timed_out`, or `degraded`. |
| `checkedAt`, `durationMs` | Last check time and duration. |
| `integrity` | Integrity check message, or `null`. |
| `quickCheck`, `telemetryCheck` | Check results; each is `{ ok, messages }`. `quickCheck.messages` can be non-empty when `ok` is `true`: it then says how many large tables were checked in batches instead of with `quick_check`. |
| `rebuiltIndexes` | Index names rebuilt during the check. |
| `repairGuidance` | Operator guidance, or `null`. |
| `ownerState`, `ownerGeneration` | The `dbOwner.state` and `dbOwner.generation` from the same snapshot, or `null` when no owner is registered. |
| `ftsVerification` | `pending`, `complete`, or `unverifiable`. |
| `incrementalProgress` | Incremental check progress, including `skippedObjects`, `scannedObjects`, and `unverifiedIndexes` (indexes that could not be checked with bounded lookups in the current sweep), or `null`. |

**`eventLoop`**

| Field | Description |
|---|---|
| `status` | `ok` when the heartbeat is on schedule, `degraded` when it is late by less than 2 seconds, `wedged` when it is late by 2 seconds or more. A recent stall can still be reported after the loop has recovered. |
| `stallMs`, `stallSeconds` | Time beyond the expected heartbeat interval. |
| `lastHeartbeatAtMs`, `heartbeatIntervalMs` | Last heartbeat (epoch ms) and expected interval. |
| `lagP95Ms`, `lagP99Ms` | Event-loop lag percentiles, or `null`. |
| `latchId`, `syncDbCallSites` | Latched stall identifier and synchronous database call sites seen during it. |

`eventLoop` is diagnostic only and does not change the HTTP status of any
health route.

**`resources`**

`rss`, `heapUsed`, `physicalFootprint`, and `peakPhysicalFootprint` are MiB.
`physicalFootprint` and `peakPhysicalFootprint` are macOS values and `null`
elsewhere. `total`, `memoryMd`, `sockets`, `inotify`, `pipes`, `db`, and
`other` are open file descriptor counts, `null` when unavailable. `cpuPercent`
is `null` when unavailable.

**`binding.status`**

| Status | Meaning |
|---|---|
| `loopback` | Bound to loopback only. |
| `tailnet` | Team mode with `network.mode` other than `localhost`, no explicit bind address, and tailnet addresses found: loopback plus tailnet addresses. |
| `unavailable` | The same setup with no tailnet address found; loopback only, `reason: "no_tailnet_address"`. |
| `open` | Team mode with an explicit non-loopback bind address. |
| `refused` | A non-loopback bind outside team mode. The daemon stays on loopback; `reason` is `auth_mode_<mode>`, for example `auth_mode_local`. |

### GET /health/live

Liveness probe. Returns `200` while the process can answer HTTP. It does not
query the database.

**Response**

```json
{
  "status": "healthy",
  "uptime": 3600.5,
  "pid": 12345,
  "version": "0.124.5",
  "runtime": "compiled",
  "port": 3850,
  "shuttingDown": false,
  "eventLoop": {
    "status": "ok",
    "stallMs": 0,
    "stallSeconds": 0,
    "lastHeartbeatAtMs": 1771677600000,
    "heartbeatIntervalMs": 2000,
    "lagP95Ms": 3,
    "lagP99Ms": 8,
    "latchId": 0,
    "syncDbCallSites": []
  }
}
```

`status` is `healthy`, or `shutting_down` once shutdown has begun. During
startup the bootstrap body is returned instead (see the table above).

A daemon that is live but not ready may be starting, migrating, or blocked by
a failed gate. Do not start a second daemon; poll `GET /health/ready` and act
only when `dbOwner.migration` stops advancing or a failed gate persists.

### GET /health/ready

Readiness probe. Returns `200` with `status: "ready"` when every gate passes,
otherwise `503` with `status: "not_ready"` and one entry per failure in
`reasons`.

| Gate | Fails when |
|---|---|
| workspace | The selected workspace is `missing` or `incomplete`. Its recovery reasons are added. |
| db | DB owner maintenance is unavailable or closing, or its readiness probe throws. |
| integrity | `databaseIntegrity.state` is `corrupt` or `unavailable`. |
| migrations | The database has pending migrations (`"pending migrations"`). |
| queue | Outside organization mode: pending depth exceeds 50, dead-letter rate exceeds 0.01, or the oldest pending job is older than 300 seconds. |
| embedding | The embedding config cannot be loaded, or the configured provider reports itself unavailable or does not answer within 2 seconds. Passes with `note: "disabled"` when the provider is `none`. |
| inference | The inference config cannot be loaded. The extraction workload is retired and reports `status: "disabled"`, which passes. |
| shutdown | Shutdown has begun (`"shutting_down"`). |

**Response fields**

`status`, `version`, `runtime`, `shuttingDown`, `reasons`, and `checks`:

| `checks` field | Description |
|---|---|
| `workspace` | `{ status, path, source, reasons }`. |
| `db` | `true` when the DB-owner readiness probe returned. |
| `dbReader`, `dbRuntime` | Same shapes as in `GET /health`. |
| `migrations` | `true` when no migrations are pending. Also `false` when the DB check did not run. |
| `databaseIntegrity` | Same shape as in `GET /health`. |
| `embedding` | `{ provider, available, checkedAt?, error?, note?, migration? }`. `migration` is embedding index migration progress when present; it is not read in organization mode. |
| `inference` | `{ status, configured, effective, reason }` for the extraction route. |
| `queue` | `{ score, status, depth, oldestAgeSec, deadRate, leaseAnomalies }`; `{ "error": "database unavailable" }` when the DB check failed; in organization mode `{ "status": "unavailable", "reason": "Use scoped queue diagnostics" }`. |

**Response** (`503`)

```json
{
  "status": "not_ready",
  "version": "0.124.5",
  "runtime": "compiled",
  "shuttingDown": false,
  "checks": {
    "workspace": { "status": "ready", "path": "/home/user/.agents", "source": "default", "reasons": [] },
    "db": true,
    "migrations": false,
    "embedding": { "provider": "none", "available": true, "note": "disabled" },
    "inference": { "status": "disabled", "configured": null, "effective": "none", "reason": "Dreaming owns semantic writes" },
    "queue": { "score": 1, "status": "healthy", "depth": 0, "oldestAgeSec": 0, "deadRate": 0, "leaseAnomalies": 0 }
  },
  "reasons": ["pending migrations"]
}
```

`dbReader`, `dbRuntime`, and `databaseIntegrity` are omitted from this example.

### GET /api/status

Daemon status snapshot. Standard daemon authentication. Answers during
startup with the bootstrap body, and while the DB owner is retired.

**Response fields** (outside organization mode)

| Field | Description |
|---|---|
| `status` | `"running"`. |
| `version`, `runtime`, `pid`, `uptime`, `startedAt`, `port` | Process identity. |
| `host`, `bindHost`, `networkMode`, `binding` | Network configuration. `networkMode` is `tailscale` when a non-loopback address is bound, otherwise `localhost`. `binding` has the same shape as in `GET /health`. |
| `auth` | `{ hybridProxyDetected }`. |
| `audit` | Audit runtime status. |
| `agentId`, `agentsDir`, `agentCreatedAt` | Daemon agent and workspace. `agentCreatedAt` comes from `agent.created` in `agent.yaml` (or `AGENT.yaml` when `agent.yaml` is absent), or `null`. |
| `memoryDb` | Whether the memory database file exists. |
| `workspaceLayout` | Workspace layout status. |
| `resources` | Same shape as in `GET /health`. |
| `pipelineV2` | The resolved `memory.pipelineV2` config block. |
| `telemetryDisabledByEnv` | Boolean. |
| `pipeline.queue` | Queue counts for `memory` and `summary` (`pending`, `leased`, `completed`, `failed`, `dead`, `oldestAgeSec`, `oldestDeadAgeSec`, `lastError`, `completeness`). This snapshot does not block on the database; zero counts with `completeness: "unknown"` are not verified zeros. Use [`GET /api/diagnostics/queue`](#get-apidiagnosticsqueue) for counted values. |
| `pipeline.dreaming` | The latest periodic Dreaming scheduler decision, or `null` before the worker starts. |
| `dreaming` | `{ enabled, workerRunning, blockedBy }`. `blockedBy` is `disabled` (`memory.pipelineV2.enabled` is `false`), `paused`, `frozen`, `no_provider` (the scheduler reported `inference_unavailable`), or `null`. |
| `providerResolution` | Provider resolution per workload. `providerResolution.extraction` is the extraction workload state. |
| `logging` | `{ logDir, logFile }`. |
| `activeSessions`, `bypassedSessions` | Live session counts. `bypassedSessions` counts active sessions with bypass enabled (see [Sessions and hooks API](/api/sessions-hooks/#sessions)). |
| `sessions.lifecycle` | Session tracker statistics. |
| `transcripts.capture` | `{ pending, processing, failed, dead, quarantined, stuckSessions, waiting, dropped }`. Omitted when a capture lookup fails. The health counts share a 100 ms deadline. |
| `health` | `{ score, status }` from a fresh cached diagnostics report; omitted when none is cached. |
| `update` | `{ currentVersion, latestVersion, updateAvailable, pendingRestart, autoInstall, checkInterval, lastCheckAt, lastError, timerActive }`. `pendingRestart` is the pending version string or `null`. |
| `embedding` | `{ provider, model, available?, usage, migration }`. `available` is present only when a recent provider check is cached. |

**`providerResolution.extraction`**

The extraction workload is retired. It reports `status: "disabled"`,
`enabled: false`, `ready: false`, `workerRunning: false`, and `resolved` and
`effective` of `"none"`.

**`transcripts.capture`**

| Field | Meaning |
|---|---|
| `quarantined` | Captures quarantined after an interrupted run: two recorded daemon crashes during processing, or an interrupted run after the attempt budget was spent. They are not retried until requeued with [`POST /api/diagnostics/queue/repair`](#post-apidiagnosticsqueuerepair) (`tables: ["capture"]`). |
| `stuckSessions` | Sessions with 32 or more live-turn capture jobs that are not dropped and can no longer run: not processing, not deferred, and not pending or failed with retries left. |
| `waiting` | Captures admitted more than two minutes ago that can still complete. |
| `dropped` | Turns that were not captured. |

Use [`GET /api/diagnostics/transcripts`](/api/operations/#get-apidiagnosticstranscripts)
for artifact and audit diagnostics.

**`embedding.usage`**

Embedding token usage recorded by the daemon: `total` and `today`
(`{ requests, tokens }`), `bySource` (`memory-capture`, `artifact-index`,
`recall`, `dreaming`, `other`), and `byProvider` (the provider that served the
request). Token counts are computed by Signet's tokenizer on the text sent,
not reported by the provider.

**Organization mode**

The response contains only `supervisor`, `restart`, `status`, `version`,
`port`, `runtime`, `auth`, `audit` (`{ dropped }`), `content`
(`{ status: "unavailable", reason: "scoped_totals_omitted" }`), and, when the
caller is a signed-in user, `transcripts.capture` with `scope: "own"` and the
`quarantined`, `stuckSessions`, `waiting`, and `dropped` counts. The capture counts have the same 100 ms deadline; when it
is exceeded the request fails instead of omitting the block
([#2443](https://github.com/Signet-AI/signetai/issues/2443)). Use `GET /health` for `binding` and
`GET /api/inference/status` for inference status.

### GET /api/status/workspace

Workspace statistics for the daemon's resolved agent. The caller cannot select
another agent. Standard daemon authentication.

**Response**

```json
{
  "agentId": "default",
  "memoryCount": 190,
  "capturedSessionCount": 17,
  "schema": "core",
  "needsMigration": false,
  "ontology": {
    "entityCount": 14,
    "aspectCount": 22,
    "attributeCount": 31,
    "claimCount": 8,
    "constraintCount": 5,
    "dependencyCount": 12,
    "unassignedMemoryCount": 7,
    "coveragePercent": 82.5,
    "feedbackUpdatedAspectCount": 3,
    "averageAspectWeight": 0.641,
    "maxWeightAspectCount": 2,
    "minWeightAspectCount": 1
  }
}
```

- `memoryCount` counts the agent's memories that are not soft-deleted. On a
  legacy schema it counts every row in `memories`.
- `capturedSessionCount` counts distinct captured session keys; `null` when
  unavailable.
- `ontology` uses the same statistics as `GET /api/knowledge/stats`.
  `coveragePercent` and `unassignedMemoryCount` describe memories with active
  graph mentions, not every stored memory.
- `needsMigration` is `false` only when `schema` is `core` and the database is
  at the latest migration.

Returns `503 { "error": "Workspace statistics are unavailable" }` when the DB
owner cannot provide a complete summary. In organization mode returns
`{ "status": "unavailable", "reason": "scoped_totals_omitted" }`.

### GET /api/diagnostics/workloads

Documented in the [Operations API](/api/operations/#get-apidiagnosticsworkloads).

### GET /api/diagnostics/queue

Per-queue job counts, oldest dead jobs, and thresholds. Requires the
`diagnostics` and `admin` permissions.

**Query parameters**

| Name | Description |
|---|---|
| `agentId` or `agent_id` | Agent whose read scope applies. |

**Response**

```json
{
  "timestamp": "2026-07-19T00:00:00.000Z",
  "queues": {
    "memory": { "pending": 0, "leased": 0, "completed": 1, "failed": 0, "dead": 0, "oldestAgeSec": 0, "oldestDeadAgeSec": 0, "lastError": null, "completeness": "exact" },
    "summary": { "pending": 0, "leased": 0, "completed": 0, "failed": 0, "dead": 0, "oldestAgeSec": 0, "oldestDeadAgeSec": 0, "lastError": null, "completeness": "exact" }
  },
  "oldestDeadSummaryJob": null,
  "oldestDeadMemoryJob": null,
  "thresholds": {
    "memoryDeadWarn": 50, "memoryDeadFail": 500,
    "memoryOldestPendingWarnSec": 300, "memoryOldestPendingFailSec": 1800,
    "summaryDeadWarn": 50, "summaryDeadFail": 500,
    "summaryOldestPendingWarnSec": 300, "summaryOldestPendingFailSec": 1800,
    "summaryOldestDeadWarnSec": 86400
  }
}
```

- Each status count stops at 1,000. `completeness` is `truncated` when at
  least one status has more than 1,000 matching rows, `unknown` when the
  memory queue cannot be counted, and `exact` otherwise.
- `thresholds` are the built-in defaults shown. The loader does not keep
  `memory.pipelineV2.health.queue` from `agent.yaml`, so that block does not
  override them ([#2447](https://github.com/Signet-AI/signetai/issues/2447)).
- The `summary` queue and summary thresholds are kept for older clients and
  report no live work.
- Returns `503 { "error": "..." }` when the snapshot cannot be read.

### POST /api/diagnostics/queue/repair

Run a queue repair action. Requires the `diagnostics` and `admin` permissions.
In organization mode returns `403` with `reason: "org_policy"`.

**Request body**

| Field | Type | Description |
|---|---|---|
| `action` | string, required | `requeue`, `cancel`, or `prune`. |
| `dryRun` | boolean | Default `true`. Only `false` applies changes. |
| `ids` | string[] | Limit to these job IDs: 1–500 non-empty strings. An empty array returns `400`; omit the field to select every matching job. |
| `tables` | string[] | `memory` and/or `capture`; default `memory`. An empty array or unknown value returns `400`. `capture` applies to `requeue` only: it returns `quarantined` transcript captures to `pending` with a fresh attempt budget. `summary` is retired and returns `410`. |
| `olderThanMs` | positive integer | Only rows created more than this long ago. Default 30 days for `cancel`. `prune` ignores it and uses `retentionMs`. For captures, compared with the capture's last update time. |
| `errorPattern` | string | Non-empty SQL `LIKE` pattern matched anywhere in the job error; `%` and `_` are wildcards. |
| `retentionMs` | positive integer | `prune` age window; default 90 days. |
| `maxBatch` | integer | Rows to touch, 1–1,000. Default 50 for `requeue`, applied to each selected table; default 1,000 for `cancel` and `prune`. |

**Response**

```json
{
  "action": "cancelObsoleteJobs",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 0,
  "message": "dry-run: 1667 job(s) match cancel filter; preview shows 100",
  "preview": ["memory_jobs:abc", "memory_jobs:def"],
  "totalMatching": 1667
}
```

A completed dry run adds `preview` and `totalMatching`. `preview` lists at
most 100 rows. `outcome` is described under
[Repair](/api/operations/#repair).

Optional headers are the ones listed there; `x-signet-reason` defaults to
`queue repair`.

**Errors**

| Status | `outcome` | When |
|---|---|---|
| `400` | `invalid` | A field is missing, unknown, the wrong type, or out of range. Malformed JSON returns `reason: "invalid_request"` without `outcome`. |
| `403` | none | Organization mode. |
| `403` | `refused`, `policy` | `memory.pipelineV2.autonomous.frozen` is set, or the actor type is `agent` and `autonomous.enabled` is `false`. |
| `410` | `refused`, `retired` | `tables` includes `summary`. |
| `429` | `refused`, `cooldown` or `budget` | The actor type is `agent` and the action is in cooldown (`repair.requeueCooldownMs`) or its hourly budget (`repair.requeueHourlyBudget`) is used up. Has `Retry-After`. |
| `500` | `failed` | The repair itself failed. |

### GET /api/features

Returns the runtime feature flags as an object of flag names to booleans.
Standard daemon authentication.

### GET /api/mode

No authentication required. Returns the daemon auth mode so a client can tell
it is talking to a Signet daemon.

```json
{ "mode": "local", "requiresAuth": false }
```

`mode` is `local`, `team`, or `hybrid`. `requiresAuth` is `false` only in
`local` mode.

## Dashboard

The daemon serves the dashboard and a few dashboard support routes. The
support routes use standard daemon authentication.

| Method | Path | Description |
|---|---|---|
| GET | `/` | Dashboard single-page app. See below. |
| GET | `/api/home/greeting` | `{ greeting, cachedAt }`. A short time-of-day greeting generated from the first 500 characters of `SOUL.md` by the configured LLM provider (10-second timeout), or `good morning`/`good afternoon`/`good evening` as a fallback. Cached for one hour. |
| GET | `/api/changelog` | `{ html, source, cachedAt }`. `CHANGELOG.md` rendered to HTML, limited to the 30 most recent releases. |
| GET | `/api/roadmap` | `{ html, source, cachedAt }`. `ROADMAP.md` rendered to HTML. |
| GET | `/api/readme` | `{ html, source, cachedAt }`. An overview extracted from `README.md`, rendered to HTML. |

The changelog, roadmap, and readme routes fetch the file from the Signet
GitHub repository `main` branch (8-second timeout) and fall back to a local
copy in the install; `source` is `github` or `local`. Results are cached for 5
minutes; `cachedAt` is epoch milliseconds. They return `503` when the file is
unavailable from both sources and `500` on other errors.

**Dashboard static files**

The daemon looks for a built dashboard in `SIGNET_DASHBOARD_DIR`, then in its
bundled locations. If one with an `index.html` is found, it serves the files
from it: `/` and any path without a `.` return `index.html` for client-side
routing. Otherwise the daemon serves dashboard assets embedded in its build,
when present.
`/api/*`, `/health`, and `/sse` are never handled as dashboard paths. If no
dashboard is available, `GET /` returns a minimal HTML page with links to key
API endpoints.
