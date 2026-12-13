---
title: "SDK"
description: "Typed TypeScript client for the Signet daemon HTTP API."
---

The Signet SDK is a typed HTTP client for the Signet daemon. The root entry runs in browsers and does not import Node built-ins. The `node` entry adds target resolution, credential storage, login refresh, and durable session-end delivery.

## Package

The workspace package is `@signet/sdk`. Release staging publishes it to npm as `@signetai/sdk` and rewrites the imports inside the published files to that name. The examples in this section use the published name.

:::caution
When this page was last checked, the public npm registry did not serve `@signetai/sdk`, while other `@signetai/*` packages were published. Run `npm view @signetai/sdk version` before you add the dependency. Inside the Signet monorepo, depend on the `@signet/sdk` workspace package instead.
:::

```bash
bun add @signetai/sdk
# or
npm install @signetai/sdk
```

The package is ESM only. Optional peer dependencies: `react` 18 or later for the `react` entry, and `zod` 3 or later for the `ai-sdk` entry.

## Entry points

| Import | Contents |
|---|---|
| `@signetai/sdk` | `SignetClient` (also exported as `SignetSDK` and `Signet`), `SignetTransport`, error classes, response types |
| `@signetai/sdk/node` | `resolveTarget`, `createNodeClient`, `NodeTransport`, `ConnectorRegistry`, key-file helpers, `LoginStore`, `DurableOutbox` |
| `@signetai/sdk/react` | `SignetProvider`, `useSignet`, `useMemorySearch`, `useMemory` |
| `@signetai/sdk/ai-sdk` | `memoryTools`, `getMemoryContext` |
| `@signetai/sdk/openai` | `memoryToolDefinitions`, `executeMemoryTool` |

## In this section

- [SDK quickstart](/sdk/getting-started/): construct a client and make the first memory calls.
- [Core client](/sdk/core-client/): client options, request control, retries, Node target resolution, credentials, durable delivery, and the memory, document, session, secret, and token methods.
- [SDK integrations](/sdk/integrations/): React, Vercel AI SDK, OpenAI tools, lifecycle hooks, and document connectors.
- [Operations SDK](/sdk/operations/): plugins, skills, analytics, telemetry, diagnostics, repair, embeddings, configuration, harnesses, and git sync.
- [Knowledge and agents](/sdk/knowledge-agents/): knowledge graph, cross-agent presence and messages, and the board.
- [Helpers, types, and migration](/sdk/types-migration/): helper methods, errors, exported types, and upgrade notes.

Request and response schemas for the routes behind each method are on the [HTTP API](/api/) pages.
