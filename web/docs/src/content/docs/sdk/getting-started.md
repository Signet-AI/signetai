---
title: "SDK quickstart"
description: "Construct a Signet SDK client and make the first memory calls."
---

Install the package with `bun add @signetai/sdk` or `npm install @signetai/sdk`, and start the [daemon](/daemon/).

## Node and Bun

```typescript
import { createNodeClient, resolveTarget } from "@signetai/sdk/node";

const target = await resolveTarget({ harness: "my-harness" });
const signet = createNodeClient(target);

const saved = await signet.remember("The project uses Bun");
const found = await signet.recall("package manager", { limit: 5 });
console.log(found.results.map((row) => row.content));
```

`resolveTarget` picks the daemon URL and a credential from options, environment variables, saved connector settings for `harness`, and the stored login. With none of these set, it targets `http://127.0.0.1:3850`. Resolve once and reuse the client. See [Target resolution](/sdk/core-client/#target-resolution) for the precedence rules.

## Browser or embedded host

```typescript
import { SignetClient } from "@signetai/sdk";

const signet = new SignetClient({
  daemonUrl: window.location.origin,
  cookieAuth: true,
});

const found = await signet.recall("project context");
```

`cookieAuth: true` uses the browser's Signet session. A host that holds a bearer credential passes `credentialProvider: async () => token` instead.

## Next steps

See [Core client](/sdk/core-client/) for options, retries, deadlines, credentials, and durable delivery, and [Errors](/sdk/types-migration/#errors) for the error classes that methods reject with.
