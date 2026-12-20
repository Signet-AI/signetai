---
title: "SDK integrations"
description: "React hooks, Vercel AI SDK and OpenAI tool adapters, lifecycle hook methods, and document connectors."
---

## React

`@signetai/sdk/react` exports `SignetProvider`, `useSignet`, `useMemorySearch`, and `useMemory`. It needs `react` 18 or later.

```tsx
import { SignetProvider, useMemorySearch } from "@signetai/sdk/react";

const config = { daemonUrl: "http://127.0.0.1:3850" };

function Preferences() {
  const { data, loading, error } = useMemorySearch("user preferences", { limit: 5, type: "preference" });
  if (loading) return <p>Loading…</p>;
  if (error) return <p>{error.message}</p>;
  return <ul>{data?.map((memory) => <li key={memory.id}>{memory.content}</li>)}</ul>;
}

export function App() {
  return (
    <SignetProvider config={config}>
      <Preferences />
    </SignetProvider>
  );
}
```

| Export | Behavior |
|---|---|
| `SignetProvider({ client?, config?, children })` | Uses `client`, or builds a `SignetClient` from `config`. Calls `health()` on mount. A new `config` object builds a new client, so keep it stable. |
| `useSignet()` | Returns `{ client, connected, error }`. Throws outside a `SignetProvider`. |
| `useMemorySearch(query, { limit?, type?, aggregate?, aggregateBudget?, saveAggregate? })` | Calls `recall` and returns `{ data, loading, error }`, where `data` is the `results` array. |
| `useMemory(id)` | Calls `getMemory` and returns `{ data, loading, error }`. |

Passing `null` as the query or ID skips the request and resets the state. When inputs change, the hooks ignore the result of the earlier request; they do not cancel it.

## Vercel AI SDK and OpenAI tools

Both adapters expose four tools that call the client:

| Tool | Client call | Arguments |
|---|---|---|
| `memory_search` | `recall` with `recallSurface: "tool_call"` | `query` (required), `limit`, `type`, `aggregate`, `aggregateBudget`, `saveAggregate`, `sessionKey`, `agentId`, `includeRecalled` |
| `memory_store` | `remember` | `content` (required), `type`, `importance` |
| `memory_modify` | `modifyMemory` | `id` and `reason` (required), `content`, `ifVersion` |
| `memory_forget` | `forgetMemory` | `id` and `reason` (required) |

Arguments are camelCase because they map to the TypeScript client, not to the raw daemon request body.

### Vercel AI SDK

`memoryTools(client)` from `@signetai/sdk/ai-sdk` resolves to an object keyed by tool name. Each tool has `description`, `parameters` (a zod schema), and `execute`. It imports `zod` at call time, so `zod` must be installed.

```typescript
import { SignetClient } from "@signetai/sdk";
import { getMemoryContext, memoryTools } from "@signetai/sdk/ai-sdk";

const client = new SignetClient({ daemonUrl: "http://127.0.0.1:3850" });
const tools = await memoryTools(client);
const context = await getMemoryContext(client, "What editor does the user prefer?", { limit: 5 });
```

`getMemoryContext(client, message, { limit?, minScore? })` recalls up to `limit` memories (default 5) and returns them as a `## Relevant Memories` Markdown list, or an empty string when nothing matches.

### OpenAI function calling

`memoryToolDefinitions()` from `@signetai/sdk/openai` returns the four tools as `{ type: "function", function: { name, description, parameters } }` objects with JSON Schema parameters. `executeMemoryTool(client, name, args)` runs one tool call with already parsed arguments and returns the client result.

```typescript
import { executeMemoryTool, memoryToolDefinitions } from "@signetai/sdk/openai";

const tools = memoryToolDefinitions();
// After the model returns a tool call:
const output = await executeMemoryTool(client, call.function.name, JSON.parse(call.function.arguments));
```

`executeMemoryTool` throws `SignetError` with code `invalid_args` when most arguments have the wrong type, and with code `unknown_tool` for any other tool name. `memory_search` ignores an `includeRecalled` value other than `true`.

## Lifecycle hooks

These methods call the `/api/hooks/*` routes that harness connectors use. Request and response fields are documented in [Sessions and hooks API](/api/sessions-hooks/).

| Method | Route | SDK parameters |
|---|---|---|
| `sessionStart(opts)` | `POST /api/hooks/session-start` | `sessionKey` (required), `harness`, `project`, `runtimePath` |
| `userPromptSubmit(opts)` | `POST /api/hooks/user-prompt-submit` | `sessionKey` (required), `prompt` (required), `project` |
| `sessionEnd(opts)` | `POST /api/hooks/session-end` | `sessionKey` (required), `harness` (required), `project`, `transcript`, `transcriptPath`, `sessionId`, `agentId`, `capturedAt`, `reason` |
| `sessionEndFireAndForget(opts)` | `POST /api/hooks/session-end` | Same fields, all optional. Returns nothing and discards errors. |
| `hookRemember(opts)` | `POST /api/hooks/remember` | `content` (required), `type`, `importance`, `tags`, `who`, `sessionKey`, `runtimePath` |
| `hookRecall(opts)` | `POST /api/hooks/recall` | `query` (required), `keywordQuery`, `limit`, `project`, `type`, `tags`, `who`, `since`, `until`, `time`, `expand`, `sessionKey`, `agentId`, `includeRecalled`, `runtimePath` |
| `checkpointExtract(opts)` | `POST /api/hooks/session-checkpoint-extract` | `harness` and `sessionKey` (required), `agentId`, `project`, `transcript`, `transcriptPath`, `transcriptUpload`, `runtimePath` |
| `preCompaction(opts)` | `POST /api/hooks/pre-compaction` | `sessionKey` (required), `harness`, `agentId`, `project`, `sessionContext`, `messageCount`, `transcript`, `transcriptPath`, `transcriptUpload`, `runtimePath`, `context` |
| `compactionComplete(opts)` | `POST /api/hooks/compaction-complete` | `sessionKey` (required), `summary` (required), `project` |
| `getSynthesisConfig()` | `GET /api/hooks/synthesis/config` | none |
| `requestSynthesis({ project?, force? })` | `POST /api/hooks/synthesis` | `project`, `force` |

`rememberHook` and `recallHook` are aliases of `hookRemember` and `hookRecall`.

The daemon requires `harness` on every hook route above except the synthesis routes. `sessionEnd` and `checkpointExtract` require it in the SDK types, and `sessionStart` and `preCompaction` accept it as optional. `hookRemember`, `hookRecall`, `userPromptSubmit`, and `compactionComplete` have no `harness` field, so a call written to those types gets HTTP 400. `userPromptSubmit` also sends `prompt`, while the daemon reads `userMessage` or `userPrompt` ([#2458](https://github.com/Signet-AI/signetai/issues/2458)). The daemon ignores the `context` field of `preCompaction`; send `sessionContext` instead.

`sessionEnd` takes no `summary` field. `checkpointExtract` and `preCompaction` accept `transcriptUpload: { uploadId }` in place of inline transcript text. The `transcriptCaptureJobId` they return identifies a queued transcript capture, not a finished one.

With a `NodeTransport`, `sessionEnd`, `checkpointExtract`, and `preCompaction` go through the durable outbox, and large transcripts are uploaded in chunks. See [Durable hook delivery](/sdk/core-client/#durable-hook-delivery).

`requestSynthesis` asks the daemon to run MEMORY.md synthesis and returns `{ message, triggered }`. It does not accept generated MEMORY.md content.

## Connectors

These methods manage document-source connectors. Requests other than GET require the `admin` permission.

```typescript
const created = await client.createConnector({
  provider: "filesystem",
  displayName: "Project notes",
  settings: { rootPath: "/workspace/notes" },
});

await client.syncConnector(created.id);
const health = await client.getConnectorHealth(created.id);
```

| Method | Route | Result |
|---|---|---|
| `listConnectors()` | `GET /api/connectors` | `{ connectors, count }` |
| `createConnector({ provider, displayName?, settings? })` | `POST /api/connectors` | `{ id }` (HTTP 201) |
| `getConnector(id)` | `GET /api/connectors/:id` | `ConnectorRecord` |
| `syncConnector(id)` | `POST /api/connectors/:id/sync` | `{ status: "syncing", message? }` |
| `fullSyncConnector(id)` | `POST /api/connectors/:id/sync/full?confirm=true` | `{ status: "syncing", message? }` |
| `resyncAllConnectors()` | `POST /api/connectors/resync` | `{ status, total, started, alreadySyncing, unsupported, failed }` |
| `deleteConnector(id, { cascade? })` | `DELETE /api/connectors/:id` | `{ deleted }` |
| `getConnectorHealth(id)` | `GET /api/connectors/:id/health` | `ConnectorHealthResponse` |

`provider` must be `filesystem`, `github-docs`, or `gdrive`, and `displayName` defaults to the provider name. Only `filesystem` connectors sync; `syncConnector` and `fullSyncConnector` return HTTP 501 for the other providers. A filesystem connector created with `createConnector` currently fails the first sync that writes a file with `connector_agent_required`, even when `settings.agentId` is set; `getConnectorHealth` then reports `status: "error"` ([#2462](https://github.com/Signet-AI/signetai/issues/2462)). Sync runs in the background: the call returns when the sync starts, and a call while a sync is running returns `message: "Already syncing"`. With `cascade: true`, `deleteConnector` also marks as deleted every document whose `source_url` starts with the connector's `settings.rootPath`. The prefix match ignores ASCII letter case, so it can include documents under a sibling path, a path that differs only in letter case, or another connector ([#2465](https://github.com/Signet-AI/signetai/issues/2465)). See [Connectors](/connectors/) for provider settings.
