---
title: "Diagnostics"
description: "Find out why a Signet daemon is down, not ready, or misbehaving, and run the narrowest repair that fixes it."
---

Use this page when the daemon will not start, is not ready, or behaves wrongly. Start from the symptom, collect the evidence it names, then take the narrowest action. Request and response shapes are in [Health and status API](/api/health-status/) and [Operations API](/api/operations/).

Never delete the database, the auth secret, or the workspace to make a check pass. Back up the workspace before a broad repair, and restore from a verified backup if integrity is lost.

## Collect evidence

```bash
signet doctor
signet daemon status --json
signet daemon logs -n 200
curl -fsS http://127.0.0.1:3850/health/ready
curl -fsS -H "Authorization: Bearer $SIGNET_API_KEY" http://127.0.0.1:3850/api/diagnostics
```

| Source                                    | What it tells you                                                                                                       | Credential                         |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `signet doctor [--json]`                  | Local checks with a suggested fix for each finding. Exit code `0` healthy, `2` degraded, `1` unavailable.               | -                                  |
| `signet status [--json]`                  | Agent and daemon status, including memory queue counts.                                                                  | -                                  |
| `signet daemon status --json`             | Process, probe, and last-exit state.                                                                                     | -                                  |
| `signet daemon logs`                      | Recent daemon log lines. `-n` (default 50), `-f`, `-l <level>`, `-c <category>`.                                         | -                                  |
| `/health/live`                            | The process answers.                                                                                                     | None                               |
| `/health`                                 | Always HTTP 200. `status` is `healthy`, `degraded`, or `shutting_down`, with database, workspace, and integrity details. | None                               |
| `/health/ready`                           | HTTP 200 `ready`, or HTTP 503 `not_ready` with a `reasons` list.                                                         | None                               |
| `/api/status`                             | Daemon, workspace, pipeline, and update state, plus the composite health score.                                          | Any valid credential in `team` mode |
| `/api/diagnostics`                        | Composite score and per-domain health, plus `sse` and `workloads` blocks.                                                | `diagnostics` permission           |
| `/api/diagnostics/<domain>`               | One domain from the report.                                                                                              | `diagnostics` permission           |
| `/api/diagnostics/workloads`              | The `workloads` block alone.                                                                                             | `diagnostics` permission           |
| `/api/diagnostics/transcripts`            | Transcript health for one agent.                                                                                         | `diagnostics` permission           |
| `/api/diagnostics/queue`                  | Bounded memory job queue counts.                                                                                         | `admin` permission                 |

`signet doctor` exits `1` when the daemon is not running or unreachable, or when `agent.yaml`, identity files, or the database are missing. It exits `2` when the daemon is reachable but `/health/ready` fails or a finding is an error. Run `signet doctor hermes` to check the Hermes integration.

`/api/diagnostics` domains are `composite`, `queue`, `storage`, `index`, `provider`, `mutation`, `duplicate`, `connector`, `update`, `graph`, and `openclaw`. The report is cached for 2 seconds. A low composite score is a pointer to a domain, not a diagnosis.

The `workloads` block is scoped to one agent (`agentId` query parameter or `x-signet-agent-id` header; the daemon's default agent otherwise). It contains:

- `inference`: active background inference requests, agent sessions, oldest ages, and counts by operation.
- `pi`: active Pi agent sessions and the oldest session age.
- `mcp`: in-flight MCP requests, the oldest age, and the in-flight limit.
- `providerSemaphore`: LLM provider concurrency, running and pending.
- `dreaming`: active Dreaming passes and pending attention items, with the oldest age of each.

Permissions: in `local` mode nothing needs a credential. In `hybrid` mode, loopback requests without a credential pass permission checks. In `team` mode, the `diagnostics` permission belongs to the `operator` and `admin` roles; `admin` alone has `admin`. See [Authentication](/auth/#roles-and-scopes).

## The daemon does not start

`signet daemon start` waits up to 60 seconds for `/health/live`. If the process exits first or the deadline passes, the command fails and prints:

- whether the process exited or the 60-second deadline passed;
- the exit code or signal, when known;
- the lifecycle record for this start attempt;
- the last 20 lines of startup stderr, or on Linux, if stderr is empty, the last 20 lines of `journalctl --user` for the transient unit.

Startup stderr is in `runtime/logs/startup.log` in the workspace, or `~/Library/Logs/Signet/ai.signet.daemon.<hash>.startup.log` on macOS.

The CLI refuses to start a daemon for a workspace that is `missing` or `incomplete`. Run `signet workspace status`, restore the configured path, or run an explicit setup.

Action: fix the error the output names (invalid config, port in use, missing workspace), then start again. `signet daemon start` returns as soon as the daemon is live, not ready; check readiness next.

## The daemon is up but not ready

Evidence: `reasons` from `/health/ready`, or the `daemon_readiness_degraded` finding from `signet doctor`.

| Reason                                              | Action                                                                                                      |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Workspace `missing` or `incomplete`                 | Run `signet workspace status` and restore the workspace.                                                    |
| `database unavailable` or owner maintenance closing | Read the daemon log for the database error. Restart only after the cause is fixed.                          |
| `pending migrations`                                | Read the daemon log for the migration error. Do not delete the database.                                    |
| Database integrity `corrupt` or `unavailable`       | Follow the guidance in the reason: stop the daemon, back up the database, and repair or restore it offline. |
| `queue backlog depth N exceeds 50`                  | See [Work piles up](#work-piles-up-or-jobs-die).                                                            |
| `queue dead-letter rate R exceeds 0.01`             | See [Work piles up](#work-piles-up-or-jobs-die).                                                            |
| `queue oldest pending job age Ns exceeds 300s`      | See [Work piles up](#work-piles-up-or-jobs-die).                                                            |
| `embedding provider ... unavailable`                | Check the embedding provider and its credentials. See [Workspace and identity](/configuration/workspace-identity/). |
| `inference route blocked`                           | Run `signet route doctor`. See [Inference routing](/configuration/inference-routing/).                      |
| `shutting_down`                                     | Wait for the shutdown to finish, then start the daemon.                                                     |

### Database integrity checks

The daemon checks the database in the background; it does not block readiness while it runs.

- About 30 seconds after startup, the daemon starts an incremental sweep of the database schema objects. Each slice checks up to 8 objects within a 5-second budget. Slices repeat every second until the sweep completes, and back off up to 30 seconds after a timeout.
- The sweep saves its position. A schema change restarts it from the beginning.
- FTS5 virtual tables cannot be checked this way. They are reported as `unverifiable` and do not mark the database unhealthy.
- Tables over 100,000 rows, and any table whose full check does not fit in one slice, are checked in bounded batches across slices instead: rows are read in rowid chunks, every row is looked up in each of the table's indexes, and every index entry is matched back to its row. Large `WITHOUT ROWID` tables and tables that shadow all three rowid aliases (`rowid`, `_rowid_`, `oid`) are skipped rather than checked in batches. Batches do not check b-tree page structure; `quickCheck.messages` says how many tables were covered this way.
- An index that cannot be checked with bounded lookups leaves integrity `degraded` with the index named, instead of `healthy`. A healthy workspace with many transcript artifacts can end this way because of Signet's own `idx_memory_artifacts_native_paths` index ([#2548](https://github.com/Signet-AI/signetai/issues/2548)).
- If the `telemetry_events` table fails its full check, the daemon rebuilds that table's indexes and checks it again. When `telemetry_events` is too large for a full check, an index mismatch is reported as `corrupt` and is not rebuilt automatically, because a rebuild of that size does not fit a maintenance slice.
- Pipeline workers do not wait for the sweep. If a migration backup is pending, they wait until its verification starts. They do not start while writes are blocked.
- FTS startup recovery runs only after a full sweep ends `healthy` with no migration backup pending. A `degraded` sweep skips it until the next daemon start.
- After a migration, the daemon keeps the rollback backup until a full integrity check passes. An attempt that cannot finish is repeated about 30 minutes later. After eight unfinished attempts, verification parks and `repairGuidance` names `signet repair migration-verify`. See [`signet repair migration-verify`](/cli/operations/#signet-repair-migration-verify). If verification cannot start, the daemon can stop retrying sooner without parking; the daemon log has the error.
- If that check finds corruption, the daemon blocks writes: every API request other than `GET`, `HEAD`, and `OPTIONS` returns 503. Restore the database from a verified backup.

The result is `databaseIntegrity` in `/health` and `checks.databaseIntegrity` in `/health/ready`. `/health` reports `degraded` while integrity is `corrupt`, `unavailable`, or `degraded`. Of these, only `corrupt` and `unavailable` make `/health/ready` fail.

When `databaseIntegrity.integrity` starts with `degraded:integrity-unverified`, nothing was found to be damaged, but a check is incomplete:

| Also in `databaseIntegrity` | Action |
| --- | --- |
| `repairGuidance` names `signet repair migration-verify` | Run that command. |
| `incrementalProgress.unverifiedIndexes` lists indexes | The sweep could not verify those indexes. To check them, run `GET /api/repair/integrity-check` at a quiet time; it blocks other requests while it runs. |
| Neither | Migration verification or the sweep is still running, or it stopped before it finished. Check `phase`, `incrementalProgress`, and the daemon log to find out which. |

## Work piles up or jobs die

Evidence: the queue rows in `signet status`, the `queue` domain of `/api/diagnostics`, and `/api/diagnostics/queue`. `signet doctor` reports dead jobs and Dreaming deferred by queue pressure.

Action: find out why the jobs died first (the `lastError` in `signet status`, or the daemon log). Then use the queue repair commands. Each one previews by default and changes nothing until you pass `--apply`:

```bash
signet repair queue requeue                 # preview dead jobs that would go back to pending
signet repair queue requeue --apply --error-pattern timeout
signet repair queue cancel --apply          # retire obsolete dead or completed jobs
signet repair queue prune --apply           # delete old cancelled, dead, or completed jobs
```

| Flag                         | Applies to                 | Meaning                                                                    |
| ---------------------------- | -------------------------- | -------------------------------------------------------------------------- |
| `--ids <list>`               | requeue, cancel, prune     | Comma-separated job IDs.                                                   |
| `--older-than <duration>`    | requeue, cancel, prune     | For example `7d`, `12h`, `30m`. Default `30d` for cancel, `90d` for prune. |
| `--error-pattern <pattern>`  | requeue, cancel            | Matches the job error with SQL `LIKE %pattern%`.                           |
| `--max-batch <n>`            | requeue, prune             | Row cap. Default 50 for requeue, 1000 (hard cap) for prune.                |
| `--apply`                    | all                        | Make the change.                                                           |

If a worker died while holding jobs, `POST /api/repair/release-leases` returns jobs whose lease is older than `memory.pipelineV2.worker.leaseTimeoutMs` to pending and dead-letters jobs that have used all attempts. To stop extraction while you investigate, run `signet daemon pause`; resume with `signet daemon resume`.

## Search misses memories

Evidence: `GET /api/repair/embedding-gaps` (per agent) and the `index` domain of `/api/diagnostics`.

Action, in order:

1. Fill missing embeddings with `POST /api/repair/re-embed`. Body fields: `batchSize` (default 20), `dryRun`, `fullSweep`, `agentId`.
2. Fill the vector index from canonical embeddings with `POST /api/repair/resync-vec`.
3. Check full-text search with `POST /api/repair/check-fts`; send `{"repair": true}` to rebuild it.

`resync-vec` and `clean-orphans` work on one agent: `agentId` in the body, query, or `x-signet-agent-id` header, or the daemon's default agent. A request with `"allAgents": true` or `"scope": "all"` is rejected with 403.

- `resync-vec` adds vector-index rows for canonical embeddings that are missing from the index. It does not delete vector rows.
- `clean-orphans` deletes canonical memory embeddings whose memory is deleted, missing, or owned by a different agent than the embedding.
- Each call does bounded work: up to `maxBatches` batches (default and maximum 20) of up to 50 rows and 256 KiB each, within `runBudgetMs` (default 10 seconds, maximum 15 seconds).
- The response `status` is `running`, `complete`, or `failed`. `remaining` is a presence marker, `0` or `1`, not a count; `remainingStatus` is `none` or `some`. Call again while `status` is `running`.

At startup, the daemon also backfills vectors missing from the active vector table in bounded background batches.

## Repair routes

All `/api/repair/*` routes need the `admin` permission. Use them for a diagnosed condition, not as first-line recovery. Full request and response fields are in [Operations API](/api/operations/#repair).

| Route                                    | Effect                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /api/repair/integrity-check`        | Run `PRAGMA quick_check` and `integrity_check` and return the results. Blocks other requests while it runs ([#1782](https://github.com/Signet-AI/signetai/issues/1782)). |
| `POST /api/repair/migration-verify`      | Re-verify a parked migration backup. Used by `signet repair migration-verify`.             |
| `POST /api/repair/rebuild-indexes`       | Integrity check, FTS repair, and one re-embed batch of up to 200 memories across all agents. |
| `POST /api/repair/requeue-dead`          | Dead memory jobs back to pending (up to 50).                                               |
| `POST /api/repair/release-leases`        | Stale leases back to pending.                                                              |
| `POST /api/repair/check-fts`             | FTS consistency check; `{"repair": true}` rebuilds.                                        |
| `POST /api/repair/retention-sweep`       | One retention pass now. See [Retention](/pipeline/workers-maintenance/#retention).         |
| `GET /api/repair/embedding-gaps`         | Embedding coverage for one agent.                                                          |
| `POST /api/repair/re-embed`              | Embed memories missing an embedding.                                                       |
| `POST /api/repair/re-embed-migration`    | Re-embed for an embedding model change.                                                    |
| `POST /api/repair/resync-vec`            | Fill the vector index from canonical embeddings.                                           |
| `POST /api/repair/clean-orphans`         | Delete embeddings of deleted or missing memories.                                          |
| `GET /api/repair/dedup-stats`            | Exact-duplicate counts for one agent.                                                      |
| `POST /api/repair/deduplicate`           | Merge one agent's exact duplicate memories.                                                |
| `POST /api/repair/relink-entities`       | Link unlinked memories to graph entities (up to 500 per call).                             |
| `POST /api/repair/cluster-entities`      | Recompute entity communities for one agent.                                                |
| `POST /api/repair/prune-chunk-groups`    | Remove chunk-group entities.                                                               |
| `POST /api/repair/prune-singleton-entities` | Remove extracted entities with one mention.                                             |
| `POST /api/repair/prune-generic-entities` | Remove generic entities. Dry run unless `"dryRun": false`.                                |
| `POST /api/repair/backfill-hints`        | Queue hint jobs for unscoped memories. Fails with 400 when hints are disabled.             |
| `GET /api/repair/cold-stats`             | Cold-tier archive counts.                                                                  |
| `GET /api/repair/dead-memories`          | Memories with importance 0.8 or less that have low confidence, or have not been accessed recently (or, if never accessed, are old). |
| `POST /api/repair/dead-memories/forget`  | Soft-delete the given IDs (up to 500) for one agent and return how many were forgotten and skipped. Pinned memories are skipped. |
| `POST /api/repair/backfill-skipped`      | Retired. Returns 410; transcripts go straight to Dreaming.                                 |

`GET /api/troubleshoot/commands` and `POST /api/troubleshoot/exec` (also `admin`) run a fixed list of `signet` CLI commands for the dashboard.

### Repair gate and audit

Most repair actions, including the `signet repair queue` actions, pass a gate before they run. `retention-sweep`, `relink-entities`, `cluster-entities`, `backfill-hints`, `migration-verify`, the dead-memory routes, and the re-embed step of `rebuild-indexes` do not.

- `memory.pipelineV2.autonomous.frozen: true` refuses gated repairs for every caller.
- Callers are operators by default. A request with `x-signet-actor-type: agent` is refused when `memory.pipelineV2.autonomous.enabled` is false, and otherwise is limited by the cooldowns and hourly budgets under `memory.pipelineV2.repair`. Operator and daemon requests skip these limits, except that `re-embed` holds every caller to one repair at a time and to its own cooldown and hourly budget.
- `x-signet-reason`, `x-signet-actor`, `x-signet-actor-type`, and `x-signet-request-id` set the audit details for most repairs. When the request has a credential, its subject is recorded instead of `x-signet-actor`.

A gated repair reports what happened in `outcome`, and the HTTP status follows it: 403 when policy refuses it, 429 for a cooldown or budget, 409 when another repair is running, and 500 when the repair failed. Look at `outcome.reason` before you retry. A response without `outcome` has the cause in `error`. The full table is in [Operations API](/api/operations/#repair); the configuration keys are in [Pipeline configuration](/configuration/pipeline/#maintenance).

## Escalation order

1. Capture `signet doctor`, `/health/ready`, `/api/diagnostics`, and the daemon log.
2. Fix an unavailable provider, invalid config, network bind, or permission problem.
3. Restart only when the evidence points to a stuck process.
4. Run one narrow repair whose precondition holds.
5. Run the same checks again and record the result.

Related: [Daemon](/daemon/), [Self-Hosting](/self-hosting/), [Telemetry](/analytics/), [Analytics and logs API](/api/telemetry-logs/).
