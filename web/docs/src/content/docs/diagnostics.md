---
title: "Diagnostics"
description: "Find out why a Signet daemon is down, not ready, or misbehaving, and run the narrowest repair that fixes it."
---

Use this page when the daemon will not start, is not ready, or behaves wrongly. Request and response shapes are in [Health and status API](/api/health-status/) and [Operations API](/api/operations/).

Never delete the database, the auth secret, or the workspace to make a check pass. Back up the workspace before a broad repair, and restore from a verified backup if integrity is lost.

## Collect evidence

```bash
signet doctor
signet daemon status --json
signet daemon logs -n 200
curl -fsS http://127.0.0.1:3850/health/ready
curl -fsS -H "Authorization: Bearer $SIGNET_API_KEY" http://127.0.0.1:3850/api/diagnostics
```

| Source | What it tells you | Credential |
|---|---|---|
| `signet doctor [--json]` | Local checks with a suggested fix for each finding. Exit code `0` healthy, `2` degraded, `1` unavailable. | - |
| `signet status [--json]` | Agent and daemon status, including memory queue counts. | - |
| `signet daemon status --json` | Process, probe, and last-exit state. | - |
| `signet daemon logs` | Recent daemon log lines. `-n` (default 50), `-f`, `-l <level>`, `-c <category>`. | - |
| `/health/live` | The process answers. | None |
| `/health` | HTTP 200 once started, even when degraded. Includes `status` and database, workspace, and integrity details. | None |
| `/health/ready` | HTTP 200 when ready, or HTTP 503, usually with a `reasons` list. | None |
| `/api/status` | Daemon, workspace, pipeline, and update state. | Any valid credential in `team` mode |
| `/api/diagnostics` | Composite score and per-domain health, plus `sse` and `workloads` blocks. | `diagnostics` permission |
| `/api/diagnostics/<domain>` | One domain from the report. | `diagnostics` permission |
| `/api/diagnostics/workloads` | Active inference, MCP, and Dreaming work for one agent. | `diagnostics` permission |
| `/api/diagnostics/transcripts` | Transcript health for one agent. | `diagnostics` permission |
| `/api/diagnostics/queue` | Memory job queue counts. | `admin` permission |

Run `signet doctor hermes` to check the Hermes integration.

`/api/diagnostics` domains are `composite`, `queue`, `storage`, `index`, `provider`, `mutation`, `duplicate`, `connector`, `update`, `graph`, and `openclaw`. A low composite score is a pointer to a domain, not a diagnosis. On an organization daemon, most domains are unavailable.

In `local` mode nothing needs a credential. For the other modes, see [Authentication](/auth/#roles-and-scopes).

## The daemon does not start

When `signet daemon start` fails, it prints the exit code or signal and the last lines of startup output. The full startup log is `runtime/logs/startup.log` in the workspace, or `~/Library/Logs/Signet/ai.signet.daemon.<hash>.startup.log` on macOS.

Fix the error the output names, then start again:

- **Invalid config**: correct the field it names in `agent.yaml`. See [Configuration](/configuration/#validation).
- **Port in use**: stop the other process on port 3850, or set `SIGNET_PORT` to a free port.
- **Workspace `missing` or `incomplete`**: run `signet workspace status`, then restore the configured path or run `signet setup` for it.

## The daemon is up but not ready

Evidence: `reasons` from `/health/ready`, or the `daemon_readiness_degraded` finding from `signet doctor`.

| Reason | Action |
|---|---|
| Workspace `missing` or `incomplete` | Run `signet workspace status` and restore the workspace. |
| `database unavailable` or owner maintenance closing | Read the daemon log for the database error. Restart only after the cause is fixed. |
| `pending migrations` | Read the daemon log for the migration error. Do not delete the database. |
| Database integrity `corrupt` or `unavailable` | Follow the guidance in the reason: stop the daemon, back up the database, and repair or restore it offline. |
| `queue backlog depth`, `queue dead-letter rate`, or `queue oldest pending job age` over its limit | See [Work piles up](#work-piles-up-or-jobs-die). |
| `embedding provider ... unavailable` | Check the embedding provider and its credentials. See [Workspace and identity](/configuration/workspace-identity/#embeddings-and-search). |
| `inference route blocked` | Run `signet route doctor`. See [Inference routing](/configuration/inference-routing/). |
| `shutting_down` | Wait for the shutdown to finish, then start the daemon. |

### Database integrity checks

The daemon checks the database in the background after startup and does not wait for the result to become ready. The result is `databaseIntegrity` in `/health` and `checks.databaseIntegrity` in `/health/ready`.

- `corrupt` or `unavailable` makes `/health/ready` fail. Follow `repairGuidance`.
- `degraded` shows in `/health` but does not affect readiness.

When `databaseIntegrity.integrity` starts with `degraded:integrity-unverified`, nothing was found to be damaged, but a check is incomplete:

| Also in `databaseIntegrity` | Action |
| --- | --- |
| `repairGuidance` names `signet repair migration-verify` | Run [that command](/cli/operations/#signet-repair-migration-verify). |
| `incrementalProgress.unverifiedIndexes` lists indexes, rows too large to read in one slice, or a damaged or repaired table that could not be checked again | Run [`POST /api/repair/integrity-check`](/api/operations/#post-apirepairintegrity-check) at a quiet time to check the whole database. See below. |
| Neither | The check is still running or stopped early. Look at `phase`, `incrementalProgress`, and the daemon log. |

Signet remembers a table that failed a check until a check of that table passes. If you fix the data, the next background check usually clears it. If the table has since grown too large for the background check, or any table was created, renamed, or dropped, or the database was vacuumed, it stays listed. Run the full check to clear it. If the whole database passes, `clearedFindings` in the response names the tables it cleared, and the daemon starts a new background check to update `/health`. If anything still fails, every table stays listed. An index or row that is always too large for the background check is listed again by the next one, even though the full check passed. While the full check runs, other database work waits, up to 15 minutes on a large database.

After an upgrade migrates the database, the daemon keeps a rollback backup until a full integrity check passes. If that check finds corruption, the daemon blocks writes, and API requests that change data return 503. Restore the database from a verified backup.

## Work piles up or jobs die

Evidence: the queue rows in `signet status`, the `queue` domain of `/api/diagnostics`, and `/api/diagnostics/queue`. `signet doctor` reports dead jobs and Dreaming deferred by queue pressure.

Find out why the jobs died first, from the `lastError` in `signet status` or the daemon log. Then use the queue repair commands. Each one previews by default and changes nothing until you pass `--apply`:

```bash
signet repair queue requeue                 # preview dead jobs that would go back to pending
signet repair queue requeue --apply --error-pattern timeout
signet repair queue cancel --apply          # retire obsolete dead or completed jobs
signet repair queue prune --apply           # delete old cancelled, dead, or completed jobs
```

Options and defaults are in the [CLI reference](/cli/operations/#signet-repair-queue).

If a worker died while holding jobs, `POST /api/repair/release-leases` returns its stale jobs to the queue. To stop extraction while you investigate, run `signet daemon pause`; resume with `signet daemon resume`.

## Search misses memories

Evidence: `GET /api/repair/embedding-gaps` (per agent) and the `index` domain of `/api/diagnostics`.

Run these in order. Each works on one agent unless noted; pass `agentId` to choose it.

1. Fill missing embeddings with `POST /api/repair/re-embed`. Body fields: `batchSize` (default 20), `dryRun`, `fullSweep`, `agentId`.
2. Fill the vector index with `POST /api/repair/resync-vec`. Call it again while the response `status` is `running`.
3. Check full-text search with `POST /api/repair/check-fts`; send `{"repair": true}` to rebuild it. This covers all agents.

## Repair routes

All `/api/repair/*` routes need the `admin` permission and are not available on an organization daemon. Use them for a diagnosed condition, not as first-line recovery. [Operations API](/api/operations/#repair) lists every route with its request and response fields.

### Repair gate and audit

Most repair actions, including the `signet repair queue` actions, pass a gate before they run:

- `memory.pipelineV2.autonomous.frozen: true` refuses gated repairs for every caller.
- Callers are operators by default. A request with `x-signet-actor-type: agent` is refused when `memory.pipelineV2.autonomous.enabled` is false, and otherwise is limited by the cooldowns and hourly budgets in [Pipeline configuration](/configuration/pipeline/#maintenance).
- `x-signet-reason`, `x-signet-actor`, and `x-signet-request-id` set the audit details for most repairs.

A gated repair reports what happened in `outcome`. The status is 403 when policy refuses it, 429 for a cooldown or budget, 409 when another repair is running, and 500 when the repair failed. Read `outcome.reason` before you retry.

## Escalation order

1. Capture `signet doctor`, `/health/ready`, `/api/diagnostics`, and the daemon log.
2. Fix an unavailable provider, invalid config, network bind, or permission problem.
3. Restart only when the evidence points to a stuck process.
4. Run one narrow repair whose precondition holds.
5. Run the same checks again and record the result.
