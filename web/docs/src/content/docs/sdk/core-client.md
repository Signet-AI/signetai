---
title: "Core client"
description: "SignetClient options, request control, retries, Node target resolution, credentials, durable delivery, and core methods."
---

## Construct a client

In Node or Bun, resolve a target and build the client from it:

```typescript
import { createNodeClient, resolveTarget } from "@signetai/sdk/node";

const client = createNodeClient(await resolveTarget({ harness: "my-harness" }));
```

In a browser or any runtime where you already know the URL, construct `SignetClient` directly:

```typescript
import { SignetClient } from "@signetai/sdk";

const client = new SignetClient({ daemonUrl: window.location.origin, cookieAuth: true });
```

### Client options

`new SignetClient(config)` accepts `SignetClientConfig`. Pass either `transport` or `daemonUrl`; without both the constructor throws `TypeError`. When `transport` is set, the other options are ignored.

| Option | Type | Default | Meaning |
|---|---|---|---|
| `daemonUrl` | `string` | none | Daemon base URL. Must be `http:` or `https:` with no user info, query, or fragment. |
| `transport` | `SignetTransport` | none | Prebuilt transport, such as a `NodeTransport`. |
| `credentialProvider` | `() => Promise<string \| null>` | none | Called before each attempt. A string is sent as `Authorization: Bearer <value>`; `null` sends no credential. |
| `cookieAuth` | `boolean` | `false` | For browsers. Sends the session cookie and the CSRF header. |
| `timeoutMs` | `number` | `10000` | Total time budget for one call, including retries. |
| `retries` | `number` | `2` | Retry count, 0 to 2. Other values throw `RangeError`. |
| `runtimePath` | `string` | none | Sent as `x-signet-runtime-path` on every request. Provenance only; it does not grant access. |

If `credentialProvider` throws or returns an invalid value, the call rejects with `SignetCredentialError`. Redirects are not followed; a redirect response rejects the call.

## Request control

Every client method takes an optional last argument of type `RequestControl`:

| Field | Meaning |
|---|---|
| `signal` | `AbortSignal`. Aborting cancels the request and any retry wait. |
| `timeoutMs` | Overrides the client `timeoutMs` for this call. |
| `deadline` | Absolute deadline in Unix milliseconds. The effective budget is the smaller of `timeoutMs` and the time left before `deadline`. |
| `headers` | Extra request headers for this call. |

```typescript
const controller = new AbortController();
await client.recall("deployment preferences", { limit: 5 }, {
  deadline: Date.now() + 5000,
  signal: controller.signal,
});
```

When the budget runs out, the call rejects with `SignetTimeoutError`, or with the last error if an earlier attempt failed. An aborted signal rejects with `SignetNetworkError`.

The polling helpers (`waitForJob`, `waitForDocument`, `createAndIngestDocument`) default to a 30-second budget. See [Helper methods](/sdk/types-migration/#helper-methods).

## Retries

A call is retried at most `retries` times, with backoff, inside the single `timeoutMs` budget.

- Eligible methods: GET, HEAD, OPTIONS, PUT, and DELETE. POST is retried only when the request has an `Idempotency-Key` header. PATCH is never retried.
- Retried failures: network errors and HTTP 408, 429, 500, 502, 503, and 504. A `Retry-After` header is honored for 429 and 503. Other statuses, including 401 and 403, reject immediately.

## Responses

A JSON response is parsed and returned. Other content types are returned as a string.

A non-2xx status rejects with `SignetApiError`, `SignetUnauthorizedError` (401), or `SignetForbiddenError` (403). See [Errors](/sdk/types-migration/#errors).

## Target resolution

`resolveTarget(options?)` from `@signetai/sdk/node` returns a `ResolvedTarget`:

| Field | Meaning |
|---|---|
| `url` | Normalized daemon URL. |
| `origin` | Origin of `url`. Login storage and the outbox are keyed by it. |
| `harness` | `options.harness`, or `cli` when unset. |
| `credential` | `{ source, reason?, get(control?), refresh?(rejected, control?) }`. `source` is `flag`, `env`, `key-file`, `keychain`, `login-file`, or `none`. |
| `remote` | `true` when a credential was found or the host is not loopback. Transcripts are then uploaded instead of passed as file paths. |

Options: `harness`, `flagUrl`, `flagKey`, `configUrl`, `env` (defaults to `process.env`), and `keyring` (a replacement keychain adapter). The connector registry is read only when `harness` is set.

URL precedence, first match wins:

1. `flagUrl`.
2. The `url` of the registry entry for `harness`.
3. `SIGNET_DAEMON_URL`.
4. `configUrl`, ignored when `SIGNET_HOST` or `SIGNET_PORT` is set.
5. `SIGNET_HOST` and `SIGNET_PORT`, defaulting to `http://127.0.0.1:3850`.

Credential precedence, first match wins:

1. `flagKey`.
2. `SIGNET_API_KEY`.
3. `SIGNET_API_KEY_FILE`.
4. The registry entry's `keyFile`, only when the entry's URL has the same origin as the resolved URL.
5. The stored login for the resolved origin.

`SIGNET_API_KEY` and `SIGNET_API_KEY_FILE` are used only when neither `flagUrl` nor `SIGNET_DAEMON_URL` is set, or when `SIGNET_DAEMON_URL` has the same origin as the resolved URL.

A key file is checked during resolution and read again for each request, so you can rotate it in place. `resolveTarget` throws if it is missing or has insecure permissions. A non-loopback `http:` URL prints a warning, because the credential travels in clear text. See [Environment variables](/configuration/environment/).

## Login storage and refresh

Credential files live under the configuration directory: `~/.config/signet` on macOS and Linux, `%APPDATA%\signet` on Windows.

### Connector registry and key files

- `new ConnectorRegistry({ env? })` manages `connectors.json`. `read()` returns a map of harness name to `{ url, keyFile?, agentId?, deviceId?, keyId? }`. `set(harness, entry)` and `remove(harness)` update the file.
- `writeKeyFile(origin, harness, credential, { env? })` writes a key file and returns its path. `connectorKeyFilePath` returns the same path without writing.
- `readKeyFile(path)` returns the key. It throws when the file is missing, empty, spans more than one line, or has insecure permissions.

Harness names use letters, digits, `.`, `_`, and `-`, and start with a letter or digit.

### LoginStore

`new LoginStore(origin, { env?, keyring? })` stores a login (`{ accessToken, refreshToken, accessExpiresAt, refreshExpiresAt }`, timestamps as ISO strings) for one origin.

| Member | Behavior |
|---|---|
| `save(login)` | Writes to the OS keychain, or to a file when the keychain is unavailable. Returns `"keychain"` or `"login-file"`. |
| `load()` | Returns `{ source, credential }` or `null`. |
| `clear()` | Removes the stored login. |
| `accessToken()` | Returns the access token, refreshing first if it has expired. Returns `null` when no login is stored. |
| `refresh(rejectedToken?)` | Returns a usable access token, calling `POST /api/auth/refresh` when the stored one has expired or equals `rejectedToken`. |
| `source`, `reason` | Last observed source and a diagnostic such as `keyring_unavailable` when the file fallback is in use. |

`NodeTransport` refreshes an expired login and repeats the request once. When the refresh token has expired too, the call rejects with `SignetUnauthorizedError`; tell the user to run `signet login`. Network and server errors during a refresh keep their own error types and do not mean the login is invalid.

## Durable hook delivery

`NodeTransport` queues session-end, checkpoint-extract, and pre-compaction calls in a local outbox so they survive a failed request or a crash.

```typescript
import { SignetClient } from "@signetai/sdk";
import { NodeTransport, resolveTarget } from "@signetai/sdk/node";

const transport = new NodeTransport(await resolveTarget({ harness: "my-harness" }));
const client = new SignetClient({ transport });

await client.sessionEnd({ sessionKey: "s1", harness: "my-harness", transcript: "…" });
const replay = await transport.flush({ timeoutMs: 5000 });
const status = await transport.outbox.status();
```

`createNodeClient(target, options)` builds the transport and client in one call. `NodeTransportOptions` accepts `env`, `fetch`, `timeoutMs`, `retries`, `retryDelayMs`, `headers`, `deliveryPaths` (extra POST paths to deliver durably), `hookLifecycle`, and `onTranscriptFailure`.

- `onTranscriptFailure(message, details)` is called when a hook call that carries a transcript fails, including during a later flush. `details` has `route`, `agentId`, `sessionKey`, `byteSize`, and `error`. Without it, the transport logs a warning.
- `hookLifecycle` maps native hook event names to a `turn` or `final` capture boundary for remote session-end calls. `nativeHookBoundary(mapping, event)` returns the boundary for an event.

### Delivery

The transport writes the request to the outbox, sends it, and removes the entry on success. On failure the call still rejects, and the entry is kept or dropped by the [outbox rules](#outbox-rules).

- An `Idempotency-Key` header is added when the call has none.
- If the request cannot be queued, the call rejects with `SignetOutboxAdmissionError`. It may still be delivered later, so a retry can create a duplicate.
- Put scope such as the agent and session in the JSON body. Query parameters and most per-call headers reject with `TypeError`.

On a remote target, the transport reads `transcriptPath` and uploads the transcript, up to 256 MiB for `sessionEnd`, `checkpointExtract`, and `preCompaction`, and up to 4 MiB for other hook calls. An interrupted upload resumes on replay. On a loopback target the path is sent as is. `userPromptSubmit` never sends a transcript.

### Outbox rules

| Outcome | Effect on the entry |
|---|---|
| 2xx | Removed. |
| Network error, timeout, 401, 408, 429, or 5xx | Kept for replay. |
| 403 with an agent, project, actor, or permission reason | Moved to quarantine. |
| Any other 4xx | Dropped and counted. |
| 20 attempts, or 7 days since creation | Moved to quarantine. |
| Unreadable or invalid file | Moved to quarantine. |

The outbox holds at most 200 entries and 64 MiB. When it is full, the oldest pending entries are evicted and counted.

### Flush, status, and purge

| Call | Behavior |
|---|---|
| `transport.flush({ signal?, deadline?, timeoutMs?, force? })` | Replays pending entries in order and stops at the first retryable failure. Default budget 5 seconds. `force` ignores the backoff between attempts. |
| `transport.outbox.status()` | `{ pending, claimed, bytes, quarantined, quarantine, evicted, dropped, lastDrop, lastFlush, countersLost }`. `quarantine` lists `{ file, reason }`. |
| `transport.outbox.entries()` | Pending entries. |
| `transport.outbox.purge({ includeLegacy? })` | Deletes every entry, quarantine file, and counter for this outbox. `includeLegacy: true` also deletes shared records from older SDK versions. |
| `transport.outbox.recoverLegacy(file, harness)` | Moves one quarantined `legacy_unattributed` record from an older SDK version into this outbox. |

`flush` returns `OutboxFlushResult`: `{ state, pending, sent, failure, quarantined?, dropped? }`, where `state` is `complete`, `deferred` (work remains, such as quarantined entries), or `failed`. `failure` is `{ code, status, reason }` or `null`. `pending: null` means the outbox could not be read; it does not mean zero.

A successful delivery also flushes older entries. Ordinary requests do not, so call `flush()` yourself after login or reconnect.

## Memory lifecycle

```typescript
const saved = await client.remember("The project uses Bun", {
  type: "fact",
  importance: 0.8,
  tags: "tooling,project",
});

const found = await client.recall("package manager", { limit: 5, type: "fact" });

if (!saved.chunked) {
  await client.modifyMemory(saved.id, {
    content: "The project uses Bun for scripts",
    reason: "Clarified scope",
  });
}
```

| Method | Route | Notes |
|---|---|---|
| `remember(content, opts?)` | `POST /api/memory/remember` | Returns `RememberResult` (see below). |
| `recall(query, opts?)` | `POST /api/memory/recall` | Returns `RecallResponse` with `results`, `query`, `method`, and `meta`. |
| `getMemory(id)` | `GET /api/memory/:id` | `MemoryRecord`. |
| `listMemories({ limit?, offset?, type? })` | `GET /api/memories` | `{ memories, stats }`. |
| `modifyMemory(id, patch)` | `PATCH /api/memory/:id` | `patch.reason` is required. |
| `forgetMemory(id, { reason, force?, ifVersion? })` | `DELETE /api/memory/:id` | `reason` is required. Soft delete. |
| `recoverMemory(id, { reason?, ifVersion? })` | `POST /api/memory/:id/recover` | Restores a forgotten memory. |
| `getHistory(id, { limit? })` | `GET /api/memory/:id/history` | Change history. |
| `batchForget(opts)` | `POST /api/memory/forget` | `mode: "preview"` returns candidates and a `confirmToken`; `mode: "execute"` deletes. See below. |
| `batchModify(patches, { reason?, changed_by? })` | `POST /api/memory/modify` | Up to 200 patches, each with a `reason`. |
| `getJob(jobId)` | `GET /api/memory/jobs/:id` | Pipeline job status. |

`remember` options: `type`, `importance`, `tags` (comma-separated string), `who`, `project`, `pinned`, `sourceType`, `sourceId`, `sourcePath`, `occurredAt`, `observedAt`, `sourceCreatedAt`, `validFrom`, `validUntil`, `reviewAfter` (ISO timestamps), `idempotencyKey`, and `runtimePath`.

`remember` returns one of two shapes. Content that the daemon splits into chunks returns `{ chunked: true, ids, group_id, chunk_count }` with no `id`. Otherwise the result has `id` and optional `deduped`, `embedded`, `type`, `tags`, `pinned`, `importance`, and `content`. Check `chunked` before you read `id`.

`recall` options (`SdkRecallOptions`): `limit` (default 10, max 100), `keywordQuery`, `project`, `type`, `tags`, `who`, `pinned`, `importance_min`, `since`, `until`, `time`, `expand`, `agentId`, `sessionKey`, `includeRecalled`, `scope`, `sourceOnly`, `aggregate`, `aggregateBudget` (`small`, `medium`, or `large`), `saveAggregate`, `recallSurface`, and `minScore`, which drops results scoring below it.

`batchForget` takes `mode` plus `query`, `ids` (up to 200), or at least one of `type`, `tags`, `who`, `source_type`, `since`, and `until`. Execute mode requires `reason`. When a preview matches more than 25 memories, execute also requires the preview's `confirmToken` as `confirm_token`.

Route details are on [Memory API](/api/memory/).

## Documents

| Method | Route |
|---|---|
| `createDocument({ source_type, content?, url?, title?, content_type?, connector_id?, metadata? })` | `POST /api/documents` |
| `getDocument(id)` | `GET /api/documents/:id` |
| `listDocuments({ status?, limit?, offset? })` | `GET /api/documents` |
| `getDocumentChunks(id)` | `GET /api/documents/:id/chunks` |
| `deleteDocument(id, reason)` | `DELETE /api/documents/:id` |

`source_type` is `text`, `url`, or `file`. `createDocument` returns `{ id, status, deduplicated?, jobId? }`; use `createAndIngestDocument` to wait for ingestion. See [Documents and sources API](/api/documents-sources/).

## Health, status, and sessions

| Method | Route |
|---|---|
| `health()` | `GET /health` |
| `live()` | `GET /health/live` |
| `status()` | `GET /api/status` |
| `getFeatures()` | `GET /api/features` |
| `getGreeting()` | `GET /api/home/greeting` |
| `listSessions()` | `GET /api/sessions` |
| `getSession(key)` | `GET /api/sessions/:key` |
| `setSessionBypass(key, enabled)` | `POST /api/sessions/:key/bypass` |
| `listCheckpoints({ project, limit? })` | `GET /api/checkpoints` |
| `listSessionCheckpoints(sessionKey)` | `GET /api/checkpoints/:sessionKey` |

## Token creation

`createToken({ role, scope?, ttlSeconds? })` calls `POST /api/auth/token`, which requires the `admin` permission. `role` must be `admin`, `operator`, `agent`, or `readonly`. `scope` may set `project`, `agent`, and `user`. Without `ttlSeconds`, the daemon uses its configured default lifetime. The result is `{ token, expiresAt }`.

```typescript
const issued = await client.createToken({
  role: "readonly",
  scope: { project: "my-project", agent: "reporter" },
  ttlSeconds: 3600,
});
const caller = await client.whoami();
```

Tokens are not available in local mode (400) or on an organization daemon (403 with reason `org_policy`). `whoami()` calls `GET /api/auth/whoami` and returns `{ authenticated, claims }`. Roles and scopes are described in [Authentication](/auth/).

Keep issued tokens out of source control and logs.

## Secret execution is asynchronous

`execWithSecrets(command, secrets, { timeoutMs? })` calls `POST /api/secrets/exec`. `secrets` maps environment variable names to stored secret names and must not be empty. It returns a queued `SecretExecJob`, not process output, or rejects with 429 when the job queue is full. Poll `getSecretExecJob(job.id)` until `status` is `completed` or `failed`.

```typescript
let job = await client.execWithSecrets("node ./sync.js", {
  API_TOKEN: "SYNC_SERVICE_TOKEN",
});

const deadline = Date.now() + 60_000;
while ((job.status === "queued" || job.status === "running") && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  job = await client.getSecretExecJob(job.id);
}

if (job.status === "completed") {
  console.log(job.result?.stdout, job.result?.stderr, job.result?.code);
} else if (job.status === "failed") {
  console.error(job.error);
} else {
  console.error(`Job ${job.id} is still ${job.status}`);
}
```

`SecretExecJob` is `{ id, status, createdAt, startedAt?, completedAt?, timeoutMs, result?, error? }`, where `result` is `{ stdout, stderr, code, timedOut? }`.

Other secret methods:

| Method | Route |
|---|---|
| `listSecrets()` | `GET /api/secrets` |
| `storeSecret(name, value)` | `POST /api/secrets/:name` |
| `deleteSecret(name)` | `DELETE /api/secrets/:name` |
| `getBitwardenStatus()`, `connectBitwarden(session, { activate?, folderId? })`, `disconnectBitwarden()` | `/api/secrets/bitwarden/status`, `/api/secrets/bitwarden/connect` |
| `setSecretProvider("local" \| "bitwarden")` | `POST /api/secrets/bitwarden/provider` |
| `listBitwardenFolders()` | `GET /api/secrets/bitwarden/folders` |
| `migrateSecretsToBitwarden({ dryRun?, deleteLocal?, overwrite?, folderId? })` | `POST /api/secrets/bitwarden/migrate` |
| `getOnePasswordStatus()`, `connectOnePassword(token)`, `disconnectOnePassword()` | `/api/secrets/1password/status`, `/api/secrets/1password/connect` |
| `listOnePasswordVaults()` | `GET /api/secrets/1password/vaults` |
| `importOnePasswordSecrets({ token?, vaults?, prefix?, overwrite? })` | `POST /api/secrets/1password/import` |

See [Secrets](/secrets/).
