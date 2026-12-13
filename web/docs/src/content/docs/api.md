---
title: "HTTP API"
description: "Signet daemon HTTP API overview: connection, conventions, errors, and the reference page index."
---

The Signet [Daemon](/daemon/) serves a JSON HTTP API at
`http://localhost:3850` by default. The CLI, dashboard, SDK, MCP server, and
harness connectors all use it.

> Path note: `$SIGNET_WORKSPACE` means your active Signet workspace path.
> Default is `~/.agents`, configurable via `signet workspace set <path>`.

## Connection

```
Base URL: http://localhost:3850
```

The port, the host clients call, and the address the daemon binds are set by
`SIGNET_PORT`, `SIGNET_HOST`, and `SIGNET_BIND`. See
[Environment variables](/configuration/environment/). `GET /health` reports
the addresses the daemon actually bound in `binding`; see
[Health and status](/api/health-status/#get-health).

On Unix, the daemon also serves the same routes on a private socket owned by
the daemon's OS user. Some organization host tasks work only through it. See
[Organization API](/api/organization/#remote-features).

## Conventions

- Requests and responses are JSON unless a route says otherwise.
- Authenticated requests send `Authorization: Bearer <credential>`, or, for
  organization browser sessions, session cookies.
- List routes take `limit` and `offset`, or a route-specific bounded limit.
  Out-of-range values return `400` or are clamped where noted.
- Errors are `{ "error": "human-readable message" }`. Some routes add fields
  such as `reason`, `status`, `code`, or `missingCapabilities`.

## Local workspace maintenance

`POST /api/maintenance/core` runs allowlisted typed inspections, snapshots, exports, and internal CLI telemetry through the existing DB owner. It cannot migrate a live workspace. It requires local transport and administrator authorization; a claimed organization also requires its owner. Export concurrency limits return retryable `429` with `Retry-After`. Request and response shapes, snapshot release, deadlines, and errors are documented in [Local core maintenance](/api/route-inventory/#local-core-maintenance).

## Authentication

The daemon has three [auth modes](/auth/#modes), set in `agent.yaml`:

- `local`: no credential needed. The default for a single-user install.
- `team`: every protected request needs a credential. Open routes, such as
  health checks and sign-in, do not.
- `hybrid`: requests from localhost are trusted; other requests need a
  credential.

Sign-in, token, and API key routes are in
[Core configuration](/api/core-configuration/#auth). Roles, permissions, and
rate limits are in [Authentication](/auth/#roles-and-scopes). Organization
sign-in, people, teams, and classifications are in the
[Organization API](/api/organization/).

## Status codes

| Status | Meaning |
|---|---|
| `400` | Invalid request body or parameters. |
| `401` | Missing or invalid credential. |
| `403` | The credential lacks a permission, or the route is not allowed for it. |
| `404` | Not found, or not visible to this credential. |
| `409` | Version conflict or invalid state. |
| `429` | Rate limit. See [Rate limits](/auth/#rate-limits). |
| `503` | Busy, starting, or blocked by the kill switch. Retry after `Retry-After`. |

### Busy responses

Prompt submission (`/api/hooks/user-prompt-submit`), memory capture
(`/api/memory/remember`), stop hooks (`/api/hooks/stop`), and MCP (`/mcp`) each
run at most eight requests at once. Up to 64 more wait for at most two seconds,
taking turns across callers.

When a request cannot get a slot, the hook and capture routes return `503` with
`{ "error": "...", "reason": "admission" }`, and MCP returns its JSON-RPC
error with `reason: "admission"`. All include `Retry-After` (1 to 30 seconds).
The capture or hook did not run; retry it if it must be delivered.

When the database owner is unavailable, routes return `503` with
`Retry-After: 1`. Hook session-start, stop, and session-end responses add
`retryable: true` and the owner `code`. A write that was already sent may or
may not have completed.

If another owner takes over the workspace, writes return `503` with
`code: "STALE_EPOCH"`. Health then reports `dbOwner.state: "retired"`, not an
integrity failure. Reads, including recall, keep working until the retired
owner exits; after that, routes return `503`. The daemon does not take
ownership back on its own; resolve ownership before restarting it.

## Reference pages

| Page | Contents |
|---|---|
| [Health and status](/api/health-status/) | Health, status, and runtime feature routes. |
| [Inference](/api/inference/) | Inference routing, execution, streaming, and the OpenAI-compatible gateway. |
| [Core configuration](/api/core-configuration/) | Auth, config, and identity routes. |
| [Organization](/api/organization/) | Organization sign-in, people, teams, agents, classifications, settings, and operator routes. |
| [Memory](/api/memory/) | Memory, embedding, recall, and similarity routes. |
| [Documents and sources](/api/documents-sources/) | Document ingestion and source-backed recall. |
| [Runtime extensions](/api/runtime-extensions/) | Connectors, agents, skills, harnesses, plugins, and secrets. |
| [Sessions and hooks](/api/sessions-hooks/) | Harness hooks, session lifecycle, and transcripts. |
| [Operations](/api/operations/) | Git sync, updates, diagnostics, repair, and pipeline operations. |
| [Knowledge and ontology](/api/knowledge-ontology/) | Knowledge navigation, ontology proposals, Dreaming, and checkpoints. |
| [Telemetry and logs](/api/telemetry-logs/) | Analytics, telemetry, logs, and MCP. |
| [Additional route inventory](/api/route-inventory/) | Support, dashboard, repair, marketplace, and runtime routes not covered elsewhere. |

## Maintenance

When you add or change a daemon route, update the matching page under
`web/docs/src/content/docs/api/` and run `bun scripts/doc-drift.ts --markdown`
from the repository root. It reports routes missing from these pages.
