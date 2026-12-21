---
title: "Connectors"
description: "Reference for the document-source connector framework: providers, status, sync, cursor, and errors."
---

Document-source connectors sync files from a provider into the [document pipeline](/documents/). A connector is a stored configuration plus a sync runtime. You create and drive connectors through the HTTP API; nothing runs on a schedule.

Connectors are separate from the Dashboard **Sources** workflow. Use [Sources](/sources/) to connect an Obsidian vault, GitHub repository, Notion workspace, or Discord server, or to import files. To install a harness adapter that talks to a remote Signet daemon, see [Remote Harness Connectors](/remote-connectors/).

Request and response details for each route are in [Runtime extensions API: Connectors](/api/runtime-extensions/#connectors).

## Providers

The provider names are defined by `CONNECTOR_PROVIDERS` in `@signet/core`.

| Provider | Status |
| --- | --- |
| `filesystem` | Implemented. Syncs files from a local directory. |
| `github-docs` | Can be registered. Sync returns `501` with `Provider github-docs not yet supported`. |
| `gdrive` | Can be registered. Sync returns `501` with `Provider gdrive not yet supported`. |

Registering any other provider name returns `400`.

A filesystem connector registered through `POST /api/connectors` cannot write documents yet. The first file a sync tries to write fails the sync with `connector_agent_required`, even when `settings.agentId` names an existing agent, so the connector ends in `error` ([#2462](https://github.com/Signet-AI/signetai/issues/2462)).

## Connector record

`GET /api/connectors` and `GET /api/connectors/:id` return connector records with these fields:

| Field | Description |
| --- | --- |
| `id` | Connector ID, a UUID assigned at registration. |
| `provider` | Provider name. |
| `display_name` | `displayName` from registration, or the provider name if none was given. |
| `config_json` | The stored configuration as a JSON string, including `settings`. |
| `cursor_json` | The last sync cursor as a JSON string, or `null` before the first successful sync. |
| `status` | `idle`, `syncing`, or `error`. |
| `last_sync_at` | `lastSyncAt` from the last successful sync, or `null`. |
| `last_error` | Error message from the last failed sync, or `null`. |
| `created_at`, `updated_at` | ISO timestamps. |

The list is ordered newest first and returned as `{ connectors, count }`.

## Status

| Status | Meaning |
| --- | --- |
| `idle` | Registered and not syncing. New connectors start here. A successful sync returns here. |
| `syncing` | A sync is running. |
| `error` | The last sync failed. `last_error` holds the message. |

```text
idle    → syncing → idle     (sync succeeded)
idle    → syncing → error    (sync failed)
error   → syncing → idle     (next sync succeeded)
```

Starting a sync sets `status` to `syncing` and clears `last_error`. A successful sync writes the new cursor, then sets `idle`. A failed sync sets `error` and `last_error` and leaves the cursor unchanged.

The daemon does not reset `syncing` at startup. If the daemon stops during a sync, the connector stays `syncing` and every later sync request answers `Already syncing` ([#2466](https://github.com/Signet-AI/signetai/issues/2466)).

## Operations

Write routes (`POST` and `DELETE`) require the `admin` permission.

| Operation | Route | Behavior |
| --- | --- | --- |
| Register | `POST /api/connectors` | Body `{ provider, displayName?, settings? }`. Stores the connector as `idle` and returns `201` with `{ id }`. An object or array `settings` is stored as sent, without validating its keys or checking that the path exists; any other value is stored as `{}`. |
| Incremental sync | `POST /api/connectors/:id/sync` | Starts a sync in the background and returns `{ status: "syncing" }`. |
| Full sync | `POST /api/connectors/:id/sync/full?confirm=true` | Starts a full sync in the background. Without `confirm=true` it returns `400`. |
| Sync all | `POST /api/connectors/resync` | Starts an incremental sync for every connector. Returns `{ status: "ok", total, started, alreadySyncing, unsupported, failed }`. |
| Health | `GET /api/connectors/:id/health` | Returns `{ id, status, lastSyncAt, lastError, documentCount }`. |
| Delete | `DELETE /api/connectors/:id` | Removes the connector. With `?cascade=true` it first marks its documents deleted. Returns `{ deleted: true }`. |

For both sync routes:

- If the connector is already `syncing`, the route returns `200` with `{ status: "syncing", message: "Already syncing" }` and starts nothing.
- An unknown connector ID returns `404`, as does a connector whose stored configuration cannot be read.
- A provider other than `filesystem` returns `501`.
- The response does not include a sync result. Poll the health route or the connector record until `status` leaves `syncing`.

`documentCount` counts document rows whose `source_url` starts with the connector's `settings.rootPath`, in any status. It is `0` if `rootPath` is not set. The prefix match ignores ASCII letter case, so it also counts documents under a sibling path such as `/notes-archive` for a root of `/notes` ([#2465](https://github.com/Signet-AI/signetai/issues/2465)).

## Filesystem connector

### Settings

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `rootPath` | string | none | Directory to scan. Use an absolute path. |
| `agentId` | string | none | Agent that owns the synced documents. Must be an existing agent that is not archived. |
| `patterns` | string[] | `["**/*.md", "**/*.txt"]` | Glob patterns matched against paths relative to `rootPath`. |
| `ignorePatterns` | string[] | `[".git", "node_modules", ".DS_Store"]` | Entries to skip. An entry matches a file or directory name, a relative path, or any path under it. |
| `maxFileSize` | number | `1048576` (1 MiB) | Files larger than this many bytes are not read. |

A relative `rootPath` is scanned from the daemon's working directory, but `documentCount` and cascade deletion compare the unresolved value with absolute document paths, so they miss those documents. Sync treats a `rootPath` that is not a string as not set, but the health and cascade delete routes return HTTP 500 for a non-empty non-string value such as a number ([#2497](https://github.com/Signet-AI/signetai/issues/2497)). Other settings with the wrong type, and a `maxFileSize` that is not a positive number, fall back to their defaults. A `patterns` or `ignorePatterns` value that is not an array of strings is replaced with the default, not merged with it.

```bash
curl -s -X POST http://127.0.0.1:3850/api/connectors \
  -H "Content-Type: application/json" \
  -d '{
    "provider": "filesystem",
    "displayName": "Notes",
    "settings": {
      "rootPath": "/home/user/notes",
      "agentId": "<agent-id>",
      "patterns": ["**/*.md"]
    }
  }'
```

### File discovery

- Globs support `*` (within one path segment), `**` (across segments), and `?`. Matching is case-insensitive.
- Files and directories whose names start with `.` are skipped unless a pattern has a segment that starts with `.`. A file or directory directly under `rootPath` whose name starts with `..` is always skipped, with its contents.
- Symbolic links inside `rootPath` are skipped. A `rootPath` that is itself a symbolic link is followed.
- A sync fails if one directory holds more than 1,000 files or if more than 50,000 files match in total.
- If `rootPath` does not exist or cannot be read, the sync finds no files and still ends `idle` with no error. If `rootPath` is not set, the daemon scans its own working directory ([#2463](https://github.com/Signet-AI/signetai/issues/2463)).

### Documents

Each matching file becomes one document row, keyed by its absolute path (`source_url`), the connector, and the agent:

| Document field | Value |
| --- | --- |
| `source_url` | Absolute file path. |
| `title` | File name. |
| `source_type` | `file` |
| `content_type` | `text/plain` |
| `connector_id` | The connector's ID. |
| `agent_id` | `settings.agentId`. |

The file is read as UTF-8. A new or changed document is set to `queued` with its chunk and memory counts reset, and a `document_ingest` job is queued. The ingest stages after that are described in [Documents: Lifecycle](/documents/#lifecycle).

A sync does not remove documents for files that were deleted or renamed; `documentsRemoved` is always `0`.

## Incremental sync and cursor

The cursor has this shape (`SyncCursor` in `@signet/core`):

```typescript
interface SyncCursor {
  readonly lastSyncAt: string; // ISO timestamp
  readonly checkpoint?: string;
  readonly version?: number;
}
```

The filesystem connector uses only `lastSyncAt`.

- **Incremental sync** processes files whose modification time is later than `lastSyncAt`. An existing document is updated only if the file's modification time is later than the document's `updated_at`. With no cursor, or a cursor without a string `lastSyncAt`, the cutoff is `1970-01-01T00:00:00.000Z`.
- **Full sync** ignores the cursor and rewrites every matching file's document, re-queuing it for ingest even when the file is unchanged.

Both sync types end by storing a new cursor whose `lastSyncAt` is the time the sync finished, and setting `last_sync_at` to the same value. A file changed while a sync is running can be skipped by the next incremental sync ([#2464](https://github.com/Signet-AI/signetai/issues/2464)). Run a full sync to pick up such files.

## Error handling

A sync either completes or fails as a whole:

- **Per-file errors** do not stop the sync. A file that cannot be read, exceeds `maxFileSize`, or changes size while it is read is skipped. The connector records a `SyncError` (`{ resourceId, message, retryable }`, with `resourceId` set to the relative path), but the error list is not stored or returned by any route; the daemon log records only the error count. `last_error` stays `null`. The cursor still advances, so after fixing the cause run a full sync; an incremental sync skips the file unless its modification time changes.
- **Sync failures** stop the sync and set `status` to `error` with the message in `last_error`. Causes include a missing or invalid `agentId`, the directory budgets above, and database write failures. Documents written before the failure keep their new content, and the cursor is not advanced.

Check `status` and `lastError` on the health route after each sync, and the daemon log for detail: sync completion and failure are logged under the `connectors` category, file counts under `pipeline`.

## Deleting a connector

`DELETE /api/connectors/:id` deletes the connector row. Without `cascade`, its documents and their memories are left in place.

With `?cascade=true`, every document whose `source_url` starts with the connector's `rootPath` is set to status `deleted` with error `Connector removed` before the connector is removed. The match is the same prefix match as `documentCount`, so it can also mark documents under a sibling path or from another source as deleted ([#2465](https://github.com/Signet-AI/signetai/issues/2465)). Cascade does nothing for a connector without `rootPath`.

## Building custom connectors

This section is for contributors adding a provider to the daemon. A provider runtime implements `ConnectorRuntime` from `platform/core/src/connector-types.ts` (exported from `@signet/core`):

```typescript
interface ConnectorRuntime {
  readonly id: string;
  readonly provider: ConnectorProvider;
  authorize(): Promise<{ readonly ok: boolean; readonly error?: string }>;
  listResources(cursor?: string): Promise<{
    readonly resources: readonly ConnectorResource[]; // { id, name, updatedAt }
    readonly nextCursor?: string;
  }>;
  syncIncremental(cursor: SyncCursor): Promise<SyncResult>;
  syncFull(): Promise<SyncResult>;
  replay(resourceId: string): Promise<SyncResult>;
}

interface SyncResult {
  readonly documentsAdded: number;
  readonly documentsUpdated: number;
  readonly documentsRemoved: number;
  readonly errors: readonly SyncError[];
  readonly cursor: SyncCursor;
}
```

The daemon calls only `syncIncremental` and `syncFull`. It never calls `authorize`, `listResources`, or `replay`, and no route exposes them. The filesystem implementation is `platform/daemon/src/sources/providers/filesystem/connector.ts`.

To add a provider:

1. Add the provider name to `CONNECTOR_PROVIDERS` in `platform/core/src/connector-types.ts`. Sync uses this list to validate stored configurations.
2. Add the name to the provider check in the `POST /api/connectors` handler in `platform/daemon/src/http/routes/connectors-routes.ts`. Registration uses its own hard-coded list, not `CONNECTOR_PROVIDERS`. The SDK's `createConnector` has the same list as a type in `libs/sdk/src/client-p2.ts`.
3. Implement `ConnectorRuntime` with a factory that takes `(config: ConnectorConfig, accessor: DbAccessor)`, like `createFilesystemConnector`.
4. In `startConnectorSync` in `connectors-routes.ts`, dispatch to your factory. Today any provider other than `filesystem` returns the `unsupported` outcome (`501`).
5. Write document rows through the database owner and queue ingest with `enqueueDocumentIngestJob(accessor, documentId)` from `platform/daemon/src/workers/document.ts`. The filesystem helper, `dbOwnerFilesystemDocument` in `platform/daemon/src/db/owner/runtime.ts`, writes `source_type: "file"` and `content_type: "text/plain"` and requires `settings.agentId`; another provider needs its own write path.
6. Return per-resource failures in `SyncResult.errors` and throw only to fail the whole sync. Return the new cursor in `SyncResult.cursor`; the route stores it with `updateCursor` and manages `status` and `last_error` with `updateConnectorStatus`, both in `platform/daemon/src/sources/providers/filesystem/connector-registry.ts`.
7. The health route's `documentCount` and cascade delete both read `settings.rootPath`. A provider without a root path needs its own handling there.

Related: [Documents](/documents/), [Sources](/sources/), [Runtime extensions API](/api/runtime-extensions/#connectors).
