---
title: "Authentication"
description: "Reference for daemon auth modes, the auth config keys, credentials, roles, permissions, and rate limits."
---

The daemon decides who may call it from `auth.mode`, the credential on each request, and the role and scope of that credential. This page is the reference.

- To share one daemon between people, use [Organizations](/organization/): individual accounts, device sign-in, and revocable connector keys. [Set up an organization](/organization/setup/) has the steps.
- [Teams](/teams/) covers the legacy path: a `team` daemon that nobody has claimed, with a shared admin password and API keys.
- To connect a harness on another machine, follow [Remote connectors](/remote-connectors/).
- The auth endpoints are documented in the [Core configuration API](/api/core-configuration/#auth) and the [Organization API](/api/organization/#sign-in-and-sessions).

## Modes

| Mode | Credential required | Use it for |
|---|---|---|
| `local` (default) | Never. Every request has every permission. The daemon answers only direct requests from this machine. | A single-user machine. |
| `team` | On every request except the [open routes](#open-routes), including requests from localhost. | Any daemon that another machine or person can reach. |
| `hybrid` | Only on requests that do not come from localhost. A localhost request without a credential has every permission, including `admin`. | A daemon reached directly over the network, with no proxy, tunnel, or port forward on the daemon host. |

In `hybrid` mode, an SSH tunnel or port forward makes the requests it forwards look local, so they get full access without a credential. So does any local user or process on the daemon host. Use `team` unless none of this applies.

Once an organization is claimed or converted, the daemon stays in `team` mode. Changing `agent.yaml` to `local` or `hybrid` is refused. Only `signet org convert --revert` returns a converted workspace to `local`.

### Open routes

These routes answer without a credential in every mode:

- `/health`, `/health/live`, `/health/ready`
- `/api/mode`, which returns `{ "mode": "...", "requiresAuth": true|false }`
- `/api/auth/login`, `/api/auth/methods`, `/api/auth/whoami`, `/api/auth/handoff/redeem`
- `/api/auth/device/start`, `/api/auth/device/token`, `/api/auth/refresh`, `/api/auth/invites/accept`, `/api/auth/invites/lookup`, `/api/auth/password-reset/request`, `/api/auth/password-reset/complete`
- `/api/org/claim`, `/api/org/bootstrap`, `/api/org/remote/probe`
- `/api/auth/sso/*` and `/api/auth/saml/*`. OIDC sign-in works in a claimed organization with OIDC configured. SAML is not implemented.
- `GET` and `HEAD` requests for the dashboard page and its static files

## Organization sign-in

This section applies after an organization is claimed or converted. People sign in with a password, or with OIDC when it is configured; see [Single sign-on](/organization/people/#single-sign-on). The CLI and desktop app use a device code. The routes are in the [Organization API](/api/organization/#sign-in-and-sessions).

Browser sessions use an HttpOnly session cookie and a CSRF cookie. Every organization response names the current CSRF cookie in the `x-signet-csrf-cookie` header. Cookie-authenticated writes must send that cookie's value in `x-signet-csrf`. Bearer-authenticated clients do not need it. Sessions on a loopback address and on the HTTPS address are separate, so sign in to each.

Revoking a session, device, or key, or deactivating a user, takes effect on the next request. Logout leaves connector keys intact; revoke the key or device to stop a connector.

A connector key is bound to one agent, and can never do more than its user. Requests that conflict with a credential's limits are refused:

| Status | Reason or error | When |
|---|---|---|
| `401` | varies | The credential is missing, invalid, expired, or revoked. |
| `400` | `agent_conflict` | The request names more than one agent. |
| `403` | `project is required for this credential` | The credential allows several projects and the request names none. |
| `403` | `project_not_permitted` | The project is outside the credential's list. |
| `403` | `classified_destination` | You cannot read the classifications on the destination you are writing to. |

Approve a device code only when it comes from the device you are signing in on. The device name on the approval screen is supplied by the requester.

## Reverse proxies and browser origins

`auth.trustedProxies` is a list of IP addresses and CIDRs, empty by default. List only proxies that you control:

```yaml
auth:
  mode: team
  trustedProxies:
    - 192.0.2.10
    - "2001:db8:1::/48"
```

For a trusted proxy, the daemon takes the client address from `X-Forwarded-For` and the browser-facing origin from `X-Forwarded-Proto` and `X-Forwarded-Host`. Configure the proxy to replace these headers when a client sends them. Without an entry, clients behind one proxy share its rate limits, and browser sign-in through an HTTPS proxy is refused unless the organization's public URL matches.

### Tailscale serve and network binding

The recommended way to reach a Signet from your other devices is `signet remote enable`. The daemon stays on loopback and `tailscale serve` provides HTTPS in front of it. The command checks that the public URL answers, then saves it and trusts loopback as a proxy. If a step fails, it undoes its changes. See [A Signet for one person](/organization/setup/#a-signet-for-one-person).

- Do not use `tailscale funnel`, which publishes the instance to the internet. Remote access refuses to turn on while Funnel forwards to Signet.
- Never point a proxy at the private local socket.
- A `local` daemon refuses proxied and non-loopback requests with `403 local_mode_loopback_only`.
- Switching to `local` mode first removes the remote access Signet set up. If that fails, the daemon keeps its current mode.

`network.mode: tailscale` and a non-loopback `SIGNET_BIND` work only in `team` mode. In other modes the daemon listens on `127.0.0.1` and logs a warning. A direct bind has no HTTPS: use it for the CLI and connectors, and `tailscale serve` for browsers and the desktop app. See [Network binding](/daemon/#network-binding) to check which addresses are bound.

## Before an organization is claimed

The configuration keys, signed tokens, and API keys below apply to `team` daemons that nobody has claimed ([Teams](/teams/)) and to `hybrid` deployments. For what happens to existing credentials when you claim, see [Upgrade an existing team workspace](/organization/setup/#upgrade-an-existing-team-workspace).

## Auth config keys

Auth settings live under `auth` in the workspace `agent.yaml`.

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
| `mode` | `local` | `local`, `team`, or `hybrid`. |
| `trustedProxies` | `[]` | Proxies whose forwarded headers are trusted. See [Reverse proxies and browser origins](#reverse-proxies-and-browser-origins). |
| `defaultTokenTtlSeconds` | `604800` (7 days) | Lifetime of a token from `POST /api/auth/token` when the request has no `ttlSeconds`. |
| `sessionTokenTtlSeconds` | `86400` (24 hours) | Lifetime of a session from password login, an API-key sign-in, or a `signet dashboard` handoff. |
| `login.password.username` | `admin` | Username for password login. `SIGNET_ADMIN_USERNAME` overrides it. |
| `login.password.passwordHash` | none | A `pbkdf2-sha256$...` hash. `SIGNET_ADMIN_PASSWORD_HASH` overrides it. |
| `rateLimits.<name>.windowMs`, `rateLimits.<name>.max` | See [Rate limits](#rate-limits) | Window length and requests allowed per window. |

A valid change applies without a restart. An invalid change is logged with the field name, and the previous auth settings stay in effect.

## Credentials

The daemon accepts two kinds of bearer credential in the `Authorization` header:

- **API keys** start with `sig_sk_`. The raw key is shown once, when it is created. A key has a name, a role, an optional agent scope, an optional permission list, and an optional expiry. It stays valid until it expires or is revoked. Manage keys in the dashboard under **Settings → API keys** or through the [API](/api/core-configuration/#post-apiauthapi-keys). `signet api-key list` and `signet api-key revoke <id-or-prefix>` work from the command line. These operations need the `admin` permission.
- **Signed tokens** carry their role, scope, permission list, and expiry. One token cannot be revoked by itself: it is valid until it expires or you [rotate the signing secret](#rotate-and-recover).

| Signed token | How it is issued | Lifetime |
|---|---|---|
| Password session | `POST /api/auth/login` | `sessionTokenTtlSeconds`. Role `admin`. |
| API-key session | Signing in to the dashboard with a key, or `POST /api/auth/session` | `sessionTokenTtlSeconds`, but never past the key's expiry. Same role, scope, and permissions as the key. |
| Handoff session | `signet dashboard` | Same as an API-key session. |
| Admin-issued token | `POST /api/auth/token` (`admin` permission) | `ttlSeconds` from the request, or `defaultTokenTtlSeconds`. |

A session made from an API key keeps working after that key is revoked, until the session expires.

The CLI and connectors read the credential from `SIGNET_API_KEY`. See [Environment variables](/configuration/environment/).

## Password login configuration

Password login is enabled when `auth.login.password.passwordHash` is set, or when the daemon process has `SIGNET_ADMIN_PASSWORD_HASH` or `SIGNET_ADMIN_PASSWORD` (plaintext) in its environment. When both a hash and a plaintext password are set, either one is accepted. A successful login returns an `admin` session.

The hash format is `pbkdf2-sha256$<iterations>$<salt>$<digest>`. This Node.js snippet makes one and keeps the password out of shell history:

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

Each credential has one role. The role sets the most it may do. Organizations use `member` where unclaimed daemons use `agent`; the two have the same permissions.

| Permission | `admin` | `operator` | `member` / `agent` | `readonly` |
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
| `audit` | yes | no | no | no |
| `classify` | no | no | no | no |

In an organization, the **compliance** flag adds `classify` and `audit` to any role. Neither permission lets someone read classified material outside its audience. See [Roles](/organization/#roles).

A credential can also carry a permission list. A request then needs the permission in both the role and the list. API keys created for a connector get the list `recall`, `remember`, `documents` unless the request sets another.

A scope restricts a credential to one `agent`, `project`, or `user`. A request that names a different one gets `403`. Requests that name no agent use the scoped agent. The dashboard's **Agent** field sets the agent scope of a key.

- `admin` credentials ignore scope.
- In `team` mode, a non-admin credential needs a scope. Without one, requests get `401 empty_scope`.

For who may delete a session transcript, see [`DELETE /api/sessions/:key/transcript`](/api/sessions-hooks/#delete-apisessionskeytranscript).

## Rate limits

Each limiter allows `max` requests per `windowMs` for each credential. An API key and the sessions made from it share one budget. So do all admin-issued tokens with the same role. A limited request gets `429` with a `Retry-After` header in seconds.

| Limiter | Default | Counts |
|---|---|---|
| `forget` | 30 per 60 s | `DELETE /api/memory/:id`, `POST /api/memories/:id/tombstone`, and soft `DELETE /api/sessions/:key/transcript` |
| `modify` | 60 per 60 s | `PATCH /api/memory/:id`, `POST /api/memory/modify`, `POST /api/memories/:id/supersede` |
| `batchForget` | 5 per 60 s | `POST /api/memory/forget` |
| `admin` | 10 per 60 s | `/api/auth/token`, `/api/auth/api-keys`, `/api/pipeline/pause`, `/api/pipeline/resume`, and `DELETE /api/sessions/:key/transcript?purge=hard` |
| `login` | 5 per 60 s | `POST /api/auth/login`, per username and client address, and `POST /api/auth/handoff/redeem`, per client address |
| `recallLlm` | 60 per 60 s | `POST /api/memory/recall` with `aggregate: true` or with reranking by the extraction model enabled, and `POST /api/hooks/recall` with `aggregate: true` |

These limits are fixed:

- Sign-in endpoints that need no credential, such as login, device start, invitation acceptance, and password reset: 20 requests per minute for each endpoint and client address.
- Board writes and `POST /api/cross-agent/messages`: 120 per minute per credential.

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

`authenticated: true` means the credential was accepted. `claims` shows its role and scope, and `permissions` lists what it may do. A rejected credential returns the reason in `error`, for example `api key revoked`, `api key expired`, `token expired`, or `invalid api key`. In `local` mode, and for localhost requests without a credential in `hybrid` mode, `authenticated` is `false` and `effectiveAccess` is `true`. The full response is in the [API reference](/api/core-configuration/#get-apiauthwhoami).

## Rotate and recover

- **One API key leaked or is no longer needed.** Revoke it in **Settings → API keys** or with `signet api-key revoke <id-or-prefix>`, and create a new one for the client. Sessions made from the key last until they expire. If the key had the `admin` permission, also rotate the signing secret, sign in again, then run `signet api-key list` and revoke any key you did not create.
- **The admin password leaked.** Change or remove every admin credential that is set: `SIGNET_ADMIN_PASSWORD`, `SIGNET_ADMIN_PASSWORD_HASH`, `auth.login.password.passwordHash`, and the older `auth.adminUser.passwordHash`. Restart the daemon, and then rotate the signing secret to end the sessions already issued. Neither step revokes API keys: sign in with the new credential, run `signet api-key list`, and revoke any key you did not create.
- **Rotate the signing secret.** Stop the daemon, delete `runtime/auth-secret` in the [workspace the daemon serves](/configuration/workspace-identity/#workspace-selection), and start the daemon. In a workspace that still uses the older layout, the file is `.daemon/auth-secret`. Every signed token and dashboard session stops working, including your own. API keys keep working. Do not copy, commit, or back up the secret to shared storage.
