---
title: "Documents and sources API"
description: "Document ingestion, source connections, file imports, and durable transcript imports."
---

Request and response reference for documents, sources, file imports, and
durable transcript imports. For connecting sources from the dashboard, see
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
| `source_type` | string | yes | `text`, `url`, or `file`. |
| `content` | string | for `text` | Full text. |
| `url` | string | for `url` | Page to fetch. Optional for `file`. |
| `title` | string | no | |
| `content_type` | string | no | |
| `connector_id` | string | no | |
| `metadata` | object | no | Stored as JSON. `metadata.project` is used when `project` is absent. |
| `project` | string | no | Document project. |
| `agentId` / `agent_id` | string | no | Target agent. Also read from the `agentId` query parameter or `x-signet-agent-id` header. |

A `file` document is accepted but never read: the worker has no file content
and the document ends `failed` with `Empty content`
([#2332](https://github.com/Signet-AI/signetai/issues/2332)). Import files with
[`POST /api/sources/import`](#post-apisourcesimport) instead.

In organization mode, a credential limited to one project writes into that
project when the request names none. A credential limited to several projects
must name one (`403 project is required for this credential`); a project
outside its list returns `403 project_not_permitted`.

**Response**

`201` for a new document:

```json
{ "id": "uuid", "status": "queued", "jobId": "memory-job-uuid" }
```

When a `url` or `file` request has a URL that matches an existing document in
the same agent, project, and classification that is not `failed` or
`deleted`, the route can return `200` with the existing document and its
current status:

```json
{ "id": "existing-uuid", "status": "chunking", "deduplicated": true }
```

**Errors**

| Status | When |
|--------|------|
| `400` | Invalid JSON, invalid `source_type`, or missing `content`/`url`. |
| `401` | No authenticated author. |
| `403` | Agent or project scope refused. |
| `500` | The request failed. The document can already be stored as `queued` with no ingest job; a retry for the same URL then returns it as `deduplicated`. ([#2470](https://github.com/Signet-AI/signetai/issues/2470)) |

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

Outside organization mode, an unknown document returns `200` with an empty
`chunks` array. In organization mode it returns `404`.

### DELETE /api/documents/:id

Soft-delete a document. The document is marked `deleted` with the reason, and
any pending document-ingest job for it is completed. Each linked memory is
soft-deleted, with a history entry, only when no other non-deleted document
still links to it.

**Query parameters**

| Parameter | Required | Notes |
|-----------|----------|-------|
| `reason` | yes | Recorded on the document and in memory history. |
| `agentId` | no | Target agent. |

**Response**

```json
{ "deleted": true, "memoriesRemoved": 12 }
```

`memoriesRemoved` counts memories actually soft-deleted, not the document's
chunk links.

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
| `DELETE /api/sources/:sourceId`, `PATCH /api/sources/:sourceId`, `POST /api/sources/:sourceId/reindex` | `connectors`; a `PATCH` that sets an Obsidian `root` or a Discord `desktopCachePath` also needs `admin`. In a claimed organization, run that `PATCH` on the instance host. Remote access needs the `sources.filesystem` [remote feature](/api/organization/#remote-features) and an unrestricted administrator session. |
| `POST /api/sources/import` | `documents`; the `paths` field also requires `admin`. |
| `/api/sources/imports` and everything below it | `modify` |

In organization mode, changing a source created before sources recorded an
owning agent requires the `admin` role (`403 { "error": "permission",
"required": "admin" }`).

**Private workspace paths**

In every auth mode, an Obsidian root, a Discord `desktopCachePath`, or an
import `paths` entry is refused with `400` when it is inside Signet's private
workspace data (runtime, secrets, database, or transcript directories). An
Obsidian or Discord cache root that contains one of those directories is also
refused. Because Obsidian never indexes hidden directories, an Obsidian root
is allowed when the private directory sits below a hidden directory, so a
vault rooted at `~` still works with the workspace at `~/.agents`. Paths are
compared after `~` expansion and symlink resolution. If the daemon cannot
complete the check, for example because a parent directory is not readable,
an Obsidian or Discord request returns `400` with
`{ "error": "Folder could not be checked" }` and creates no source, and an
import path fails only that file.

**Concurrent changes**

Source changes to the same source ID are serialized. A conflicting request,
including one made while that source is being deleted, returns `409` with
`Source operation is in progress; retry after it completes` or
`Source deletion is in progress; retry after it completes`.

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
When an index job for the source is already queued or running, `job` is that
job. The source ID is derived from the request, so posting the same root,
guild set, repo set, `tokenRef`, or URL again updates the existing source.
Updates merge with the stored settings first and then validate the result, the
same way for every kind: omitted fields keep their stored values.
Validation failures return `400` with an `error` message and do not change the
source config. Indexing runs after the response, so fetch and sync failures do
not appear in it.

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
| `scanned`, `total`, `indexed`, `currentPath` | Progress. |
| `statusMessage` | For example `embeddings pending - provider down` while embeddings wait for the provider. |
| `partial`, `pauseReason`, `resumeFrontier` | Set on a `paused` job: a partial scan stopped because the embedding provider is unavailable (`pauseReason: "provider_unavailable"`). `resumeFrontier` is the file path the next scan resumes from, or `null`. A paused scan does not update `lastIndexedAt`. |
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
    "purge": { "deletedArtifacts": 0, "orphanChunks": 0 },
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

When a diagnostic query fails, the status is `unknown`. Otherwise the first
matching row applies:

| `health.status` | When |
|-----------------|------|
| `unhealthy` | `permission.status` is `denied`. |
| `degraded` | Source failures, partial or stale Discord checkpoints, tombstones (`purge.deletedArtifacts`), or orphan chunks. Re-indexing does not clear the tombstone of an item that stays gone ([#2550](https://github.com/Signet-AI/signetai/issues/2550)). |
| `healthy` | An evidence count found artifacts, chunks, or imported conversations. |
| `unknown` | An evidence count could not be read and no other count found anything. |
| `empty` | Every evidence count was read and found nothing: no artifacts, no chunks, and for `import` sources no imported conversations. |

With `unknown`, `error` explains why, and some values can be missing or
placeholders. `stats.error` is set when the source statistics could not be
read; the counts in `stats` are then `0`.

- `checkpoints` and `latestCheckpointAt` are populated only for Discord. A
  checkpoint is stale when it is more than 60 seconds older than the source's
  `lastIndexedAt`.
- `failures` counts recorded fetch failures for every kind, including Discord.
- `importedConversations` is present for `import` sources when the count could
  be read. It counts the live conversations the source owns, up to 10,000.
- `permission` applies to Obsidian and Discord sources. On macOS, a path
  blocked by privacy protection gives `{ "status": "denied", "issues": [{
  "path": "...", "guidance": "..." }] }`; the guidance names Full Disk Access
  and the path.
- `importExtraction` (`{ "documentEntityId": "..." }`) is present for
  `import` sources when the import outcome is recorded. `semantic` is the
  current source-attributed graph count and can include later Dreaming work.
- Health returns status `unknown` when a source has 10,000 or more chunks or
  artifact paths to inspect.

Returns `404 Source not found` when the source does not exist, is being
deleted, or is not readable by the caller.

### POST /api/sources/pick-files

Open the native multi-file picker on the daemon host and return the chosen
paths, for use with a `paths`-based [`POST /api/sources/import`](#post-apisourcesimport).

**Request body** (optional): `{ "title": "Choose files" }`

**Response**: `{ "paths": ["/home/user/Downloads/export.json"] }`

**Errors**: `400 Native file picking is local-only` for a non-loopback
request; `501` when no picker is available. On macOS, `501` is returned
immediately when there is no Aqua GUI session or no Automation permission for
`osascript`. `SIGNET_FILE_PICKER` overrides the picker command.

### POST /api/sources/pick-directory

Open the native folder picker on the daemon host and return the chosen path.

**Request body** (optional): `{ "title": "Choose Obsidian vault" }`

**Response**: `{ "path": "/home/user/ObsidianVault" }`

**Errors**: `501` when no picker is available, or on macOS when there is no
Aqua GUI session or Automation permission. The error says how to fix it.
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
| `desktopCacheFullScan` | boolean | `false` | `desktop-cache` only. Scan more cache files; the default scans LevelDB/log JSON and route-bearing Chromium cache entries. |

Source IDs are `discord:<hash>` from the sorted guild IDs, or
`discord-cache:<hash>` from the cache path.

**Response**: `202`, see [Add-source response](#add-source-response).

What each mode indexes:

- `rest`: guilds, categories, channels, forums, active and archived threads,
  member and thread member snapshots, messages and message windows, mentions,
  attachment metadata, optional attachment text, embeds, polls, checkpoints,
  and partial-failure artifacts. A partial Discord listing is never treated as
  a deletion.
- `gateway-tail`: keeps the index job open and indexes message create, update,
  and delete events (with tombstones), channel and thread changes, member
  changes, and per-channel checkpoints. Deleting the source closes the gateway
  connection.
- `desktop-cache`: cached messages with routes, DMs under the synthetic guild
  ID `@me`, channel metadata seen in the cache, message windows, attachments,
  mentions, embeds, polls, and checkpoints. After a complete scan, artifacts for
  messages no longer in the cache are removed.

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

When updating an existing source, omitted fields keep their stored values, including a stored `tokenRef` used for `discussions`.

**Response**: `202`, see [Add-source response](#add-source-response).

The index covers issues, pull requests, discussions, the selected Markdown
docs, comments, and partial-failure artifacts. If any item fails, the index job
ends with status `error` and the successfully indexed items stay.

### POST /api/sources/notion

Add or update a Notion source. It indexes every page shared with the Notion
internal integration that `tokenRef` resolves to. A raw Notion token is
rejected. The source ID is derived from `tokenRef`, so posting the same
`tokenRef` again updates the source and keeps omitted settings.

**Request body**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `tokenRef` | string | yes | Secret reference. |
| `name` | string | no | |
| `maxPages` | integer | no | 1 to 10000, default `500`. Pages are read most recently edited first. |

A body that is not an object or has a wrongly typed field returns `400`.

**Response**: `202`, see [Add-source response](#add-source-response).

Each shared page becomes one artifact, with database-entry properties above
the page Markdown. Failed page fetches, pages with unreadable blocks, and
unconfirmed removals produce failure artifacts. Blocks the Notion API cannot
render become `[Unsupported Notion block: <type>]`. A page whose edit minute
has not changed since its last complete fetch is not fetched again. A page no
longer shared is removed after a complete enumeration once Notion confirms it
is gone.

### POST /api/sources/web

Add or update a single public web page as a source. The page is fetched and
indexed by the index job after the response.

**Request body**

| Field | Type | Required | Notes |
|-------|------|----------|-------|
| `url` | string | yes | Public `http` or `https` URL, at most 2048 characters, without credentials. |
| `name` | string | no | Defaults to the URL's hostname. |

The URL fragment is dropped. Some hosts, such as `localhost` or names ending
in `.local`, `.internal`, `.test`, or `.invalid`, return `400 Web page URL
must be a public http(s) URL`. The source ID is `web:<hash>` of the normalized
URL.

**Response**: `202`, see [Add-source response](#add-source-response).

Fetch limits: 15 seconds, 5 redirects, 5 MiB response, and `text/html` or
`application/xhtml+xml` content only. Readable content is converted to
Markdown and truncated at 750,000 characters. Fetch failures end the index job
with status `error`.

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

`purged` is the number of rows removed. For an `import` source this includes
the retained original in managed import storage and its admission record.

`202` with `pending: true` and `removal: "pending"` when a cleanup step failed
after the deletion was recorded. The source stays configured but is hidden from
`GET /api/sources`. Retry the same `DELETE`, or restart the daemon, which
retries recorded deletions.

`200` with `cleanupPending: true` and `removal: "cleanup_pending"` when the
deletion completed but a cancelled index run for the source is still finishing,
or the deletion record could not be cleared. The daemon finishes cleanup in the
background or after restart. Until the index run finishes, other changes to the
same source return `409`.

**Errors**

| Status | When |
|--------|------|
| `403` | No agent identity or author, or a pre-ownership source in organization mode without the `admin` role. |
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

For an Obsidian source, a new `root` moves the source. The new folder is
checked first: it must resolve to an existing directory (`400` otherwise),
and no other source may already index it (`409`). A move that fails these
checks leaves the source unchanged. The daemon then starts removing the old
source, as `DELETE /api/sources/:sourceId` does, and adds the new folder. It
keeps the old `name` and `excludeGlobs` unless the request sets them.

A successful move includes `previous`, the removal response for the old
source. Check `previous.removal`, because cleanup can still be pending. If the
request fails after the removal started, the old source is not restored.

`404` means the source was not found for the requested agent. `409` can also mean that it was
removed and added again during the request, or that another operation on it is
in progress.

**Response**: `202`, the [add-source response](#add-source-response) without
`indexed`. `import` sources cannot be changed (`400`).

### POST /api/sources/:sourceId/reindex

Queue indexing with the source's stored settings. Takes no body.

**Response**: `202`, the [add-source response](#add-source-response) without
`indexed`. When a job is already queued or running, `job` is that job and no
second run is queued. Returns `409` for kinds that cannot be re-indexed
(`capabilities.reindex` is `false`, which today means `import`). Like `PATCH`,
it returns `404` or `409` without writing when the source was removed or
replaced while it waited.

### GET /api/sources/:sourceId/snapshot

Export a source's artifacts as a portable snapshot.

**Query parameters**

| Parameter | Default | Notes |
|-----------|---------|-------|
| `includeLocalDiscord` | `false` | `true` includes Discord Desktop cache artifacts under the synthetic guild `@me` (local DMs). |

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
provenance fields. `skipped.localDiscordArtifacts` counts `@me` artifacts left
out.

Returns `404 Source not found` when the source does not exist, is being
deleted, or is not readable by the caller.

### POST /api/sources/:sourceId/snapshot/import

Import a snapshot into an existing configured source, replacing that source's
artifacts.

**Query parameters**

| Parameter | Default | Notes |
|-----------|---------|-------|
| `includeLocalDiscord` | `false` | `true` imports `@me` artifacts from the snapshot. By default incoming `@me` artifacts are skipped and existing local `@me` artifacts are kept. |

**Request body**: the JSON returned by
[`GET /api/sources/:sourceId/snapshot`](#get-apisourcessourceidsnapshot). The
general 10 MiB request body limit applies. `version` must be `1`, the
snapshot's `source.id` and `source.kind` must match the target source, every
artifact's `sourceId` must match, and each artifact's `sourceSha256` must be
the SHA-256 of its content after line endings are normalized to `\n`, trailing
spaces and tabs are stripped from each line, and trailing blank lines are
dropped.

**Response**

```json
{ "ok": true, "imported": 42, "skipped": { "localDiscordArtifacts": 3 } }
```

**Errors**

| Status | When |
|--------|------|
| `400` | Invalid JSON or snapshot validation failed (`error` says which check). |
| `403` | No agent identity or author, or a pre-ownership source in organization mode without the `admin` role. |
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
| `duplicateMode` | `skip` (default), `replace`, or `reimport`. Any other value is treated as `skip`. |
| `classificationId` | Optional, 1 to 200 characters. |

**Headers**: `Idempotency-Key` (optional): 1 to 256 characters of
`A-Z a-z 0-9 . _ : -`. The key applies per file name (and, for non-local
callers, per agent, user, classification, and duplicate mode). Replaying it
for the same file with different content returns `409`.

**Formats**

| Format | Handling |
|--------|----------|
| `.txt`, `.text`, `.md`, `.markdown`, `text/*` | Stored as text or Markdown. |
| `.json` | Structured canonical artifact plus a searchable pretty-printed projection. |
| `.html`, `.htm` | Text projection. |
| `.csv` | One table artifact plus searchable row-range chunks. |
| `.doc`, `.docx`, `.docm`, `.odt`, `.rtf`, `.pdf`, `.ppt`, `.pptx`, `.ppsx`, `.odp`, `.epub`, `.xls`, `.xlsx`, `.xlsm`, `.ods` | Converted to a Markdown projection. |

`.jsonl` files are refused with `400`; upload transcripts through
[durable transcript imports](#durable-transcript-imports).

**Limits**: 25 files per request, 25 MiB per file (also after conversion), and
100 MiB per batch.

**Response**: `201` when no file failed, `207` when any file failed.

```json
{
  "imported": 1,
  "failed": 0,
  "files": [
    {
      "fileName": "export.json",
      "status": "imported",
      "sourceId": "import:abc123",
      "format": "json",
      "duplicate": false,
      "extraction": { "documentEntityId": "entity-abc123" }
    }
  ]
}
```

| `status` | Fields |
|----------|--------|
| `imported` | `sourceId`, `format`, `duplicate`, `extraction` |
| `duplicate` | `sourceId`, and `extraction` when the existing source has a recorded outcome |
| `failed` | `error` (for example `File is empty`, `Unsupported file format: .xyz`, a size limit, or a `paths` entry the daemon could not resolve) |

`extraction.documentEntityId` is the source-document entity the import linked,
or `null`. Imports do not create aspects or claims directly.

**Errors**

| Status | When |
|--------|------|
| `400` | Not a multipart form, no files, a `.jsonl` file, a non-loopback `paths` request, a private workspace path, an invalid `Idempotency-Key`, or an invalid `classificationId`. |
| `403` | Agent scope refused, no author, or `paths` without `admin`. |
| `409` | `Idempotency-Key` replayed with different content. Files processed earlier in the request stay imported, but the response carries only `error`. ([#2471](https://github.com/Signet-AI/signetai/issues/2471)) |
| `413` | More than 25 files, or the batch exceeds 100 MiB. |

## Durable transcript imports

Durable transcript imports load Signet transcript export JSONL files as
`import` sources. They are separate from `POST /api/sources/import`. The flow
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
  or the `x-signet-agent-id` header. Conflicting values, or (in `local` auth
  mode) any agent other than the daemon's agent, return `403 agent scope
  denied`. In organization mode, `GET` routes accept `agentId=all` only for an
  admin principal not bound to an agent.
- At most 4 file transfers (routes under `/files/`) run at once; more return
  `429` with `code: "transcript_import_busy"`.
- Errors raised while processing a request return `{ "error": "...", "code":
  "..." }`; validation, scope, and not-found responses can carry only `error`:

| Status | When |
|--------|------|
| `409` | Conflict or wrong state: offset conflict (including a misaligned offset), stale generation, upload incomplete, job not staging, reset refused, or source busy. Some carry `code: "transcript_import_conflict"`; others carry only `error`. |
| `413` | Invalid upload size or chunk (bad length or checksum), or a body over its limit. |
| `503` | Database owner unavailable. Includes `retryable: true` and `Retry-After: 1`. |
| `507` | Disk full (`code: "SQLITE_FULL"`). The acknowledged upload prefix stays resumable. |

**Record format and limits**

The only schema is `signet-export` version 1. Each nonblank line is one JSON
record with nonempty `id`, `harness`, `agent_id`, and `session_key` strings,
`source: "signet"`, `project` (string or `null`), `timestamp` (parseable
date), `message_count`, and `messages` (`{ role, content }`, role one of
`user`, `assistant`, `system`, `tool`, `unknown`). `message_count` must equal
the number of messages and at least one message must be nonempty. Blank lines
are skipped.

| Limit | Value |
|-------|-------|
| Files per job | 25 |
| File size | 64 GiB |
| `PATCH` chunk request | 1 MiB |
| Record | 16 MiB |
| Message content | 4 MiB |
| Messages per record | 50,000 |
| Canonical batch | 8 MiB |

Each record ends as `imported`, `duplicate`, or `rejected`. Rejection codes:
`malformed`, `schema_invalid`, `oversized_record`, `canonical_batch_too_large`,
and `conversation_identity_conflict` (same agent, harness, and session key as
an existing conversation but different content). The same record replayed is a
`duplicate`. A record for a session whose transcript was deleted is rejected
as `session_transcript_deleted`; unlike the codes above, a
[retry](#post-apisourcesimportsjobidretry) requeues it. The job counters satisfy `total = imported + duplicate + rejected
+ pending`.

Imported conversations keep message roles, exact content whitespace, project,
and the original timestamp. The target agent owns them; the record's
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
64 KiB. The first chunk reserves disk space for three times the declared size
plus 64 MiB and requires 1 GiB to stay free.

**Response**: `{ "offset": 131072, "generation": 0 }`, where `offset` is the
acknowledged byte count.

Resending a chunk that was already stored with identical bytes returns the
current offset. A chunk past the acknowledged offset, overlapping it with
different bytes, or for a stale generation returns `409`. Read
`upload_offset` from `GET /api/sources/imports/:jobId` to resume. A checksum
mismatch, a negative offset, or an empty chunk returns `400` naming the field;
only an oversized chunk returns `413`.

### POST /api/sources/imports/:jobId/files/:fileId/finalize

Seal a fully uploaded file and register its source. The acknowledged offset
must equal the declared length. The daemon re-reads and hashes
the stored bytes before sealing; a retry after interruption is safe and keeps
the uploaded bytes.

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
generation in `upload-generation`. Chunks for the old generation are refused
afterward. A retry of an interrupted reset (sent with the old generation) is
accepted.

**Response**: the file's upload state: `upload_generation`, `upload_offset`
(`0`), `upload_size` (`null`), `upload_digest`, `storage_state`
(`uploading`), and `content_hash`.

**Errors**: `409 only an incomplete upload can be reset` for a sealed file or
a generation mismatch.

### GET /api/sources/imports/:jobId/files/:fileId/content

Stream a sealed file as `application/x-ndjson`.

Outside organization mode, the response is the exact retained bytes,
including blank and rejected lines, with `content-length`. In organization mode, the response
is a record view (header `x-signet-import-view: readable-records`) rather than
the exact file bytes.

**Errors**: `409 source is not sealed`; `404 import not found` in organization
mode.

### POST /api/sources/imports/:jobId/start

Queue a `staging` job. Every file must be sealed and finalized.

### POST /api/sources/imports/:jobId/pause

Pause a `queued`, `running`, or `inventorying` job. Work stops at its next
bounded read or commit.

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
source keep it until that source is deleted. Counters keep partial progress.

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
`signet-export` shape. A conversation whose stored text has no recognizable
messages exports with `messages: []`, which transcript imports reject.
([#2472](https://github.com/Signet-AI/signetai/issues/2472))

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
