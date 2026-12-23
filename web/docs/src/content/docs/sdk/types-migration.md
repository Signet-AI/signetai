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
| `createAndIngestDocument(opts)` | Calls `createDocument`, waits for the returned `jobId` if there is one, then waits for the document. Takes the same options as `createDocument`. |
| `recallOrThrow(query, opts?)` | Same as `recall`, but rejects with a plain `Error` when no results remain after `minScore` filtering. |
| `getMemoryOrThrow(id)` | Same as `getMemory`, but turns a 404 into a plain `Error` (`Memory not found: <id>`). |
| `getDocumentOrThrow(id)` | Same as `getDocument`, but turns a 404 into a plain `Error` (`Document not found: <id>`). |
| `batchModifyWithProgress(patches, onProgress?, opts?)` | Sends one `batchModify` request. Calls `onProgress({ done, total })` once before the request and once after a successful response. |

Polling defaults: `timeout` 30,000 ms and `interval` 500 ms. `createAndIngestDocument` has one 30-second budget for the whole sequence unless the control argument sets `timeoutMs` or `deadline`. When a poll runs out of time, it rejects with `SignetTimeoutError` if the control argument set `timeoutMs` or `deadline`, and otherwise with a plain `Error`: `Job <id> did not complete within <timeout>ms` from `waitForJob`, or `Document <id> did not complete within <timeout>ms` from `waitForDocument`. When the `createAndIngestDocument` budget runs out, it can reject with `SignetNetworkError` (during polling) or `SignetTimeoutError`. An aborted `signal` rejects with `SignetNetworkError`.

## Errors

All SDK error classes are exported from `@signetai/sdk`. `SignetOutboxAdmissionError` is also exported from `@signetai/sdk/node`.

| Class | Extends | Fields | When |
|---|---|---|---|
| `SignetError` | `Error` | `code` | Base class. Also thrown directly with codes listed below. |
| `SignetApiError` | `SignetError` | `status`, `body`; `code: "api_error"` | Any non-2xx response not covered by a subclass. |
| `SignetUnauthorizedError` | `SignetApiError` | `reason` | HTTP 401, or a stored login that is missing, expired, or dead. |
| `SignetForbiddenError` | `SignetApiError` | `reason`, `required?` | HTTP 403. `required` names the missing permission when the daemon sends it. |
| `SignetNetworkError` | `SignetError` | `cause`; `code: "network_error"` | Connection failure, redirect, or cancelled request. |
| `SignetTimeoutError` | `SignetNetworkError` | | The request budget ran out. |
| `SignetResponseError` | `SignetNetworkError` | | The response body could not be read. |
| `SignetCredentialError` | `SignetError` | `reason`, `cause`; `code` equals `reason` | The credential provider failed or returned an invalid value (`credential_provider_error`), or a refreshed login could not be stored (`refresh_in_doubt`). |
| `SignetOutboxAdmissionError` | `SignetError` | `cause`; `code: "outbox_admission_failed"` | A durable delivery could not be admitted to the outbox. The foreground send did not run, but an entry may already exist and a flush may already have sent it, so checking the outbox does not confirm delivery. |

`reason` comes from the response body's `reason` field and is `"unknown"` when the body has none. The exported `UnauthorizedReason` and `ForbiddenReason` types list the values the daemon uses:

- `UnauthorizedReason`: `missing_credential`, `invalid_credential`, `expired`, `revoked`, `user_deactivated`, `device_revoked`, `legacy_token`, `legacy_key_expired`, `empty_scope`, `refresh_reuse`.
- `ForbiddenReason`: `permission`, `agent_not_permitted`, `agent_binding_conflict`, `actor_conflict`, `project_not_permitted`, `csrf`, `not_owner`, `org_policy`.

The `reason` field itself is typed as `string`.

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

The root entry exports every type in the SDK's public type modules, including the response types of the hook, analytics, knowledge, repair, cross-agent, and board methods. The main groups:

- Client and transport: `SignetClientConfig`, `CredentialProvider`, `RequestControl`, `RequestOptions`, `TransportConfig`, `Query`.
- Memory and recall: `MemoryRecord`, `MemoryListResponse`, `RememberResult`, `SdkRecallOptions`, `RecallResponse`, `RecallResult`, `ModifyResult`, `DeleteResult`, `RecoverResult`, `ForgetResponse`, `ForgetPreviewResponse`, `ForgetExecuteResponse`, `BatchModifyResponse`, `BatchModifyItemResult`, `HistoryResponse`, `HistoryEvent`, `JobStatus`, and the aggregate accounting types.
- Documents, sessions, and status: `DocumentRecord`, `DocumentCreateResult`, `DocumentListResponse`, `DocumentChunksResponse`, `DocumentDeleteResult`, `SessionInfo`, `SessionListResponse`, `CheckpointListResponse`, `HealthResponse`, `LivenessResponse`, `StatusResponse`, `FeaturesResponse`, `GreetingResponse`.
- Hooks: `SessionStartResponse`, `UserPromptSubmitResponse`, `SessionEndResponse`, `HookRecallResponse`, `HookRecallResult`, `CheckpointExtractRequest`, `CheckpointExtractResponse`, `PreCompactionRequest`, `PreCompactionResponse`, `CompactionCompleteResponse`.
- Knowledge graph: `KnowledgeEntity`, `KnowledgeEntityDetail`, `KnowledgeEntityListResponse`, `PinnedEntity`, `EntityAspect`, `AspectAttribute`, `EntityDependency`, `KnowledgeStatsResponse`, `ConstellationResponse`, and related types.
- Agents and board: `AgentPresence`, `AgentMessage`, `AgentMessageListResponse`, `AgentWakeResponse`, `BoardTopic`, `BoardThread`, `BoardPost`, and related types.
- Secrets: `SecretListResponse`, `SecretExecJob`, `SecretExecOptions`, `SecretExecResult`, and the Bitwarden and 1Password result types.
- Operations: plugin, skill, analytics, telemetry, pipeline, repair, embedding, config, identity, harness, and git response types.

Some methods declare their result inline instead of with a named type, for example `whoami` and `deleteBoardThread`. To name one of those, derive it from the method: `Awaited<ReturnType<SignetClient["whoami"]>>`.

`@signetai/sdk/node` exports `ResolveTargetOptions`, `ResolvedTarget`, `TargetCredential`, `ConnectorEntry`, `LoginCredential`, `LoginStoreOptions`, `LoginKeyring`, `NodeTransportOptions`, `OutboxEntry`, `OutboxRequest`, `OutboxOptions`, `OutboxStatus`, `OutboxFlushResult`, `FlushOptions`, `HookBoundary`, `HookLifecycleMapping`, and `StorageOptions`.

The declaration files shipped with the installed package are the complete reference for that version.

## Migration

Client construction:

- `daemonUrl` or `transport` is required. In Node, use `resolveTarget` and `createNodeClient` instead of a hard-coded URL.
- The `token` option is gone. Pass `credentialProvider`, or let the Node target supply the credential.
- The `actor` and `actorType` options are gone, and the transport strips actor headers. Identity comes from the credential.
- `retries` accepts 0 to 2.
- Every method takes an optional final `RequestControl` argument.

Method arguments and results:

- Session and memory hook methods require `harness`. It is optional in the type of `sessionEndFireAndForget`, but pass it there too: the daemon rejects the request without it. The synthesis methods take no `harness`.
- `remember` no longer accepts `mode`.
- `reembedMissing` takes `batchSize` instead of `limit`. `pruneSingletonEntities` takes `maxMentions` instead of `minMentions`.
- `getPinnedEntities` is typed as an array of `PinnedEntity`.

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

The predictor methods still exist but always reject. See [Predictor methods](/sdk/knowledge-agents/#predictor-methods).

Pin the SDK version in your package manifest and read the shipped declarations when you upgrade.
