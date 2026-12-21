---
title: "Telemetry and logs API"
description: "Analytics, telemetry, log, and MCP endpoints."
---

Analytics, telemetry, log, and MCP endpoints.

[Back to HTTP API overview](/api/).

For what the telemetry collector records, consent, and configuration, see
[Analytics and telemetry](/analytics/).

## Organization mode

In an organization, these routes return `403` with `reason: "org_policy"`:
every `/api/analytics/*` route except the two continuity routes, and every
`/api/telemetry/*` route except `GET /api/telemetry/memory-search` and its
export. The `/api/logs` routes have their own rules; see
[Logs](#logs).

## Analytics

All analytics routes require the `analytics` permission. Usage, error, and
latency data is kept in daemon memory and resets when the daemon restarts.

| Method | Path | Returns |
|---|---|---|
| GET | `/api/analytics/usage` | Request counters since daemon start. |
| GET | `/api/analytics/errors` | Recent pipeline and connector errors. |
| GET | `/api/analytics/latency` | Latency percentiles per operation group. |
| GET | `/api/analytics/logs` | Recent log entries. |
| GET | `/api/analytics/memory-safety` | Mutation diagnostics and recent mutation errors. |
| GET | `/api/analytics/continuity` | Session continuity scores. |
| GET | `/api/analytics/continuity/latest` | Latest continuity score per project. |

### GET /api/analytics/usage

**Response**

```json
{
  "endpoints": { "POST /api/memory/recall": { "count": 12, "errors": 0, "totalLatencyMs": 840 } },
  "actors": { "claude-code": { "requests": 3, "remembers": 4, "recalls": 12, "mutations": 0 } },
  "providers": { "ollama": { "calls": 20, "failures": 1, "totalLatencyMs": 9100 } },
  "connectors": { "github": { "syncs": 2, "errors": 0, "documentsProcessed": 31 } }
}
```

`endpoints` is keyed by method and route. A response with status `400` or
higher counts as an error. `actors` is keyed by the `x-signet-actor` request
header; requests without it are not counted there.

### GET /api/analytics/errors

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `stage` | string | `extraction`, `decision`, `embedding`, `mutation`, `connector`, or `predictor`. |
| `since` | string | ISO timestamp lower bound. |
| `limit` | integer | Most recent errors to return. Default 50. |

**Response**

```json
{
  "errors": [
    { "timestamp": "2026-02-21T10:00:00.000Z", "stage": "mutation", "code": "MUTATION_CONFLICT", "message": "..." }
  ],
  "summary": { "MUTATION_CONFLICT": 1 }
}
```

`errors` is oldest first and may include `requestId`, `memoryId`, and `actor`.
The daemon keeps the last 500 errors. `summary` counts all kept errors by
`code`, ignoring the query filters.

### GET /api/analytics/latency

Returns `{ p50, p95, p99, count, mean }` in milliseconds for each group:
`remember`, `recall`, `mutate`, `jobs`, `predictor_score`, and
`predictor_train`. Each group keeps its last 1,000 samples. A group with no
samples reports zeros.

### GET /api/analytics/logs

Same data and query parameters as [`GET /api/logs`](#get-apilogs) outside an
organization, but requires `analytics`.

### GET /api/analytics/memory-safety

**Response**

```json
{
  "mutation": { },
  "recentErrors": [ ],
  "errorSummary": { }
}
```

`mutation` is the database owner's mutation diagnostics. `recentErrors` is up
to 50 recent errors with stage `mutation`, shaped as in
[`GET /api/analytics/errors`](#get-apianalyticserrors). `errorSummary` is the
same as `summary` there. Returns `503` with
`{ "error": "Database owner unavailable" }` when the database owner is not
running.

### GET /api/analytics/continuity

Session continuity scores, newest first. Available in an organization.

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `project` | string | Only scores for this project path. |
| `limit` | integer | Default 50, at most 500. |
| `agent_id` | string | Agent to read. Defaults to the caller's agent. `all` reads every agent and needs `admin`. |

**Response**

```json
{
  "scores": [
    {
      "id": "uuid",
      "session_key": "abc-123",
      "project": "/path/to/project",
      "harness": "claude-code",
      "score": 0.85,
      "memories_recalled": 12,
      "memories_used": 8,
      "novel_context_count": 3,
      "reasoning": "...",
      "created_at": "2026-02-21T10:00:00.000Z"
    }
  ],
  "summary": {
    "count": 50,
    "average": 0.78,
    "trend": 0.05,
    "latest": 0.85
  }
}
```

`summary` covers the returned scores. `average` and `trend` are rounded to two
decimals; `trend` is the newest score minus the oldest. `latest` is `null` when
there are no scores.

### GET /api/analytics/continuity/latest

The newest continuity score for each project, newest first, up to 500
projects. Scores without a project are left out. Takes the same `agent_id`
parameter as [`GET /api/analytics/continuity`](#get-apianalyticscontinuity).
Available in an organization.

**Response**

```json
{
  "scores": [
    { "project": "/path/to/project", "score": 0.85, "created_at": "2026-02-21T10:00:00.000Z" }
  ]
}
```

## Telemetry

All telemetry routes require the `analytics` permission.

The events, stats, export, and health routes read the daemon's telemetry
collector. When the collector is off (see [Opt out](/analytics/#opt-out)),
events, stats, and health return the empty responses noted below, and export
returns `404`. A failed collector read also looks
empty: events returns an empty list, stats returns zero counts with
`enabled: true`, and export returns an empty `200` body. The memory-search
routes read the local
recall QA ledger, which records searches only while
`memory.pipelineV2.telemetry.memorySearchQaEnabled` is `true`. That ledger
stores query text and result content.

| Method | Path | Returns |
|---|---|---|
| GET | `/api/telemetry/events` | Raw collector events. |
| GET | `/api/telemetry/health` | Collector delivery health. |
| GET | `/api/telemetry/stats` | Aggregates over collector events. |
| GET | `/api/telemetry/export` | Collector events as NDJSON. |
| GET | `/api/telemetry/memory-search` | Recall QA ledger rows. |
| GET | `/api/telemetry/memory-search/export` | Recall QA ledger rows as NDJSON. |

### GET /api/telemetry/events

Collector events, newest first.

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `event` | string | Event name, for example `llm.generate`. |
| `since` | string | ISO timestamp lower bound. |
| `until` | string | ISO timestamp upper bound. |
| `limit` | integer | Default 100, clamped to 1-10000. |

**Response**

```json
{
  "events": [
    {
      "id": "event-id",
      "event": "llm.generate",
      "timestamp": "2026-02-21T10:00:00.000Z",
      "properties": { "inputTokens": 500, "outputTokens": 200, "latencyMs": 1200 }
    }
  ],
  "enabled": true
}
```

Returns `{ "events": [], "enabled": false }` when the collector is off. Event
names and properties are listed in [Events](/analytics/#events).

### GET /api/telemetry/health

A summary of the collector's delivery state, without event contents.

```json
{
  "enabled": true,
  "status": "degraded",
  "deliveryConfigured": true,
  "bufferedEventCount": 0,
  "queuedUnsentEventCount": 12,
  "oldestUnsentEventAgeSec": 184,
  "lastDaemonEventAgeSec": 9,
  "lastAttemptAgeSec": 60,
  "lastSuccessfulDeliveryAgeSec": 902,
  "recentDeliverySuccessCount": 31,
  "recentDeliveryFailureCount": 3,
  "consecutiveFailures": 3,
  "backoffActive": true,
  "droppedEventCount": 0,
  "flushIntervalMs": 300000
}
```

| Field | Meaning |
|---|---|
| `status` | `local-only` when no delivery host is configured. `degraded` when delivery has failed in the last 24 hours, failures are ongoing, or the oldest unsent event is older than two flush intervals. Otherwise `healthy`. |
| `bufferedEventCount` | Events in memory not yet written locally. |
| `queuedUnsentEventCount` | Buffered plus stored events not yet delivered. |
| `*AgeSec` | Seconds since that event. `null` when it has not happened. |
| `recentDelivery*Count` | Delivery attempts in the current 24-hour window. |
| `backoffActive` | `true` after repeated consecutive failures, while delivery backs off. |

Returns `{ "enabled": false }` when the collector is off.

### GET /api/telemetry/stats

Aggregates over the newest 10,000 collector events at or after `since`.

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `since` | string | ISO timestamp lower bound. Optional. |

**Response**

```json
{
  "enabled": true,
  "totalEvents": 500,
  "llm": {
    "calls": 120,
    "errors": 2,
    "totalInputTokens": 60000,
    "totalOutputTokens": 24000,
    "totalCost": 0.45,
    "p50": 800,
    "p95": 2400
  },
  "embedding": {
    "calls": 480,
    "totalTokens": 1200000,
    "cost": 0.024,
    "bySource": [
      { "source": "recall", "tokens": 900000, "cost": 0.018 },
      { "source": "memory-capture", "tokens": 300000, "cost": 0.006 }
    ]
  },
  "dreaming": {
    "calls": 12,
    "tokensInput": 180000,
    "tokensOutput": 24000,
    "tokensCacheRead": 60000,
    "tokensCacheWrite": 0,
    "cacheAccounting": {
      "cacheRequests": 12,
      "cacheHits": 6,
      "cacheMisses": 2,
      "cacheUnknown": 4,
      "cacheWrites": 2,
      "cacheAccountingAvailablePasses": 8,
      "cacheAccountingUnavailablePasses": 4,
      "hitRate": 0.75,
      "byProvider": [
        { "provider": "anthropic", "cacheRequests": 12, "cacheHits": 6, "cacheMisses": 2, "cacheUnknown": 4, "cacheWrites": 2, "cacheAccountingAvailablePasses": 8, "cacheAccountingUnavailablePasses": 0, "hitRate": 0.75 }
      ],
      "byModel": [
        { "model": "claude-test", "cacheRequests": 12, "cacheHits": 6, "cacheMisses": 2, "cacheUnknown": 4, "cacheWrites": 2, "cacheAccountingAvailablePasses": 8, "cacheAccountingUnavailablePasses": 0, "hitRate": 0.75 }
      ],
      "byWorkloadClass": [
        { "workloadClass": "memory_extraction", "cacheRequests": 12, "cacheHits": 6, "cacheMisses": 2, "cacheUnknown": 4, "cacheWrites": 2, "cacheAccountingAvailablePasses": 8, "cacheAccountingUnavailablePasses": 0, "hitRate": 0.75 }
      ]
    },
    "cost": 0.45,
    "artifactsConsidered": 36,
    "memoriesCreated": 8,
    "memoriesUpdated": 0,
    "memoriesSuperseded": 3,
    "memoriesRetired": 1,
    "claimsChanged": 11,
    "relationshipsChanged": 4,
    "provenanceLinksChanged": 14,
    "toolCalls": 96,
    "durationMs": 182000,
    "outcomes": [
      { "outcome": "completed", "calls": 8 },
      { "outcome": "no-op", "calls": 4 }
    ],
    "outcomeCodes": [
      { "code": "completed", "calls": 8 },
      { "code": "no_work", "calls": 4 }
    ],
    "byMode": [
      {
        "mode": "incremental",
        "calls": 12,
        "tokensInput": 180000,
        "tokensOutput": 24000,
        "cost": 0.45,
        "cacheRequests": 12,
        "cacheHits": 6,
        "cacheMisses": 2,
        "cacheUnknown": 4,
        "cacheWrites": 2,
        "cacheAccountingAvailablePasses": 8,
        "cacheAccountingUnavailablePasses": 4,
        "hitRate": 0.75,
        "artifactsConsidered": 36,
        "memoriesCreated": 8,
        "memoriesUpdated": 0,
        "memoriesSuperseded": 3,
        "memoriesRetired": 1,
        "claimsChanged": 11,
        "relationshipsChanged": 4,
        "provenanceLinksChanged": 14,
        "toolCalls": 96,
        "durationMs": 182000
      }
    ]
  },
  "recall": {
    "calls": 80,
    "outcomes": {
      "attempted": 100,
      "returned": 70,
      "delivered": 20,
      "bySurface": [
        { "surface": "explicit_api", "attempted": 70, "returned": 50, "delivered": 0 },
        { "surface": "prompt_injection", "attempted": 30, "returned": 0, "delivered": 20 }
      ]
    },
    "p50": 42,
    "p95": 310,
    "byType": [
      { "type": "keyword", "calls": 30 },
      { "type": "semantic", "calls": 50 }
    ]
  },
  "sessions": {
    "ended": 18,
    "tokensInput": 240000,
    "tokensOutput": 36000,
    "tokensCacheRead": 60000,
    "tokensCacheWrite": 0,
    "cost": 0.924
  },
  "pipelineErrors": 3,
  "pipelineErrorsByStage": { "extraction": 1, "decision": 1, "embedding": 1 },
  "pipelineErrorsByCode": {
    "EXTRACTION_PARSE_FAIL": 1,
    "DECISION_TIMEOUT": 1,
    "EMBEDDING_PROVIDER_DOWN": 1
  },
  "pipelineOperations": {
    "total": 8,
    "incidents": 2,
    "classes": {
      "indexing": {
        "operations": 8,
        "accepted": 42,
        "skipped": 3,
        "retried": 5,
        "failed": 2,
        "durationMs": 18400,
        "queueAgeMs": 3200,
        "outcomes": { "completed": 6, "partial": 2 },
        "causes": { "context_limit": 1, "provider_unavailable": 1 },
        "durationBuckets": { "1-9s": 8 },
        "queueAgeBuckets": { "1-9s": 8 }
      }
    }
  },
  "resourceUtilization": { "samples": 0 }
}
```

Returns `{ "enabled": false }` when the collector is off.

| Block | Notes |
|---|---|
| `llm`, `embedding`, `dreaming`, `sessions` | Each also has a `coverage` object keyed by `provider_reported`, `locally_estimated`, `configured_rate`, `local_zero_cost`, `unavailable`, and `mixed`, each with `calls`, `tokens`, and `cost`. `mixed` is a session total that combines more than one accounting source; it is not missing accounting. |
| `llm.p50`, `llm.p95`, `recall.p50`, `recall.p95` | Milliseconds. |
| `embedding` | Costs are USD. `bySource` is sorted by tokens, largest first. |
| `dreaming.cacheAccounting` | Counts only passes where the provider reported cache fields. `cacheAccountingUnavailablePasses` counts the rest; their counters are not treated as zero. `hitRate` is `cacheHits / (cacheHits + cacheMisses)`, or `null` when both are zero. `byProvider`, `byModel`, and `byWorkloadClass` use the same fields; `byMode` repeats the cache totals per Dreaming mode. |
| `recall.outcomes` | `returned` counts outcomes with delivery state `returned`; `delivered` counts `injected` or `consumed`. |
| `sessions` | Totals from `session.end` events. These overlap event-level totals; do not add them together. |
| `pipelineErrors`, `pipelineErrorsByStage`, `pipelineErrorsByCode` | Raw failed attempts. |
| `pipelineOperations` | One summary per operation class: `indexing`, `memory_capture`, `recall`, `dreaming`, `extraction`, or `other`. `incidents` counts operations with outcome `failed` or `partial`. |
| `resourceUtilization` | Counts of daemon heartbeat samples by bucket: `samples`, `byCpuBucket`, `byRssBucket`, `byHeapUsedBucket`, `byPhysicalFootprintBucket`, `byWorkloadClass`, and `byPressureState`. |

### GET /api/telemetry/export

Collector events as newline-delimited JSON, newest first. Each line is an event
as in [`GET /api/telemetry/events`](#get-apitelemetryevents).

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `since` | string | ISO timestamp lower bound. Optional. |
| `limit` | integer | Default 10000, clamped to 1-100000. |

**Response**: `Content-Type: application/x-ndjson`. Returns `404` with the text
`telemetry not enabled` when the collector is off.

### GET /api/telemetry/memory-search

Recall QA ledger rows, newest first. Available in an organization.

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `agent_id` | string | Agent to read; alias `agentId`. Defaults to the caller's agent. `all` reads every agent, needs `admin`, and is refused in an organization (`403 agent_not_permitted`). |
| `project` | string | Only rows for this project. |
| `session_key` | string | Only rows for this session; alias `sessionKey`. |
| `route` | string | Only rows recorded by this route, for example `POST /api/memory/recall`. |
| `since` | string | ISO timestamp lower bound. |
| `until` | string | ISO timestamp upper bound. |
| `no_hits` | boolean | `true` or `1` for searches with no results; `false` or `0` for searches with results. |
| `limit` | integer | Default 100, clamped to 1-500. |
| `offset` | integer | Default 0. |

**Response**

```json
{
  "items": [
    {
      "id": "search-event-id",
      "created_at": "2026-05-06T21:22:00.000Z",
      "route": "POST /api/memory/recall",
      "agent_id": "ant",
      "session_key": "session-1",
      "project": null,
      "query": "what did we decide about recall qa",
      "keyword_query": null,
      "filters": { "limit": 10, "readPolicy": "isolated" },
      "method": "hybrid",
      "result_count": 1,
      "top_score": 0.91,
      "no_hits": false,
      "duration_ms": 12.34,
      "timings": { "totalMs": 12.34, "stages": [{ "name": "search", "durationMs": 9.1 }] },
      "results": [
        {
          "rank": 1,
          "id": "memory-id",
          "content": "Captured recall result content...",
          "content_length": 33,
          "truncated": false,
          "score": 0.91,
          "source": "memory",
          "type": "fact",
          "tags": null,
          "pinned": false,
          "importance": 0.5,
          "who": "claude-code",
          "project": null,
          "created_at": "2026-05-01T10:00:00.000Z"
        }
      ],
      "sources": null
    }
  ],
  "count": 1
}
```

`method` is `hybrid` or `keyword`. `session_key` can be `null`. Use the result
`id` to look up its source. `count` is the number of items in this page.

| Status | When |
|---|---|
| `400` | Conflicting agent selectors in an organization request. |
| `401` | No credential where one is required. |
| `403` | The credential lacks `analytics`, the requested agent or project is outside the credential's scope, or `agent_id=all` is sent without `admin` or in an organization. |

### GET /api/telemetry/memory-search/export

Recall QA ledger rows as newline-delimited JSON, newest first. Takes the same
filters as [`GET /api/telemetry/memory-search`](#get-apitelemetrymemory-search)
except `offset`. Each record has the item shape shown there.

| Parameter | Type | Description |
|---|---|---|
| `limit` | integer | Most records to export. Default 10000, clamped to 1-10000. A missing or non-numeric value uses 10000. |

**Response**: `200`, `Content-Type: application/x-ndjson`, streamed. Records are
separated by a newline, with no trailing newline. The daemon reads the ledger
in pages and writes as the client reads, so a slow client slows the export.

Once the response has started, a failure is reported in-band: the last record
is `{ "kind": "error", "error": "<code>" }` and the export is incomplete.

| `error` | When |
|---|---|
| `export_deadline` | The export ran for two minutes. |
| `export_row_too_large` | A single record is larger than 4 MiB. The export stops at that record. |
| `export_failed` | A database read or encoding failed. |

Closing the connection stops further reads. Scope and permission errors are
returned before the stream starts, with the statuses listed for
`GET /api/telemetry/memory-search`.

## Logs

| Method | Path | Returns |
|---|---|---|
| GET | `/api/logs` | Recent log entries. |
| GET | `/api/logs/stream` | Live log entries as Server-Sent Events. |

Outside an organization, both routes need a credential in `team` mode and for
non-loopback requests in `hybrid` mode.

### GET /api/logs

Recent entries from the daemon's log files, oldest first.

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `limit` | integer | Most recent entries to return. Default 100. Outside an organization, filters apply to the latest `2 × limit` lines of each log file, so an empty result does not prove that no older entry matches. |
| `level` | string | Minimum level: `debug`, `info`, `warn`, or `error`. |
| `category` | string | Exact category, for example `memory` or `pipeline`. |
| `since` | string | ISO timestamp lower bound. |

**Response**

```json
{
  "logs": [
    {
      "timestamp": "2026-02-21T10:00:00.000Z",
      "level": "info",
      "category": "memory",
      "message": "Memory saved",
      "data": { "id": "memory-id" }
    }
  ],
  "count": 1
}
```

Entries may also have `duration`, `error` (`{ name, message, stack? }`), and
`subject`.

### GET /api/logs/stream

Live log entries as Server-Sent Events (`Content-Type: text/event-stream`). The
first event is `{"type":"connected"}`; each later event is one log entry in the
shape above, as it is written:

```
data: {"timestamp":"2026-02-21T10:00:00.000Z","level":"info","category":"memory","message":"Memory saved"}
```

The stream stays open until the client disconnects. If the client falls behind,
entries are dropped.

### Logs in an organization

In an organization, both log routes need a signed-in user session (not an API
key or a session made from one) with the `admin` role, the `admin` and
`diagnostics` permissions, and no agent or project restriction. A request
without a credential gets `401` with `reason: "missing_credential"`; other
callers get `403`.

Query parameters are checked strictly: `limit` 1-500 (default 100), `level`,
`category` (a lowercase letter followed by up to 63 lowercase letters and
hyphens), and `since` (ISO timestamp with offset). Any other parameter or
invalid value returns `400 invalid_log_query`.

Entries have `timestamp`, `level`, `category`, `message`, and
`redacted: true`. `GET /api/logs` returns
`{ logs, count, redacted: true }` from a bounded set of recent entries; not
every entry the daemon has logged is kept. Recent entries are grouped by
agent and compartment, plus one group for system logs, and the daemon keeps
at most 1,024 groups after it starts. Entries for a new group past that limit
are not kept. The stream still delivers them.

`GET /api/logs/stream` first sends
`{ "type": "connected", "redacted": true, "maxDurationMs": 60000, "maxEvents": <limit> }`.
It closes after 60 seconds or when the session expires, after `limit` entries,
or after an event `{ "type": "error", "reason": "scope_changed" | "log_capacity" }`.
Reconnect to keep reading. The daemon allows 32 log streams at once and 2 per
user; beyond that the request gets `429 log_capacity`. See
[Organization administration](/organization/administration/).

## MCP server

### ALL /mcp

Model Context Protocol endpoint over Streamable HTTP. The daemon is stateless:
it creates a transport for each request and closes it when the request ends.
No session id is issued. For the tools it exposes, see
[MCP server](/mcp/).

Tool calls run through the daemon's HTTP API with the request's
`Authorization` header (and session cookie and `x-signet-csrf` header, when
present), so each tool is subject to its route's permissions. The `agentId`
query parameter or the `x-signet-agent-id` header selects a default agent
that many tools use. To choose the agent explicitly, pass the tool's
`agent_id` argument where it has one, as in `memory_get`.

| Method | Behavior |
|---|---|
| `POST` | JSON-RPC message or batch. The `Accept` header must list both `application/json` and `text/event-stream` (`406` otherwise), and `Content-Type` must be `application/json` (`415` otherwise). Responses are JSON, except that a body with only notifications or responses gets `202` with an empty body. |
| `GET` | Requires `Accept: text/event-stream` (`406` otherwise). The transport closes when the request ends, so the server sends no notifications. |
| `DELETE` | Returns `200` with an empty body. |
| Other | `405` with `Allow: GET, POST, DELETE`. |

**Limits and errors**

| Status | When |
|---|---|
| `400` | The body is not valid JSON (JSON-RPC error `-32700`). |
| `403` | A code-search tool (`code_*` or `signet_code_*`) was called from outside the daemon's local socket in an organization, or without the required permission: `recall`, or `admin` for clear and index tools. |
| `413` | The JSON body is larger than 512 KiB (JSON-RPC error `-32000`). |
| `503` | Too many MCP requests are running. See [Busy responses](/api/#busy-responses). |

The `503` admission response is a JSON-RPC error with `reason: "admission"`:

```json
{
  "jsonrpc": "2.0",
  "reason": "admission",
  "error": { "code": -32000, "message": "Too many concurrent MCP requests (max 8); retry shortly" },
  "id": null
}
```
