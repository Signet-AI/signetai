---
title: "Helpers, types, and migration"
description: "Reference for SDK helper methods, error classes, exported types, and upgrade notes."
---

## Helper methods

These methods are built on the core client methods.

| Method | Behavior |
|---|---|
| `waitForJob(jobId, { timeout?, interval? })` | Polls `GET /api/memory/jobs/:id` until `status` is `completed`, `failed`, `done`, or `dead`, and returns the last `JobStatus`. |
| `waitForDocument(documentId, { timeout?, interval? })` | Polls `GET /api/documents/:id` until `status` is `done`, `ready`, `failed`, or `deleted`. |
| `createAndIngestDocument(opts)` | Creates a document and waits for ingestion. Takes the same options as `createDocument`. |
| `recallOrThrow(query, opts?)` | Same as `recall`, but rejects with a plain `Error` when there are no results. |
| `getMemoryOrThrow(id)` | Same as `getMemory`, but turns a 404 into a plain `Error`. |
| `getDocumentOrThrow(id)` | Same as `getDocument`, but turns a 404 into a plain `Error`. |
| `batchModifyWithProgress(patches, onProgress?, opts?)` | Sends one `batchModify` request. Calls `onProgress({ done, total })` before the request and after a successful response. |

Polling defaults: `timeout` 30,000 ms and `interval` 500 ms. When `waitForJob` or `waitForDocument` runs out of time, it rejects with a plain `Error`, or with `SignetTimeoutError` if you set `timeoutMs` or `deadline` in the control argument.

## Errors

All SDK error classes are exported from `@signetai/sdk`.

| Class | Extends | Fields | When |
|---|---|---|---|
| `SignetError` | `Error` | `code` | Base class. Also thrown directly with the codes listed below. |
| `SignetApiError` | `SignetError` | `status`, `body`; `code: "api_error"` | Any non-2xx response not covered by a subclass. |
| `SignetUnauthorizedError` | `SignetApiError` | `reason` | HTTP 401, or a stored login that is missing, expired, or dead. |
| `SignetForbiddenError` | `SignetApiError` | `reason`, `required?` | HTTP 403. `required` names the missing permission when the daemon sends it. |
| `SignetNetworkError` | `SignetError` | `cause`; `code: "network_error"` | Connection failure, redirect, or cancelled request. |
| `SignetTimeoutError` | `SignetNetworkError` | | The request budget ran out. |
| `SignetResponseError` | `SignetNetworkError` | | The response body could not be read. |
| `SignetCredentialError` | `SignetError` | `reason`, `cause`; `code` equals `reason` | The credential provider failed or returned an invalid value (`credential_provider_error`), or a refreshed login could not be stored (`refresh_in_doubt`). |
| `SignetOutboxAdmissionError` | `SignetError` | `cause`; `code: "outbox_admission_failed"` | A durable delivery could not be queued. The request may still be delivered later. |

`reason` comes from the response body and is `"unknown"` when the body has none. The exported `UnauthorizedReason` and `ForbiddenReason` types list the values the daemon uses:

- `UnauthorizedReason`: `missing_credential`, `invalid_credential`, `expired`, `revoked`, `user_deactivated`, `device_revoked`, `legacy_token`, `legacy_key_expired`, `empty_scope`, `refresh_reuse`.
- `ForbiddenReason`: `permission`, `agent_not_permitted`, `agent_binding_conflict`, `actor_conflict`, `project_not_permitted`, `csrf`, `not_owner`, `org_policy`.

Other `SignetError` codes:

| Code | Source |
|---|---|
| `invalid_args`, `unknown_tool` | `executeMemoryTool` in `@signetai/sdk/openai` |
| `transcript_capture_failed`, `transcript_capture_deferred`, `transcript_source_changed`, `transcript_upload_checksum_failed`, `transcript_acknowledgment_mismatch` | `NodeTransport` transcript capture and upload |
| `native_hook_boundary_mismatch` | `NodeTransport` when a session-end `boundary` conflicts with `hookLifecycle` |

```typescript
import {
  SignetApiError,
  SignetClient,
  SignetForbiddenError,
  SignetNetworkError,
  SignetUnauthorizedError,
} from "@signetai/sdk";

const client = new SignetClient({ daemonUrl: "http://127.0.0.1:3850" });
try {
  const result = await client.recall("deployment preferences", { limit: 5, minScore: 0.5 });
  console.log(result.results);
} catch (error) {
  if (error instanceof SignetUnauthorizedError) console.error("Run `signet login`", error.reason);
  else if (error instanceof SignetForbiddenError) console.error(error.reason, error.required);
  else if (error instanceof SignetApiError) console.error(error.status, error.body);
  else if (error instanceof SignetNetworkError) console.error("Daemon unreachable, request timed out, or response unreadable");
  else throw error;
}
```

Check the subclasses before `SignetApiError` and `SignetNetworkError`, because `instanceof` matches parent classes too.

## Exported types

The root entry exports the client, transport, request, and response types, such as `SignetClientConfig`, `RequestControl`, `MemoryRecord`, `RecallResponse`, and `SecretExecJob`. `@signetai/sdk/node` exports the target, login, outbox, and transport types, such as `ResolvedTarget`, `NodeTransportOptions`, and `OutboxStatus`. The declaration files in the installed package are the complete reference for that version.

Some methods declare their result inline instead of with a named type. To name one of those, derive it from the method: `Awaited<ReturnType<SignetClient["whoami"]>>`.

## Migration

Client construction:

- `daemonUrl` or `transport` is required. In Node, use `resolveTarget` and `createNodeClient` instead of a hard-coded URL.
- The `token` option is gone. Pass `credentialProvider`, or let the Node target supply the credential.
- The `actor` and `actorType` options are gone. Identity comes from the credential.
- `retries` accepts 0 to 2.

Method arguments and results:

- Session and memory hook methods require `harness`.
- `remember` no longer accepts `mode`.
- `reembedMissing` takes `batchSize` instead of `limit`. `pruneSingletonEntities` takes `maxMentions` instead of `minMentions`.
- `getPinnedEntities` returns an array of `PinnedEntity`.

Names that are not SDK methods, and their replacements:

| Not available | Use |
|---|---|
| `getUsageAnalytics` | `getUsageCounters` |
| `getDiagnostics` | `diagnostics(domain?)` |
| `checkConnectorHealth`, `createConnector`, and the other connector methods | [Sources](/sources/); the connector API was retired |
| `getTimeline`, `exportTimeline` | None; the daemon no longer serves these routes |
| `listEntities`, `getEntity`, `listPinnedEntities` | `listKnowledgeEntities`, `getKnowledgeEntity`, `getPinnedEntities` |
| `checkFtsConsistency` | `checkFts({ repair? })` |
| `getConfig`, `setConfig` | `listConfig`, `writeConfig(file, content)` |

The predictor methods always reject. See [Predictor methods](/sdk/knowledge-agents/#predictor-methods).
