---
title: "SDK integrations"
description: "React hooks, Vercel AI SDK and OpenAI tool adapters, and lifecycle hook methods."
---

## React

`@signetai/sdk/react` exports `SignetProvider`, `useSignet`, `useMemorySearch`, and `useMemory`. It needs React 18 or later.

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

Passing `null` as the query or ID skips the request and resets the state.

## Vercel AI SDK and OpenAI tools

Both adapters expose four tools that call the client:

| Tool | Client call | Arguments |
|---|---|---|
| `memory_search` | `recall` with `recallSurface: "tool_call"` | `query` (required), `limit`, `type`, `aggregate`, `aggregateBudget`, `saveAggregate`, `sessionKey`, `agentId`, `includeRecalled` |
| `memory_store` | `remember` | `content` (required), `type`, `importance` |
| `memory_modify` | `modifyMemory` | `id` and `reason` (required), `content`, `ifVersion` |
| `memory_forget` | `forgetMemory` | `id` and `reason` (required) |

### Vercel AI SDK

`memoryTools(client)` from `@signetai/sdk/ai-sdk` resolves to an object keyed by tool name. Each tool has `description`, `parameters` (a zod schema), and `execute`. `zod` must be installed.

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

`executeMemoryTool` throws `SignetError` with code `invalid_args` for invalid arguments and `unknown_tool` for any other tool name.

## Lifecycle hooks

These methods call the `/api/hooks/*` routes that harness connectors use. Request and response fields are documented in [Sessions and hooks API](/api/sessions-hooks/).

| Method | Route | SDK parameters |
|---|---|---|
| `sessionStart(opts)` | `POST /api/hooks/session-start` | `sessionKey` and `harness` (required), `project`, `runtimePath` |
| `userPromptSubmit(opts)` | `POST /api/hooks/user-prompt-submit` | `sessionKey`, `harness`, and `prompt` (required), `project` |
| `sessionEnd(opts)` | `POST /api/hooks/session-end` | `sessionKey` and `harness` (required), `project`, `transcript`, `transcriptPath`, `sessionId`, `agentId`, `capturedAt`, `reason` |
| `sessionEndFireAndForget(opts)` | `POST /api/hooks/session-end` | Same fields plus `summary`, `cwd`, and `runtimePath`. Always pass `sessionKey` and `harness`. Returns nothing and discards errors. |
| `hookRemember(opts)` | `POST /api/hooks/remember` | `content` and `harness` (required), `type`, `importance`, `tags`, `who`, `sessionKey`, `runtimePath` |
| `hookRecall(opts)` | `POST /api/hooks/recall` | `query` and `harness` (required), `keywordQuery`, `limit`, `project`, `type`, `tags`, `who`, `since`, `until`, `time`, `expand`, `sessionKey`, `agentId`, `includeRecalled`, `runtimePath` |
| `checkpointExtract(opts)` | `POST /api/hooks/session-checkpoint-extract` | `harness` and `sessionKey` (required), `agentId`, `project`, `transcript`, `transcriptPath`, `transcriptUpload`, `runtimePath` |
| `preCompaction(opts)` | `POST /api/hooks/pre-compaction` | `sessionKey` and `harness` (required), `agentId`, `project`, `sessionContext`, `messageCount`, `transcript`, `transcriptPath`, `transcriptUpload`, `runtimePath` |
| `compactionComplete(opts)` | `POST /api/hooks/compaction-complete` | `sessionKey`, `harness`, and `summary` (required), `project` |
| `getSynthesisConfig()` | `GET /api/hooks/synthesis/config` | none |
| `requestSynthesis()` | `POST /api/hooks/synthesis` | none |

`compactionComplete` can resolve without saving, for example for a bypassed session. A saved summary has a non-null `memoryId`; a refused one has `success: false` and an `outcome` with the reason.

`checkpointExtract` and `preCompaction` accept `transcriptUpload: { uploadId }` in place of inline transcript text. The `transcriptCaptureJobId` they return identifies a queued transcript capture, not a finished one.

With a `NodeTransport`, `sessionEnd`, `checkpointExtract`, and `preCompaction` go through the durable outbox, and large transcripts are uploaded in chunks. See [Durable hook delivery](/sdk/core-client/#durable-hook-delivery).

`getSynthesisConfig` returns `{ timeout, maxTokens, idleGapMinutes }`. `requestSynthesis` returns `{ harness, model, prompt, fileCount, indexBlock }`.

`requestSynthesis` renders the `MEMORY.md` projection. It does not write `MEMORY.md` or start Dreaming; to request a Dreaming pass, call [`POST /api/dream/trigger`](/api/knowledge-ontology/#post-apidreamtrigger).
