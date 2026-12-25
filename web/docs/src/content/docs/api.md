---
title: "HTTP API"
description: "Signet daemon HTTP API overview: connection, conventions, errors, and the reference page index."
---

The Signet [daemon](/daemon/) serves a JSON HTTP API at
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
the daemon's OS user. Some organization host tasks work only through it. A
socket request without a credential acts as the host operator; one that
carries a credential acts as that user, and an invalid, expired, or revoked
credential returns `401`. See
[Organization API](/api/organization/#remote-features).

## Conventions

- Requests and responses are JSON unless a route says otherwise.
- Authenticated requests send `Authorization: Bearer <credential>`, or, for
  organization browser sessions, session cookies.
- Request bodies are limited to 10 MiB unless a route sets its own limit or
  streams its body. A larger body returns `413`.
- List routes take `limit` and `offset`, or a route-specific bounded limit.
  Out-of-range values return `400` or are clamped where noted.
- Send a request body with `Content-Type: application/json` unless the route
  documents another format. Another type returns `415` with
  `reason: "unsupported_media_type"`; malformed JSON returns `400` with
  `reason: "invalid_request"`.
- Errors are `{ "error": "human-readable message" }`. Many routes add a
  machine-readable `reason` or `code`, and some add fields such as `status`,
  `required`, `retryable`, or `missingCapabilities`.
- Many repair results, some hook results, and API key validation errors include
  an `outcome` object that says what happened, such as `completed`, `refused`,
  or `invalid`.
  See [Repair](/api/operations/#repair).

## Local workspace maintenance

`POST /api/maintenance/core` inspects, snapshots, and exports the workspace
database. It requires `admin` over a local connection. See
[Local core maintenance](/api/operations/#local-core-maintenance).

## Authentication

The daemon has three [auth modes](/auth/#modes), set in `agent.yaml`:

- `local`: no credential needed. The default for a single-user install.
- `team`: every protected request needs a credential. Open routes, such as
  health checks and sign-in, do not.
- `hybrid`: requests from localhost are trusted; other requests need a
  credential.

A request that needs a credential and has none gets `401` with
`reason: "missing_credential"`. A rejected credential gets `401` with a
`reason` such as `expired`, `revoked`, or `invalid_credential`. A credential without a
route's permission gets `403` with `reason: "permission"`. `required` names the
missing permission or describes what the request needs.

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
| `410` | The route or option is retired. |
| `413` | Request body or result too large. |
| `415` | The request body has an unsupported content type. |
| `429` | Rate limit, or a repair cooldown or budget. See [Rate limits](/auth/#rate-limits). |
| `503` | Busy, starting, shutting down, or the database owner is unavailable. See below. |

### Busy responses

Four routes limit how many requests run at once:

- `POST /api/hooks/user-prompt-submit`
- `POST /api/memory/remember`
- `POST /api/hooks/stop`
- `/mcp`

A request that waits too long for a slot returns `503` with a `Retry-After`
header. The hook and capture routes return `reason: "admission"`, for example:

```json
{ "error": "Too many concurrent memory captures (max 8); retry shortly", "reason": "admission" }
```

`/mcp` returns a JSON-RPC error with `reason: "admission"`; see
[`ALL /mcp`](/api/telemetry-logs/#all-mcp). The capture or hook did not run.
Retry it if it must be delivered.

### Other 503 responses

| Body | Meaning |
|---|---|
| `{ "error": "server initializing" }` | The daemon is still starting. |
| `{ "error": "shutting down" }` | The daemon is stopping. Health routes still answer. |
| `{ "error", "repairGuidance" }` | Writes are blocked by [migration verification](/diagnostics/#database-integrity-checks). Follow `repairGuidance`. Applies to every method except `GET`, `HEAD`, and `OPTIONS`. |
| `reason: "organization_requires_team_mode"` | The workspace is an organization but the daemon is not in `team` mode. Health routes still answer. |
| `{ "error", "code", "retryable" }` with `Retry-After: 1` | The database owner is unavailable, for example busy, starting, or over its queue limit. `code` names the condition. Retry when `retryable` is `true`. |

When a hook session-start, stop, or session-end request cannot be written, it
returns `503` with `retryable: true` and `Retry-After: 1`. A write that was
already sent before a `503` may or may not have completed.

### Stale owner epoch

If another daemon takes over the workspace, this daemon can no longer write.
Requests that need the database can return:

```json
{ "error": "another owner took over this workspace", "code": "STALE_EPOCH" }
```

`GET /health` reports `dbOwner.state: "retired"` and
`dbOwner.staleEpoch: true`. Do not retry. Stop whichever daemon should not own
the workspace, then restart the one that should.

## Reference pages

| Page | Contents |
|---|---|
| [Health and status](/api/health-status/) | Health, status, and runtime feature endpoints. |
| [Inference](/api/inference/) | Inference routing, execution, streaming, and OpenAI-compatible gateway endpoints. |
| [Core configuration](/api/core-configuration/) | Auth, config, and identity endpoints. |
| [Organization](/api/organization/) | Organization mode: sign-in, people, teams, agents, classifications, settings, and operator tasks. |
| [Memory](/api/memory/) | Create, retrieve, revise, recall, and embed memories. |
| [Documents and sources](/api/documents-sources/) | Document ingestion, source connections, file imports, and durable transcript imports. |
| [Runtime extensions](/api/runtime-extensions/) | Retired connector, agent, skill, marketplace review, harness, GraphIQ, plugin, and secret endpoints. |
| [Sessions and hooks](/api/sessions-hooks/) | Harness hook and session lifecycle endpoints. |
| [Operations](/api/operations/) | Git sync, updates, diagnostics, repair, and pipeline operation endpoints. |
| [Knowledge and ontology](/api/knowledge-ontology/) | Knowledge navigation, ontology proposal, Dreaming, and checkpoint endpoints. |
| [Telemetry and logs](/api/telemetry-logs/) | Analytics, telemetry, log, and MCP endpoints. |
