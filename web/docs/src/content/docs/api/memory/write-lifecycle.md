---
title: "Memory write lifecycle"
description: "Create, read, revise, recover, and forget memories through the HTTP API."
---

Routes that create, read, change, and delete individual memories. For search
and recall, see [Recall and search](/api/memory/recall-search/). For a typed
client, see the [SDK](/sdk/). For what memories are and how Signet uses them,
see [Memory](/memory/).

[Back to HTTP API overview](/api/).

## Common behavior

### Permissions and limits

| Route group | Permission | Rate limit (outside `local` auth mode) |
|---|---|---|
| Remember (`remember`, `save`, `hook/remember`, `codex-native-note`) | `remember` | — |
| `GET /api/memory/:id`, `GET /api/memory/timeline`, `GET /api/memory/review-queue`, `GET /api/memories/curator-slices` | `recall` | — |
| `PATCH /api/memory/:id`, `POST /api/memory/modify`, `POST /api/memories/:id/supersede` | `modify` | `auth.rateLimits.modify`, default 60 per minute |
| `DELETE /api/memory/:id`, `POST /api/memories/:id/tombstone` | `forget` | `auth.rateLimits.forget`, default 30 per minute |
| `POST /api/memory/forget` | `forget` | `auth.rateLimits.batchForget`, default 5 per minute |
| `POST /api/memory/:id/recover` | `recover` | — |

A rate-limited request returns `429` with `{ error: "rate limit exceeded", retryAfter }`
and a `Retry-After` header. A missing permission returns `403` with
`reason: "permission"` and `required: "<permission>"`.

### Errors shared by every route

| Status | Body | When |
|---|---|---|
| `401` | `{ error: "A write requires an explicit author", reason: "missing_credential" }` | A `POST`, `PATCH`, or `DELETE` under `/api/memory/`, `/api/memories/`, or `/api/hook/remember` carries no identifiable author. `POST /api/memory/recall` is exempt. |
| `503` | `{ error: "Mutations are frozen (kill switch active)" }` | `memory.pipelineV2.mutationsFrozen` is on. Every write route on this page checks it. |
| `503` | `{ error: "another owner took over this workspace", code: "STALE_EPOCH" }` | Another database owner took over the workspace. The daemon treats this as not retryable; where the body includes `retryable`, it is `false`. `POST /api/memory/remember` and its aliases return this explicitly; other routes can return it through the shared error handler. |
| `503` | `{ error, code, retryable: true }`, `Retry-After: 1` | The database owner is temporarily unavailable. Retry after the interval. |

### Agent resolution

Routes resolve the agent from `agentId` (query or body), the
`x-signet-agent-id` header, or an `agent:<id>:...` session key in
`x-signet-session-key`. Without any of these they use the credential's scoped
agent, then the daemon's configured agent (`$SIGNET_AGENT_ID`, otherwise
`default`). A scoped credential that names a different agent gets `403`.

Reads apply the resolved agent's read policy. `agentId=all` (every agent's
memories) requires `admin` permission, which `local` mode grants. Outside
organization mode, only `GET /api/memories`, `GET /api/memory/timeline`, and
[`GET /memory/search`](/api/memory/recall-search/#get-memorysearch) accept
`all`; other read routes return `400`.

### Credential redaction

Memory content is stored as written. These routes replace detected credentials
(API keys and tokens, private keys, JWTs, bearer tokens, values of secret-named
keys) with `[redacted credential]` in returned `content`: `GET /api/memories`,
`GET /api/memories/most-used`, `GET /api/memories/curator-slices`, and the
`content` of `GET /api/memory/:id/lineage`. Recall, search, similarity, and
embedding routes also redact. `GET /api/memory/:id`, `GET /api/memory/:id/history`,
and `GET /api/memory/review-queue` return stored content unchanged.

## Create

### POST /api/memory/remember

Save one memory, or several chunks when the content is long. Requires
`remember` permission.

At most 8 requests to this path run at once. Further requests wait up to
2 seconds (at most 64 waiting); after that they get `503` with
`reason: "admission"` and a `Retry-After` header of 1 to 30 seconds. Retry
after the interval. The `/api/memory/save` and `/api/hook/remember` aliases are
not counted against this limit.

**Request body**

| Field | Type | Description |
|---|---|---|
| `content` | string | **Required.** Trimmed; blank returns `400`. See [content prefixes](#content-prefixes). |
| `type` | string \| null | Memory type, trimmed, 1–64 characters. Free text and case-sensitive. Missing or `null` infers a type from the content (see [Memory types](/memory/#memory-types)). |
| `tags` | string \| string[] \| null | Comma-separated string or array of strings. Overrides a `[tags]:` prefix. |
| `importance` | number | Default `0.8`, or `1.0` with a `critical:` prefix. |
| `pinned` | boolean | Default `false`, or `true` with a `critical:` prefix. |
| `who` | string | Author label. Default `daemon`. |
| `project` | string | Stored as given; never inferred. See [projects](#projects). |
| `agentId` | string | Owning agent. See [Agent resolution](#agent-resolution). A first-seen agent is registered with the `isolated` read policy. |
| `visibility` | string | `private` (owning agent only) or `global` (default). Any other value is stored as `global`. |
| `scope` | string \| null | Exact memory scope, such as `world:alpha`. Recall without the same `scope` does not return it. |
| `sourceType` | string | Default `manual`. |
| `sourceId` | string | External source ID. Used for [deduplication](#deduplication) and as the session key for `transcript`. |
| `sourcePath` / `source_path` / `source` | string | Original source path. |
| `runtimePath` / `runtime_path` | string | Runtime-relative path. |
| `idempotencyKey` / `idempotency_key` | string | Stable key for safe retries. See [deduplication](#deduplication). |
| `metadata` | object | Importers may put `sourcePath`, `source_path`, `source`, `runtimePath`, `runtime_path`, `idempotencyKey`, or `idempotency_key` here instead. |
| `createdAt` | ISO 8601 | Source time to record instead of now. |
| `occurredAt`, `observedAt`, `sourceCreatedAt` | ISO 8601 | Time facets attached to the memory. |
| `validFrom`, `validUntil` | ISO 8601 | Validity window. `validUntil` must be after `validFrom`. |
| `reviewAfter` | ISO 8601 | Date after which Dreaming should review a future-tense claim. |
| `supersedes` | string | ID of a memory this one replaces. See [supersession](#supersession). |
| `reason` | string | Recorded on the superseded memory. |
| `hints` | string[] | Prospective recall hints. See [hints](#hints). |
| `structured` | object | `{ entities?: [], aspects?: [], hints?: [] }`. Each present key must be an array. Retained with the memory as evidence; not applied to the knowledge graph. |
| `transcript` | string | Session transcript to store with the memory. Requires `sourceId`, which becomes the session key. |

**Response**

```json
{
  "id": "uuid",
  "type": "preference",
  "tags": "preference,editor",
  "pinned": false,
  "importance": 0.9,
  "content": "User prefers vim keybindings",
  "embedded": true,
  "entities_linked": 0,
  "hints_written": 0,
  "structured": false,
  "structured_applied": false
}
```

| Field | Meaning |
|---|---|
| `embedded` | `true` when a vector was stored with the write. `false` means the memory is saved without one. |
| `entities_linked` | Always `0`. Remember does not write the knowledge graph. |
| `hints_written` | Hints stored. |
| `structured` | `true` when the request had a `structured` object. |
| `structured_applied` | Always `false`. |
| `superseded` | Present when `supersedes` was set: `superseded`, or `already_superseded` if the target already pointed at this memory. |

Every save is stored as episodic evidence. Dreaming, not this route, derives
entities and claims from it; see
[Remember does not write the graph](/architecture/pipeline-storage/#remember-does-not-write-the-graph).

#### Content prefixes

- `critical: <content>` (case-insensitive) sets `pinned: true` and `importance: 1.0`.
- `[tag1,tag2]: <content>` sets tags, lowercased.

Prefixes are removed from the stored content. Body fields override prefix
values.

#### Projects

A non-admin credential scoped to project `A` must send `project: "A"`.
Omitting it or naming another project returns `403` with
`scope restricted to project 'A'`. In organization mode, a credential limited
to one project writes into that project when `project` is omitted; one limited
to several projects must name one, or gets `403`
`project is required for this credential`.

#### Deduplication

Remember checks for an existing live memory with the same agent, project,
visibility, and scope, in this order:

1. same `sourceType` and `sourceId`;
2. same `idempotencyKey`;
3. same normalized content hash.

A match stores nothing new and returns `200` with the existing memory:

```json
{
  "id": "existing-uuid",
  "type": "preference",
  "tags": "preference,editor",
  "pinned": false,
  "importance": 0.9,
  "content": "User prefers vim keybindings",
  "embedded": true,
  "deduped": true
}
```

- `embedded` is always `true` on a deduplicated response, whether or not the existing memory has a vector ([#2439](https://github.com/Signet-AI/signetai/issues/2439)).
- `structured`, `structured_applied`, `entities_linked`, and `hints_written` are omitted. Hints, `structured`, `transcript`, and `supersedes` are not applied.
- On a `sourceId` or content match, temporal fields in the request (`occurredAt`, `observedAt`, `sourceCreatedAt`, `validFrom`/`validUntil`) are added to the existing memory.
- On an `idempotencyKey` match (a replay), nothing is changed. The response carries the stored `type`, `tags`, `pinned`, `importance`, and `content`. If any of those differ from the request, it adds `replayMismatch: true`; choose a new key if you meant a new memory. In organization mode a key matches only the same author's memories; if that author can no longer read the memory, the response is only `{ id, deduped: true }`.

#### Supersession

`supersedes` marks the named memory as replaced by the new one in the same
transaction. The target must exist and be visible to the writer.

| Status | Body | When |
|---|---|---|
| `400` | `supersedes must be a memory id` | `supersedes` is blank. |
| `400` | `supersedes target rejected: <status>` | Target not found, deleted, in another scope, or already superseded by another memory. The write is not saved. |
| `400` | `supersedes cannot be combined with oversized content (auto-chunking)` | The content would be chunked. |
| `409` | `status: "supersede_narrows_audience"` | Organization mode: some reader of the target cannot read the new memory. See [Supersede audiences](/api/organization/#supersede-audiences). |

Read the chain with [`GET /api/memory/:id/lineage`](#get-apimemoryidlineage).

#### Hints

Top-level `hints` and `structured.hints` are combined. Each hint is trimmed;
hints shorter than 5 or longer than 300 characters are skipped. Hints are
written after the memory, best-effort: a hint failure does not fail the
request, and `hints_written` reports how many were stored. See
[Prospective hints](/architecture/pipeline-storage/#prospective-hints).

#### Long content

Content longer than `memory.pipelineV2.guardrails.maxContentChars` (default
800) without a `structured` object is split at sentence boundaries into chunks
of about `chunkTargetChars` (default 600). The response is:

```json
{ "chunked": true, "chunk_count": 3, "ids": ["uuid1", "uuid2", "uuid3"], "group_id": "group-uuid" }
```

- Each chunk is its own memory with `sourceType: "chunk"` and the group ID as its `sourceId`. The group ID is `sourceId` when given, otherwise derived from `idempotencyKey`, otherwise random.
- Every chunk gets the requested `type`; without one, the type is inferred per chunk.
- Chunked writes ignore `createdAt`, the temporal facet fields, `hints`, and `transcript` ([#2440](https://github.com/Signet-AI/signetai/issues/2440)).
- Each chunk's idempotency key is `<idempotencyKey>:chunk:<n>`. Retrying the same content with the same key returns the same chunk IDs with `deduped: true` and no `embedded` field.

Chunk errors return `409`: `idempotencyKey already used for non-chunk content`,
`idempotencyKey already used for different chunked content`,
`chunked content contains duplicate chunks`, or
`chunk content already exists for this agent and scope`. A plain write whose
key was used for chunked content returns `409`
`idempotencyKey already used for chunked content`.

**Errors**

| Status | When |
|---|---|
| `400` | Invalid JSON; `content is required`; an invalid timestamp field (the message names it); `validUntil must be after validFrom`; invalid `type`, `tags`, or `structured`; a `supersedes` error above; `content produced no valid chunks`. |
| `403` | Missing `remember` permission; agent or project outside the credential's scope; a session key the credential cannot use. |
| `409` | Chunk or idempotency conflicts above; `this session's transcript belongs to another project`; `supersede_narrows_audience`. |
| `503` | `reason: "admission"` (see above); kill switch; `code: "STALE_EPOCH"`; owner unavailable. |
| `500` | `Failed to save memory` or `Failed to save chunks`. |

### POST /api/memory/save

Alias for [`POST /api/memory/remember`](#post-apimemoryremember): same body,
response, and permission. Not subject to the remember admission limit.

### POST /api/hook/remember

Alias for [`POST /api/memory/remember`](#post-apimemoryremember): same body,
response, and permission. Not subject to the remember admission limit.

### POST /api/memory/codex-native-note

Write a Markdown note into the local Codex memory extension directory
(`$CODEX_HOME/memories/extensions/ad_hoc/notes/`, default `~/.codex`). It does
not create a Signet memory. Requires `remember` permission; in organization
mode it also requires the `admin` role.

| Field | Type | Description |
|---|---|---|
| `content` | string | **Required.** Trimmed, at most 8000 characters. |
| `title` | string | Optional. Used in the file name and front matter. |
| `tags` | string | Optional. Written to front matter. |

Response: `{ "ok": true, "path": "/home/user/.codex/memories/extensions/ad_hoc/notes/<timestamp>-<slug>.md" }`.

Errors: `400` for missing or oversized `content`; `403` in organization mode
without the admin role; `503` for the kill switch; `500` when the file cannot
be written.

## Read

### GET /api/memories

List live memories, newest first, with counts. For search, use
[`POST /api/memory/recall`](/api/memory/recall-search/#post-apimemoryrecall).

Results and counts follow the resolved agent's read policy (see
[Agent resolution](#agent-resolution)). Deleted memories are excluded, and so
are memories superseded by one the caller can read. A project-scoped
credential sees only its project.

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | integer | 100 | 1–500 |
| `offset` | integer | 0 | Pagination offset |
| `type` | string | — | Exact memory type |
| `agentId` | string | resolved agent | Agent whose read scope applies, or `all` |
| `author` | string | — | Author user ID (organization mode) |
| `team` | string | — | Owning team ID of the memory's agent (organization mode) |
| `classification` | string | — | Classification ID (organization mode) |

`author`, `team`, and `classification` must be 1–200 characters, otherwise
`400` with `reason: "invalid_filter"`.

**Response**

```json
{
  "memories": [
    {
      "id": "uuid",
      "content": "User prefers dark mode",
      "authorUserId": null,
      "created_at": "2026-02-21T10:00:00.000Z",
      "who": "claude-code",
      "importance": 0.8,
      "tags": "preference,ui",
      "source_type": "manual",
      "pinned": 0,
      "type": "preference",
      "agent_id": "default",
      "project": null
    }
  ],
  "stats": { "total": 1247, "withEmbeddings": 1200, "critical": 12 }
}
```

`stats.total` counts every memory that matches the scope and filters, not just
the page. `critical` counts
memories with importance of at least 0.9. In organization mode, rows with
classifications include `classifications: [{ id, name }]`. `content` is
[redacted](#credential-redaction).

Errors: `403` for an agent outside the credential's scope or `all` without
`admin`; `413` `Result is too large; request a smaller limit`; `500`
`Failed to load memories`. Error bodies still include `memories: []` and
zeroed `stats`.

### GET /api/memory/:id

Get one live memory by ID. Requires `recall` permission. The memory must be
inside the resolved agent's read scope; otherwise, or when it is deleted, the
route returns `404` `{ error: "not found" }`. Content is returned as stored.

**Response**

```json
{
  "id": "uuid",
  "content": "User prefers vim keybindings",
  "authorUserId": null,
  "type": "preference",
  "importance": 0.9,
  "tags": "preference,editor",
  "pinned": 0,
  "who": "claude-code",
  "agent_id": "default",
  "source_id": "optional-external-id",
  "source_type": "manual",
  "source_path": "/absolute/or/original/source.md",
  "runtime_path": "memory/MEMORY.md",
  "idempotency_key": "stable-import-key",
  "project": null,
  "session_id": null,
  "confidence": null,
  "access_count": 3,
  "last_accessed": "2026-02-21T11:00:00.000Z",
  "is_deleted": 0,
  "deleted_at": null,
  "extraction_status": "none",
  "embedding_model": "nomic-embed-text",
  "version": 2,
  "memory_kind": "episodic",
  "created_at": "2026-02-21T10:00:00.000Z",
  "updated_at": "2026-02-21T10:30:00.000Z",
  "updated_by": "operator",
  "sourcePath": "/absolute/or/original/source.md",
  "runtimePath": "memory/MEMORY.md",
  "idempotencyKey": "stable-import-key"
}
```

`sourcePath`, `runtimePath`, and `idempotencyKey` repeat the snake_case fields.
`sessionId` is added when `source_type` starts with `session`, holding
`source_id`.

### GET /api/memory/:id/history

Audit events for a memory, oldest first. Requires `recall` permission. Returns
`404` when the memory is outside the resolved agent's read scope. Deleted
memories keep their history.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | integer | 200 | Max events, capped at 1000 |

**Response**

```json
{
  "memoryId": "uuid",
  "count": 1,
  "history": [
    {
      "id": "hist-uuid",
      "event": "created",
      "oldContent": null,
      "newContent": "User prefers vim keybindings",
      "changedBy": "claude-code",
      "actorType": "operator",
      "reason": null,
      "metadata": null,
      "createdAt": "2026-02-21T10:00:00.000Z"
    }
  ]
}
```

`metadata` is parsed JSON when the stored value is JSON. `actorType`,
`sessionId`, and `requestId` are omitted when not recorded.

### GET /api/memory/:id/lineage

The supersession chain that contains a memory, oldest first. Requires `recall`
permission. Starting from the requested memory, the route follows newer
versions forward and older versions back, stopping at a deleted memory or one
outside the read scope. Returns `404` when the requested memory itself is
deleted or outside the scope.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | integer | 50 | Max chain rows, capped at 500 |

**Response**

```json
{
  "memoryId": "middle-uuid",
  "count": 2,
  "lineage": [
    { "id": "old-uuid", "content": "original claim", "type": "fact", "importance": 0.7, "version": 1, "createdAt": "...", "updatedAt": "...", "supersededBy": "middle-uuid", "supersededAt": "...", "supersededReason": "newer evidence", "authorUserId": null },
    { "id": "middle-uuid", "content": "newer claim", "type": "fact", "importance": 0.8, "version": 1, "createdAt": "...", "updatedAt": "...", "supersededBy": null, "supersededAt": null, "supersededReason": null, "authorUserId": null }
  ]
}
```

### GET /api/memories/most-used

Memories with the highest access count. Results follow the resolved agent's
read policy; deleted memories and memories never accessed are excluded.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | integer | 6 | Max rows, capped at 200 |
| `agentId` | string | resolved agent | Agent whose read scope applies |

Response: `{ "memories": [{ id, content, authorUserId, access_count, importance, type, tags, agent_id }] }`,
ordered by `access_count`, then `importance`. `content` is
[redacted](#credential-redaction). Errors: `413` result too large, `500`
`Failed to load most-used memories`.

### GET /api/memory/timeline

Activity summary for the dashboard. Requires `recall` permission. Accepts
`agentId=all` with `admin` permission.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `tzOffset` | integer | 0 | Minutes behind UTC, as returned by JavaScript `Date.getTimezoneOffset()` (for example `420` for UTC−7). Clamped to −840..840. |
| `agentId` | string | resolved agent | Agent whose read scope applies, or `all` |

**Response**

| Field | Description |
|---|---|
| `generatedAt`, `generatedFor` | Response time, and the start of the current local day. |
| `rangePreset` | Always `today-last_week-one_month`. |
| `totalMemories`, `totalHistoryEvents` | Live memories and history events in the last 30 local days. |
| `invalidMemoryTimestamps`, `invalidHistoryTimestamps` | Rows skipped because their timestamp could not be parsed. |
| `buckets` | Three buckets, `today`, `last_week`, `one_month`, each with `start`, `end`, `memoriesAdded`, `trackedEvents`, `evolved`, `strengthened`, `recovered`, `avgImportance`, `pinned`, and `typeBreakdown`, `sourceBreakdown` (by `who`), `topTags` as `[{ key, count }]`. |
| `dailyBuckets` | 252 days of `{ date, memoriesAdded }`, oldest first. |

On failure the route returns `500` with `error` and the same fields zeroed.

### GET /api/memory/review-queue

History events from the last 30 days that may need a human look: `DEDUP`,
`REVIEW_NEEDED`, and `BLOCKED_DESTRUCTIVE`. Requires `recall` permission.
Results follow the resolved agent's read policy. Returns at most 200 items,
newest first.

Response: `{ "items": [{ id, memory_id, event, old_content, new_content, reason, metadata, created_at, session_id, current_content, memory_type, importance, authorUserId }] }`.
`metadata` is the stored JSON string. On failure: `500`
`{ error: "Failed to fetch review queue", items: [] }`.

### GET /api/memory/jobs/:id

Status of one pipeline job. When the request is scoped to an agent or project,
a job tied to a memory or document outside that scope returns `404`.

**Response**

```json
{
  "id": "job-uuid",
  "memory_id": null,
  "document_id": "doc-uuid",
  "job_type": "document_ingest",
  "status": "completed",
  "attempt_count": 1,
  "attempts": 1,
  "max_attempts": 3,
  "next_attempt_at": null,
  "last_error": null,
  "last_error_code": null,
  "error": null,
  "leased_at": "...",
  "completed_at": "...",
  "failed_at": null,
  "created_at": "...",
  "updated_at": "..."
}
```

`attempt_count` repeats `attempts`, and `last_error` repeats `error`.
`next_attempt_at` and `last_error_code` are always `null`. Errors: `404`
`Job not found`.

## Change and delete

### Mutation scope

Every route that changes an existing memory by ID (`recover`, `PATCH`,
`DELETE`, `POST /api/memory/forget`, `POST /api/memory/modify`, and the
curator `tombstone` and `supersede` routes) only touches memories the caller
owns:

- A non-admin credential scoped to an agent can change only that agent's
  memories, and one scoped to a project only that project's memories.
- A request that names an agent with `agentId`/`agent_id` (query),
  `x-signet-agent-id`, or an `agent:<id>:` session key can change only that
  agent's memories. A scoped credential that names another agent gets `403`.
- In organization mode, changes are limited to the caller's own agent and to
  memories whose classification audience the caller can read.

A memory outside the scope returns `404` with
`{ id, status: "not_found", error: "Not found" }`. Batch routes leave it out of
the candidates (`forget`) or report it as `not_found` (`modify`). In `local`
mode a request that names no agent is not restricted.

Change routes record the actor. With a credential it is the token subject; in
`local` mode it is the `x-signet-actor` header, then `changed_by` in the body,
then `daemon`.

### POST /api/memory/:id/recover

Restore a soft-deleted memory within 30 days of deletion. Requires `recover`
permission.

| Field | Where | Description |
|---|---|---|
| `reason` | body or query | **Required.** |
| `if_version` | body or query | Optional positive integer. Fails with `version_conflict` if the current version differs. |
| `changed_by` | body | Actor label in `local` mode. |

**Response**

```json
{ "id": "uuid", "status": "recovered", "currentVersion": 3, "newVersion": 4, "retentionDays": 30 }
```

| Status | Code | Meaning |
|---|---|---|
| `recovered` | 200 | Restored |
| `not_found` | 404 | Not found or outside the [mutation scope](#mutation-scope) |
| `not_deleted` | 409 | Memory is not deleted |
| `retention_expired` | 409 | Deleted more than 30 days ago |
| `version_conflict` | 409 | `if_version` mismatch |

`400` for invalid JSON, a missing `reason`, or a non-integer `if_version`.

### PATCH /api/memory/:id

Change a memory's fields. Requires `modify` permission.

| Field | Type | Description |
|---|---|---|
| `reason` | string | **Required.** |
| `content` | string | New content; must not be blank. Re-embedded when it changes. |
| `type` | string | 1–64 characters after trimming. |
| `tags` | string \| string[] \| null | Comma-separated string, array of strings, or `null` to clear. |
| `importance` | number | 0–1. |
| `pinned` | boolean | |
| `if_version` | integer | Optional optimistic concurrency guard. |
| `changed_by` | string | Actor label in `local` mode. |

At least one of `content`, `type`, `tags`, `importance`, or `pinned` is
required. Memories saved through remember are episodic evidence: `content` and
`type` cannot change, but `tags`, `importance`, and `pinned` can. To correct
evidence, save a new memory with `supersedes`.

**Response**

```json
{ "id": "uuid", "status": "updated", "currentVersion": 2, "newVersion": 3, "contentChanged": true, "embedded": true }
```

`embedded` is present only when content changed and a vector was produced.

| Status | Code | Meaning |
|---|---|---|
| `updated` | 200 | Changed |
| `no_changes` | 200 | Nothing differed; returns `id`, `status`, `currentVersion` |
| `not_found` | 404 | Not found or outside the [mutation scope](#mutation-scope) |
| `deleted` | 409 | Memory is deleted |
| `version_conflict` | 409 | `if_version` mismatch |
| `duplicate_content_hash` | 409 | New content matches another memory; `duplicateMemoryId` names it |
| `episodic_content_immutable` | 409 | `content` or `type` change on episodic evidence |
| `semantic_projection_content_immutable` | 409 | `content` or `type` change on a claim managed by the ontology; use an [ontology operation](/api/knowledge-ontology/#post-apidreamoperations) |

`400` for invalid JSON, a missing `reason`, or an invalid field (the message
names it).

### DELETE /api/memory/:id

Soft-delete a memory. It can be recovered for 30 days. Requires `forget`
permission.

| Field | Where | Description |
|---|---|---|
| `reason` | body or query | **Required.** |
| `force` | body or query | Boolean, default `false`. Required to delete a pinned memory. |
| `if_version` | body or query | Optional positive integer. |
| `changed_by` | body | Actor label in `local` mode. |

**Response**

```json
{ "id": "uuid", "status": "deleted", "currentVersion": 3, "newVersion": 4 }
```

| Status | Code | Meaning |
|---|---|---|
| `deleted` | 200 | Deleted |
| `not_found` | 404 | Not found or outside the [mutation scope](#mutation-scope) |
| `already_deleted` | 409 | Already deleted |
| `version_conflict` | 409 | `if_version` mismatch |
| `pinned_requires_force` | 409 | Pinned memory without `force: true` |
| `autonomous_force_denied` | 403 | A `pipeline` actor tried to force-delete a pinned memory |

`400` for invalid JSON, a missing `reason`, a non-boolean `force`, or a
non-integer `if_version`.

### POST /api/memory/forget

Soft-delete a batch of memories in two steps: preview, then execute. Requires
`forget` permission. Candidates are limited to the
[mutation scope](#mutation-scope) and the resolved agent's read scope.

**Request body**

| Field | Type | Description |
|---|---|---|
| `mode` | string | `preview` (default) or `execute`. |
| `ids` | string[] | Explicit memory IDs. When present, the filters below are ignored. |
| `query` | string | Keyword query. Invalid query syntax falls back to a substring match. |
| `type`, `tags`, `who`, `source_type`, `since`, `until`, `scope` | string | Filters. |
| `limit` | integer | Max candidates, default 20, capped at 200. |
| `reason` | string | **Required** in `execute` mode. |
| `force` | boolean | Allow pinned memories in `execute` mode. |
| `confirm_token` | string | Required in `execute` mode when the preview reported `requiresConfirm: true`. |
| `changed_by` | string | Actor label in `local` mode. |

One of `ids`, `query`, or a filter is required. Outside organization mode,
`ids` beyond `limit` are ignored; send `limit` up to 200 to cover them
([#2441](https://github.com/Signet-AI/signetai/issues/2441)). In organization mode, `ids` are deduplicated, capped at
200, and all considered.

**Preview response**

```json
{
  "mode": "preview",
  "count": 3,
  "requiresConfirm": false,
  "confirmToken": "abc123...",
  "candidates": [{ "id": "uuid1", "score": 0.85, "pinned": false, "version": 2 }]
}
```

`requiresConfirm` is `true` when there are more than 25 candidates. The
`confirmToken` is derived from the candidate IDs, so execute must select the
same candidates. In organization mode with `ids`, `results` lists requested IDs
that are not candidates with `status: "not_found"`.

**Execute response**

```json
{
  "mode": "execute",
  "requested": 3,
  "deleted": 3,
  "results": [{ "id": "uuid1", "status": "deleted", "currentVersion": 2, "newVersion": 3 }]
}
```

Each result has a [`DELETE`](#delete-apimemoryid) status, such as
`pinned_requires_force`. The batch continues past failures.

**Errors**

| Status | When |
|---|---|
| `400` | Invalid JSON, invalid `mode`, `limit`, `ids`, or `force`; no selector; missing `reason` in execute mode; `if_version` present (not supported; use `DELETE /api/memory/:id`); `confirm_token` missing or stale (the body includes the current `confirmToken` and `count`). |
| `503` | Kill switch, checked in execute mode only. |

### POST /api/memory/modify

Apply up to 200 patches in one request. Requires `modify` permission.

```json
{
  "reason": "Bulk correction",
  "changed_by": "operator",
  "patches": [
    { "id": "uuid1", "tags": ["updated"], "reason": "Per-patch reason", "if_version": 2 },
    { "id": "uuid2", "importance": 0.6 }
  ]
}
```

Each patch takes the [`PATCH /api/memory/:id`](#patch-apimemoryid) fields plus
`id`. A patch's `reason` overrides the top-level `reason`; one of the two is
required per patch.

**Response**

```json
{
  "total": 2,
  "updated": 2,
  "results": [
    { "id": "uuid1", "status": "updated", "currentVersion": 2, "newVersion": 3, "contentChanged": false },
    { "id": "uuid2", "status": "updated", "currentVersion": 1, "newVersion": 2, "contentChanged": false }
  ]
}
```

Each result has a `PATCH` status. A malformed patch reports
`status: "invalid_request"` with `error` (and `id: null` when the ID is
missing); a memory outside the [mutation scope](#mutation-scope) reports
`not_found`. The batch continues, so partial success is possible. `400` when
`patches` is missing, empty, or longer than 200.

## Curator routes

### GET /api/memories/curator-slices

Three lists for curating injected memories in the resolved agent's sessions.
Requires `recall` permission. Results follow the agent's read policy, and
deleted memories are excluded.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `minSessions` | integer | 3 | 1–100 |
| `limit` | integer | 100 | Rows per list, 1–500 |
| `agentId` | string | resolved agent | Agent whose sessions and read scope apply |

**Response**

```json
{
  "agentId": "default",
  "minSessions": 3,
  "limit": 100,
  "injectedNeverUsed": [{ "id": "uuid", "content": "...", "authorUserId": null, "sessions": 4 }],
  "contradicted": [{ "id": "uuid", "content": "...", "authorUserId": null, "contradicted_count": 2 }],
  "highUsed": [{ "id": "uuid", "content": "...", "authorUserId": null, "used_count": 9 }]
}
```

- `injectedNeverUsed`: injected in at least `minSessions` sessions and never rated as used.
- `contradicted`: rated as contradicted or with a negative relevance score.
- `highUsed`: rated as used or with a relevance score above 0.5.

Ratings come from [`POST /api/memory/feedback`](/api/memory/recall-search/#post-apimemoryfeedback).
`content` is [redacted](#credential-redaction). Errors: `413` result too large,
`500` `Failed to load curator slices`.

### POST /api/memories/:id/tombstone

Soft-delete a memory for curation, including pinned memories. Requires
`forget` permission and uses the `forget` rate limit.

| Field | Where | Description |
|---|---|---|
| `reason` | body or query | Default `curator tombstone`. |
| `changed_by` | body | Actor label in `local` mode. |

Response: `{ "id": "uuid", "status": "tombstoned", "currentVersion": 3, "newVersion": 4, "idempotent": false }`.
Tombstoning an already-deleted memory returns `200` with `idempotent: true`.
`404` `{ id, status: "not_found" }` when not found or outside the
[mutation scope](#mutation-scope); `409` with the underlying status and
`error: "Tombstone failed"` otherwise (for example `autonomous_force_denied`
for a `pipeline` actor on a pinned memory).

### POST /api/memories/:id/supersede

Mark an existing memory as replaced by another existing memory. Requires
`modify` permission and uses the `modify` rate limit. Both memories must be in
the [mutation scope](#mutation-scope).

| Field | Type | Description |
|---|---|---|
| `superseded_by` | string | **Required.** ID of the newer memory. |
| `reason` | string | Optional. Recorded on the superseded memory. |
| `changed_by` | string | Actor label in `local` mode. |

Response: `{ "id": "uuid", "status": "superseded", "superseded_by": "newer-uuid", "currentVersion": 1, "newVersion": 2, "idempotent": false }`.
Repeating the same supersession returns `idempotent: true`.

| Status | Code | Meaning |
|---|---|---|
| `not_found`, `target_not_found` | 404 | Memory or `superseded_by` not found, or outside the mutation scope |
| `self_supersede` | 400 | `superseded_by` is the memory itself |
| `scope_mismatch` | 409 | The two memories have different scopes |
| `supersede_narrows_audience` | 409 | Organization mode: some reader of the memory cannot read `superseded_by`. See [Supersede audiences](/api/organization/#supersede-audiences). |
| other | 409 | For example `deleted`, `target_deleted`, or `already_superseded_by_other`, with `error: "Supersede failed"` |

`400` for invalid JSON or a missing `superseded_by`.
