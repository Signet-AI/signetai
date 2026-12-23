---
title: "Core configuration API"
description: "Auth, config, and identity endpoints."
---

Auth, config, and identity endpoints.

[Back to HTTP API overview](/api/).

## Auth

This section covers `local`, `hybrid`, and unclaimed `team` mode. After an
organization is claimed, `/api/auth/*` routes behave as described in
[Organization API](/api/organization/#sign-in-and-sessions). Roles,
permissions, scopes, and rate limits are defined in
[Authentication](/auth/#roles-and-scopes).

| Method | Path | Access |
|---|---|---|
| GET | `/api/auth/whoami` | Open |
| GET | `/api/auth/methods` | Open |
| POST | `/api/auth/login` | Open |
| POST | `/api/auth/session` | Any accepted credential |
| POST | `/api/auth/handoff` | Any accepted credential |
| POST | `/api/auth/handoff/redeem` | Open |
| POST | `/api/auth/token` | `admin` |
| GET | `/api/auth/api-keys` | `admin` |
| POST | `/api/auth/api-keys` | `admin` |
| DELETE | `/api/auth/api-keys/:id` | `admin` |
| GET | `/api/auth/sso/start` | Open. Returns `501`. |
| GET | `/api/auth/sso/callback` | Open. Returns `501`. |
| GET | `/api/auth/saml/start` | Open. Returns `501`. |
| POST | `/api/auth/saml/acs` | Open. Returns `501`. |

Signed tokens and session tokens are not JWTs. Treat them as opaque strings
and send them as `Authorization: Bearer <token>`.

Routes that take `admin` count against the `admin` rate limiter. Login and
handoff redemption count against the `login` limiter. See
[Rate limits](/auth/#rate-limits). `POST /api/auth/login`,
`POST /api/auth/session`, and `POST /api/auth/handoff/redeem` are also limited
to 20 requests per minute for each route and client address. A limited request
gets `429` with `Retry-After`.

### GET /api/auth/whoami

Returns the identity of the request's credential and what it may do. The route
is open. When an `Authorization` header is present and the mode is not `local`,
the daemon verifies the signed token or API key the same way protected routes
do. Other open routes, such as `/health` and `/api/mode`, do not look up API
keys.

**Response fields**

| Field | Type | Meaning |
|---|---|---|
| `authenticated` | boolean | `true` when a credential was presented and accepted. Always `false` in `local` mode. |
| `trustedLocal` | boolean | `true` for a loopback request in `hybrid` mode without an accepted credential. |
| `effectiveAccess` | boolean | `true` when this request has access: `local` mode, a trusted loopback request, or an accepted credential. |
| `accessMode` | string | `open` (`local` mode or trusted loopback), `authenticated`, or `none`. |
| `claims` | object or `null` | The accepted credential's `sub`, `name` (when set), `role`, `scope`, `iat`, `exp`, and `permissions` (when the credential carries a list). `null` in `local` mode or without an accepted credential. |
| `error` | string or `null` | Why a presented credential was rejected, for example `token expired`, `invalid api key`, `api key revoked`, `api key expired`, or `credential could not be verified`. `null` when none was presented, it was accepted, or `trustedLocal` is `true`. |
| `permissions` | string[] | Permissions the daemon's policy grants this request: every permission in `local` mode or for a trusted loopback request, otherwise those that both the role and the credential's permission list allow. The daemon still checks each route. |
| `mode` | string | `local`, `hybrid`, or `team`. |
| `providers` | object[] | The `providers` list from [`GET /api/auth/methods`](#get-apiauthmethods) in `local` and `hybrid` mode. |
| `organization`, `user` | `null` | Present outside `local` mode. Filled only after an organization is claimed. |
| `credential` | object or `null` | Present outside `local` mode. `{ kind, id }`, where `kind` is `token`, `api_key`, or `local`. |
| `agents` | object | Present outside `local` mode. `{ "defaultRead": "default", "defaultWrite": "default" }`. |
| `hybridProxyDetected` | boolean | Present outside `local` mode. `true` after the daemon has seen a request with forwarding headers. |

`claims.name` is the API key's name, or the username for password sign-in.

```json
{
  "authenticated": true,
  "trustedLocal": false,
  "effectiveAccess": true,
  "accessMode": "authenticated",
  "organization": null,
  "user": null,
  "credential": { "kind": "api_key", "id": "key_abc123" },
  "agents": { "defaultRead": "default", "defaultWrite": "default" },
  "hybridProxyDetected": false,
  "claims": {
    "sub": "api-key:key_abc123",
    "name": "ci-runner",
    "role": "operator",
    "scope": { "project": "my-project" },
    "iat": 1740000000,
    "exp": 2147483647
  },
  "error": null,
  "permissions": ["remember", "recall", "modify", "forget", "recover", "documents", "connectors", "diagnostics", "analytics"],
  "mode": "team",
  "providers": [
    { "id": "password", "type": "password", "enabled": true, "username": "admin" },
    { "id": "sso", "type": "oidc", "enabled": false, "startPath": "/api/auth/sso/start" },
    { "id": "saml", "type": "saml", "enabled": false, "startPath": "/api/auth/saml/start" }
  ]
}
```

On an unclaimed `team` daemon, a non-admin credential without a scope gets
`401 empty_scope` here too, unless it is an API key that existed before the
organization upgrade. See [`POST /api/auth/api-keys`](#post-apiauthapi-keys).

Profile, preference, connector key, device, session-list, and invitation
routes exist only in an organization. See
[Organization API](/api/organization/#sign-in-and-sessions).

### GET /api/auth/methods

Open. Lists the dashboard sign-in providers.

In `local` and `hybrid` mode the response is:

```json
{
  "mode": "hybrid",
  "providers": [
    { "id": "password", "type": "password", "enabled": true, "username": "admin" },
    { "id": "sso", "type": "oidc", "enabled": false, "startPath": "/api/auth/sso/start" },
    { "id": "saml", "type": "saml", "enabled": false, "startPath": "/api/auth/saml/start" }
  ]
}
```

The `password` provider is enabled when `SIGNET_ADMIN_PASSWORD`,
`SIGNET_ADMIN_PASSWORD_HASH`, or `auth.login.password.passwordHash` is set.
`username` is `SIGNET_ADMIN_USERNAME` or `auth.login.password.username`. See
[Password login configuration](/auth/#password-login-configuration). The `sso`
and `saml` entries are always disabled.

In `team` mode, claimed or not, the route returns the organization shape
`{ mode, organization: { name, claimed }, providers }` described in
[Organization API](/api/organization/#sign-in-and-sessions).

### POST /api/auth/login

Open. Exchanges the configured admin username and password for an admin
session token.

**Request body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `username` | string | yes | 1 to 128 characters. |
| `password` | string | yes | 1 to 1024 characters. |

**Response**

```json
{
  "token": "<token>",
  "expiresAt": "2026-02-22T10:00:00.000Z",
  "role": "admin",
  "username": "admin"
}
```

The token has role `admin`, subject `dashboard:admin`, no scope, and lasts
`auth.sessionTokenTtlSeconds` (default 86400).

**Errors**

| Status | When |
|---|---|
| `400` | The body is not a JSON object; `username` or `password` is missing, empty, or too long; or the daemon is in `local` mode (`auth secret not available`). |
| `401` | Wrong username or password. |
| `429` | Rate limited. Attempts count per username and client address, including failed ones. |
| `503` | Password login is not configured. |

### POST /api/auth/session

Exchanges the request's credential, a signed token or an API key, for a
session token. The session copies the credential's `sub`, `name`, `role`,
`scope`, and `permissions`. It expires after `auth.sessionTokenTtlSeconds` or
when the presented credential expires, whichever is first. The dashboard uses
this route so the browser holds a session instead of an API key. The body is
ignored.

**Response**

```json
{
  "token": "<token>",
  "expiresAt": "2026-02-22T10:00:00.000Z",
  "role": "agent",
  "sub": "api-key:key_abc123",
  "name": "work laptop pi"
}
```

`name` falls back to `sub` when the credential has no name.

Returns `401` when no accepted credential is presented (including in `local`
mode and for trusted loopback requests in `hybrid` mode) or the credential has
expired.

The daemon does not track session tokens.

### POST /api/auth/handoff

Makes a session as [`POST /api/auth/session`](#post-apiauthsession) does and
holds it behind a single-use code that expires after 60 seconds.
`signet dashboard` uses this route to open the dashboard signed in without
putting a credential in the URL. Codes live in daemon memory and do not survive
a restart.

**Response**

```json
{ "code": "<code>", "expiresAt": "2026-02-22T10:00:00.000Z" }
```

`expiresAt` is the code's expiry, not the session's.

| Status | When |
|---|---|
| `401` | No accepted credential, or the credential has expired. |
| `429` | 32 codes are already pending, or 4 for the same credential subject. |

### POST /api/auth/handoff/redeem

Open. Returns the session held behind a handoff code. Redemption takes two
calls.

**Request body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `code` | string | yes | 1 to 128 characters. |
| `confirm` | `true` | no | Omit on the first call; send `true` on the second. |

Without `confirm`, the code is not used up, and the response describes who it
signs in:

```json
{
  "confirmationRequired": true,
  "user": { "id": "api-key:key_abc123", "displayName": "work laptop pi" },
  "organization": { "name": "Signet" }
}
```

With `confirm: true`, the code is consumed and the response has the same shape
as [`POST /api/auth/session`](#post-apiauthsession).

| Status | When |
|---|---|
| `400` | `code` is missing, not a string, empty, or too long; or, for a valid code, `confirm` is present and not `true`. |
| `401` | The code is unknown, expired, or already redeemed. |
| `429` | Rate limited. |

### POST /api/auth/token

Creates a signed token. Requires `admin`. In a claimed organization this route
always returns `403 org_policy`.

**Request body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `role` | string | yes | `admin`, `operator`, `agent`, or `readonly`. |
| `scope` | object | no | `{ project?, agent?, user? }`. Default `{}` (no scope). |
| `ttlSeconds` | number | no | Positive number. Default `auth.defaultTokenTtlSeconds` (604800, seven days). |

```json
{
  "role": "agent",
  "scope": { "agent": "claude" },
  "ttlSeconds": 86400
}
```

**Response**

```json
{
  "token": "<token>",
  "expiresAt": "2026-02-22T10:00:00.000Z"
}
```

The token's subject is `token:<role>`, so all tokens with the same role share
one rate-limit budget. On an unclaimed `team` daemon, a non-admin token without
a scope is rejected with `401 empty_scope` when used.

| Status | When |
|---|---|
| `400` | The body is not a JSON object, `role` is missing or invalid, or the daemon is in `local` mode (`auth secret not available`). |
| `403` | The credential lacks `admin`. |
| `429` | Rate limited. |

### GET /api/auth/api-keys

Lists daemon API keys, newest first. Requires `admin`. The raw key appears
in the create response.

**Response**

```json
{
  "apiKeys": [
    {
      "id": "key_abc123",
      "prefix": "1b363ad385e1",
      "name": "work laptop pi",
      "role": "agent",
      "scope": { "agent": "pi-work-laptop" },
      "permissions": ["recall", "remember", "documents"],
      "connector": "pi",
      "harness": "pi",
      "agentId": "pi-work-laptop",
      "allowedProjects": [],
      "createdAt": "2026-06-11T04:02:17.922Z",
      "lastUsedAt": null,
      "revokedAt": null,
      "expiresAt": null
    }
  ]
}
```

The list includes revoked and expired keys. `lastUsedAt` is updated at most
once a minute per key.

### POST /api/auth/api-keys

Creates a named API key. Requires `admin`. Returns `201`. The raw `key` is in
this response only; the daemon stores a hash.

**Request body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | Trimmed, 1 to 128 characters. |
| `role` | string | no | `admin`, `operator`, `agent`, or `readonly`. Default `agent`. |
| `scope` | object | no | `{ project?, agent?, user? }`. Default `{}`. |
| `permissions` | string[] | no | Permission names. An unknown name returns `400`. An empty array counts as omitted. |
| `connector` | string | no | Connector name, for example `pi`. |
| `harness` | string | no | Defaults to `connector`. |
| `agentId` | string | no | Stored on the key and returned in listings. |
| `allowedProjects` | string[] | no | Stored on the key and returned in listings. |
| `expiresAt` | string | no | ISO date-time with `Z` or an offset, such as `2027-01-31T00:00:00Z`. Default: no expiry. |

When `permissions` is omitted, a key with a `connector` or `harness` gets
`recall`, `remember`, and `documents`. Other keys get no list, so their role
alone applies.

```json
{
  "name": "work laptop pi",
  "connector": "pi",
  "role": "agent",
  "agentId": "pi-work-laptop",
  "scope": { "agent": "pi-work-laptop" }
}
```

**Response**

```json
{
  "apiKey": {
    "id": "key_abc123",
    "prefix": "1b363ad385e1",
    "name": "work laptop pi",
    "role": "agent",
    "scope": { "agent": "pi-work-laptop" },
    "permissions": ["recall", "remember", "documents"],
    "connector": "pi",
    "harness": "pi",
    "agentId": "pi-work-laptop",
    "allowedProjects": [],
    "createdAt": "2026-06-11T04:02:17.922Z",
    "lastUsedAt": null,
    "revokedAt": null,
    "expiresAt": null,
    "key": "sig_sk_..."
  }
}
```

On an unclaimed `team` daemon, a key with any role other than `admin` needs a
scope with `agent`, `project`, or `user`. Without one, every request with the
key is rejected with `401 empty_scope`
([#2400](https://github.com/Signet-AI/signetai/issues/2400)); keys that existed
before the organization upgrade are exempt. Run without an
environment credential, `signet api-key create --name <name> --agent-id <id>`
sets `scope.agent` for you; with `SIGNET_API_KEY` set it does not
([#2399](https://github.com/Signet-AI/signetai/issues/2399)). Keys created on an
unclaimed `team` daemon stop working when the organization is claimed
([#2398](https://github.com/Signet-AI/signetai/issues/2398)).

| Status | When |
|---|---|
| `400` | The body is not a JSON object, has an unknown field, `name` is empty or too long, `role` or a permission is invalid, or `expiresAt` is not an ISO date-time string with a time zone (a date alone, a number, and an empty string are rejected). Omit `expiresAt` or send `null` for a key that does not expire. An unknown field or an invalid value also returns `outcome: { "status": "invalid", "field", "reason" }`; a blank or too-long `name` returns only `error`. |
| `403` | The credential lacks `admin`. |
| `429` | Rate limited. |

### DELETE /api/auth/api-keys/:id

Revokes an API key by `id` or `prefix`. Requires `admin`. Revoking an
already-revoked key succeeds and keeps its original `revokedAt`.

**Response**: `{ "apiKey": { ... } }`, the key record as in
[`GET /api/auth/api-keys`](#get-apiauthapi-keys), with `revokedAt` set.

| Status | When |
|---|---|
| `403` | The credential lacks `admin`. |
| `404` | No key has this id or prefix. |
| `429` | Rate limited. |

### SSO and SAML placeholders

Outside an organization, the four `/api/auth/sso/*` and `/api/auth/saml/*`
routes in the table above return `501` with
`{ "error": "...", "provider": "sso" }` or `"provider": "saml"`. Once an
organization is claimed and OIDC is configured, `GET /api/auth/sso/start` and
`GET /api/auth/sso/callback` perform OIDC sign-in; without OIDC configuration
`sso/start` returns `403` with `reason: "org_policy"`. See
[Organization API](/api/organization/#sign-in-and-sessions).

## Config

### GET /api/config

Returns every `.md` and `.yaml` file at the top level of the workspace
directory. Needs a credential in `team` mode and for non-loopback requests in
`hybrid` mode. In an organization it returns `403` with
`reason: "org_policy"`.

Files are ordered `agent.yaml`, `AGENTS.md`, `SOUL.md`, `IDENTITY.md`,
`USER.md`, then the rest by name.

**Response**

```json
{
  "files": [
    { "name": "agent.yaml", "content": "...", "size": 1024 },
    { "name": "AGENTS.md", "content": "...", "size": 4096 }
  ]
}
```

If the directory cannot be read, the response is `200` with
`{ "files": [], "error": "Failed to load config files" }`.

### POST /api/config

Writes one workspace file. Requires `admin`.

**Request body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `file` | string | yes | File name ending in `.md` or `.yaml`. Must not contain `/` or `..`. |
| `content` | string | yes | At most 1,048,576 characters. |

**Response**: `{ "success": true }`

Saving `agent.yaml` or `config.yaml` also validates the memory pipeline config
in `content`. The name match ignores letter case, but the `.yaml` extension
must be lowercase. A save of any `agent.yaml` name, or of `config.yaml` when
no `agent.yaml` or `AGENT.yaml` exists, must not change
`memory.pipelineV2.paused`, even when the daemon reads the other agent file
([#2469](https://github.com/Signet-AI/signetai/issues/2469)).
Use [`POST /api/pipeline/pause`](/api/operations/#post-apipipelinepause) or
[`POST /api/pipeline/resume`](/api/operations/#post-apipipelineresume), then
reload the file and retry. Retired `memory.pipelineV2` provider, model, and
endpoint fields are rejected; see [Upgrading](/upgrading/).

In `hybrid` mode, a loopback request without a credential can save other files
but gets `403` for `agent.yaml` and `config.yaml`, even though
[`GET /api/auth/whoami`](#get-apiauthwhoami) reports `admin` for it
([#2446](https://github.com/Signet-AI/signetai/issues/2446)). Send an admin credential to save those files.

| Status | When |
|---|---|
| `400` | `file` or `content` is missing or not a string, the file name or extension is invalid, or `agent.yaml` or `config.yaml` has an invalid pipeline config. |
| `403` | The credential lacks `admin`. |
| `409` | The save would change `memory.pipelineV2.paused`. |
| `413` | `Content-Length` or `content` exceeds 1,048,576. |
| `500` | The file could not be written, or the body could not be read (for example, JSON `null`). |

In an organization, a request that does not come through the daemon's local
socket accepts only operator settings, not raw files. See
[Operator settings](/api/organization/#operator-settings).

## Identity

### GET /api/identity

Returns the agent's display identity for the dashboard. Needs a credential in
`team` mode and for non-loopback requests in `hybrid` mode. In an organization
it returns `403` with `reason: "org_policy"`.

**Response**

```json
{
  "name": "Aria",
  "creature": "fox",
  "vibe": "calm and curious"
}
```

| Field | Source |
|---|---|
| `name` | `agent.name` in `agent.yaml`, else the `name:` line in `IDENTITY.md`, else `Unknown`. |
| `creature` | `agent.description` in `agent.yaml`, else the `creature:` or `role:` line in `IDENTITY.md`, else `""`. |
| `vibe` | The `vibe:` line in `IDENTITY.md`, else `""`. |

Missing or unreadable files fall back to these defaults; the route does not
return an error for them.
