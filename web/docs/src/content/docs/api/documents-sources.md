---
title: "Documents and sources API"
description: "Document ingestion, source connections, file imports, and durable transcript imports."
---

For connecting sources from the dashboard, see
[Connect sources](/getting-started/connect-sources/) and [Sources](/sources/).

[Back to HTTP API overview](/api/).

Permissions are enforced in `team` and `hybrid` auth mode (see
[Auth](/api/core-configuration/#auth)). A missing permission returns `403`
with `{ "error": "...", "reason": "permission", "required": "<permission>" }`.
Read routes that accept `agentId=all` require `admin` for that view.

## Documents

Documents are text or URL content that the pipeline chunks and embeds into
linked memory records. Every `/api/documents` route requires the `documents`
permission. `POST` and `DELETE` also require an authenticated author; without
one they return `401` with `reason: "missing_credential"`.

### POST /api/documents

Queue a document for ingestion.

**Request body**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `source_type` | string | yes | `text` or `url`. |
| `content` | string | for `text` | Full text. |
| `url` | string | for `url` | Page to fetch. |
| `title` | string | no | |
| `content_type` | string | no | |
| `connector_id` | string | no | |
| `metadata` | object | no | Stored as JSON. `metadata.project` is used when `project` is absent. |
| `project` | string | no | Document project. |
| `agentId` / `agent_id` | string | no | Target agent. Also read from the `agentId` query parameter or `x-signet-agent-id` header. |

To import files, use [`POST /api/sources/import`](#post-apisourcesimport).

In organization mode, a credential limited to several projects must name one
in the request.

**Response**

`201` for a new document:

```json
{ "id": "uuid", "status": "queued", "jobId": "memory-job-uuid" }
```

When a `url` request matches an existing document in the same agent, project,
and classification that is not `failed` or deleted, the route returns `200` with that
document and its current status. If an unfinished document has no ingest job,
the request queues one and also returns its `jobId`:

```json
{ "id": "existing-uuid", "status": "chunking", "deduplicated": true }
```

**Errors**

| Status | When |
|--------|------|
| `400` | Invalid JSON, invalid `source_type`, or missing `content`/`url`. |
| `401` | No authenticated author. |
| `403` | Agent or project scope refused. |
| `500` | The request failed. If the daemon lost the reply, the document may still be stored; check `GET /api/documents` before you retry. |

### GET /api/documents

List documents, newest first. Deleted documents are never listed.

**Query parameters**

| Parameter | Default | Notes |
|-----------|---------|-------|
| `status` | none | Exact status: `queued`, `extracting`, `chunking`, `embedding`, `indexing`, `done`, or `failed`. |
| `limit` | `50` | 1 to 500. |
| `offset` | `0` | |
| `agentId` | daemon agent | `all` requires `admin`. |

**Response**

```json
{ "documents": [...], "total": 42, "limit": 50, "offset": 0 }
```

Each document has `id`, `source_url`, `source_type`, `content_type`, `title`,
`status`, `connector_id`, `chunk_count`, `memory_count`, `metadata_json`,
`agent_id`, `project`, `created_at`, `updated_at`, and `authorUserId`.

### GET /api/documents/:id

Return one document with the list fields plus `raw_content`. Returns `404`
when the document does not exist, is deleted, or is outside the caller's read
scope.

### GET /api/documents/:id/chunks

List the non-deleted memory records derived from a document, ordered by chunk
index, up to 1000.

**Response**

```json
{
  "chunks": [
    {
      "id": "memory-uuid",
      "content": "Chunk text...",
      "type": "document_chunk",
      "created_at": "2026-02-21T10:00:00.000Z",
      "authorUserId": null,
      "chunk_index": 0
    }
  ],
  "count": 12
}
```

An unknown document returns an empty `chunks` array, or `404` in organization
mode.

### DELETE /api/documents/:id

Soft-delete a document and the memories derived from it. A memory linked
to another non-deleted document is kept.

**Query parameters**

| Parameter | Required | Notes |
|-----------|----------|-------|
| `reason` | yes | Recorded on the document and in memory history. |
| `agentId` | no | Target agent. |

**Response**

```json
{ "deleted": true, "memoriesRemoved": 12 }
```

**Errors**: `400` without `reason`; `404` when the document does not exist or
is outside the caller's scope; `403` when agent scope is refused; `500` on a
storage failure.

## Sources

A source connects a read-only external knowledge base to source-backed recall
without turning it into saved memories. Source kinds are `obsidian`,
`discord`, `github`, `notion`, `web`, and `import`.

**Permissions**

| Route | Permission |
|-------|------------|
| `POST /api/sources/obsidian`, `pick-files`, `pick-directory` | `admin` |
| `POST /api/sources/discord` | `connectors`; also `admin` when `syncMode` is `desktop-cache` or `desktopCachePath` is set. |
| `POST /api/sources/github`, `notion`, `web` | `connectors` |
| `GET /api/sources/:sourceId/snapshot`, `POST /api/sources/:sourceId/snapshot/import` | `connectors` |
| `DELETE /api/sources/:sourceId`, `PATCH /api/sources/:sourceId`, `POST /api/sources/:sourceId/reindex` | `connectors`; a `PATCH` that sets an Obsidian `root` or a Discord `desktopCachePath` also needs `admin`. In a claimed organization, that `PATCH` runs on the instance host, or remotely with the `sources.filesystem` [remote feature](/api/organization/#remote-features) and an unrestricted administrator session. |
| `POST /api/sources/import` | `documents`; the `paths` field also requires `admin`. |
| `/api/sources/imports` and everything below it | `modify` |

**Private workspace paths**

An Obsidian root, a Discord `desktopCachePath`, or an import `paths` entry is
refused with `400` when it is inside Signet's private workspace data (runtime,
secrets, database, or transcript directories). An Obsidian or Discord root
that contains one of those directories is also refused.

**Concurrent changes**

A request that conflicts with another change to the same source, including its
deletion, returns `409`. Retry it after the other change completes.

### Add-source response

`POST /api/sources/obsidian`, `discord`, `github`, `notion`, and `web` create
or update a source and queue an index job. They return `202`:

```json
{
  "source": { "id": "obsidian:abc123", "kind": "obsidian", "name": "Research Vault", "root": "/home/user/ObsidianVault" },
  "created": true,
  "indexed": 0,
  "queued": true,
  "job": { "id": "source-index:...", "sourceId": "obsidian:abc123", "status": "queued", "queuedAt": "2026-05-06T09:00:00.000Z" }
}
```

`created` is `false` when an existing source with the same ID was updated.
When an index job with the same settings is already queued or running, `job` is
that job; new settings cancel it and `job` is its replacement. Posting the same
root, guild set, repo set, `tokenRef`, or URL again updates the existing source;
omitted fields keep their stored values.
Validation failures return `400` with an `error` message and do not change the
source. Indexing runs after the response, so fetch and sync failures do not
appear in it.

The `source` object has `id`, `kind`, `name`, `root`, `enabled`, `mode`,
`createdAt`, `updatedAt`, `lastIndexedAt`, `excludeGlobs`, `providerSettings`,
`capabilities` (`{ "reindex": boolean, "move": boolean }`), and, when
recorded, `agentId` and
`authorUserId`. Outside organization mode it also has `generation`.

### GET /api/sources

List configured sources visible to the resolved agent, with index stats,
health, and current index job.

**Query parameters**: `agentId` (`all` requires `admin`).

**Response**

```json
{
  "version": 1,
  "sources": [
    {
      "id": "obsidian:abc123",
      "kind": "obsidian",
      "name": "Research Vault",
      "root": "/home/user/ObsidianVault",
      "enabled": true,
      "mode": "read-only",
      "createdAt": "2026-05-06T09:00:00.000Z",
      "updatedAt": "2026-05-06T09:00:00.000Z",
      "lastIndexedAt": "2026-05-06T09:01:00.000Z",
      "excludeGlobs": ["**/.obsidian/**", "**/.trash/**", "**/.hermes/**", "**/.*/**", "**/.*"],
      "stats": { "artifacts": 42, "chunks": 108, "indexed": 42, "hasEligibleUnconsumedEvidence": false },
      "health": { "status": "healthy", "...": "see GET /api/sources/:sourceId/health" },
      "indexJob": null
    }
  ]
}
```

Sources being deleted are omitted. In organization mode, `indexJob` is always
`null` and `lastIndexedAt` is the latest artifact time.

**Index job**

`indexJob` is the most recent index job for the source, or `null`:

| Field | Notes |
|-------|-------|
| `status` | `queued`, `running`, `complete`, `paused`, or `error`. |
| `queuedAt`, `startedAt`, `finishedAt` | ISO timestamps. |
| `lastRunAt` | When the last run ended. A scheduled run that finds nothing new updates only this field. |
| `scanned`, `total`, `indexed`, `currentPath` | Progress. |
| `statusMessage` | For example `embeddings pending - provider down` while embeddings wait for the provider. |
| `partial`, `pauseReason`, `resumeFrontier` | Set on a `paused` job, a vault scan that was incomplete. `pauseReason` is `provider_unavailable` when the embedding provider is unavailable, otherwise a sentence. `resumeFrontier` is the file path the next scan resumes from, or `null`. |
| `error` | Set on an `error` job. |

### GET /api/sources/:sourceId/health

Return one source, its stats, and its health diagnostics.

**Response**

```json
{
  "source": { "id": "discord:abc123", "kind": "discord", "name": "Team Discord" },
  "stats": { "artifacts": 420, "chunks": 250, "indexed": 420, "hasEligibleUnconsumedEvidence": false },
  "health": {
    "status": "degraded",
    "generatedAt": "2026-05-24T00:00:00.000Z",
    "latestArtifactAt": "2026-05-24T00:00:00.000Z",
    "latestCheckpointAt": "2026-05-24T00:00:00.000Z",
    "chunkCoverage": 0.6,
    "failures": { "total": 1, "recoverable": 1 },
    "checkpoints": { "total": 20, "partial": 1, "stale": 0 },
    "purge": { "deletedArtifacts": 0, "retainedArtifacts": 0, "orphanChunks": 0 },
    "semantic": {
      "entities": 12,
      "aspects": 3,
      "attributes": 4,
      "dependencies": 6,
      "communities": 2,
      "total": 27,
      "documentEntityId": "entity-abc123"
    },
    "permission": { "status": "clear", "issues": [] }
  }
}
```

The first matching row applies:

| `health.status` | When |
|-----------------|------|
| `unhealthy` | `permission.status` is `denied`. |
| `degraded` | Source failures, partial or stale Discord checkpoints, removed items whose text is still stored (`purge.retainedArtifacts`), or orphan chunks. |
| `healthy` | The source has artifacts, chunks, or imported conversations. |
| `unknown` | The source could not be inspected. `error` explains why. |
| `empty` | The source has no artifacts, chunks, or imported conversations. |

With `unknown`, some values can be missing or placeholders. `stats.error` is
set when the source statistics could not be read.

- `checkpoints` and `latestCheckpointAt` are populated only for Discord.
- `failures` counts recorded fetch failures.
- `importedConversations`, for `import` sources, counts the live conversations
  the source owns.
- `permission` applies to Obsidian and Discord sources. On macOS, a path
  blocked by privacy protection gives `{ "status": "denied", "issues": [{
  "path": "...", "guidance": "..." }] }`.
- `importExtraction` (`{ "documentEntityId": "..." }`), for `import` sources,
  is the recorded import outcome.
- `semantic` is the current graph count attributed to the source.

Returns `404 Source not found` when the source does not exist, is being
deleted, or is not readable by the caller.

### POST /api/sources/pick-files

Open the native multi-file picker on the daemon host and return the chosen
paths, for use with a `paths`-based [`POST /api/sources/import`](#post-apisourcesimport).

**Request body** (optional): `{ "title": "Choose files" }`

**Response**: `{ "paths": ["/home/user/Downloads/export.json"] }`

**Errors**: `400 Native file picking is local-only` for a non-loopback
request; `501` when no picker is available. On macOS the picker needs a
desktop login session and Automation permission. `SIGNET_FILE_PICKER`
overrides the picker command.

### POST /api/sources/pick-directory

Open the native folder picker on the daemon host and return the chosen path.

**Request body** (optional): `{ "title": "Choose Obsidian vault" }`

**Response**: `{ "path": "/home/user/ObsidianVault" }`

**Errors**: `501` when no picker is available. The error says how to fix it.
`SIGNET_DIRECTORY_PICKER` overrides the picker command.

### POST /api/sources/obsidian

Add or update an Obsidian vault source. The vault is read-only; Signet writes
only its own derived artifacts and embeddings.

**Request body**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `path` | string | yes | Vault directory. `root` is accepted as an alias. Must exist and be a directory. |
| `name` | string | no | Display name. |
| `excludeGlobs` | string[] | no | Added to the defaults `**/.obsidian/**`, `**/.trash/**`, `**/.hermes/**`, `**/.*/**`, `**/.*`. |

**Response**: `202`, see [Add-source response](#add-source-response).

<a id="post-api-sources-discord"></a>

### POST /api/sources/discord

Add or update a Discord source. `rest` and `gateway-tail` modes need a bot
token secret reference; a raw Discord token is rejected. `desktop-cache` mode
reads local Discord Desktop cache files and needs no token.

**Request body**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `syncMode` | string | `rest` | `rest`, `gateway-tail`, or `desktop-cache`. |
| `guildIds` | string[] | | Required except in `desktop-cache`. Discord snowflake IDs. `guildId` is a single-guild alias. |
| `tokenRef` | string | | Required except in `desktop-cache`. Signet secret name or external secret reference. |
| `name` | string | `Discord Source` | |
| `channelFilter` | string[] | all | Channel names or IDs. `channels` is an alias. |
| `maxMessagesPerChannel` | integer | `1000` | 1 to 10000. |
| `includeThreads` | boolean | `true` | |
| `includeArchivedThreads` | boolean | `true` | |
| `includePrivateArchivedThreads` | boolean | `false` | |
| `includeMembers` | boolean | `true` | |
| `includeAttachments` | boolean | `true` | |
| `includeAttachmentText` | boolean | `false` | Index bounded text-like attachment contents. Requires `includeAttachments`. |
| `maxAttachmentTextBytes` | integer | `262144` | 1 to 1048576. |
| `includeEmbeds` | boolean | `true` | |
| `includePolls` | boolean | `true` | |
| `includeThreadMembers` | boolean | `true` | |
| `since` | string | | ISO date. |
| `desktopCachePath` | string | platform default | `desktop-cache` only. Must be a Discord Desktop data directory. Requires `admin`. |
| `desktopCacheFullScan` | boolean | `false` | `desktop-cache` only. Scan more cache files. |

**Response**: `202`, see [Add-source response](#add-source-response).

What each mode indexes:

- `rest`: guilds, channels, forums, threads, members, and messages, with the
  optional content selected above.
- `gateway-tail`: message, channel, thread, and member changes as they happen.
  The index job stays open and starts again with the daemon. It ends with status
  `error` if Discord closes the connection with an error that can't be retried.
- `desktop-cache`: messages and DMs found in the local cache. After a complete
  scan, messages no longer in the cache are removed.

### POST /api/sources/github

Add or update a GitHub source. A raw GitHub token is rejected; pass a secret
reference.

**Request body**

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `repos` | string[] | | Required. `owner/repo` or `owner/*`. `repo` is a single-repo alias. |
| `tokenRef` | string | none | Secret reference. Required for `discussions`. |
| `name` | string | | |
| `resourceTypes` | string[] | `issues`, `pulls`, `docs` (plus `discussions` with `tokenRef`) | Any of `issues`, `pulls`, `discussions`, `docs`. |
| `state` | string | `all` | `open`, `closed`, or `all`. |
| `includeComments` | boolean | `true` | |
| `labels` | string[] | none | |
| `docPaths` | string[] | `README.md`, `CHANGELOG.md` | Relative Markdown file paths or Markdown globs only. |
| `maxItemsPerRepo` | integer | `500` | 1 to 10000. |

**Response**: `202`, see [Add-source response](#add-source-response).

If any item fails, the index job ends with status `error` and the successfully
indexed items stay.

### POST /api/sources/notion

Add or update a Notion source. It indexes every page shared with the Notion
internal integration that `tokenRef` resolves to. A raw Notion token is
rejected.

**Request body**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `tokenRef` | string | yes | Secret reference. |
| `name` | string | no | |
| `maxPages` | integer | no | 1 to 10000, default `500`. Pages are read most recently edited first. |

**Response**: `202`, see [Add-source response](#add-source-response).

A page that is no longer shared is removed on a later sync.

### POST /api/sources/web

Add or update a single public web page as a source.

**Request body**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `url` | string | yes | Public `http` or `https` URL, at most 2048 characters, without credentials. |
| `name` | string | no | Defaults to the URL's hostname. |

Hosts that are not public, such as `localhost` or names ending in `.local`,
return `400`.

**Response**: `202`, see [Add-source response](#add-source-response).

The page must be HTML and at most 5 MiB. Fetch failures end the index job with
status `error`.

### DELETE /api/sources/:sourceId

Remove a source and purge Signet-owned artifacts, graph rows, and chunk
embeddings for it. Source files are not modified.

**Response**

Every success response carries `removal`: `removed`, `pending`, or
`cleanup_pending`.

`200` when the config and source-owned data are removed:

```json
{ "source": { "id": "obsidian:abc123", "kind": "obsidian" }, "purged": 150, "removal": "removed" }
```

`purged` is the number of rows removed.

`202` with `pending: true` and `removal: "pending"` when a cleanup step
failed. The source is hidden from `GET /api/sources`. Retry the same `DELETE`,
or restart the daemon to retry it. Until the deletion succeeds, other changes to
the source return `409`.

`200` with `cleanupPending: true` and `removal: "cleanup_pending"` when the
source is deleted but cleanup is still finishing in the background. Until
then, other changes to the same source can return `409`.

**Errors**

| Status | When |
|--------|------|
| `403` | The caller may not change this source. |
| `404` | Source not found for the caller's agent. |
| `409` | A deletion or another operation is in progress for the source. |
| `500` | The deletion could not be recorded. |

### PATCH /api/sources/:sourceId

Change a source's settings. The body takes the same fields as the kind's add
route (for example `name`, `channelFilter`, `resourceTypes`, `maxPages`), but
not the aliases `path`, `guildId`, `channels`, and `repo`. Omitted fields keep
their stored values; the merged settings are validated before anything is
saved. Unknown fields and wrong types return `400`.

Changing a field the source ID is derived from returns `409`; add a new source
instead. Those fields are the Discord guild IDs, the cache path of a
`desktop-cache` source, the GitHub repos, the Notion `tokenRef`, and the web
URL. A Discord source can switch between `rest` and `gateway-tail`, but not to
or from `desktop-cache`.

For an Obsidian source, a new `root` moves the source: the daemon removes the
old source, as `DELETE /api/sources/:sourceId` does, and adds the new folder.
The old `name` and `excludeGlobs` are kept unless the request sets them. The
new folder must be an existing directory (`400` otherwise) that no other
source indexes (`409`); a move that fails these checks changes nothing.

A successful move includes `previous`, the removal response for the old
source. Check `previous.removal`, because cleanup can still be pending. If the
request fails after the removal started, the old source is not restored.

`404` means the source was not found for the requested agent. `409` can also
mean that another change to it is in progress.

**Response**: `202`, the [add-source response](#add-source-response) without
`indexed`. `import` sources cannot be changed (`400`).

### POST /api/sources/:sourceId/reindex

Queue indexing with the source's stored settings. Takes no body.

**Response**: `202`, the [add-source response](#add-source-response) without
`indexed`. When a job is already queued or running, `job` is that job and no
second run is queued. Returns `409` for sources whose `capabilities.reindex`
is `false`, such as `import`.

### GET /api/sources/:sourceId/snapshot

Export a source's artifacts as a portable snapshot.

**Query parameters**

| Parameter | Default | Notes |
|-----------|---------|-------|
| `includeLocalDiscord` | `false` | `true` includes local DMs from the Discord Desktop cache. |

**Response**

```json
{
  "version": 1,
  "exportedAt": "2026-05-24T00:00:00.000Z",
  "source": { "id": "discord:abc123", "kind": "discord", "name": "Team Discord", "root": "discord://guilds/123" },
  "agentId": "default",
  "artifacts": [
    {
      "sourceId": "discord:abc123",
      "sourcePath": "discord://guild/123/channel/456/message/789",
      "sourceKind": "source_discord_message",
      "sourceSha256": "...",
      "content": "# Discord Message\n..."
    }
  ],
  "skipped": { "localDiscordArtifacts": 0 }
}
```

Each artifact also carries session, project, harness, timestamp, and
provenance fields. `skipped.localDiscordArtifacts` counts the local DM
artifacts left out.

Returns `404 Source not found` when the source does not exist, is being
deleted, or is not readable by the caller.

### POST /api/sources/:sourceId/snapshot/import

Import a snapshot into an existing configured source, replacing that source's
artifacts.

**Query parameters**

| Parameter | Default | Notes |
|-----------|---------|-------|
| `includeLocalDiscord` | `false` | `true` imports local DMs from the snapshot. By default they are skipped, and existing local DMs are kept. |

**Request body**: the JSON returned by
[`GET /api/sources/:sourceId/snapshot`](#get-apisourcessourceidsnapshot). The
body limit is 10 MiB. `version` must be `1`, and the snapshot's `source.id`
and `source.kind` must match the target source. Send artifacts unmodified;
each is checked against its `sourceSha256`.

**Response**

```json
{ "ok": true, "imported": 42, "skipped": { "localDiscordArtifacts": 3 } }
```

**Errors**

| Status | When |
|--------|------|
| `400` | Invalid JSON or snapshot validation failed (`error` says which check). |
| `403` | The caller may not change this source. |
| `404` | Source not found for the caller's agent. |
| `409` | The source's index job is queued or running, or another operation on the source is in progress. |

## File imports

### POST /api/sources/import

Import files as read-only `import` sources. Results are per file, so a batch
can partly succeed. Requires `documents` and an authenticated author.

**Request**: `multipart/form-data`.

| Field | Notes |
|-------|-------|
| `files` | Repeated file parts. |
| `paths` | Repeated local file paths, instead of or alongside `files`. Read on the daemon host only for a loopback request with `admin` permission. Remote clients must upload bytes through `files`. |
| `duplicateMode` | `skip` (default), `replace`, or `reimport`. |
| `classificationId` | Optional, 1 to 200 characters. |

**Headers**: `Idempotency-Key` (optional): 1 to 256 characters of
`A-Z a-z 0-9 . _ : -`. The key applies per file name. Replaying it
for the same file with different content fails that file.

**Formats**

| Format | Handling |
|--------|----------|
| `.txt`, `.text`, `.md`, `.markdown`, `text/*` | Stored as text or Markdown. |
| `.json` | Stored as structured data with a searchable text version. |
| `.html`, `.htm` | Converted to text. |
| `.csv` | Stored as a table with searchable rows. |
| `.doc`, `.docx`, `.docm`, `.odt`, `.rtf`, `.pdf`, `.ppt`, `.pptx`, `.ppsx`, `.odp`, `.epub`, `.xls`, `.xlsx`, `.xlsm`, `.ods` | Converted to Markdown. |

`.jsonl` files are refused with `400`; upload transcripts through
[durable transcript imports](#durable-transcript-imports).

**Limits**: 25 files per request, 25 MiB per file (also after conversion), and
100 MiB per batch.

**Response**: `201` when no file failed, `207` when any file failed.

```json
{
  "imported": 1,
  "duplicates": 0,
  "failed": 0,
  "files": [
    {
      "fileName": "export.json",
      "status": "imported",
      "sourceId": "import:abc123",
      "format": "json",
      "duplicate": false,
      "extraction": { "documentEntityId": "entity-abc123" },
      "outcome": "imported"
    }
  ]
}
```

`imported`, `duplicates`, and `failed` add up to the number of `files`. Entries
follow the request: uploaded `files` in order, then `paths` in order.

| `status` | Fields |
|----------|--------|
| `imported` | `sourceId`, `format`, `duplicate`, `extraction` |
| `duplicate` | `sourceId`, and `extraction` when the existing source has a recorded outcome |
| `failed` | `error` (for example `File is empty`, `Unsupported file format: .xyz`, a size limit, a `paths` entry the daemon could not resolve, or an `Idempotency-Key` conflict) |

Every entry also has an `outcome`: `imported`, `already_imported`, `rejected`
(sending the same file again cannot succeed), or `retry` (a temporary failure).

`extraction.documentEntityId` is the source-document entity the import linked,
or `null`.

**Errors**

| Status | When |
|--------|------|
| `400` | Not a multipart form, no files, a `.jsonl` file, a non-loopback `paths` request, a private workspace path, an invalid `Idempotency-Key`, or an invalid `classificationId`. |
| `403` | Agent scope refused, no author, or `paths` without `admin`. |
| `409` | The request's only file replayed an `Idempotency-Key` with different content. With several files, that file is `failed` in a `207`. |
| `413` | More than 25 files, or the batch exceeds 100 MiB. |

## Durable transcript imports

Durable transcript imports load Signet transcript export JSONL files as
`import` sources. The flow
is:

1. `POST /api/sources/imports` creates a job and returns a `fileId` for each
   file.
2. Upload each file, either in one `PUT` or in resumable `PATCH` chunks
   followed by `finalize`.
3. `POST /api/sources/imports/:jobId/start` queues the job.
4. Poll `GET /api/sources/imports/:jobId`; read outcomes from `rejections` and
   `reconciliation`.

**Rules for every route below**

- Permission: `modify`.
- Agent: the target agent comes from `agentId` / `agent_id` query parameters
  or the `x-signet-agent-id` header. In `local` auth mode it must be the
  daemon's agent. A refused agent returns `403`. In organization mode, `GET` routes accept `agentId=all` only for an admin
  principal not bound to an agent.
- At most 4 file transfers (routes under `/files/`) run at once; more return
  `429` with `code: "transcript_import_busy"`.
- Errors return `error` and, in some cases, `code`:

| Status | When |
|--------|------|
| `409` | Conflict or wrong state, such as an offset conflict, a stale generation, an incomplete upload, or a busy source. |
| `413` | Invalid upload size, or a body over its limit. |
| `503` | Temporarily unavailable. Includes `retryable: true` and `Retry-After`. |
| `507` | Disk full (`code: "SQLITE_FULL"`). The upload stays resumable. |

**Record format and limits**

The only schema is `signet-export` version 1. Each nonblank line is one JSON
record with nonempty `id`, `harness`, `agent_id`, and `session_key` strings,
`source: "signet"`, `project` (string or `null`), `timestamp` (parseable
date), `message_count`, and `messages` (`{ role, content }`, role one of
`user`, `assistant`, `system`, `tool`, `unknown`). `message_count` must equal
the number of messages and at least one message must be nonempty.

| Limit | Value |
|-------|-------|
| Files per job | 25 |
| File size | 64 GiB |
| `PATCH` chunk request | 1 MiB |
| Record | 16 MiB |
| Message content | 4 MiB |
| Messages per record | 50,000 |

Each record ends as `imported`, `duplicate`, or `rejected`. Rejection codes:
`malformed`, `schema_invalid`, `oversized_record`, `canonical_batch_too_large`,
and `conversation_identity_conflict` (same agent, harness, and session key as
an existing conversation but different content). The same record replayed is a
`duplicate`. A record for a session whose transcript was deleted is rejected
as `session_transcript_deleted`; only those can be
[retried](#post-apisourcesimportsjobidretry).

Imported conversations keep message roles, content, project, and the original
timestamp. The target agent owns them; the record's
`agent_id` is kept as provenance. Each finalized file registers one `import`
source, removable with
[`DELETE /api/sources/:sourceId`](#delete-apisourcessourceid).

### POST /api/sources/imports

Create a transcript import job in state `staging`.

**Request body** (JSON, at most 64 KiB)

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `files` | `{ name }[]` | yes | 1 to 25 entries. `name` is nonempty, at most 1024 characters. |
| `schemaId` | string | no | Must be `signet-export` (the default). |
| `duplicateMode` | string | no | `skip` (default), `replace`, or `reimport`. Other values return `400`. |
| `classificationId` | string | no | 1 to 200 characters. |

**Response**: `201`

```json
{
  "id": "job-uuid",
  "jobId": "job-uuid",
  "agentId": "default",
  "state": "staging",
  "duplicateMode": "skip",
  "files": [{ "id": "file-uuid", "name": "export.jsonl" }]
}
```

### GET /api/sources/imports

List up to 100 transcript import jobs for the agent, newest first.

**Response**: `{ "imports": [job, ...] }`. Each job has `id`, `kind`,
`agent_id`, `schema_id`, `adapter_version`, `state`, `control_request`,
`generation`, `total`, `imported`, `duplicate`, `rejected`, `pending`,
`error`, `created_at`, `updated_at`, `started_at`, `completed_at`, and
`reconciled_at`.

Job `state` is one of `staging`, `inventorying`, `queued`, `running`,
`paused`, `completed`, `completed_with_rejections`, `cancelled`, or `failed`.

### GET /api/sources/imports/:jobId

Return one job and its files.

**Response**: `{ "job": {...}, "files": [...] }`. Each file has `id`,
`job_id`, `source_id`, `agent_id`, `ordinal`, `name`, `size_bytes`, `state`,
`record_count`, `created_at`, `updated_at`, `upload_generation`,
`upload_offset` (bytes acknowledged), `upload_size` (declared length),
`upload_digest` (checksum chain), and `storage_state` (`uploading`, `sealed`,
`purging`, `purged`, and others).

Returns `404 import not found` for an unknown job.

### PUT /api/sources/imports/:jobId/files/:fileId

Upload a whole file in one streamed request, then finalize it.

**Headers**

| Header | Required | Notes |
|--------|----------|-------|
| `upload-length` | yes, or `content-length` | Total file size in bytes. Without either, returns `411`. |
| `upload-generation` | no | Default `0`. |

The body is the raw JSONL. It must match the declared length exactly.

**Response**: same as [finalize](#post-apisourcesimportsjobidfilesfileidfinalize).

### PATCH /api/sources/imports/:jobId/files/:fileId

Upload one chunk of a resumable upload.

**Headers**

| Header | Required | Notes |
|--------|----------|-------|
| `upload-length` | yes | Total file size. Must stay the same for every chunk. |
| `upload-offset` | yes | Byte offset of this chunk. A multiple of 65,536. |
| `upload-checksum` | yes | Lowercase hex SHA-256 of this request body. |
| `upload-generation` | no | Default `0`. Use the value returned by `reset`. |

The body is 1 byte to 1 MiB. Every chunk except the last must be a multiple of
64 KiB. The daemon host needs free disk space of about three times the file
size plus 1 GiB.

**Response**: `{ "offset": 131072, "generation": 0 }`, where `offset` is the
acknowledged byte count.

Resending a stored chunk with identical bytes is safe and returns the current
offset. An offset conflict or a stale generation returns `409`; read
`upload_offset` from `GET /api/sources/imports/:jobId` to resume. A checksum
mismatch, a negative offset, or an empty chunk returns `400`, and an oversized
chunk returns `413`.

### POST /api/sources/imports/:jobId/files/:fileId/finalize

Seal a fully uploaded file and register its source. The acknowledged offset
must equal the declared length. A retry after an interruption is safe.

**Headers**: `upload-generation` (default `0`).

**Response**: `201`

```json
{ "fileId": "file-uuid", "sourceId": "import:abc123", "sizeBytes": 1048576, "contentHash": "sha256-hex" }
```

**Errors**: `409` when the upload is incomplete, the generation is stale, the
job is no longer `staging`, or another operation on the source is running;
`400` when the source cannot be registered.

### POST /api/sources/imports/:jobId/files/:fileId/reset

Discard an incomplete upload and start a new generation. Send the current
generation in `upload-generation`. Send the returned generation with new
chunks.

**Response**: the file's upload state: `upload_generation`, `upload_offset`
(`0`), `upload_size` (`null`), `upload_digest`, `storage_state`
(`uploading`), and `content_hash`.

**Errors**: `409 only an incomplete upload can be reset` for a sealed file or
a generation mismatch.

### GET /api/sources/imports/:jobId/files/:fileId/content

Stream a sealed file as `application/x-ndjson`.

Outside organization mode, the response is the exact uploaded bytes. In
organization mode, it is a view of the readable records (header
`x-signet-import-view: readable-records`).

**Errors**: `409 source is not sealed`; `404 import not found` in organization
mode.

### POST /api/sources/imports/:jobId/start

Queue a `staging` job. Every file must be sealed and finalized.

### POST /api/sources/imports/:jobId/pause

Pause a `queued`, `running`, or `inventorying` job.

### POST /api/sources/imports/:jobId/resume

Requeue a `paused` job.

### POST /api/sources/imports/:jobId/retry

Requeue a `failed`, `completed`, `completed_with_rejections`, `paused`,
`queued`, `running`, or `inventorying` job. Only records rejected as
`session_transcript_deleted` are requeued; other rejected records stay
rejected.

### POST /api/sources/imports/:jobId/cancel

Cancel a `staging`, `queued`, `running`, `inventorying`, `paused`, or `failed`
job and remove its incomplete uploads. Sealed files that already registered a
source keep it until that source is deleted.

**Control response** (all five control routes): `200`

```json
{ "jobId": "job-uuid", "control": "pause", "changed": true }
```

`changed` is `false` when the job was not in an allowed state for the control,
for example pausing a cancelled job.

### GET /api/sources/imports/:jobId/rejections

List rejected records, 100 per page, ordered by record ID.

**Query parameters**: `cursor`, the `nextCursor` from the previous page.

**Response**

```json
{ "jobId": "job-uuid", "rejections": [{ "id": "...", "line_number": 7, "rejection_code": "malformed" }], "nextCursor": null }
```

Each rejection has `id`, `job_id`, `file_id`, `source_id`, `agent_id`,
`ordinal`, `line_number`, `byte_length`, `status`, `canonical_id`,
`canonical_key`, `rejection_code`, `created_at`, and `updated_at`.
`nextCursor` is set when the page is full.

### GET /api/sources/imports/:jobId/reconciliation

Return the job's record counts by outcome.

```json
{
  "jobId": "job-uuid",
  "reconciliation": [
    { "status": "imported", "count": 42 },
    { "status": "duplicate", "count": 3 },
    { "status": "rejected", "count": 1 },
    { "status": "pending", "count": 0 }
  ],
  "nextCursor": null
}
```

### GET /api/sources/imports/export/transcripts

Export the agent's stored conversations, one record at a time, in the
`signet-export` shape. Text without role markers exports as one message with
role `unknown`. Conversations with no message text are left out, and the daemon
logs how many. Records over the import size limits are still exported, but an
import rejects them.

**Query parameters**

| Parameter | Default | Notes |
|-----------|---------|-------|
| `harness` | all | Repeatable, up to 25 values. |
| `since` | none | Lower bound on the conversation time. |
| `until` | none | Upper bound. A `YYYY-MM-DD` value includes that whole day. |
| `limit` | unlimited | Non-negative integer. |
| `offset` | `0` | 0 to 10000. |
| `messagesOnly` | `false` | `true` emits only messages. |
| `json` | `false` | `true` returns a JSON array (`application/json`); otherwise NDJSON (`application/x-ndjson`). |
| `agentId` | | Must match the resolved agent, or the route returns `403`. |

Invalid bounds return `400 invalid export bounds`. A failure after streaming
starts ends the output with `{ "kind": "error", "error": "Transcript export failed" }`.
