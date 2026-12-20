---
title: "Operations SDK"
description: "SDK methods for plugins, skills, analytics, telemetry, diagnostics, repair, embeddings, configuration, harnesses, and git sync."
---

All methods accept the optional final [request-control](/sdk/core-client/#request-control) argument. Route schemas are on the [Operations API](/api/operations/) and [Telemetry and logs API](/api/telemetry-logs/) pages.

## Plugins and skills

```typescript
const plugins = await client.listPlugins();
const diagnostics = await client.getPluginDiagnostics("signet.secrets");
const audit = await client.listPluginAuditEvents({ pluginId: "signet.secrets", limit: 20 });

const found = await client.searchSkills("git");
await client.installSkill("skill-name", "owner/repository");
```

| Method | Route |
|---|---|
| `listPlugins()` | `GET /api/plugins` |
| `getPlugin(id)` | `GET /api/plugins/:id` |
| `getPluginDiagnostics(id)` | `GET /api/plugins/:id/diagnostics` |
| `listPluginPromptContributions()` | `GET /api/plugins/prompt-contributions` |
| `listPluginAuditEvents({ pluginId?, event?, since?, until?, limit? })` | `GET /api/plugins/audit` |
| `listSkills()` | `GET /api/skills` |
| `browseSkills()` | `GET /api/skills/browse` |
| `searchSkills(query)` | `GET /api/skills/search?q=` |
| `getSkill(name, source?)` | `GET /api/skills/:name` |
| `installSkill(name, source?)` | `POST /api/skills/install` |
| `uninstallSkill(name)` | `DELETE /api/skills/:name` |

The plugin routes require the `admin` permission. `listPluginAuditEvents` accepts a `limit` from 1 to 500 (default 100). `installSkill` and `getSkill` take positional arguments, not an options object.

## Analytics and runtime status

```typescript
const errors = await client.getErrors({ stage: "mutation", limit: 50 });
const logs = await client.getAnalyticsLogs({ level: "warn", limit: 50 });
const pipeline = await client.getPipelineStatus();
const queue = await client.diagnostics("queue");
```

| Method | Route | Options |
|---|---|---|
| `getUsageCounters()` | `GET /api/analytics/usage` | none |
| `getErrors(opts?)` | `GET /api/analytics/errors` | `stage`, `since`, `limit` |
| `getLatency()` | `GET /api/analytics/latency` | none |
| `getAnalyticsLogs(opts?)` | `GET /api/analytics/logs` | `limit` (default 100), `level` (`debug`, `info`, `warn`, `error`), `category`, `since` |
| `getMemorySafety()` | `GET /api/analytics/memory-safety` | none |
| `getContinuity(opts?)` | `GET /api/analytics/continuity` | `project`, `limit` (default 50) |
| `getLatestContinuity()` | `GET /api/analytics/continuity/latest` | none |
| `getPipelineStatus()` | `GET /api/pipeline/status` | none |
| `diagnostics(domain?)` | `GET /api/diagnostics` or `GET /api/diagnostics/:domain` | domain name |

The `/api/analytics/*` routes require the `analytics` permission. Error `stage` values are `extraction`, `decision`, `embedding`, `mutation`, `connector`, and `predictor`.

`diagnostics()` without a domain returns the full report. Domains are `composite`, `queue`, `storage`, `index`, `provider`, `mutation`, `duplicate`, `connector`, `update`, `graph`, `openclaw`, `transcripts`, and `workloads`. On a daemon that is not in organization mode, another name returns HTTP 400. On an organization daemon, the full report and most domains return `{ status: "unavailable", reason: "scoped_totals_omitted" }` instead of a report; `queue` returns scoped queue diagnostics. The method is typed as returning `unknown`.

## Telemetry

| Method | Route | Options |
|---|---|---|
| `getTelemetryEvents(opts?)` | `GET /api/telemetry/events` | `event`, `since`, `until`, `limit` |
| `getTelemetryStats(opts?)` | `GET /api/telemetry/stats` | `since` |
| `exportTelemetry(opts?)` | `GET /api/telemetry/export` | `since`, `limit` |
| `getMemorySearchTelemetry(opts?)` | `GET /api/telemetry/memory-search` | `agentId`, `sessionKey`, `route`, `since`, `until`, `noHits`, `limit`, `offset` |
| `exportMemorySearchTelemetry(opts?)` | `GET /api/telemetry/memory-search/export` | Same as above, without `offset` |
| `getTimeline(entityId)` | `GET /api/timeline/:id` | none |
| `exportTimeline(entityId)` | `GET /api/timeline/:id/export` | none |

The telemetry routes require the `analytics` permission. On an organization daemon, the analytics, telemetry, and timeline routes return HTTP 403 with reason `org_policy`, except the continuity and memory-search routes. The two export methods resolve to NDJSON text, not to parsed objects. The memory-search methods send their options as snake_case query parameters (`agent_id`, `session_key`, `no_hits`).

`getTimeline` and `exportTimeline` call routes that the daemon no longer serves, so they reject with `SignetApiError` (HTTP 404 once the permission check passes) ([#2457](https://github.com/Signet-AI/signetai/issues/2457)).

## Repair and embeddings

```typescript
await client.checkFts({ repair: true });
const gaps = await client.getEmbeddingGaps();
const preview = await client.deduplicateMemories({ dryRun: true });
```

| Method | Route | Options |
|---|---|---|
| `requeueDeadJobs()` | `POST /api/repair/requeue-dead` | none |
| `releaseStaleLeases()` | `POST /api/repair/release-leases` | none |
| `checkFts({ repair? })` | `POST /api/repair/check-fts` | `repair: true` rebuilds; otherwise it only checks |
| `triggerRetentionSweep()` | `POST /api/repair/retention-sweep` | none |
| `getEmbeddingGaps()` | `GET /api/repair/embedding-gaps` | none |
| `reembedMissing({ limit? })` | `POST /api/repair/re-embed` | see below |
| `resyncVectorIndex(opts?)` | `POST /api/repair/resync-vec` | `agentId`, `batchSize`, `maxVectorBytes`, `maxBatches`, `runBudgetMs` |
| `cleanOrphanedEmbeddings(opts?)` | `POST /api/repair/clean-orphans` | Same as `resyncVectorIndex` |
| `getDedupStats()` | `GET /api/repair/dedup-stats` | none |
| `deduplicateMemories({ dryRun? })` | `POST /api/repair/deduplicate` | `dryRun` |
| `pruneChunkGroups()` | `POST /api/repair/prune-chunk-groups` | none |
| `pruneSingletonEntities({ minMentions? })` | `POST /api/repair/prune-singleton-entities` | see below |
| `getEmbeddingStatus()` | `GET /api/embeddings/status` | none |
| `getEmbeddingHealth()` | `GET /api/embeddings/health` | none |
| `getEmbeddingProjection({ dimensions? })` | `GET /api/embeddings/projection` | `dimensions`: `2` or `3` |

The `/api/repair/*` routes require the `admin` permission. On an organization daemon they return HTTP 409 with reason `tracked_job_required`. Most repair methods resolve to `{ action, success, affected, message? }`. `requeueDeadJobs`, `releaseStaleLeases`, and `checkFts` are rate limited; when the limit is hit, the daemon answers HTTP 429 and the call rejects with `SignetApiError`. `triggerRetentionSweep` returns HTTP 503 when the retention worker is not running.

The daemon ignores `reembedMissing`'s `limit` (it reads `batchSize`, default 20) and `pruneSingletonEntities`'s `minMentions` (it reads `maxMentions`) ([#2458](https://github.com/Signet-AI/signetai/issues/2458)).

Repair calls change daemon state. Run them deliberately and check the result.

## Configuration and identity

```typescript
const { files } = await client.listConfig();
await client.writeConfig("USER.md", "# User\n");
const identity = await client.getIdentity();
```

| Method | Route |
|---|---|
| `listConfig()` | `GET /api/config` |
| `writeConfig(file, content)` | `POST /api/config` |
| `getIdentity()` | `GET /api/identity` |

`writeConfig` requires the `admin` permission. `file` is a bare file name ending in `.md` or `.yaml`, with no `/` or `..`. Content is limited to 1 MiB. The whole request body, including the JSON wrapper, is also limited to 1 MiB, so content just under the limit can still get HTTP 413. On an organization daemon, `listConfig()` and `getIdentity()` reject with HTTP 403 and reason `org_policy`. On an organization daemon reached over the network, `POST /api/config` accepts operator settings instead of raw files and answers 400 to a `{ file, content }` body.

## Harnesses and git sync

| Method | Route |
|---|---|
| `listHarnesses()` | `GET /api/harnesses` |
| `regenerateHarnesses()` | `POST /api/harnesses/regenerate` |
| `getGitStatus()` | `GET /api/git/status` |
| `gitPull()` | `POST /api/git/pull` |
| `gitPush()` | `POST /api/git/push` |
| `gitSync()` | `POST /api/git/sync` |
| `getGitConfig()` | `GET /api/git/config` |
| `updateGitConfig(patch)` | `POST /api/git/config`, returns `{ success, config }` |

`gitPull()`, `gitPush()`, and `gitSync()` resolve with `{ success, message }` even when the operation fails, such as in a directory that is not a git repository. `gitPull` and `gitPush` may add `changes`, and `gitSync` may add `pulled` and `pushed`. Check `success` instead of treating a resolved call as a completed sync.
