---
title: "Operations API"
description: "Git sync, updates, diagnostics, repair, and pipeline operation endpoints."
---

Git sync, updates, diagnostics, repair, local core maintenance, and pipeline
operation endpoints.

[Back to HTTP API overview](/api/).

Health probes, `GET /api/status`, and queue diagnostics are documented in the
[Health and status API](/api/health-status/).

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

Fields with the wrong type are ignored. When `autoSync` or `syncInterval` is
supplied, the sync timer is stopped and restarted if `autoSync` is on.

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

`persisted` is `false` when the settings applied but could not be written.
Invalid values return `400` with `success: false` and an `error` message.

### POST /api/update/run

Install an update. A daemon restart is required to activate it.

**Request body** (optional)

| Field | Type | Description |
|---|---|---|
| `targetVersion` | string | Version to install. Without it, the daemon runs an update check and installs the latest version. |

Without `targetVersion`:

- If an update is already installed and waiting for a restart, returns
  `success: true`, `restartRequired: true`, and `installedVersion`.
- If the daemon already runs the latest version, returns `success: true`,
  `restartRequired: false`, and `message: "Already running the latest version."`.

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
`no_target_version`, `unsupported_installation`, `unsupported_runtime_update`,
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

Full diagnostic report from the cached report.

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
or `openclaw`. `queue`, `openclaw`, and `workloads` are served by their own
routes. Unknown domains return `400 { "error": "Unknown domain: <name>" }`.
In organization mode returns the `scoped_totals_omitted` body.

### GET /api/diagnostics/workloads

In-flight workload pressure for one agent. Counts are held in memory except
the `dreaming` block, which reads stored pass and attention rows.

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
| `artifacts` | `manifests`, `transcriptArtifacts`, `summaryArtifacts`, `pendingSummaries`, `failedSummaries`, `missingTranscriptArtifacts`, `missingSummaryArtifacts`. |
| `audit` | `{ latestLogs, finalLogs, newestAuditAt }`. For agent-scoped requests the counts are `0` and `omittedReason` explains that legacy audit logs are not agent-scoped. |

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

Record an OpenClaw plugin heartbeat. The heartbeat is held in memory.

**Request body**

| Field | Type | Description |
|---|---|---|
| `pluginVersion` | string, required | Truncated to 128 characters. |
| `hooksRegistered` | string[] | Up to 50 names, 128 characters each. |
| `lastHookCall` | string | Truncated to 512 characters. |
| `lastError` | string | Truncated to 512 characters. |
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

**Request headers** (optional; `POST /api/repair/dead-memories/forget` ignores
them and records fixed audit metadata)

| Header | Description |
|---|---|
| `x-signet-reason` | Audit reason. Default `manual repair`. |
| `x-signet-actor` | Audit actor when the request carries no credential. Default `operator`. With a credential, its subject is recorded. |
| `x-signet-actor-type` | `operator` (default), `agent`, or `daemon`. |
| `x-signet-request-id` | Audit request ID. Default: a random UUID. |

**Policy gate.** The actions in the cooldown table below run through a gate:

- When `memory.pipelineV2.autonomous.frozen` is set, every gated action is
  refused.
- With `x-signet-actor-type: agent`, the action is refused when
  `autonomous.enabled` is `false`, and otherwise limited by a per-action
  cooldown and hourly budget. Operator and daemon requests skip this cooldown
  and budget. A live re-embed also takes the embedding-repair lease, whose
  cooldown and `reembedHourlyBudget` apply to every actor.

Unless noted, gated actions return `RepairResult`:
`{ action, success, outcome, affected, message, preview?, totalMatching?, details? }`.

**Cooldowns and hourly budgets** (agent actors only; config keys under
`memory.pipelineV2.repair`)

| Actions | Cooldown | Hourly budget |
|---|---|---|
| requeue-dead, release-leases, clean-orphans | `requeueCooldownMs` (60 s) | `requeueHourlyBudget` (50) |
| check-fts | `reembedCooldownMs` (300 s) | 5 |
| re-embed, resync-vec | `reembedCooldownMs` (300 s) | `reembedHourlyBudget` (10) |
| re-embed-migration | none | `reembedHourlyBudget` (10) |
| deduplicate | `dedupCooldownMs` (600 s) | `dedupHourlyBudget` (3) |
| prune-chunk-groups | 60 s | 5 |
| prune-singleton-entities, prune-generic-entities | 60 s | 10 |

**Request bodies.** Routes that take a JSON body check it against Signet's
generated request schemas. A wrong type, a value outside the listed
range, an empty `ids` list, or an unknown field returns `400` with `error` and
`outcome: { "status": "invalid", "field", "reason" }`; nothing is changed.
Malformed JSON returns `400` with `reason: "invalid_request"`.

**Outcomes.** Gated actions, retention-sweep, migration-verify, and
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

A `429` from the per-action gate has `outcome.retryAfterMs` and a
`Retry-After` header. A `429` from the embedding-repair lease has neither;
`message` gives the reason.

relink-entities, backfill-hints, dead-memories/forget, cluster-entities,
rebuild-indexes, and the `GET` routes return their own shapes on success,
without `outcome` or `success`. Errors raised outside the repair itself can
return only `error`.

**Agent scope.** Entity and memory repairs act on one agent, resolved like the
other agent-scoped routes, except backfill-hints and rebuild-indexes, which
cover every agent. Pruning, deduplicate, and dead-memories/forget never remove
pinned rows. deduplicate, prune-chunk-groups, and prune-singleton-entities
also accept `"scope": "all"` (without `agentId`; `400` with it) to run once per
agent. With more than one agent, the result sums `affected`, joins the
messages, sets `details.agents` to the number of agents, and uses the first
`outcome` that is not `completed`. With `x-signet-actor-type: agent`, the
cooldown and budget are checked again for each agent, so one agent's run can
cause the rest to be refused with `429` ([#2557](https://github.com/Signet-AI/signetai/issues/2557)). Read `affected` and
`message` to see whether anything changed before the refusal.

**Resumable cursors.** relink-entities, backfill-hints, re-embed-migration, and
prune-generic-entities return an opaque `cursor` string. Send it back unchanged
to the same route for the same agent. A cursor issued for another agent or
another repair, or one that is not a cursor the daemon issued, returns `400`
with `outcome: { "status": "invalid", "field": "cursor" }` and changes nothing.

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

Release memory job leases older than the worker lease timeout. Jobs with
retries left return to `pending`; jobs at `max_attempts` move to `dead`.

```json
{
  "action": "releaseStaleLeases",
  "success": true,
  "outcome": { "status": "completed" },
  "affected": 3,
  "message": "released 2 stale lease(s) back to pending and dead-lettered 1 exhausted job(s)"
}
```

Takes no body. The release runs in batches of 1,000 with a 30-second limit;
batches already committed stay released. When the database owner is
unavailable or the limit is reached, the request fails with a `500` or `503`
error instead of a `RepairResult`; send it again to continue.

### POST /api/repair/check-fts

Check the memory full-text index against the memories table and detect
tokenizer drift.

**Request body** (optional): `{ "repair": true }` rebuilds or recreates the
index when it is inconsistent. For agent and daemon actors, a row-count
mismatch is rebuilt only when a second repair request still finds it; an
operator request rebuilds on the first. If a rebuild is already running, the
request reports that and does not start another.

Returns `RepairResult`. `success: true` means the check ran, not that the
index is consistent; read `message`. When the index state is missing, the
response reports success without rebuilding and its `message` asks you to
restart the daemon. Returns `503` while database maintenance is closing.

### POST /api/repair/retention-sweep

Run a retention cleanup sweep now instead of waiting for the retention worker.
Not gated.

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

`maxBatches` is accepted and ignored: each request runs one batch.

With `fullSweep: true`, `details` normally has the `operationId`, `status`,
and `remaining`. While `details.status` is `running`, repeat the request with
that `operationId` to process the next batch. Other requests ignore
`operationId`.

For a full sweep that is not a dry run and passes the repair gate, an unknown
`operationId` returns `400`. Dry runs and single batches do not look up the ID.
A `failed` operation cannot be resumed; start a new sweep without an
`operationId`.

| Result | HTTP | `outcome` |
|---|---|---|
| The batch ran, or nothing is missing | `200` | `completed` |
| Stopped by the time or byte limit, or by the client disconnecting, with no failures | `200` | `partial` |
| Another embedding repair holds the lease | `409` | `refused`, `conflict` |
| The repair's cooldown or hourly budget is used up, or every remaining memory is waiting out a retry delay | `429` | `refused`, `cooldown` or `budget` |
| Some memories could not be embedded or saved | `500` | `failed`, `code: "repair_incomplete"`. Memories already embedded are kept and counted in `affected`. |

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
  `details.cursor` is `null`. Memories already re-embedded are kept and
  counted in `affected`.

`dryRun: true` returns `totalMatching` and `details`: a `null` `cursor`, `selected`,
`selectedThisBatch`, `agentId`, `sources` (source model and dimensions;
`provider` is `not-recorded`), `target` (`provider`, `model`, `dimensions`),
`estimatedBatches`, `vecDimensions`, and `vectorIndexRebuildRequired`.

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

Insert canonical embeddings that are missing from the derived vector index,
for one agent. Vector rows without a canonical embedding are kept.

**Request body** (optional)

| Field | Type | Description |
|---|---|---|
| `agentId` | string | Also `agent_id`, query parameter, or header. |
| `batchSize` | positive integer | Rows per owner batch; default and maximum 50. |
| `maxVectorBytes` | positive integer | Vector bytes per batch; default and maximum 256 KiB. |
| `maxBatches` | positive integer | Batches per request; default and maximum 20. |
| `runBudgetMs` | positive integer | Time per request in milliseconds; default 10000, maximum 15000. |

Values above a maximum are reduced to it. `allAgents: true` or `scope: "all"`
returns `403` with only `error`.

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

- Progress is checkpointed per operation and agent. Repeat the request while
  `status` is `running`. `success` is `true` only when `status` is
  `complete`.
- Paused work returns `200` with `outcome.status: "partial"`. A failure
  returns `500` with `code: "vector_repair_failed"`; its `status` can still be
  `running`, so read `outcome` for the result of the request.
- A gate refusal has `status: "failed"`, `checkpointId: "not-created"`, and no
  `details`.
- `remaining` is a presence marker (`0` none, `1` some), not a count;
  `remainingStatus` is `none` or `some`.
- `skipped` counts malformed or oversized canonical vectors. `failed` counts
  retryable write failures.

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
similarity. Each group keeps one memory, which takes the tags of the others;
the others are soft-deleted. Pinned memories and memories with a manual
override are excluded.

**Request body** (optional)

| Field | Type | Default | Description |
|---|---|---|---|
| `agentId` | string | credential's agent, else daemon agent | Also `agent_id`, query parameter, or header. |
| `scope` | `agent` or `all` | `agent` | `all` runs once per agent. |
| `batchSize` | integer | `memory.pipelineV2.repair.dedupBatchSize` (100) | Most groups to process, 1–500. A dry run with `semanticEnabled` applies it to exact and similar groups separately. |
| `dryRun` | boolean | `false` | Count without deleting. |
| `semanticEnabled` | boolean | `false` | Also match by vector similarity. |
| `semanticThreshold` | number | `memory.pipelineV2.repair.dedupSemanticThreshold` (0.92) | 0–1. |

Use `semanticEnabled` only in a workspace with one agent.

Returns `RepairResult` plus `clusters`. A `"scope": "all"` result for more than
one agent has no `clusters`.

### POST /api/repair/relink-entities

Link memories that have no entity mentions to existing entities named in their
content, for one agent. Does not create entities and is not gated.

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

Memories are visited in id order. Each response returns an opaque `cursor`
(past the last memory visited), `affected` (memories that gained links; `0` in
a dry run), and `complete`. Send `cursor` back to continue until `complete` is
`true`. A live call reports `remaining` as the number of unlinked memories
after `cursor`. A dry run reports `remaining` as all unlinked memories and
`projectedRemaining` as the number that would remain after applying the batch.

### POST /api/repair/prune-generic-entities

Delete non-concrete, unpinned entities for one agent. Dry run is the default.

**Request body** (optional)

| Field | Type | Default | Description |
|---|---|---|---|
| `agentId` | string | credential's agent, else daemon agent | Also `agent_id`, query parameter, or header. |
| `dryRun` | boolean | `true` | |
| `candidateLimit` | integer | `100` | Matching entities per request; 1–500. `batchSize` is accepted as a fallback. |
| `inspectionLimit` | integer | `max(1000, candidateLimit × 10)` | Inspected entities per request; 1–5000. |
| `cursor` | string | | Pass back the opaque `details.cursor` from the previous response. |

Each request also stops after 5 seconds of scanning. A cursor for a different
agent or repair, or a malformed one, returns `400`. A cursor from an older scan
generation restarts the scan.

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
`reason` is `candidate_limit`, `inspection_limit`, `deadline`, `cancelled`,
`pressure`, or `changed`. A complete scan has `status: "complete"`,
`remaining: 0`, and no `reason`. A live run that stops with `pressure` or
`cancelled` deletes nothing, returns `outcome.status: "partial"`, and returns
the cursor it was given, so resuming re-inspects the unapplied candidates.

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
Not gated.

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

Before the cold tier exists, returns `{ "count": 0, "message": "Cold tier not yet initialized (migration pending)" }`.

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

Soft-delete the supplied memories by ID for one agent. Pinned memories and
other agents' memories are skipped.

**Request body**: `{ "ids": ["mem-1", "mem-2"], "agentId": "default" }`. `ids`
must be a non-empty array of at most 500 non-empty strings; otherwise `400`.

**Response**: `{ "forgotten": 1, "requested": 2, "skipped": 1 }`, after the
delete has committed. `requested` counts distinct IDs. `skipped` counts those
that were pinned, already deleted, not found, or owned by another agent.

### POST /api/repair/migration-verify

Re-verify a parked migration rollback backup. Runs one full integrity check
through the DB owner and records the outcome. Used by
`signet repair migration-verify`.

**Request body** (optional): empty, or `{ "reason": "..." }` with a
nonblank string of at most 2000 UTF-8 bytes. Without it, the
`x-signet-reason` header (same limit) or a generic reason is recorded. Any
other body returns `400` before any work starts, as described under
[Repair](#repair).

The DB owner runs the full integrity check itself and records the outcome
in the same job; no caller-supplied result is accepted. The check can take up
to 15 minutes on a large database, and other database work waits for it. If an
earlier run recorded `complete` but did not finish releasing the backup, the route
finishes the release and returns `200`.

**Response**:
`{ status, checkpointKey, checkpointStatus, backup, messages, elapsedMs,
attemptDeadlineMs, auditId, migrationBackupPending, ftsStartupRecovery,
outcome, success }`. Refusals give `error`, `reason`, `outcome`, and `success: false`.
The route uses the standard repair outcomes, with HTTP `422` for an integrity
finding and `404` for a missing backup.

| Status | Meaning |
|---|---|
| `200` | `status: "pass"`. The checkpoint is `complete`, the parked-to-complete change is audited, and that backup is deleted. `ftsStartupRecovery: "next_start"` applies only when no migration backup remains. Otherwise `migrationBackupPending: true` and `ftsStartupRecovery: "blocked"`. |
| `422` | `status: "failed"`. The check found corruption. The checkpoint is `failed:integrity-unverified`, writes are blocked, and the backup is kept. |
| `503` | `status: "incomplete"` when the check missed its deadline or the daemon is shutting down; the checkpoint stays parked. Also `reason: "unavailable"` before integrity maintenance starts or when the database owner is unavailable. |
| `404` | `reason: "no_backup"`. No rollback backup is waiting for verification. |
| `409` | `reason: "not_parked"` (the backup is not parked, usually because the daemon is still verifying it automatically) or `"in_progress"` (another manual verification is running). |

After verification finds corruption, the daemon answers every request other
than `GET`, `HEAD`, and `OPTIONS` with `503` and only `error` and
`repairGuidance`. This route does the same instead of returning `409` with
`reason: "failed_terminal"` ([#2556](https://github.com/Signet-AI/signetai/issues/2556)). Restore the database from a
verified backup.

### GET /api/repair/integrity-check

Run SQLite `quick_check` and `integrity_check`.

**Response**: `{ ok, messages, quickCheck, fullCheck }`. `quickCheck` and
`fullCheck` are each `{ ok, messages }`; the top-level `ok` and `messages`
repeat `fullCheck`.

Both checks scan the whole database inside the daemon process, so on a large
database other requests wait until they finish
([#1782](https://github.com/Signet-AI/signetai/issues/1782)). For routine
checks, read `databaseIntegrity` in
[`GET /health`](/api/health-status/#get-health).

### POST /api/repair/rebuild-indexes

Run the integrity check, a full-text index check with repair, and a re-embed
pass of up to 200 memories missing embeddings, across all agents. Takes no
body. The later steps run even when the integrity check reports problems
([#1782](https://github.com/Signet-AI/signetai/issues/1782)).

**Response** (`200`, also when a step finds a problem)

```json
{
  "integrity": { "ok": true, "messages": [] },
  "fts": { "repaired": false, "message": "..." },
  "embeddings": { "reembedded": 0, "totalMissing": 0, "crossAgentHashConflicts": 0 },
  "summary": "integrity: ok · FTS: consistent · embeddings: re-embedded 0 of 0 missing"
}
```

`embeddings.totalMissing` counts the memories in this batch that are still
missing an embedding, not all of them; use
[`GET /api/repair/embedding-gaps`](#get-apirepairembedding-gaps) for one
agent's totals.
Read `fts.message` for the full-text result. `summary` says `FTS: consistent`
whenever nothing was rebuilt, including when the check was refused
([#2558](https://github.com/Signet-AI/signetai/issues/2558)).

### POST /api/repair/backfill-hints

Queue hint generation for unscoped memories that have no hints. Not
agent-scoped. Returns `400` when `memory.pipelineV2.hints.enabled` is not
`true`.

**Request body** (optional): `batchSize` (1–200, default 50), `cursor`.

**Response**: `{ action: "backfill-hints", enqueued, processed, affected,
remaining, cursor, complete, message }`. A memory that already has a pending or
leased hint job is never queued twice. Send `cursor` back while `complete` is
`false`.

### POST /api/repair/backfill-skipped

Retired. Always returns `410` with an error explaining that session
transcripts are completed at session end and consumed by Dreaming.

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
a missing `signet` executable returns `500`.

**Events** (JSON in `data`)

| `type` | Fields |
|---|---|
| `started` | `key`, `command` |
| `stdout`, `stderr` | `data` |
| `exit` | `code` |
| `error` | `message` |

The command is stopped after 60 seconds. `daemon-stop` and `daemon-restart`
send `started`, `stdout`, and `exit` immediately, then stop the daemon about
one second later; `daemon-restart` starts a new daemon about one second after
that.

## Local core maintenance

Typed maintenance operations that run through the daemon's database owner:
inspection, physical snapshots, portable exports, and internal CLI
telemetry. They never open a second workspace writer and cannot migrate a
live workspace. When the owner is unavailable they return a structured error.

**Access.** All three routes require `admin` and a local connection: the
host's private socket, or a direct loopback connection whose `Host` is
`localhost`, `127.0.0.1`, or `[::1]` and that carries no forwarding headers.
They cannot be enabled as organization remote features. In a claimed
organization they work only over the host's private socket (TCP, even direct
loopback, returns `403 host_operation_local_only`). There, the request must
carry the organization owner's session as a bearer credential (administrator
role alone is not enough), and `storage.snapshot` instead requires a request
without a credential, which acts as the daemon's OS user. Run snapshots with
the CLI on the instance host; a dashboard session cannot request one. The
daemon derives the maintenance principal from authentication and transport;
identities in the payload grant nothing.

Errors are `{ "error": { "code", "message" } }`: `400` (`INVALID_REQUEST` or
`LIMIT_EXCEEDED`) for invalid bodies and exceeded limits, `403`
(`UNAUTHORIZED`) for refused principals or operations, `429` for export
concurrency, and `503` when the owner or the native operation is unavailable.

### POST /api/maintenance/core

```json
{ "op": "offline.inspect", "payload": { "scope": { "kind": "workspaceBackup" }, "includeMemoryCount": true } }
```

Returns the operation's typed response. Allowed `op` values:
`offline.inspect`, `offline.vectorInspect`, `storage.snapshot`,
`offline.exportOpen`, `offline.exportPage`, `offline.exportClose`, and the
internal `telemetry.cliEnqueue`, `telemetry.cliClaim`, and
`telemetry.cliFinish`. Any other operation, including import and vector
migration, returns `403`; those run only offline with the workspace lock held.
Each call has a 30-second deadline.

**Inspect.** `offline.inspect` returns `current`, `schemaKind`,
`userVersion`, `latestVersion`, and `memoryCount` when requested. Asking for a
count when the memories table is absent is an error, not `0`.

**Snapshot.** Omit `destination` (`400` if sent). The daemon allocates a new
file under the workspace's `backups/core` directory (mode `0700`; the file is
`0600` on Unix), supplies the filesystem's free space, and returns
`snapshotPath` after native verification. The copy needs room for the larger
of the database file and its logical size, plus the WAL and a 16 MiB margin,
and is limited to 1 GiB. A failed copy leaves no file. Up to 64 snapshots can
be outstanding.

**Export.** `offline.exportOpen` returns a token bound to the scope, the
principal, and an optional `clientNonce` (1 to 128 bytes; send a fresh one
per CLI invocation and repeat it on page and close). Every page reads the same
database version through a read-only transaction pinned at open; online export
requires WAL mode. A principal can hold four open exports and one per nonce;
the daemon holds 64. Beyond that the route returns `429` with
`retryable: true` and `Retry-After: 1`. A token expires after five minutes
without a page, and six hours after open in any case. Pages hold up to 10,000
rows in about 1 MiB (`maxExportPageRows` in maintenance capabilities); a
single record can be up to 16 MiB minus 64 KiB. An open export can delay WAL
checkpoints until it is closed or expires. Expired tokens fail with code
`SNAPSHOT_EXPIRED` and tokens from before an owner restart with
`RESTART_REQUIRED` (both `503`; open a new export); unknown or foreign tokens
return `400 INVALID_REQUEST`. If the caller's read authority changes while an
export is open, `409 AUTHORITY_CHANGED` means the caller must discard the
partial export and start a new one.

Agent-scoped exports contain only memories of the requested visibility,
project, and session; entities and relations are exported only in a
`workspaceBackup` scope. In a claimed organization, exports are limited to
what the owner can read (`audienceScoped: true` in the open response), so
they are not full workspace backups.

### POST /api/maintenance/core/snapshots/:id

Renews a snapshot allocation for another five minutes so a slow copy is not
reclaimed. `:id` is the UUID file name without `.db`. Returns
`{ "renewed": true }`. A snapshot is reclaimed five minutes after it
completes or was last renewed, and never lives more than six hours.

### DELETE /api/maintenance/core/snapshots/:id

Removes a snapshot allocation after the caller has copied it. Returns
`{ "released": true }`.

For both routes, only the principal that created the snapshot can use it;
unknown or foreign IDs return `403`. An allocation that already expired
returns `409 SNAPSHOT_EXPIRED` for six hours (or until restart). A removal
failure returns `503` and keeps the allocation for a retry. Before its first
snapshot after a restart, the daemon removes leftover allocations it recorded,
not other files in `backups/core`.

## Pipeline

### GET /api/pipeline/status

Pipeline status snapshot for the dashboard. Standard daemon authentication.

**Response fields**

| Field | Description |
|---|---|
| `workers` | Worker state: `llmConcurrency`, `summary`, `document` (`running`, `inFlight`, `maxInFlight`), `retention`, `maintenance`, `synthesis`, `hints`, `dreaming`. |
| `databaseMaintenance.vacuumConversion` | `{ state, attempts, maxAttempts, requestedAt, startedAt, completedAt, updatedAt, lastError }` for the SQLite conversion. `state` is `not_required`, `pending`, `running`, `completed`, or `failed`. |
| `providerResolution` | As in `GET /api/status`. |
| `queues` | `{ memory, summary }`, each with `pending`, `leased`, `completed`, `failed`, `dead` counts. `summary` is always zero. |
| `diagnostics` | The cached diagnostics report. |
| `latency`, `errorSummary` | Request analytics. |
| `mode` | `disabled`, `paused`, `frozen`, `shadow`, or `controlled-write`, checked in that order. |
| `feedback` | Feedback telemetry. |
| `traversal` | `{ enabled, lastRun }`. |

`document.inFlight` counts leased document jobs still processing; the worker
does not lease another while it equals `maxInFlight`.

Returns `503 { "error": "DB owner maintenance is unavailable" }` when DB owner
maintenance is not registered. While the owner is closing, queue counts are
returned as zeros. In organization mode returns
`{ "status": "unavailable", "reason": "scoped_totals_omitted" }`.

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
| `400` | `invalid_config` | The config file cannot be parsed. |
| `401` | `missing_credential` | No principal. |
| `403` | `permission`, `agent_not_permitted`, `project_not_permitted` | Not an unrestricted administrator. |
| `404` | `config_not_found` | No config file. |
| `409` | `pipeline_transition` | Another pause or resume is running. |
| `409` | `config_symlink` | The config file is a symbolic link; it is not changed. |
| `413` | `config_too_large` | The config file is too large. |
| `503` | `pipeline_unavailable`, `config_read_deadline` | The pipeline runtime is not initialized, or the config read timed out. |
| `500` | `pipeline_transition_failed` | The transition failed. The daemon tries to restore the previous file and runtime; the rollback can also fail. |

Pause and resume are the only API routes that change
`memory.pipelineV2.paused`; `POST /api/config` rejects a save that changes it.

### POST /api/pipeline/resume

Set `memory.pipelineV2.paused: false` and restart the pipeline runtime.
Permission, response shape, and errors are the same as
[`POST /api/pipeline/pause`](#post-apipipelinepause).

```json
{
  "success": true,
  "changed": true,
  "paused": false,
  "file": "/home/user/.agents/agent.yaml",
  "mode": "controlled-write"
}
```

### Pipeline model catalog

The model catalog is the built-in list of pipeline model presets. Standard
daemon authentication.

| Method | Path | Description |
|---|---|---|
| GET | `/api/pipeline/models` | `{ models, registry }`. Query `provider` filters by provider; `deprecated=true` includes deprecated entries. |
| GET | `/api/pipeline/models/by-provider` | Object of provider name to model entries. |
| POST | `/api/pipeline/models/refresh` | `{ models, registry }`, with `models` grouped by provider. Limited to one call per 60 seconds; a call within the window returns `429` with the same body plus `throttled: true`. The catalog is built in, so refresh does not change it. |

Each model entry is `{ id, provider, label, tier, deprecated }`. `registry` is
`{ initialized, lastRefreshAt, modelCounts }`.
