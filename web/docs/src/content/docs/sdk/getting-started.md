---
title: "SDK quickstart"
description: "Construct a Signet SDK client and make the first memory calls."
---

## Node and Bun

```typescript
import { createNodeClient, resolveTarget } from "@signetai/sdk/node";

const target = await resolveTarget({ harness: "my-harness" });
const signet = createNodeClient(target);

const saved = await signet.remember("The project uses Bun");
const found = await signet.recall("package manager", { limit: 5 });
console.log(found.results.map((row) => row.content));
```

`resolveTarget` picks the daemon URL and a credential from options, environment variables, the connector registry entry for `harness`, and the stored login for that origin. With none of these set, it targets `http://127.0.0.1:3850` and uses a stored login for that origin if one exists. It does not probe the daemon or fall back to a different one. Resolve once and reuse the client. See [Target resolution](/sdk/core-client/#target-resolution) for the precedence rules.

## Browser or embedded host

```typescript
import { SignetClient } from "@signetai/sdk";

const signet = new SignetClient({
  daemonUrl: window.location.origin,
  cookieAuth: true,
});

const controller = new AbortController();
const found = await signet.recall("project context", undefined, {
  deadline: Date.now() + 5000,
  signal: controller.signal,
});
```

The root constructor needs `daemonUrl` or a `transport`; without either it throws `TypeError`. `cookieAuth: true` sends the browser session cookie and CSRF header. A host that holds a bearer credential passes `credentialProvider: async () => token` instead.

## Next steps

Methods return promises and accept an optional final request-control argument. Most reject with an SDK error class; `sessionEndFireAndForget` returns nothing and discards errors, and the `OrThrow` helpers and the removed predictor methods reject with a plain `Error`. See [Core client](/sdk/core-client/) for options, retries, deadlines, credentials, and durable delivery, and [Errors](/sdk/types-migration/#errors) for the error classes.
