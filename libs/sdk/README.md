# Signet SDK

The SDK is the typed TypeScript HTTP client for the Signet daemon. Its public
name is `@signetai/sdk`; inside this repository the workspace package is
`@signet/sdk`.

> [!CAUTION]
> `@signetai/sdk` is not published to npm yet
> ([#2460](https://github.com/Signet-AI/signetai/issues/2460)). Use it from a
> checkout of this repository for now.

| Entry | Contents |
|---|---|
| `@signetai/sdk` | `SignetClient`, errors, and public types. Browser-safe: no Node imports. |
| `@signetai/sdk/node` | `resolveTarget`, `NodeTransport`, `createNodeClient`, connector registry, login store, and durable outbox |
| `@signetai/sdk/react` | React provider and memory hooks |
| `@signetai/sdk/ai-sdk` | Vercel AI SDK adapters |
| `@signetai/sdk/openai` | OpenAI function-tool adapters |

```typescript
import { createNodeClient, resolveTarget } from "@signetai/sdk/node";

const target = await resolveTarget({ harness: "hermes", env: process.env });
const signet = createNodeClient(target);
const results = await signet.recall("deployment preferences", { limit: 5 });
```

Inside the repository, import from `@signet/sdk` instead.

## Build and test

From the repository root:

```bash
bun install
bun run build:core
bun run --filter '@signet/sdk' build
bun run --filter '@signet/sdk' test
```

`build` bundles `src/` into `dist/` and emits type declarations. The SDK
depends on `@signet/core`, so build core first.

## Documentation

The docs site owns the SDK reference:

- [SDK overview](https://docs.signetai.sh/sdk/)
- [SDK quickstart](https://docs.signetai.sh/sdk/getting-started/)
- [Core client](https://docs.signetai.sh/sdk/core-client/): target resolution,
  credential precedence, login storage and refresh, retries, deadlines, and
  durable session-end delivery
- [Helpers, types, and migration](https://docs.signetai.sh/sdk/types-migration/):
  errors and exported types

## Python mirror

The Hermes Agent plugin carries a standard-library Python port of the
connector registry, key files, outbox layout, and transport in
`integrations/hermes-agent/connector/hermes-plugin/signet_transport.py`. Run its
tests from the repository root:

```bash
python3 -m unittest discover -s integrations/hermes-agent/connector/hermes-plugin -p test_signet_transport.py
```
