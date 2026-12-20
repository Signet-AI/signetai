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
| `cookieAuth` | `boolean` | `false` | Sends cookies (`credentials: "include"`) and the CSRF header. |
| `timeoutMs` | `number` | `10000` | Total time budget for one call, including retries. |
| `retries` | `number` | `2` | Retry count, 0 to 2. Other values throw `RangeError`. |
| `runtimePath` | `string` | none | Sent as `x-signet-runtime-path` on every request. Provenance only; it does not grant access. |

A credential that is longer than 64 KiB or contains characters other than non-space printable ASCII (`0x21` to `0x7E`) is rejected with `SignetCredentialError` before the request is sent. If `credentialProvider` throws, the call rejects with `SignetCredentialError` (`reason: "credential_provider_error"`).

With `cookieAuth`, the SDK reads the CSRF cookie name from the `x-signet-csrf-cookie` response header. Until it has a valid name, it calls `GET /api/auth/methods` before each attempt of a request other than GET, HEAD, or OPTIONS. It then copies the cookie value from `document.cookie` into the `x-signet-csrf` header. Outside a browser there is no `document`, so no CSRF header is sent.

The transport removes `x-signet-actor` and `x-signet-actor-type` from every request, including per-call headers. Redirects are not followed; a redirect response rejects the call.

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

A non-finite `deadline`, or a `timeoutMs` that is negative or above 2,147,483,647, throws `RangeError`. When the budget runs out the call rejects with `SignetTimeoutError`, or with the last retryable error if an earlier attempt failed. An aborted signal rejects with `SignetNetworkError`, or `SignetTimeoutError` if the abort reason is a `TimeoutError`.

The polling helpers (`waitForJob`, `waitForDocument`, `createAndIngestDocument`) default to a 30-second budget instead of 10 seconds. See [Helper methods](/sdk/types-migration/#helper-methods).

## Retries

A call is retried at most `retries` times, all within the single `timeoutMs` budget.

- Eligible methods: GET, HEAD, OPTIONS, PUT, and DELETE. POST is retried only when the request has a nonempty `Idempotency-Key` header. PATCH is never retried.
- Retried failures: network errors and HTTP 408, 429, 500, 502, 503, and 504. Other statuses, including 401 and 403, reject immediately.
- Delay: exponential backoff from 500 ms with jitter. For 429 and 503, a `Retry-After` header (seconds or HTTP date) sets the minimum delay.
- If the delay would reach the end of the budget, the SDK waits until the deadline and makes one last attempt only if time remains. Otherwise the call rejects with the last error.

## Responses

A JSON response is parsed and returned. A response without a JSON content type is returned as a string. An empty body, including 204 and 205, returns `undefined`. Methods that export data, such as `exportTelemetry`, are typed to resolve to a string, but resolve to `undefined` when there is nothing to export ([#2458](https://github.com/Signet-AI/signetai/issues/2458)).

A non-2xx status rejects with `SignetApiError`, `SignetUnauthorizedError` (401), or `SignetForbiddenError` (403). The error message is the body's `error` string when present. See [Errors](/sdk/types-migration/#errors).

## Target resolution

`resolveTarget(options?)` from `@signetai/sdk/node` returns a `ResolvedTarget`:

| Field | Meaning |
|---|---|
| `url` | Normalized daemon URL. |
| `origin` | Origin of `url`. Login storage and the outbox are keyed by it. |
| `harness` | `options.harness`, or `cli` when unset. |
| `credential` | `{ source, reason?, get(control?), refresh?(rejected, control?) }`. `source` is `flag`, `env`, `key-file`, `keychain`, `login-file`, or `none`. |
| `remote` | `true` when a credential was found or the host is not loopback. `NodeTransport` uses it to decide whether to upload transcripts instead of passing file paths. |

Options: `harness`, `flagUrl`, `flagKey`, `configUrl`, `env` (defaults to `process.env`), and `keyring` (a replacement keychain adapter, mainly for tests). The connector registry is read only when `harness` is set, and is skipped when both `flagUrl` and `flagKey` are given.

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

`resolveTarget` throws `TypeError` when `flagUrl` or `flagKey` is an empty string. For a non-loopback `http:` URL it prints one warning to stderr per process, because the credential travels in clear text. A key file is read and checked during resolution, so a missing or insecure file fails there instead of on the first request. Each request reads and checks the file again and uses its current contents; if it is missing or fails the check, the request fails before it is sent. Environment variables are listed in [Environment variables](/configuration/environment/).

## Login storage and refresh

Credential files live under the configuration directory: `~/.config/signet` on macOS and Linux, `%APPDATA%\signet` on Windows.

### Connector registry and key files

- `new ConnectorRegistry({ env? })` manages `connectors.json`. `read()` returns a map of harness name to `{ url, keyFile?, agentId?, deviceId?, keyId? }`. `set(harness, entry)` and `remove(harness)` update the file under a lock.
- `writeKeyFile(origin, harness, credential, { env? })` writes `keys/<origin-hash>/<harness>.key` and returns the path. `connectorKeyFilePath` returns the same path without writing.
- `readKeyFile(path)` returns the trimmed key. It throws when the file is missing, empty, spans more than one line, or has insecure permissions.

Harness names must match `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`.

### LoginStore

`new LoginStore(origin, { env?, keyring? })` stores a login (`{ accessToken, refreshToken, accessExpiresAt, refreshExpiresAt }`, timestamps as ISO strings) for one origin.

| Member | Behavior |
|---|---|
| `save(login)` | Writes to the OS keychain (service `signet-login`, account = origin). If the keychain is unavailable, writes `login/<origin-hash>.json` instead. Returns `"keychain"` or `"login-file"`. |
| `load()` | Returns `{ source, credential }` or `null`. |
| `clear()` | Removes the stored login. |
| `accessToken()` | Returns the access token, refreshing first if it has expired. Returns `null` when no login is stored. |
| `refresh(rejectedToken?)` | Returns a usable access token. If the stored access token has not expired and differs from `rejectedToken`, it returns that token without calling the daemon. Otherwise it calls `POST /api/auth/refresh` and stores the new pair. |
| `source`, `reason` | Last observed source and a diagnostic such as `keyring_unavailable` when the file fallback is in use. |

Refresh behavior:

- `NodeTransport` refreshes once when a request returns 401 with reason `expired`, then repeats the request once.
- Refresh runs under a file lock per origin, so concurrent processes do not refresh the same login twice.
- An expired refresh token rejects with `SignetUnauthorizedError` (`expired`) without calling the daemon.
- Network, timeout, and server errors from the refresh call reject with their own error types, not with a 401.
- If the daemon issued a new pair but the SDK could not store it, the call rejects with `SignetCredentialError` and `reason: "refresh_in_doubt"`. The same `LoginStore` instance keeps the new pair in memory and tries to store it again on the next call before it refreshes again.

Tell the user to run `signet login` for `SignetUnauthorizedError`, not for network errors.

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

`createNodeClient(target, options)` does the same in one call. `NodeTransportOptions` accepts `env`, `fetch`, `timeoutMs`, `retries`, `retryDelayMs`, `headers`, `deliveryPaths`, `hookLifecycle`, and `onTranscriptFailure`.

`onTranscriptFailure(message, details)` is called when a hook call that carries a transcript fails, including during a later flush. `details` has `route`, `agentId`, `sessionKey`, `byteSize`, and `error`. Without it, the transport logs the same data with `console.warn`.

### Delivery

Delivery applies to `POST /api/hooks/session-end`, `POST /api/hooks/session-checkpoint-extract`, `POST /api/hooks/pre-compaction`, and any extra paths in `deliveryPaths`. For those calls the transport:

1. Adds an `Idempotency-Key` header if the call has none. An explicit key must be 1 to 512 printable non-space ASCII characters.
2. Writes the request to the outbox before sending it. If this step fails, the call rejects with `SignetOutboxAdmissionError` and the foreground send does not run, but an entry may already be written and a flush may send it, or may already have sent it. `transport.outbox.entries()` lists only pending, unclaimed entries, so it cannot confirm whether the request was written or sent; a retry creates a separate entry.
3. Sends the request. On success it removes the entry and then flushes older entries. If removing the entry fails, the call still succeeds and no flush runs; the entry may stay claimed.
4. On failure the original call still rejects. Whether the entry stays queued depends on the response (see the rules below).

A delivery call rejects with `TypeError` if it has query parameters, or per-call headers other than `Idempotency-Key` and the scope headers `x-signet-agent-id`, `x-signet-session-key`, `x-signet-session-id`, `x-signet-runtime-path`, and `x-signet-harness`. Put scope in the JSON body. Replay sends the recorded body and scope headers with the current credential.

Transcripts on a remote target (`target.remote` is `true`):

- For `sessionEnd` with `transcript` or `transcriptPath`, the transport uploads the transcript in chunks through `/api/hooks/session-end/uploads` and sends `transcriptUpload: { uploadId }` instead. The limit is 256 MiB. An interrupted upload resumes on replay.
- For `checkpointExtract` and `preCompaction`, a transcript up to 4 MiB is sent as `transcript`, read from `transcriptPath` when needed. A larger one is uploaded in chunks the same way, up to 256 MiB. `preCompaction` also appends inline transcript text to `sessionContext`.
- For other hook calls with `transcriptPath`, the transport reads the file and sends its contents as `transcript`, up to 4 MiB.

On a loopback target the path is sent as is, and an inline `transcript` over 4 MiB on a delivery route is uploaded in chunks. If the daemon refuses the path, the transport retries once and sends the transcript as it would to a remote target.

`userPromptSubmit` never sends a transcript: the transport removes `transcript`, `transcriptPath`, `transcript_path`, `transcriptUpload`, and `transcriptOmitted` from the body.

`hookLifecycle` maps native hook event names to a `turn` or `final` capture boundary for remote session-end calls. `nativeHookBoundary(mapping, event)` returns the boundary for an event.

### Outbox rules

The outbox directory is `outbox/<origin-hash>/<harness>/` under the configuration directory.

| Outcome | Effect on the entry |
|---|---|
| 2xx | Removed. |
| Network error, timeout, 401, 408, 429, or 5xx | Kept for replay, with the failure recorded. |
| 403 with reason `agent_not_permitted`, `agent_binding_conflict`, `actor_conflict`, `project_not_permitted`, or `permission` | Moved to quarantine. |
| Any other 4xx | Dropped and counted. |
| 20 attempts, or 7 days since creation | Moved to quarantine. |
| Unreadable or invalid file | Moved to quarantine. |

The outbox holds at most 200 entries and 64 MiB. When it is full, the oldest pending entries are evicted and counted. Claimed and quarantined entries are never evicted; if they alone fill the outbox, new deliveries fail with `SignetOutboxAdmissionError`.

Outboxes from older SDK versions that were keyed by origin only are moved to a shared quarantine for that origin with reason `legacy_unattributed`.

### Flush, status, and purge

| Call | Behavior |
|---|---|
| `transport.flush({ signal?, deadline?, timeoutMs?, force? })` | Replays pending entries in order. Default budget 5 seconds, at most 60 seconds per entry. `force` ignores the backoff between attempts but not the budget. Stops at the first retryable failure. |
| `transport.outbox.status()` | `{ pending, claimed, bytes, quarantined, quarantine, evicted, dropped, lastDrop, lastFlush, countersLost }`. `pending` includes claimed entries. `quarantine` lists `{ file, reason }`. |
| `transport.outbox.entries()` | Pending entries. |
| `transport.outbox.purge({ includeLegacy? })` | Deletes every entry, claim, quarantine file, and counter for this outbox. Shared legacy records are deleted only with `includeLegacy: true`. |
| `transport.outbox.recoverLegacy(file, harness)` | Moves one `legacy_unattributed` record into this outbox. `harness` must equal the outbox harness. |

`flush` rejects with `RangeError` for an invalid `timeoutMs` or `deadline`; other failures are reported in its result. It returns `OutboxFlushResult`: `{ state, pending, sent, failure, quarantined?, dropped? }`, where `state` is `complete`, `deferred` (work remains, such as quarantined entries), or `failed`. `failure` is `{ code, status, reason }` or `null`. `pending: null` means the outbox could not be read; it does not mean zero.

Ordinary requests never read the outbox. Call `flush()` yourself after login or reconnect, or rely on the flush that follows each successful delivery; check `transport.outbox.status()` rather than assume that flush ran.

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
| `modifyMemory(id, patch)` | `PATCH /api/memory/:id` | `patch.reason` is required. `ifVersion` is sent as `if_version`. |
| `forgetMemory(id, { reason, force?, ifVersion? })` | `DELETE /api/memory/:id` | `reason` is required. Soft delete. |
| `recoverMemory(id, { reason?, ifVersion? })` | `POST /api/memory/:id/recover` | Restores a forgotten memory. |
| `getHistory(id, { limit? })` | `GET /api/memory/:id/history` | Change history. |
| `batchForget(opts)` | `POST /api/memory/forget` | `mode: "preview"` returns candidates and a `confirmToken`; `mode: "execute"` deletes. See below. |
| `batchModify(patches, { reason?, changed_by? })` | `POST /api/memory/modify` | Up to 200 patches, each with a `reason`. |
| `getJob(jobId)` | `GET /api/memory/jobs/:id` | Pipeline job status. |

`remember` options: `type`, `importance`, `tags` (comma-separated string), `who`, `project`, `pinned`, `sourceType`, `sourceId`, `sourcePath`, `occurredAt`, `observedAt`, `sourceCreatedAt`, `validFrom`, `validUntil`, `reviewAfter` (ISO timestamps), `idempotencyKey`, and `runtimePath`. The type also allows `mode`, but the daemon ignores it ([#2458](https://github.com/Signet-AI/signetai/issues/2458)).

`remember` returns one of two shapes. Content that the daemon splits into chunks returns `{ chunked: true, ids, group_id, chunk_count }` with no `id`. Otherwise the result has `id` and optional `deduped`, `embedded`, `type`, `tags`, `pinned`, `importance`, and `content`. Check `chunked` before you read `id`.

`recall` options (`SdkRecallOptions`): `limit` (default 10, clamped to 1 through 100 by the SDK), `keywordQuery`, `project`, `type`, `tags`, `who`, `pinned`, `importance_min`, `since`, `until`, `time`, `expand`, `agentId`, `sessionKey`, `includeRecalled`, `scope`, `sourceOnly`, `aggregate`, `aggregateBudget` (`small`, `medium`, or `large`), `saveAggregate`, `recallSurface`, and `minScore`. The snake_case aliases `keyword_query`, `agent_id`, `session_key`, `include_recalled`, `source_only`, `aggregate_budget`, and `save_aggregate` are also accepted. `minScore` is sent to the daemon, and the SDK also removes results whose `score` is below it.

`batchForget` takes `mode` plus `query`, `ids` (up to 200), or at least one of `type`, `tags`, `who`, `source_type`, `since`, and `until`. Execute mode requires `reason`. When a preview matches more than 25 memories, execute also requires the preview's `confirmToken` as `confirm_token`.

Field and query names follow the method signatures. The SDK does not translate camelCase to snake_case except where noted. Route details are on [Memory API](/api/memory/).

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

`createToken({ role, scope?, ttlSeconds? })` calls `POST /api/auth/token`, which requires the `admin` permission. `role` must be `admin`, `operator`, `agent`, or `readonly`. `scope` may set `project`, `agent`, and `user`. Without a positive `ttlSeconds`, the daemon uses its configured default lifetime. The result is `{ token, expiresAt }`.

```typescript
const issued = await client.createToken({
  role: "readonly",
  scope: { project: "my-project", agent: "reporter" },
  ttlSeconds: 3600,
});
const caller = await client.whoami();
```

The daemon returns 400 when no auth secret is available, such as in local mode, and 403 with reason `org_policy` on an organization daemon. `whoami()` calls `GET /api/auth/whoami`; the SDK types the result as `{ authenticated, claims }`, and the daemon also returns fields such as `permissions` and `mode`. Roles and scopes are described in [Authentication](/auth/).

Keep issued tokens out of source control and logs.

## Secret execution is asynchronous

`execWithSecrets(command, secrets, { timeoutMs? })` calls `POST /api/secrets/exec`. `secrets` maps environment variable names to stored secret names and must not be empty. The daemon answers 202 with a `SecretExecJob` whose `status` is `queued` or `running`, not process output, or 429 when its job queue is full. Poll `getSecretExecJob(job.id)` until `status` is `completed` or `failed`.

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

`SecretExecJob` is `{ id, status, createdAt, startedAt?, completedAt?, timeoutMs, result?, error? }`, where `status` is `queued`, `running`, `completed`, or `failed`, and `result` is `{ stdout, stderr, code, timedOut? }`.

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
