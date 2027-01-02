---
title: "Operations API"
description: "Git sync, updates, diagnostics, repair, and pipeline operation endpoints."
---

[Back to HTTP API overview](/api/).

Health probes, `GET /api/status`, and queue diagnostics are documented in the
[Health and status API](/api/health-status/).

## Local agent purge

An unscoped administrator can send
`DELETE /api/agents/:name?purge=true` with `Prefer: respond-async`. The
daemon returns `202` with `{ jobId, agentId }` and a `Location` header
after it commits the purge job and blocks new writes for that agent.
Without that preference, the request waits for completion.

Poll the `Location` (`GET /api/agents/:agentId?purgeJob=:jobId`) for
`{ jobId, phase, error, rows?, warning? }`. `complete` includes the deletion
receipt, and a `warning` if `agent.yaml` still lists the agent;
`failed` means the purge did not finish. Other phases are in progress.
Disconnecting does not cancel the purge. The local `signet agent purge`
command reports acceptance immediately and waits for the terminal receipt.
For organization workspaces, use the [organization agent purge](/api/organization/#agents).

## Git

Optional git commit and sync of the workspace directory. All routes require
the `admin` permission. In organization mode they are host operations: they
return `403` with `reason: "host_operation_local_only"` unless the request
arrives over the local endpoint or the `git.sync` remote feature is enabled
for an unrestricted administrator session.

Git config is read from the `git` key in `agent.yaml` at startup. Defaults:
`enabled: true`, `autoCommit: false`, `autoSync: false`, `syncInterval: 300`
seconds, `remote: origin`, and `branch` detected from the remote HEAD or the
current branch (fallback `main`).

### GET /api/git/status

Git status of the workspace directory.

**Response fields**: `isRepo`, `hasCredentials`, `autoSync`, and when
available `branch`, `remote`, `authMethod`, `lastSync`, `uncommittedChanges`,
`unpushedCommits`, `unpulledCommits`. When status cannot be read, returns
`200` with `isRepo: false`, `hasCredentials: false`, `degraded: true`, and
`degradedReason`.

### POST /api/git/pull

Pull from the configured remote and branch.

**Response**: `{ success, message, changes? }`. Failures, including "Not a
git repository", return `200` with `success: false`.

### POST /api/git/push

Push the current branch to the configured remote.

**Response**: `{ success, message, changes? }`, as for pull.

### POST /api/git/sync

Pull, then push.

**Response**: `{ success, message, pulled?, pushed? }`. Returns
`success: false` with `"Sync already in progress"` while another sync runs.

### GET /api/git/config

Current in-memory git configuration.

```json
{
  "enabled": true,
  "autoCommit": false,
  "autoSync": false,
  "syncInterval": 300,
  "remote": "origin",
  "branch": "main"
}
```

### POST /api/git/config

Update the in-memory git configuration. Changes are not written to
`agent.yaml` and last until the daemon restarts.

**Request body** (all optional)

| Field | Type | Description |
|---|---|---|
| `autoCommit` | boolean | |
| `autoSync` | boolean | |
| `syncInterval` | number or numeric string | Seconds, clamped to 60–86400. |
| `remote` | string | Non-empty. |
| `branch` | string | Non-empty. |

**Response**: `{ "success": true, "config": { ... } }`.

## Update

Update checks and installs. In organization mode they are host operations,
gated like the git routes with the `daemon.update` remote feature.

### GET /api/update/check

Check for a newer version. A result less than one hour old is returned from
cache unless `force=true`.

**Query parameters**

| Name | Description |
|---|---|
| `force` | `true` bypasses the cache. |

**Response**

```json
{
  "currentVersion": "0.124.5",
  "latestVersion": "0.125.0",
  "updateAvailable": true,
  "releaseUrl": "https://github.com/Signet-AI/signetai/releases/tag/v0.125.0",
  "releaseNotes": "...",
  "publishedAt": "2026-02-20T12:00:00Z",
  "restartRequired": false,
  "cached": false,
  "checkedAt": "2026-02-21T10:00:00.000Z"
}
```

Optional fields: `releaseUrl`, `releaseNotes`, `publishedAt`, `checkError`,
`restartRequired`, `pendingVersion`, `isMajorUpgrade`.

### GET /api/update/config

Update configuration and state.

```json
{
  "autoInstall": false,
  "checkInterval": 21600,
  "channel": "stable",
  "minInterval": 300,
  "maxInterval": 604800,
  "pendingRestartVersion": null,
  "lastAutoUpdateError": null,
  "updateInProgress": false
}
```

`lastAutoUpdateAt` is omitted until an automatic update has run.

### POST /api/update/config

Change update settings and persist them to `agent.yaml`.

**Request body** (all optional)

| Field | Type | Description |
|---|---|---|
| `autoInstall` (or `auto_install`) | boolean or `"true"`/`"false"` | |
| `checkInterval` (or `check_interval`) | number or string | Seconds, 300–604800. |
| `channel` | string | `stable` or `nightly`. |

**Response**

```json
{
  "success": true,
  "config": { "autoInstall": true, "checkInterval": 43200, "channel": "nightly" },
  "persisted": true,
  "pendingRestartVersion": null,
  "lastAutoUpdateError": null
}
```

`persisted` is always `true` in a successful response. Errors have
`success: false` and an `error` message, and change nothing:

| Status | When |
|---|---|
| `400` | A value is invalid, or the current `agent.yaml` is not valid. |
| `404` | The workspace has no `agent.yaml`. |
| `500` | The file could not be written. |
| `503` | Another change to `agent.yaml` is still in progress. Retry after the time in `Retry-After`. |

### POST /api/update/run

Install an update. A daemon restart is required to activate it.

**Request body** (optional)

| Field | Type | Description |
|---|---|---|
| `targetVersion` | string | Version to install. Without it, the daemon runs an update check and installs the latest version. |

Without `targetVersion`:

- If an update is already installed and waiting for a restart, and the check
  finds nothing newer or fails, returns `success: true`,
  `restartRequired: true`, and `installedVersion`. A failed check is named in
  `message`.
- If every release lookup fails, installs nothing and returns `success: false`
  with `errorCode: "check_failed"` and the reason in `message`. An unusable
  version from the lookup gives the same code.
- If the daemon already runs the latest version, returns `success: true`,
  `restartRequired: false`, and `message: "Already running the latest version."`.

Neither of these two successful results has `installMethod`.

**Response** (install succeeded)

```json
{
  "success": true,
  "message": "Update installed. Restart daemon to apply.",
  "output": "...",
  "installedVersion": "0.125.0",
  "restartRequired": true,
  "installMethod": "native",
  "activeExecutablePath": "/home/user/.local/bin/signet",
  "activeExecutableVerified": true,
  "observedVersion": "0.125.0"
}
```

Install failures also return HTTP `200`, with `success: false`,
`restartRequired: false`, `activeExecutableVerified`, a `message`, and an
`errorCode`: `invalid_target_version`, `update_in_progress`,
`check_failed`, `unsupported_installation`, `unsupported_runtime_update`,
`download_failed`, `manifest_invalid`, `checksum_mismatch`, `install_failed`,
`verification_failed`, or `post_install_failed`.

## Diagnostics

`GET /api/diagnostics` and every `/api/diagnostics/*` route require the
`diagnostics` permission. Queue diagnostics (`GET /api/diagnostics/queue`,
`POST /api/diagnostics/queue/repair`) are documented in the
[Health and status API](/api/health-status/#get-apidiagnosticsqueue).

Routes that accept an agent read it from the `agentId` or `agent_id` query
parameter or the `x-signet-agent-id` header, defaulting to the credential's
scoped agent, then the daemon agent (in organization mode, the caller's
default read agent). They return `403` when the credential
cannot act for that agent.

### GET /api/diagnostics

Full diagnostic report.

**Query parameters**: `agentId` (selects the agent for `workloads`).

**Response fields**: `timestamp`, `composite` (`{ score, status }`, where
`status` is `healthy`, `degraded`, or `unhealthy`), `queue`, `storage`,
`index`, `provider`, `mutation`, `duplicate`, `connector`, `update`, `graph`,
`openclaw`, `sse` (SSE connection snapshot), and `workloads` (the
[`GET /api/diagnostics/workloads`](#get-apidiagnosticsworkloads) body).

In organization mode returns
`{ "status": "unavailable", "reason": "scoped_totals_omitted" }`.

### GET /api/diagnostics/:domain

One domain of the cached report. `domain` is `composite`, `queue`, `storage`,
`index`, `provider`, `mutation`, `duplicate`, `connector`, `update`, `graph`,
or `openclaw`. Unknown domains return `400 { "error": "Unknown domain: <name>" }`.
In organization mode returns the `scoped_totals_omitted` body.

### GET /api/diagnostics/workloads

In-flight workload pressure for one agent.

**Query parameters**: `agentId`.

**Response**

```json
{
  "agentId": "default",
  "inference": {
    "active": 1,
    "agentSessions": 1,
    "oldestAgeMs": 3200,
    "oldestAgentSessionAgeMs": 3200,
    "byOperation": { "memory_extraction": 1 }
  },
  "mcp": { "inFlight": 0, "oldestAgeMs": null, "maxInFlight": 8 },
  "pi": { "active": 1, "oldestAgeMs": 3200 },
  "providerSemaphore": { "running": 1, "pending": 0, "limit": 2, "oldestPendingAgeMs": null },
  "dreaming": {
    "activePasses": 0,
    "oldestPassAgeMs": null,
    "pendingAttention": 0,
    "oldestAttentionAgeMs": null
  }
}
```

- `inference`: background routed inference and Pi agent sessions for the agent.
- `mcp`: Streamable HTTP MCP requests for the agent; `maxInFlight` is the
  admission limit.
- `pi`: the agent-session subset of `inference`.
- `providerSemaphore`: daemon-wide LLM concurrency permits.

In organization mode returns the `scoped_totals_omitted` body.

### GET /api/diagnostics/transcripts

Transcript capture and artifact diagnostics for one agent.

**Query parameters**: `agentId`.

**Response fields**

| Field | Description |
|---|---|
| `ok` | `false` when `capture.failed`, `capture.dead`, `capture.quarantined`, or `artifacts.missingTranscriptArtifacts` is nonzero. |
| `agentId` | Resolved agent. |
| `capture` | Capture queue counts (`pending`, `processing`, `completed`, `failed`, `dead`, `oldestPendingAt`, `lastError`) plus `quarantined`, `stuckSessions`, `waiting`, and `dropped` (defined in [`GET /api/status`](/api/health-status/#get-apistatus)). |
| `sessionStore` | `{ rows, oldestUpdatedAt, newestUpdatedAt }` for stored session transcripts. |
| `conversion` | Older sessions the daemon still has to move to its current storage format: `remaining`, `refused` (reason to count; these stay readable and searchable as they are), `copies` (second copies of a session's text that older versions stored: `remaining`, and `kept` with reason to count for copies that hold something the session does not), and `waitingForDisk` with `requiredBytes` and `freeBytes`, or `null`. |
| `deletions` | `pending`: a transcript deletion has not finished. `cannotResume`: started deletions that failed again when the daemon last tried to finish them. `failures`: up to 20 of them as `{ agentId, sessionKey, reason }`. Each failure is logged once per daemon start. After an upgrade, the daemon also resumes deletions admitted by older versions within their saved scope. |
| `artifacts` | `manifests`, `transcriptArtifacts`, `summaryArtifacts`, `pendingSummaries`, `failedSummaries`, `missingTranscriptArtifacts`, `missingSummaryArtifacts`. |
| `audit` | `{ latestLogs, finalLogs, newestAuditAt }`. `omittedReason` is set when the counts are not available for the agent. |

Quarantined captures are retried with
[`POST /api/diagnostics/queue/repair`](/api/health-status/#post-apidiagnosticsqueuerepair)
and `tables: ["capture"]`.

In organization mode returns `status: "unavailable"`,
`reason: "scoped_totals_omitted"`, `agentId`, and `capture` with only
`quarantined`, `stuckSessions`, `waiting`, and `dropped`.

### GET /api/diagnostics/openclaw

OpenClaw plugin connection health from the last heartbeat.

```json
{
  "status": "connected",
  "lastHeartbeat": "2026-02-21T10:00:00.000Z",
  "pluginVersion": "1.4.0",
  "hooksRegistered": ["session_start"],
  "hooksSucceeded": 42,
  "hooksFailed": 0,
  "lastLatencyMs": 12,
  "lastError": null
}
```

`status` is `never-seen` before any heartbeat, `connected` when the last
heartbeat is under 10 minutes old, and `stale` otherwise. In organization mode
returns the `scoped_totals_omitted` body.

### POST /api/diagnostics/openclaw/heartbeat

Record an OpenClaw plugin heartbeat.

**Request body**

| Field | Type | Description |
|---|---|---|
| `pluginVersion` | string, required | |
| `hooksRegistered` | string[] | |
| `lastHookCall` | string | |
| `lastError` | string | |
| `latencyMs` | number | |
| `hooksSucceeded` | number | Added to the running success total. |
| `hooksFailed` (or `errorCount`) | number | Added to the running failure total. |

**Response**: `{ "ok": true }`. Returns `400` for invalid JSON, a non-object
body, or a missing `pluginVersion`.

### GET /api/diagnostics/database/schema

Read-only SQLite schema data for the dashboard database view.

**Response**

```json
{
  "generatedAt": "2026-05-15T12:00:00.000Z",
  "groups": { "core": 8, "provenance": 6, "runtime": 12, "internal": 3, "other": 1 },
  "tables": [
    {
      "name": "entities",
      "group": "core",
      "kind": "table",
      "rowCount": 42,
      "sampleAllowed": true,
      "columns": [
        { "cid": 0, "name": "id", "type": "TEXT", "notNull": false, "defaultValue": null, "primaryKey": true }
      ],
      "indexes": [],
      "foreignKeys": [],
      "sql": "CREATE TABLE entities (...)"
    }
  ]
}
```

A table that cannot be scoped reports `rowCount: null` and cannot be sampled.

### GET /api/diagnostics/database/tables/:table/sample

Bounded read-only sample rows from one table. `table` must be a table name
from the schema; internal and virtual tables can return `400` with an error.

**Query parameters**

| Name | Default | Notes |
|---|---|---|
| `limit` | `25` | Clamped to 1–100. |
| `offset` | `0` | Non-negative. |

**Response**

```json
{
  "table": "entities",
  "columns": ["id", "name", "entity_type"],
  "rows": [{ "id": "entity-1", "name": "Signet", "entity_type": "system" }],
  "limit": 25,
  "offset": 0,
  "rowCount": 42,
  "hasMore": true
}
```

## Repair

Administrative repair operations. Every `/api/repair/*` and
`/api/troubleshoot/*` route requires the `admin` permission. In organization
mode they return `409` with `reason: "tracked_job_required"`; use an
organization operator job instead.

**Request headers** (optional)

| Header | Description |
|---|---|
| `x-signet-reason` | Audit reason. Default `manual repair`. |
| `x-signet-actor` | Audit actor when the request carries no credential. Default `operator`. With a credential, its subject is recorded. |
| `x-signet-actor-type` | `operator` (default), `agent`, or `daemon`. |
| `x-signet-request-id` | Audit request ID. Default: a random UUID. |

**Limits.** Most repair actions are refused while
`memory.pipelineV2.autonomous.frozen` is set. With
`x-signet-actor-type: agent`, they are also refused when `autonomous.enabled`
is `false`, and limited by a cooldown and an hourly budget. The settings are in
[Pipeline configuration](/configuration/pipeline/#repair).

Unless noted, repair actions return `RepairResult`:
`{ action, success, outcome, affected, message, preview?, totalMatching?, details? }`.

**Request bodies.** A wrong type, a value outside the listed range, an empty
`ids` list, or an unknown field returns `400` with `error` and
`outcome: { "status": "invalid", "field", "reason" }`; nothing is changed.
Malformed JSON returns `400` with `reason: "invalid_request"`.

**Outcomes.** Actions that return `RepairResult`, migration-verify, and
[queue repair](/api/health-status/#post-apidiagnosticsqueuerepair) return an
`outcome` object. It sets the HTTP status unless the route documents another
one:

| `outcome.status` | HTTP | Meaning |
|---|---|---|
| `completed` | `200` | This request's work finished. `success` is `true` only here. A bounded repair can still have work left; read `details`. |
| `partial` | `200` | The request stopped early. Repeat it to continue. |
| `skipped` | `200` | The remaining work was skipped; `reason` says why. `affected` counts changes already committed. |
| `invalid` | `400` | `field` and `reason` say what to fix in the request. |
| `refused` | `429`, `403`, `409`, or `410` | Not admitted. `kind` is `cooldown` or `budget` (`429`), `policy` (`403`), `conflict` (`409`), or `retired` (`410`). |
| `unavailable` | `503` | Retry later, after `Retry-After` when it is present. |
| `failed` | `500` | `code` and `reason` describe the failure. `affected` counts changes already committed. |

relink-entities, backfill-hints, dead-memories/forget, cluster-entities,
rebuild-indexes, and the `GET` routes return their own shapes, without
`outcome` or `success`. Some errors return only `error`.

**Agent scope.** Entity and memory repairs act on one agent, resolved like the
other agent-scoped routes, except backfill-hints and rebuild-indexes, which
cover every agent. Pruning, deduplicate, and dead-memories/forget never remove
pinned rows. deduplicate, prune-chunk-groups, and prune-singleton-entities
also accept `"scope": "all"`, without `agentId`, to run once per agent. If one
agent's run fails, the request stops there: `details.failedAgent` names it, and
earlier agents' changes are kept.

**Resumable cursors.** relink-entities, backfill-hints, re-embed-migration, and
prune-generic-entities return an opaque `cursor` string. Send it back unchanged
to the same route for the same agent. Any other cursor returns `400`.

### POST /api/repair/requeue-dead

Return up to 50 dead memory jobs to `pending`. Takes no body.

**Response**

```json
{
  "action": "requeueDeadJobs",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 12,
  "message": "requeued 12 dead memory job(s) to pending"
}
```

### POST /api/repair/release-leases

Release stale memory job leases. Jobs with retries left return to `pending`;
the others move to `dead`. Takes no body. This is workspace-wide; an
agent- or project-bound admin receives `403`.

```json
{
  "action": "releaseStaleLeases",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 3,
  "message": "released 2 stale lease(s) back to pending and dead-lettered 1 exhausted job(s)"
}
```

After a `500` or `503`, send the request again to continue.

### POST /api/repair/check-fts

Check the memory full-text index against the stored memories.

**Request body** (optional): `{ "repair": true }` requests a rebuild of an
inconsistent index.

Returns `RepairResult`. `success: true` means the check ran, not that the
index is consistent; read `message`.

### POST /api/repair/retention-sweep

Run a retention cleanup sweep now instead of waiting for the retention worker.
This is workspace-wide; an agent- or project-bound admin receives `403`.

```json
{
  "action": "retention_sweep",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 3,
  "message": "retention sweep completed; 3 row(s) purged",
  "details": {
    "graphLinksPurged": 0,
    "embeddingsPurged": 0,
    "tombstonesPurged": 1,
    "historyPurged": 1,
    "completedJobsPurged": 1,
    "deadJobsPurged": 0,
    "completedTranscriptCaptureJobsPurged": 0,
    "deadTranscriptCaptureJobsPurged": 0,
    "sessionRecallEventsPurged": 0
  }
}
```

`affected` is the sum of every purged count in `details`. Returns
`503 { "error": "retention worker unavailable" }` when the worker is not
running.

### GET /api/repair/embedding-gaps

Embedding coverage for one agent (`agentId` query parameter or
`x-signet-agent-id` header).

```json
{
  "unembedded": 42,
  "total": 1200,
  "embedded": 1158,
  "complete": false,
  "coverage": "96.5%",
  "staging": null,
  "repair": null
}
```

`complete` is `true` when nothing is unembedded and any staged embedding
migration is ready. `staging` reports staged migration coverage; `repair`
reports the stored embedding repair state, or `null`.

### POST /api/repair/re-embed

Embed active memories that have no embedding, for one agent, in bounded
batches.

**Request body** (optional)

| Field | Type | Default | Description |
|---|---|---|---|
| `agentId` | string | credential's agent, else daemon agent | Also accepted as `agent_id`, query parameter, or `x-signet-agent-id`. |
| `batchSize` | positive integer | `20` | Values above 20 are reduced to 20. A non-integer or non-positive value returns `400`. |
| `dryRun` | boolean | `false` | Report the batch size and unembedded total without calling the provider. Ignores `fullSweep` and `operationId`. |
| `fullSweep` | boolean | `false` | Track progress in a durable operation that a later request resumes. |
| `operationId` | string | | Resume a full sweep. Also accepted as `operation_id` or query parameter. |
| `maxVectorBytes` | positive integer | 4 MiB | Values above 16 MiB are reduced to 16 MiB. |
| `runBudgetMs` | positive integer | 30000 | Values above 120000 are reduced to 120000. |

Each request runs one batch. With `fullSweep: true`, `details` has the
`operationId`, `status`, and `remaining`. While `details.status` is `running`,
repeat the request with that `operationId` to process the next batch. A
`failed` operation cannot be resumed; start a new sweep without an
`operationId`.

```json
{
  "action": "reembedMissingMemories",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 20,
  "message": "...",
  "details": { "operationId": "embedding-repair-...", "status": "running", "remaining": 22 }
}
```

### POST /api/repair/re-embed-migration

Re-embed active memories whose stored embedding model or dimensions differ
from the configured embedding target, for one agent.

**Request body** (optional)

| Field | Type | Default | Description |
|---|---|---|---|
| `agentId` | string | credential's agent, else daemon agent | Also `agent_id`, query parameter, or header. |
| `batchSize` | integer | `50` | 1–500. |
| `dryRun` | boolean | `false` | Report the selection without embedding. |
| `all` | boolean | `false` | Select memories even when their metadata matches the target. |
| `cursor` | string | none | Opaque `details.cursor` from a previous response. |

A batch with no failures returns `200` and a `details.cursor` past the last
memory it selected. Repeat with that cursor until `details.selectedThisBatch`
is `0`. Other results:

- `500` with `code: "repair_incomplete"`: some memories failed or changed
  during the batch. Memories already re-embedded are kept, and
  `details.cursor` is the cursor you sent, so the same request retries.
- `500` with `code: "vector_dimension_mismatch"`: the vector index has a
  different size than the configured target. Restart the daemon, then run it
  again.
- `200` with `outcome.status: "skipped"`: the configured embedding profile is
  not the active one, or stopped being active during the batch.

`dryRun: true` returns `totalMatching` and `details`: `selected`,
`selectedThisBatch`, `agentId`, `sources` (source model and dimensions),
`target` (`provider`, `model`, `dimensions`), `estimatedBatches`,
`vecDimensions`, and `vectorIndexRebuildRequired`.

```json
{
  "action": "reembedModelMigration",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 0,
  "message": "dry run: 120 memories selected; 50 in the next batch",
  "totalMatching": 120,
  "details": {
    "selected": 120,
    "selectedThisBatch": 50,
    "target": { "provider": "ollama", "model": "nomic-embed-text", "dimensions": 768 },
    "estimatedBatches": 3,
    "vectorIndexRebuildRequired": false,
    "cursor": null
  }
}
```

### POST /api/repair/resync-vec

Add stored embeddings that are missing from the vector index, for one agent.

**Request body** (optional)

| Field | Type | Description |
|---|---|---|
| `agentId` | string | Also `agent_id`, query parameter, or header. |
| `batchSize` | positive integer | Rows per batch; default and maximum 50. |
| `maxVectorBytes` | positive integer | Vector bytes per batch; default and maximum 256 KiB. |
| `maxBatches` | positive integer | Batches per request; default and maximum 20. |
| `runBudgetMs` | positive integer | Time per request in milliseconds; default 10000, maximum 15000. |

Values above a maximum are reduced to it.

**Response**

```json
{
  "action": "resyncVectorIndex",
  "success": false,
  "outcome": { "status": "partial", "reason": "resyncVectorIndex paused after bounded work; ..." },
  "affected": 50,
  "message": "resyncVectorIndex paused after bounded work; processed 50, some work remaining; checkpoint vector-repair-...",
  "operation": "resync",
  "agentId": "default",
  "checkpointId": "vector-repair-...",
  "phase": "missing-vectors",
  "status": "running",
  "cursor": "...",
  "processed": 50,
  "skipped": 0,
  "failed": 0,
  "remaining": 1,
  "remainingStatus": "some",
  "batches": 1,
  "details": { "maxRowsPerBatch": 50, "maxBytesPerBatch": 262144, "maxDeadlineMs": 2000 }
}
```

- Repeat the request while `outcome.status` is `partial`. `success` is `true`
  only when the repair is complete.
- `remainingStatus` is `none` or `some`. `remaining` is `0` or `1`, not a
  count.
- `skipped` counts embeddings that cannot be indexed. `failed` counts write
  failures that can be retried.

### POST /api/repair/clean-orphans

Remove embedding rows, and their vector-index rows, whose memory is deleted,
missing, or owned by a different agent than the embedding, for one agent.

Request body, limits, response shape, and status codes are the same as
[`POST /api/repair/resync-vec`](#post-apirepairresync-vec), with
`action: "cleanOrphanedEmbeddings"` and `operation: "clean-orphans"`.

### GET /api/repair/dedup-stats

Exact-duplicate statistics for one agent (`agentId` query parameter or
`x-signet-agent-id` header).

```json
{ "exactClusters": 4, "exactExcess": 7, "totalActive": 1200 }
```

`exactClusters` counts groups of active, unpinned memories without a manual
override that share a content hash, scope, project, visibility, and set of
classifications; `exactExcess` counts the extra copies; `totalActive` counts
the agent's active memories.

### POST /api/repair/deduplicate

Deduplicate one agent's memories by content hash, and optionally by vector
similarity. Only memories with the same project, scope, visibility, and set of
classifications are merged. Each group keeps one memory; the others are
soft-deleted. Pinned memories and memories with a manual override are excluded.

**Request body** (optional)

| Field | Type | Default | Description |
|---|---|---|---|
| `agentId` | string | credential's agent, else daemon agent | Also `agent_id`, query parameter, or header. |
| `scope` | `agent` or `all` | `agent` | `all` runs once per agent. |
| `batchSize` | integer | `memory.pipelineV2.repair.dedupBatchSize` (100) | Most groups to process, 1–500. |
| `dryRun` | boolean | `false` | Count without deleting. |
| `semanticEnabled` | boolean | `false` | Also match by vector similarity. |
| `cursor` | string | none | `details.cursor` from a similarity run that stopped early. |
| `semanticThreshold` | number | `memory.pipelineV2.repair.dedupSemanticThreshold` (0.92) | 0–1. |

If a request finds exact duplicates, it merges those and leaves the similarity
search to the next request. A dry run counts both. The similarity search starts
with the newest memories.

While work remains, `details.semanticStoppedEarly` is `true`. Send
`details.cursor` as `cursor` in the next request; if it is `null`, repeat the
same request. `cursor` needs `semanticEnabled` and a single agent. With
`"scope": "all"`, `details.cursors` maps agents to their cursors. Continue each
one in its own request, with its `agentId` and without `scope`.

Returns `RepairResult` plus `clusters` when it covers one agent.

### POST /api/repair/relink-entities

Link memories that have no entity mentions to existing entities named in their
content, for one agent. Does not create entities.

**Request body** (optional)

| Field | Type | Default | Description |
|---|---|---|---|
| `agentId` | string | credential's agent, else daemon agent | Also `agent_id`, query parameter, or header. |
| `batchSize` | integer | `500` | 1–500. |
| `dryRun` | boolean | `false` | Match without writing. |
| `cursor` | string | none | Opaque `cursor` from the previous response. |

**Response**

```json
{
  "action": "relink-entities",
  "dryRun": true,
  "processed": 500,
  "linked": 398,
  "entities": 398,
  "aspects": 0,
  "attributes": 0,
  "remaining": 7267,
  "projectedRemaining": 6869,
  "cursor": "eyJ2Ij...",
  "affected": 0,
  "complete": false,
  "message": "dry run: 398 link(s) would be added across 398 memories; 6869 would remain unlinked"
}
```

`affected` counts memories that gained links. `remaining` counts unlinked
memories; in a dry run, `projectedRemaining` is the number that would remain
after applying the batch. Send `cursor` back to continue until `complete` is
`true`.

### POST /api/repair/prune-generic-entities

Delete non-concrete, unpinned entities for one agent. Dry run is the default.

**Request body** (optional)

| Field | Type | Default | Description |
|---|---|---|---|
| `agentId` | string | credential's agent, else daemon agent | Also `agent_id`, query parameter, or header. |
| `dryRun` | boolean | `true` | |
| `candidateLimit` | integer | `100` | Matching entities per request; 1–500. |
| `inspectionLimit` | integer | `max(1000, candidateLimit × 10)` | Inspected entities per request; 1–5000. |
| `cursor` | string | | Pass back the opaque `details.cursor` from the previous response. |

**Response for an unfinished scan**

```json
{
  "action": "pruneGenericEntities",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 0,
  "message": "...",
  "details": {
    "status": "partial",
    "complete": false,
    "candidateLimit": 100,
    "inspectionLimit": 1000,
    "inspected": 1000,
    "matched": 0,
    "remaining": "unknown",
    "cursor": "eyJ2IjoxLCJrIjoicHJ1bmUtZ2VuZXJpYy1lbnRpdGllcyIs...",
    "reason": "inspection_limit"
  }
}
```

Read `details.complete`, not `outcome`, to tell whether the scan is finished.
While it is `false`, send `details.cursor` back to continue. `reason` says why
the request stopped: `candidate_limit`, `inspection_limit`, `deadline`,
`cancelled`, `pressure`, or `changed`.

### POST /api/repair/background-sessions

Purge one agent's captured sessions that came from Signet's own background
agent runs. A session matches only when its stored project is exactly one of
these directories:

- `acpx-background` in the workspace runtime directory
- the older `.daemon/acpx-background` in the workspace
- the directory either one resolves to through symlinks

If a symlink points to a directory you also work in, your sessions there match
too.

**Request body** (optional): `agentId`, `batchSize` (1–500, default 50),
`dryRun` (default `true`). A dry run lists up to `batchSize` session keys in
`preview` and the full count in `totalMatching`. A live run returns `partial`
while sessions remain. Repeat it to continue.

### POST /api/repair/prune-chunk-groups

Delete one agent's unpinned entities of type `chunk_group`.

**Request body** (optional): `agentId`, `scope` (`"all"` to run once per
agent), `batchSize` (1–500, default 500), `dryRun` (default `false`). A dry run
reports the total count in `affected`; a live run deletes at most `batchSize`.

### POST /api/repair/prune-singleton-entities

Delete `extracted` entities with at most `maxMentions` mentions and no aspects
or attributes, along with their mentions and relations, for one agent. Pinned
entities are kept.

**Request body** (optional): `agentId`, `scope` (`"all"`), `batchSize` (1–500,
default 200), `dryRun` (default `false`), `maxMentions` (1–100, default 1).

### POST /api/repair/cluster-entities

Run community detection over one agent's entity graph. The agent comes from
the `agentId` query parameter or `x-signet-agent-id` header, not the body.

**Response**: `{ communities, modularity, quality, members }`.

### GET /api/repair/cold-stats

Statistics for archived (cold-tier) memories.

```json
{
  "count": 12,
  "oldest": "2026-01-01T00:00:00.000Z",
  "newest": "2026-06-01T00:00:00.000Z",
  "totalBytes": 48213,
  "byReason": { "retention_decay": 12 }
}
```

### GET /api/repair/dead-memories

List active memories with importance at most 0.8 that have low confidence or
have not been accessed recently, for one agent. Pinned memories are excluded.

**Query parameters**

| Name | Default | Description |
|---|---|---|
| `maxConfidence` | `0.1` | 0–1. Memories below this are `low_confidence`. |
| `maxAccessDays` | `90` | Days since last access (or creation, if never accessed). |
| `limit` | `200` | Maximum 500. |

**Response**: `{ count, memories }`. Each memory has `id`, `content`,
`confidence`, `last_accessed`, `importance`, and `reason` (`low_confidence`,
`never_accessed`, or `stale`). Invalid values return `400`.

### POST /api/repair/dead-memories/forget

Soft-delete the supplied memories by ID for one agent. Each memory is checked
against the dead-memory rule again. Pinned memories, other agents' memories, and
memories that no longer qualify are skipped.

**Query parameters**: `maxConfidence` and `maxAccessDays`, as in the list route.
Pass the values you listed with.

**Request body**: `{ "ids": ["mem-1", "mem-2"], "agentId": "default" }`. `ids`
must be a non-empty array of at most 500 non-empty strings; otherwise `400`.

**Response**: `{ "forgotten": 1, "requested": 2, "skipped": 1 }`. `skipped`
counts IDs that were pinned, already deleted, not found, owned by another agent,
or no longer dead.

### POST /api/repair/migration-verify

Verify the database again when automatic verification after a migration has
stopped and the rollback backup is still kept.

**Request body** (optional): `{ "reason": "..." }`, an audit reason of at most
2000 bytes. The `x-signet-reason` header also works.

The check can take up to 15 minutes on a large database, and other database
work waits for it.

**Response**:
`{ status, checkpointKey, checkpointStatus, backup, releasedBackups, resultStored, messages, elapsedMs,
attemptDeadlineMs, auditId, migrationBackupPending, ftsStartupRecovery,
outcome, success }`. Refusals give `error`, `reason`, `outcome`, and `success: false`.

| Status | Meaning |
|---|---|
| `200` | `status: "pass"`. The database is verified and the backups named in `releasedBackups` are deleted. `migrationBackupPending: true` means another backup still needs verification. |
| `422` | `status: "failed"`. The check found corruption. Writes are blocked and the backup is kept. Restore the database from a verified backup. |
| `503` | `status: "incomplete"` or `reason: "unavailable"`. The check did not finish or could not start; try again. |
| `404` | `reason: "no_backup"`. No rollback backup is waiting for verification. |
| `409` | `reason: "not_parked"` (the daemon is usually still verifying automatically) or `"in_progress"` (another manual verification is running). |

### POST /api/repair/integrity-check

Run SQLite `integrity_check` on the whole database. If it finds a problem, also
run `quick_check`. Takes no body.

**Response**: `{ ok, messages, quickCheck, fullCheck, clearedFindings }`.
`quickCheck` and `fullCheck` are each `{ ok, messages }`; the top-level `ok` and
`messages` repeat `fullCheck`. A result with problems is still `200`.

If the whole database passes, `clearedFindings` lists the tables that failed an
earlier background check. If anything fails, nothing is cleared.

| Status | Meaning |
|---|---|
| `503` | `reason: "unavailable"`. The check could not start, or its result did not arrive in time; try again. |
| `409` | `reason: "in_progress"`. Another manual integrity check or migration verification is running. |

While the check runs, other database work waits, up to 15 minutes on a large
database. For routine checks, read `databaseIntegrity` in
[`GET /health`](/api/health-status/#get-health).

### POST /api/repair/rebuild-indexes

Run the integrity check above, a full-text index check with repair, and a re-embed
pass of up to 200 memories missing embeddings, across all agents. Takes no
body. If the integrity check returns `503` or `409`, the request fails the same
way.

**Response** (`200`, also when a step finds a problem)

```json
{
  "integrity": { "ok": true, "messages": [] },
  "fts": { "repaired": false, "message": "..." },
  "embeddings": { "reembedded": 0, "totalMissing": 0, "crossAgentHashConflicts": 0 },
  "summary": "integrity: ok · FTS: consistent · embeddings: re-embedded 0 of 0 missing"
}
```

If the integrity check fails, `integrity.ok` is `false`, `summary` starts with
`blocked:`, and nothing is checked or written after it. Back up the database
and repair it before you run this again.

Read `fts.message` for the full-text result. `embeddings.totalMissing` covers
only this batch; use
[`GET /api/repair/embedding-gaps`](#get-apirepairembedding-gaps) for one
agent's totals.

### POST /api/repair/backfill-hints

Queue hint generation for unscoped memories that have no hints. Not
agent-scoped. Returns `400` when `memory.pipelineV2.hints.enabled` is not
`true`.

**Request body** (optional): `batchSize` (1–200, default 50), `cursor`.

**Response**: `{ action: "backfill-hints", enqueued, processed, affected,
remaining, cursor, complete, message }`. Send `cursor` back while `complete` is
`false`.

### POST /api/repair/backfill-skipped

Retired. Always returns `410`.

### GET /api/troubleshoot/commands

List the allowed troubleshooting commands.

**Response**: `{ commands: [{ key, display }] }`. Keys: `status`,
`daemon-status`, `daemon-logs`, `embed-audit`, `embed-backfill`, `sync`,
`recall-test`, `skill-list`, `secret-list`, `daemon-stop`, `daemon-restart`,
`update`.

### POST /api/troubleshoot/exec

Run one allowed `signet` CLI command and stream its output as server-sent
events.

**Request body**: `{ "key": "daemon-status" }`. An unknown key returns `400`;
a missing `signet` executable returns `500`. `embed-backfill`, `sync` and
`update` each run once at a time; a second request returns `409` until the first
has ended.

**Events** (JSON in `data`)

| `type` | Fields |
|---|---|
| `started` | `key`, `command` |
| `accepted` | `action`, `mode`, `pid`. `daemon-stop` and `daemon-restart` only. |
| `stdout`, `stderr` | `data` |
| `exit` | `code` |
| `error` | `message` |

Each command either reads or changes something:

| Commands | Time limit | Client disconnects |
|---|---|---|
| `status`, `daemon-status`, `daemon-logs`, `embed-audit`, `recall-test`, `skill-list`, `secret-list` | 60 seconds | The command is ended. |
| `embed-backfill`, `sync`, `update` | 20 minutes | The command keeps running to its end or its time limit. You no longer get its output. |

A command that reaches its time limit, or a read command whose client leaves, is
ended together with the processes it started. On Linux and macOS they get
`SIGTERM`, then `SIGKILL` after 5 seconds, and so does what a finished command
leaves running in the background. A process that moved itself to another process
group is not ended. On Windows the process tree is ended at once, but processes
whose parent has already exited are not found. After a time limit, the stream
ends with `error` instead of `exit`, once the command has ended. When the daemon
exits, commands that still run are ended too.

`daemon-stop` and `daemon-restart` end the stream without `exit`, before the
daemon stops.

For `daemon-restart`, `accepted` means that the restart is under way: the running
daemon is about to exit and a new one is started. It does not mean that the new
one is ready. Before that, the new daemon checks whether it can start with the
current `agent.yaml`. If it cannot, or if the check hangs, the stream
ends with `error` and the reason, and the running daemon stays up. A new version
that exits without an answer, such as one from before this check, is started
unchecked, and the daemon log says so. A second restart request joins the first.
After a restart is accepted, `daemon-stop` returns `error` until the new daemon
runs.

For `daemon-stop`, `accepted` means that the daemon began to shut down, not that
it has stopped. When launchd manages the daemon, the daemon first removes its
launchd job and login item, so it stays stopped until `signet daemon start`. If
launchd refuses, the stream ends with `error` instead of `accepted`, and the
daemon keeps running. If a job was unloaded but its login item cannot be removed,
the `error` names that job, which starts again at the next login. A container
restart policy, such as the one in the Docker stack, can start the daemon again.

## Local core maintenance

Inspect, snapshot, and export the workspace database while the daemon runs.

**Access.** All three routes require `admin` and a local connection: the
host's private socket, or a direct loopback connection. In a claimed
organization they work only over the private socket; other connections get
`403 host_operation_local_only`. There, the request must carry the
organization owner's session as a bearer credential, except
`storage.snapshot`, which requires a request without a credential. Run
snapshots with the CLI on the instance host.

Errors are `{ "error": { "code", "message" } }`: `400` (`INVALID_REQUEST` or
`LIMIT_EXCEEDED`) for invalid bodies and exceeded limits, `403`
(`UNAUTHORIZED`) for refused callers or operations, `429` for too many open
exports, and `503` when the operation is unavailable.

### POST /api/maintenance/core

```json
{ "op": "offline.inspect", "payload": { "scope": { "kind": "workspaceBackup" }, "includeMemoryCount": true } }
```

Returns the operation's typed response. Allowed `op` values:
`offline.inspect`, `offline.vectorInspect`, `storage.snapshot`,
`offline.exportOpen`, `offline.exportPage`, and `offline.exportClose`. Import
and vector migration run only offline and return `403` here.

**Inspect.** `offline.inspect` returns `current`, `schemaKind`,
`userVersion`, `latestVersion`, and `memoryCount` when requested.

**Snapshot.** Omit `destination` (`400` if sent). The daemon writes a verified
copy under the workspace's `backups/core` directory and returns
`snapshotPath`. Snapshots are limited to 1 GiB.

**Export.** `offline.exportOpen` returns a token. Send it with each
`offline.exportPage`, then close the export. If you send a `clientNonce` on
open, repeat it on page and close. Every page reads the same database version.
A token expires after
five minutes without a page, and six hours after open in any case. On
`SNAPSHOT_EXPIRED` or `RESTART_REQUIRED` (both `503`), open a new export. On
`409 AUTHORITY_CHANGED`, discard the partial export and start a new one.

Agent-scoped exports contain only memories of the requested visibility,
project, and session; entities and relations are exported only in a
`workspaceBackup` scope. In a claimed organization, exports are limited to
what the owner can read (`audienceScoped: true` in the open response), so
they are not full workspace backups.

### POST /api/maintenance/core/snapshots/:id

Keep a snapshot for another five minutes while you copy it. `:id` is the file
name without `.db`. Returns `{ "renewed": true }`. A snapshot is deleted five
minutes after it completes or was last renewed, and after six hours in any
case.

### DELETE /api/maintenance/core/snapshots/:id

Remove a snapshot after you have copied it. Returns `{ "released": true }`.

For both routes, unknown IDs and snapshots created by another caller return
`403`, and an expired snapshot returns `409 SNAPSHOT_EXPIRED`. If removal
fails, the route returns `503`; try again.

## Pipeline

### GET /api/pipeline/status

Pipeline status snapshot for the dashboard. Standard daemon authentication.

**Response fields**

| Field | Description |
|---|---|
| `workers` | Worker state: `llmConcurrency`, `summary`, `document` (`running`, `inFlight`, `maxInFlight`), `retention`, `maintenance`, `synthesis`, `hints`, `dreaming`. |
| `databaseMaintenance.vacuumConversion` | `{ state, attempts, maxAttempts, requestedAt, startedAt, completedAt, updatedAt, lastError }` for the SQLite conversion. `state` is `not_required`, `pending`, `running`, `completed`, or `failed`. |
| `providerResolution` | As in `GET /api/status`. |
| `queues` | `{ memory, summary }`, each with `pending`, `leased`, `completed`, `failed`, `dead` counts. |
| `diagnostics` | The cached diagnostics report. |
| `latency`, `errorSummary` | Request analytics. |
| `mode` | `disabled`, `paused`, `frozen`, `shadow`, or `controlled-write`, checked in that order. |
| `feedback` | Feedback telemetry. |
| `traversal` | `{ enabled, lastRun }`. |

Returns `503` when the database owner is unavailable. In organization mode
returns `{ "status": "unavailable", "reason": "scoped_totals_omitted" }`.

### POST /api/pipeline/pause

Set `memory.pipelineV2.paused: true` in `agent.yaml` and restart the pipeline
runtime with the new setting, without restarting the daemon. While paused,
the Dreaming worker is not started.

Requires the `admin` permission and uses the admin rate limit. The credential
must not be bound to an agent or limited to projects.

**Response**

```json
{
  "success": true,
  "changed": true,
  "paused": true,
  "file": "/home/user/.agents/agent.yaml",
  "mode": "paused"
}
```

`changed` is `false` when the file already had the requested value.

**Errors** (`{ error, reason }`)

| Status | `reason` | When |
|---|---|---|
| `400` | `invalid_config` | The config file is not valid. |
| `401` | `missing_credential` | No principal. |
| `403` | `permission`, `agent_not_permitted`, `project_not_permitted` | Not an unrestricted administrator. |
| `404` | `config_not_found` | No config file. |
| `409` | `pipeline_transition` | Another pause or resume is running. |
| `409` | `config_symlink` | The config file is a symbolic link; it is not changed. |
| `413` | `config_too_large` | The config file is too large. |
| `503` | `pipeline_unavailable`, `config_read_deadline`, `config_busy` | The pipeline runtime is not initialized, the config read timed out, or another change to `agent.yaml` is still in progress. |
| `500` | `pipeline_transition_failed` | The transition failed. |

### POST /api/pipeline/resume

Set `memory.pipelineV2.paused: false` and restart the pipeline runtime.
Permission, response shape, and errors are the same as
[`POST /api/pipeline/pause`](#post-apipipelinepause).

### Pipeline model catalog

The model catalog is the built-in list of pipeline model presets. Standard
daemon authentication.

| Method | Path | Description |
|---|---|---|
| GET | `/api/pipeline/models` | `{ models, registry }`. Query `provider` filters by provider; `deprecated=true` includes deprecated entries. |
| GET | `/api/pipeline/models/by-provider` | Object of provider name to model entries. |
| POST | `/api/pipeline/models/refresh` | `{ models, registry }`, with `models` grouped by provider. More than one call per 60 seconds returns `429` with the same body plus `throttled: true`. |

Each model entry is `{ id, provider, label, tier, deprecated }`. `registry` is
`{ initialized, lastRefreshAt, modelCounts }`.
