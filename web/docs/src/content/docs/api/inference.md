---
title: "Inference API"
description: "Inference routing, execution, streaming, OAuth, dashboard chat, and OpenAI-compatible gateway endpoints."
---

Inference routing, execution, streaming, OAuth, dashboard chat, and
OpenAI-compatible gateway endpoints.

[Back to HTTP API overview](/api/).

Routing config (accounts, targets, policies, task classes, workloads) lives in
`agent.yaml`. See [Inference routing](/configuration/inference-routing/).

## Permissions

| Routes | Permission |
|---|---|
| `GET /api/inference/*` | `diagnostics` |
| Other `/api/inference/*` methods | `admin` |
| `/api/assistant/*` | `recall` |

Permissions apply in `team` mode and to credentialed requests in `hybrid` mode;
see [Roles and scopes](/auth/#roles-and-scopes). In a claimed organization,
every route on this page is a host route: it runs only through the instance
host's private socket unless an administrator allows the `inference.local`
remote feature for unrestricted admin sessions. See
[Remote features](/api/organization/#remote-features).

## Common behavior

- Errors from native routes have an `error` string and can include `details`.
  Gateway routes (`/v1/...`) use `{ "error": { "message", "details" } }`.
- `503` means inference is unavailable, for example because the inference
  router is not initialized.
- A JSON body that is not an object returns `400`. A body over the route's
  limit returns `413`.
- Running requests are limited per kind. When a limit is reached the route
  returns `429`; native execute and stream responses include
  `details: { kind, active, limits }`, gateway responses put it under
  `error.details`, and `POST /api/assistant/chat` returns only `error`.
  Defaults:

  | Kind | Default | Environment variable |
  |---|---|---|
  | `execute` (native execute, non-streaming gateway, dashboard chat) | 8 | `SIGNET_INFERENCE_MAX_CONCURRENT_EXECUTE` |
  | `nativeStream` | 8 | `SIGNET_INFERENCE_MAX_CONCURRENT_NATIVE_STREAMS` |
  | `gatewayStream` | 16 | `SIGNET_INFERENCE_MAX_CONCURRENT_GATEWAY_STREAMS` |
  | total | 24 | `SIGNET_INFERENCE_MAX_CONCURRENT_TOTAL` |

### Route request fields

`POST /api/inference/explain`, `/execute`, and `/stream` accept these routing
fields. All are optional.

| Field | Type | Notes |
|---|---|---|
| `agentId` | string | Agent whose routing settings apply. |
| `operation` | string | `default`, `interactive`, `tool_planning`, `code_reasoning`, `memory_extraction`, `session_synthesis`, `aggregate_recall`, or `repair`. Default `interactive`. |
| `taskClass` | string | A task class id from config. |
| `explicitPolicy` | string | A policy id to use instead of the default. |
| `explicitTargets` | string[] | Target refs (`target/model`). At most 8; duplicates are dropped. |
| `privacy` | string | `remote_ok`, `restricted_remote`, or `local_only`. |
| `costCeiling` | string | `low`, `medium`, or `high`. |
| `requireTools`, `requireStreaming`, `requireMultimodal` | boolean | Capability requirements. |
| `expectedInputTokens`, `expectedOutputTokens` | number | Non-negative; values above 10,000,000 are lowered to it. |
| `latencyBudgetMs` | number | Non-negative; capped at 10 minutes. |
| `promptPreview` | string | Trimmed and cut to 4,000 characters. |
| `refresh` | boolean | Reload config and runtime state before routing. |

String hints (`agentId`, `taskClass`, `explicitPolicy`, target refs) may
contain only letters, digits, `.`, `_`, `:`, `/`, and `-`. Longer than 160
characters returns `413`; other invalid values return `400`. A wrongly typed
field or a negative number returns `400`.

## Status and catalog

### GET /api/inference/status

Configured routing and current target state. Requires `diagnostics`.

| Query | Description |
|---|---|
| `refresh` | `1` reloads config and refreshes runtime state. |

**Response:**

| Field | Description |
|---|---|
| `enabled` | Whether routing is enabled. |
| `source` | Where the config came from, or `disabled`. |
| `defaultPolicy` | Present when configured. |
| `defaultAgentId` | Agent used when a request names none. |
| `policies`, `taskClasses`, `agents` | Configured ids. |
| `targetRefs` | Every `target/model` ref. |
| `workloadBindings` | Policy or target bound to `default`, `interactive`, `memoryExtraction`, `aggregateRecall`, and `repair`. |
| `accounts` | Per account: `kind`, `providerFamily`, optional `label`. |
| `targets` | Per target: `kind`, `executor`, optional `account`, `privacy`, and `acpx`, plus `models`. |
| `configIssues` | Broken cross-references: `{ severity, field, ref, message }`. |
| `runtimeSnapshot` | `{ targets: { [targetRef]: { available, health, circuitOpen, accountState, ... } } }`. |
| `concurrency` | `{ active, limits }` for each kind and the total. |

`configIssues` entries with `severity: "warning"` mean the config loads but a
reference is missing. An `error` issue (for example, a `defaultPolicy` that
does not exist) makes routing unusable; the route then returns `400`:

```json
{
  "error": "Routing config has 1 invalid entr(ies): defaultPolicy=\"background-acpx\"",
  "details": {
    "issues": [
      {
        "severity": "error",
        "field": "defaultPolicy",
        "ref": "background-acpx",
        "message": "Policy \"background-acpx\" referenced by defaultPolicy does not exist."
      }
    ],
    "warnings": []
  }
}
```

### GET /api/inference/catalog

Provider and model registry. Requires `diagnostics`.

**Response:**

| Field | Description |
|---|---|
| `providers` | Provider ids. |
| `models` | Per provider: `[{ id, name, contextWindow, input, reasoning }]`. |
| `modelErrors` | Per provider: why its model list could not be read. A failed provider is listed here, not as an empty list. |
| `recommendedModels` | Per provider: Signet's default model, only when that provider's catalog has it. A provider without an entry needs an explicit model choice. |
| `oauthProviders` | Same items as `GET /api/inference/oauth/providers`. |
| `acpxAgents` | `claude`, `codex`, `opencode`, `gemini`, `pi`, `openclaw`, `kimi`. |

## OAuth

OAuth routes sign in to providers that use OAuth instead of API keys. The
daemon runs the login and stores the resulting credential encrypted.

### GET /api/inference/oauth/providers

Requires `diagnostics`.

**Response:** `{ "providers": [{ "id", "name", "usesCallbackServer", "connected", "error"? }] }`.
`error` appears when the stored credential could not be checked.

### POST /api/inference/oauth/login/:id

Start a login and stream its progress. Requires `admin`.

**Response:** an SSE stream. The `X-Signet-OAuth-Session-Id` header carries
the session id. Each event is JSON with a `type`:

| Type | Fields | Meaning |
|---|---|---|
| `session` | `sessionId`, `providerId` | Login started. |
| `auth` | `url`, `instructions`? | Open this URL. |
| `device_code` | device code details | Enter the code at the provider. |
| `prompt` | `responseId`, `message`, `placeholder`? | Answer through `POST /api/inference/oauth/complete`. |
| `select` | `responseId`, `message`, `options` | Answer with one option id. |
| `manual_code` | `responseId`, `message` | Paste the callback URL or code. |
| `progress` | `message` | Status text. |
| `connected` | `providerId` | Credential stored. |
| `error` | `error` | Login failed. |
| `done` | none | Stream ends. |

A login session expires after 10 minutes.

**Errors:** `404` for an unknown or invalid provider id. `429` when 8 logins
are already active.

### POST /api/inference/oauth/complete

Answer one pending login interaction. Requires `admin`. Body limit 16 KiB.

| Field | Type | Required | Notes |
|---|---|---|---|
| `sessionId` | string | yes | From the `session` event or header. |
| `responseId` | string | yes | From the `prompt`, `select`, or `manual_code` event. |
| `value` | string | yes | The answer, the selected option id, or the callback URL. |

Each `responseId` can be answered once. Empty values are rejected unless the
interaction allows them; a `select` answer must be one of the offered options.

**Response:** `{ "success": true }`.

**Errors:** `400` for missing fields, an expired or unknown session or
response, an empty value, or an option that was not offered.

### POST /api/inference/oauth/disconnect/:id

Disconnect the provider's OAuth account. Requires `admin`.

**Response:** `{ "success": true, "disconnected": boolean }`.

**Errors:** `404` for an unknown or invalid provider id. `500` if deletion
fails.

## History

### GET /api/inference/history

Recent inference telemetry events. Requires `diagnostics`. Returns events only
when telemetry is enabled; otherwise `enabled: false` with empty `events`.

| Query | Description |
|---|---|
| `limit` | Default `50`, max `500`. |
| `since`, `until` | Timestamp bounds. |
| `event` | `inference.route`, `inference.execute`, `inference.stream`, or `inference.fallback`. Other values return `400` when telemetry is enabled. |
| `failures` | `1` returns only failed, cancelled, or fallback events. `problems=1` is an alias. |

**Response:**

```json
{
  "enabled": true,
  "events": [
    {
      "id": "...",
      "event": "inference.fallback",
      "timestamp": "2026-04-10T18:12:00.000Z",
      "surface": "native",
      "agentId": "...",
      "operation": "interactive",
      "taskClass": "interactive",
      "policyId": "auto",
      "selectedTarget": "primary/fast",
      "finalTarget": "backup/safe",
      "attemptPath": "primary/fast -> secondary/deep -> backup/safe",
      "failedTargets": "primary/fast,secondary/deep",
      "attemptCount": 3,
      "failedCount": 2,
      "fallbackCount": 2,
      "errorCode": "RATE_LIMITED"
    }
  ],
  "summary": { "total": 1, "failures": 1, "fallbacks": 1, "cancelled": 0 }
}
```

Each event also has `candidateCount`, `blockedCount`, `allowedCount`,
`privacy`, `durationMs`, `inputTokens`, `outputTokens`, `success`, and
`cancelled`; fields that do not apply are `null`.

## Native routing and execution

### POST /api/inference/explain

Choose a route without running it. Requires `admin`. This is the backend for
`signet route explain`. Body limit 128 KiB.

**Request:** [route request fields](#route-request-fields).

```json
{
  "agentId": "rose",
  "operation": "interactive",
  "taskClass": "hard_coding",
  "privacy": "restricted_remote",
  "promptPreview": "fix this failing bun test",
  "refresh": true
}
```

**Response:** a route decision: `policyId`, `mode`, `taskClass`, `targetRef`,
`targetId`, `modelId`, `fallbackTargetRefs`, and `trace`. `trace.candidates`
lists each target considered and why it was or was not chosen.

**Errors:** `400` for invalid fields or when no route can be chosen; `details`
carries the trace when available.

### POST /api/inference/execute

Route and run a prompt. Requires `admin`. Body limit 512 KiB.

| Field | Type | Required | Notes |
|---|---|---|---|
| `prompt` | string | yes | Up to 200,000 characters; longer returns `413`. Also used as `promptPreview` when that is not sent. |
| `maxTokens` | number | no | Non-negative; capped at 100,000. |
| `timeoutMs` | number | no | Non-negative; capped at 10 minutes. |

Plus the [route request fields](#route-request-fields).

**Response:**

```json
{
  "text": "The borrow error happens because ...",
  "usage": {
    "inputTokens": 322,
    "outputTokens": 471,
    "cacheReadTokens": null,
    "cacheCreationTokens": null,
    "totalTokens": null,
    "totalCost": null,
    "totalDurationMs": null
  },
  "decision": { "policyId": "auto", "mode": "automatic", "taskClass": "hard_coding", "targetRef": "gpt/gpt54" },
  "attempts": [{ "targetRef": "gpt/gpt54", "ok": true, "durationMs": 1840 }]
}
```

`decision` is the full route decision (abbreviated above). `usage` may be
`null`. Each attempt may add `error` and `usage`. When an attempt fails and a
fallback target succeeds, `attempts` lists both.

**Errors:** `400` for invalid fields, `429` at the concurrency limit, `502`
when every attempt fails (`details.attempts` lists them).

### POST /api/inference/stream

Route and run a prompt, streaming the result over Server-Sent Events.
Requires `admin`. Same body and limits as `POST /api/inference/execute`; the
chosen target must support streaming.

The `x-signet-request-id` response header carries the request id for
[`DELETE /api/inference/requests/:id`](#delete-apiinferencerequestsid).

**SSE events** (named; `data` is JSON):

| Event | Data |
|---|---|
| `meta` | `requestId`, `decision`. |
| `delta` | `requestId`, `text`. |
| `done` | `requestId`, `text`, `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`; omitted when the provider reports no usage), `decision`, `attempts`. |
| `cancelled` | `requestId`, `partialText`, `decision`, `attempts`. Sent on cancellation or client disconnect. |
| `error` | `requestId`, `error`, `partialText`, `decision`, `attempts`. The provider failed mid-stream. |
| `keepalive` | `requestId`, `keepalive: true`. Sent every 15 seconds. |

The stream ends after `done`, `cancelled`, or `error`. A client that reads too
slowly can instead receive an `overflow` event, after which the stream closes;
treat a stream that ends without one of those three events as incomplete.

**Errors before the stream starts:** `400`, `413`, `429` as for execute;
`502` when no target can start.

### DELETE /api/inference/requests/:id

Cancel an active native or gateway stream. Requires `admin`.

**Response:** `{ "ok": true, "requestId": "..." }`. `404` if no active stream
has that id.

## OpenAI-compatible gateway

The gateway lets a client that speaks the OpenAI Chat Completions API use
Signet routing. It returns OpenAI-style error bodies.

### GET /v1/models

| Query | Description |
|---|---|
| `refresh` | `1` reloads config first. |

**Response:**

```json
{
  "object": "list",
  "data": [
    { "id": "signet:auto", "object": "model", "owned_by": "signet" },
    { "id": "policy:auto", "object": "model", "owned_by": "signet" },
    { "id": "gpt/gpt54", "object": "model", "owned_by": "signet" }
  ]
}
```

IDs are `signet:auto`, `policy:<policy-id>` for each policy, and every target
ref. `400` if the routing config cannot be loaded.

### POST /v1/chat/completions

Route and run a chat completion. Body limit 512 KiB.

| Field | Type | Required | Notes |
|---|---|---|---|
| `messages` | array | yes | 1 to 128 entries. Entries without string `content` are skipped; a missing `role` is `user`. Total content up to 200,000 characters; more returns `413`. |
| `model` | string | no | `signet:auto` or `auto` (default routing), `policy:<id>`, or a `target/model` ref. Other values use default routing. |
| `max_tokens` | number | no | Non-negative; capped at 100,000. |
| `stream` | boolean | no | `true` for SSE chunks. |

Routing hints can be sent as headers. They are validated like the
[route request fields](#route-request-fields).

| Header | Equivalent field |
|---|---|
| `x-signet-agent-id` | `agentId` |
| `x-signet-task-class` | `taskClass` |
| `x-signet-privacy-tier` | `privacy` |
| `x-signet-operation` | `operation` |
| `x-signet-route-policy` | `explicitPolicy`; overrides a `policy:` model |
| `x-signet-explicit-target` | One target ref; overrides a target model |

**Response (non-streaming):** an OpenAI `chat.completion` object. `model` is
the chosen target ref. `usage` has `prompt_tokens`, `completion_tokens`, and
`total_tokens` when the provider reports usage. A `signet` field adds
`decision` and `attempts`.

**Streaming:** OpenAI-style `chat.completion.chunk` events, then
`data: [DONE]`. The first chunk carries `delta.role: "assistant"`. The last
chunk has `finish_reason` `stop`, `cancelled`, or `error`, and a `signet`
field with `decision` and `attempts` (plus `partialText`, and `error` on
failure). A client that reads too slowly can get an `overflow` event and a
closed stream without `[DONE]`; treat that as incomplete. The
`x-signet-request-id` header (`chatcmpl_<uuid>`) can be used
with `DELETE /api/inference/requests/:id`.

**Errors:** `400` for invalid fields or hints, `413` for oversized bodies or
messages, `429` at the concurrency limit, `502` when no target succeeds.

## Dashboard chat

The dashboard chat panel uses these routes. Chat runs as the `interactive`
workload with tools required; see
[Dashboard chat](/configuration/inference-routing/#dashboard-chat).

### GET /api/assistant/models

Models available for chat. Requires `recall`.

| Query | Description |
|---|---|
| `agentId` | Agent to list models for. Defaults to the credential's agent or the daemon's agent. |

**Response:** `{ "models": [{ "targetRef", "model", "name", "provider", "account" }] }`.
Only text models with tool use, on targets whose account credential resolves,
are listed. ACPX targets are not listed.

**Errors:** `403` if the caller cannot use the agent. `503` if inference is
unavailable or the model list fails.

### POST /api/assistant/chat

Run one chat turn and stream the reply. Requires `recall`. Body limit 96 KiB.

| Field | Type | Required | Notes |
|---|---|---|---|
| `requestId` | UUID | yes | New for each turn. |
| `conversationId` | UUID | yes | Same for every turn of a conversation. |
| `messages` | array | yes | 1 to 32 `{ role, content }` items. `role` is `user` or `assistant`; `content` is 1 to 16,000 characters; 64,000 characters total. The last message must be from the user. |
| `agentId` | string | no | Agent to chat as. |
| `selectedEntityId` | string | no | Entity selected in the dashboard. |
| `modelSelection` | object | no | `{ targetRef, model }` from `GET /api/assistant/models`. |

Without `modelSelection`, the interactive workload's routing applies. With it,
the pair must be in the current model list and be admitted by routing for this
request; otherwise the turn ends with an `error` event. The selection applies
to this request only and does not change config.

**Response:** an SSE stream of unnamed `data` events, each a JSON object with
a `type`:

| Type | Fields | Meaning |
|---|---|---|
| `delta` | `text` | Reply text. |
| `tool` | `name` | A tool started. |
| `retrieval` | `nodeIds`, `evidenceRefs` | Evidence retrieved by a tool. |
| `citation` | `sourceRef`, `excerpt` | A citable source. |
| `focus` | `entityId` | The model asked the dashboard to focus an entity. |
| `saved` | `messageIndex` | The current user message was saved as a memory. |
| `dream` | `passId` | A Dreaming pass was accepted; it may still be running. |
| `done` | `model` | The turn finished. |
| `error` | `message` | The turn failed. |

`done` or `error` ends the stream. The turn is limited to 90 seconds and 1 MiB
of output; a turn over the output limit is cancelled and the stream closes with
neither event. Disconnecting cancels the turn.

The model can read memory and the knowledge graph for the resolved agent, and
can call two write tools, both acting with the caller's credential:

- `remember_user_message` saves the current user message through
  `POST /api/memory/remember` with idempotency key
  `dashboard-chat:<requestId>:<messageIndex>`.
- `request_dreaming` saves the message the same way, then requests an
  incremental pass through `POST /api/dream/trigger`.

Neither write is undone if the turn is cancelled. Chat history is not stored
by this route.

Outside an organization, the daemon keeps the chat's model session for 15
minutes after the last turn, keyed by credential subject, agent, and
`conversationId`; a later turn sends only the new user message to it. The
daemon keeps at most three such sessions; while all three are held, a new
conversation gets an `error` event (`All routed agent targets failed.`). In a
claimed organization, every turn starts a new session from the request's
messages.

**Errors before the stream starts:** `400` for an invalid body, `403` if the
caller cannot use the agent, `429` at the concurrency limit, `503` if
inference is unavailable.
