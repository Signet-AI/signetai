---
title: "Authentication"
description: "Reference for daemon auth modes, the auth config keys, credentials, roles, permissions, and rate limits."
---

The daemon decides who may call it from `auth.mode`, the credential on each request, and the role and scope of that credential. This page is the reference. To set up one daemon for several people, follow [Teams](/teams/). To connect a harness on another machine, follow [Remote connectors](/remote-connectors/). The auth endpoints are documented in the [Core configuration API](/api/core-configuration/#auth).

## Modes

| Mode | Credential required | Use it for |
|---|---|---|
| `local` (default) | Never. Every request has every permission. | A daemon bound to `127.0.0.1` on a single-user machine. |
| `team` | On every request except the [open routes](#open-routes), including requests from localhost. | Any daemon that another machine or person can reach. |
| `hybrid` | Only on requests whose TCP peer address is not loopback. A loopback request without a credential has every permission, including `admin`. | A daemon reached directly over the network, with no proxy, tunnel, or port forward on the daemon host. |

`hybrid` checks the TCP peer address (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`). It ignores forwarding headers. A reverse proxy, `tailscale serve`, an SSH tunnel, or any other forwarder that connects to the daemon over loopback makes every request it forwards look local, so each one gets full access without a credential. Any local user or process on the daemon host gets the same access. Use `team` unless none of this applies.

In `local` mode, only the `login` limiter applies. See [Rate limits](#rate-limits).

### Open routes

These routes answer without a credential in every mode:

- `/health`, `/health/live`, `/health/ready`
- `/api/mode`, which returns `{ "mode": "...", "requiresAuth": true|false }`. `requiresAuth` is `false` only in `local` mode.
- `/api/auth/login`, `/api/auth/methods`, `/api/auth/whoami`, `/api/auth/handoff/redeem`
- `/api/auth/sso/*` and `/api/auth/saml/*`, which return `501` because SSO and SAML are not implemented
- `GET` and `HEAD` requests for the dashboard page and its static files

`/api/auth/whoami` is the only open route that checks an API key sent to it. The other open routes ignore API keys.

## Auth config keys

Auth settings live under `auth` in the workspace `agent.yaml` that the daemon reads.

```yaml
auth:
  mode: team
  defaultTokenTtlSeconds: 604800
  sessionTokenTtlSeconds: 86400
  login:
    password:
      username: admin
      passwordHash: "pbkdf2-sha256$210000$<salt>$<digest>"
  rateLimits:
    admin:
      windowMs: 60000
      max: 10
```

| Key | Default | Meaning |
|---|---|---|
| `mode` | `local` | `local`, `team`, or `hybrid`. Any other value is rejected. |
| `defaultTokenTtlSeconds` | `604800` (7 days) | Lifetime of a token from `POST /api/auth/token` when the request has no `ttlSeconds`. Must be positive. |
| `sessionTokenTtlSeconds` | `86400` (24 hours) | Lifetime of a session from password login, an API-key sign-in, or a `signet dashboard` handoff. Must be positive. |
| `login.password.username` | `admin` | Username for password login. `SIGNET_ADMIN_USERNAME` overrides it. |
| `login.password.passwordHash` | none | A `pbkdf2-sha256$...` hash. `SIGNET_ADMIN_PASSWORD_HASH` overrides it. |
| `login.sso.enabled`, `login.saml.enabled` | `false` | Parsed but unused. SSO and SAML login are not implemented. |
| `rateLimits.<name>.windowMs`, `rateLimits.<name>.max` | See [Rate limits](#rate-limits) | Must be positive. Unknown limiter names are ignored. |

The older `auth.adminUser.username` and `auth.adminUser.passwordHash` keys are still read as a fallback for the `login.password` keys.

The daemon validates `auth` at startup and whenever `agent.yaml` changes. A valid change applies without a restart, and resets all rate-limit counters. An invalid change is rejected with the field name in the log, and the previous auth settings stay in effect.

In `team` and `hybrid` modes the daemon signs tokens with a 32-byte secret at `$SIGNET_WORKSPACE/runtime/auth-secret`. It creates the file with mode `0600` when it is missing, and replaces it when its length is wrong. `local` mode does not create or use the secret.

## Credentials

The daemon accepts two kinds of bearer credential in the `Authorization` header:

- **API keys** start with `sig_sk_`. The daemon stores only a hash, and shows the raw key once, when it is created. A key has a name, a role, an optional agent scope, an optional permission list, and an optional expiry. It stays valid until it expires or is revoked. Create, list, and revoke keys in the dashboard under **Settings → API keys**, or with `signet api-key create`, `signet api-key list`, and `signet api-key revoke <id-or-prefix>`. These operations need the `admin` permission. The last-used time of a key is written at most once a minute.
- **Signed tokens** are HMAC-SHA256 tokens signed with `runtime/auth-secret`. Each one carries its role, scope, permission list, and expiry. The daemon does not keep a list of them, so a signed token cannot be revoked by itself. It is valid until it expires or the secret changes.

| Signed token | How it is issued | Lifetime |
|---|---|---|
| Password session | `POST /api/auth/login` | `sessionTokenTtlSeconds`. Role `admin`, empty scope. |
| API-key session | `POST /api/auth/session` with an API key, which the dashboard calls when you sign in with a key | `sessionTokenTtlSeconds`, but never past the key's expiry. Same role, scope, and permissions as the key. |
| Handoff session | `signet dashboard` calls `POST /api/auth/handoff`, and the page redeems the one-time code | The code expires after 60 seconds and works once. The session follows the API-key session rules. |
| Admin-issued token | `POST /api/auth/token` (`admin` permission) | `ttlSeconds` from the request, or `defaultTokenTtlSeconds`. |

A session made from an API key keeps working after that key is revoked, until the session expires.

The CLI and connectors read the credential from `SIGNET_API_KEY`. `SIGNET_TOKEN` is an older name for the same thing, used only when `SIGNET_API_KEY` is unset. See [Environment variables](/configuration/environment/).

## Password login configuration

Password login is enabled when the daemon process has `SIGNET_ADMIN_PASSWORD` or `SIGNET_ADMIN_PASSWORD_HASH` in its environment, or when `auth.login.password.passwordHash` is set. A plaintext password is accepted only from `SIGNET_ADMIN_PASSWORD`. When both a hash and a plaintext password are set, either one is accepted.

A successful login returns an `admin` session for the configured username. Every password login uses the same identity, `dashboard:admin`, so all of them share one `admin` rate-limit budget. `POST /api/auth/login` returns `503` when password login is not configured, and `400` in `local` mode.

The hash format is `pbkdf2-sha256$<iterations>$<salt>$<digest>`. The salt and digest are unpadded base64url. The iterations must be between 10,000 and 1,000,000, the salt must be at least 8 bytes, and the digest must be 32 bytes of PBKDF2-HMAC-SHA256. Signet has no command that makes the hash. This Node.js snippet makes one with 210,000 iterations and keeps the password out of shell history:

```bash
read -rs -p 'Admin password: ' SIGNET_PW; echo
printf '%s' "$SIGNET_PW" | node -e '
const c = require("node:crypto"); let p = "";
process.stdin.on("data", (d) => (p += d)).on("end", () => {
  const s = c.randomBytes(16), d = c.pbkdf2Sync(p, s, 210000, 32, "sha256");
  console.log(`pbkdf2-sha256$210000$${s.toString("base64url")}$${d.toString("base64url")}`);
});'
unset SIGNET_PW
```

## Roles and scopes

Each credential has one role. The role sets the most it may do:

| Permission | `admin` | `operator` | `agent` | `readonly` |
|---|---|---|---|---|
| `recall` | yes | yes | yes | yes |
| `remember` | yes | yes | yes | no |
| `modify` | yes | yes | yes | no |
| `forget` | yes | yes | yes | no |
| `recover` | yes | yes | yes | no |
| `documents` | yes | yes | yes | no |
| `connectors` | yes | yes | no | no |
| `diagnostics` | yes | yes | no | no |
| `analytics` | yes | yes | no | no |
| `admin` | yes | no | no | no |

A credential can also carry a permission list. A request then needs the permission in both the role and the list. API keys created for a connector (`--connector` in the CLI) get the list `recall`, `remember`, `documents` unless the request sets another. Keys created in the dashboard have no list, so their role alone applies.

A scope restricts a credential to one `agent`, `project`, or `user`. A request that names a different agent, project, or user gets `403`. Requests that name no agent use the scoped agent. `signet api-key create --agent-id <id>` and the dashboard's **Agent** field both set the agent scope.

- `admin` credentials ignore scope.
- A non-admin credential with an empty scope is not restricted by scope. The daemon logs a deprecation warning for it.

For who may delete a session transcript, see [`DELETE /api/sessions/:key/transcript`](/api/sessions-hooks/#delete-apisessionskeytranscript).

## Rate limits

Each limiter allows `max` requests per `windowMs` for each credential subject (the `sub` claim). An API key and the sessions made from it share one budget. Admin-issued tokens use the subject `token:<role>`, so all such tokens with the same role share one budget. The `login` limiter counts by client TCP address instead. The window is fixed: it starts with the first counted request and resets when it ends. Requests without a credential share one budget. Counters live in memory, so a restart or an auth config reload resets them. A limited request gets `429` with a `Retry-After` header in seconds.

| Limiter | Default | Counts |
|---|---|---|
| `forget` | 30 per 60 s | `DELETE /api/memory/:id`, `POST /api/memories/:id/tombstone`, and soft `DELETE /api/sessions/:key/transcript` |
| `modify` | 60 per 60 s | `PATCH /api/memory/:id`, `POST /api/memory/modify`, `POST /api/memories/:id/supersede` |
| `batchForget` | 5 per 60 s | `POST /api/memory/forget` |
| `admin` | 10 per 60 s | `/api/auth/token`, every method on `/api/auth/api-keys`, `/api/pipeline/pause`, `/api/pipeline/resume`, and `DELETE /api/sessions/:key/transcript?purge=hard` |
| `login` | 5 per 60 s | `POST /api/auth/login` and `POST /api/auth/handoff/redeem`, each with its own budget per client TCP address. This applies in every mode. Behind a reverse proxy on the same host, all clients share one budget. |
| `recallLlm` | 60 per 60 s | `POST /api/memory/recall` with `aggregate: true` or with reranking by the extraction model enabled, and `POST /api/hooks/recall` with `aggregate: true` |

Board writes and `POST /api/cross-agent/messages` have a separate limit of 120 per minute per credential subject. It cannot be configured.

Override a limiter under `auth.rateLimits`:

```yaml
auth:
  rateLimits:
    login:
      windowMs: 60000
      max: 3
```

## Check a credential

`GET /api/auth/whoami` reports how the daemon sees the request's credential:

```bash
curl -fsS "$SIGNET_DAEMON_URL/api/auth/whoami" \
  -H "Authorization: Bearer $SIGNET_API_KEY"
```

`authenticated: true` means the credential was accepted. `claims` shows its `sub`, role, and scope, and `permissions` lists what it may do. A rejected credential returns `authenticated: false` and the reason in `error`, for example `api key revoked`, `api key expired`, `token expired`, or `invalid api key`. In `local` mode, and for loopback requests without a credential in `hybrid` mode, `authenticated` is `false` and `effectiveAccess` is `true`. The full response is in the [API reference](/api/core-configuration/#get-apiauthwhoami).

## Rotate and recover

- **One API key leaked or is no longer needed.** Revoke it in **Settings → API keys** or with `signet api-key revoke <id-or-prefix>`. In `team` mode, each later request with the key to a protected route gets `401`. `local` mode does not check keys, so revoking one blocks nothing there. In `hybrid` mode, requests that reach the daemon over loopback, including through a local proxy or tunnel, need no key at all, so revoking a key does not block that path. Use `team` mode when that matters (see [Modes](#modes)). A request whose key check is already running when you revoke can still finish. Sessions made from the key last until they expire. If the key had the `admin` permission, sessions made from it can still create keys until they expire: rotate the signing secret, sign in again, then run `signet api-key list` and revoke any key you did not create. Create a new key for the client.
- **The admin password leaked.** Change or remove every admin credential that is set: `SIGNET_ADMIN_PASSWORD`, `SIGNET_ADMIN_PASSWORD_HASH`, `auth.login.password.passwordHash`, and the older `auth.adminUser.passwordHash`. When a plaintext password and a hash are both set, either one still logs in, and `SIGNET_ADMIN_PASSWORD_HASH` overrides the hash in `agent.yaml`. Restart the daemon, and then rotate the signing secret to end the sessions already issued. Neither step revokes API keys: sign in again with the new credential, run `signet api-key list`, and revoke any key you did not create.
- **Rotate the signing secret.** Find the secret first: it is `auth-secret` in the runtime directory of the workspace the daemon serves. That is `runtime/auth-secret`, or `.daemon/auth-secret` on a legacy v1 workspace the daemon has not upgraded. The workspace is chosen as in [Workspace selection](/configuration/workspace-identity/#workspace-selection), and a path override in `workspace-layout.json` can move the runtime directory. Deleting a file at another path leaves the old secret, and old tokens, valid. Stop the daemon, delete the file, and start the daemon. It writes a new secret. Every signed token and dashboard session stops working, including your own. API keys keep working, because they do not depend on the secret. Do not copy, commit, or back up the secret to shared storage.
