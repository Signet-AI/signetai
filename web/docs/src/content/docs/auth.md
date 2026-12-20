---
title: "Authentication"
description: "Reference for daemon auth modes, the auth config keys, credentials, roles, permissions, and rate limits."
---

The daemon decides who may call it from `auth.mode`, the credential on each request, and the role and scope of that credential. This page is the reference.

- To share one daemon between people, use [Organizations](/organization/): individual accounts, device sign-in, and revocable connector keys. [Set up an organization](/organization/setup/) has the steps.
- [Teams](/teams/) covers the legacy path: a `team` daemon that nobody has claimed, with a shared admin password and API keys. It keeps that legacy authentication until an administrator claims it.
- To connect a harness on another machine, follow [Remote connectors](/remote-connectors/).
- The auth endpoints are documented in the [Core configuration API](/api/core-configuration/#auth).

## Modes

| Mode | Credential required | Use it for |
|---|---|---|
| `local` (default) | Never. Every request has every permission. The daemon listens only on loopback and answers only direct loopback requests. | A single-user machine. |
| `team` | On every request except the [open routes](#open-routes), including requests from localhost. | Any daemon that another machine or person can reach. |
| `hybrid` | Only on requests whose TCP peer address is not loopback. A loopback request without a credential has every permission, including `admin`. | A daemon reached directly over the network, with no proxy, tunnel, or port forward on the daemon host. |

`hybrid` checks the TCP peer address (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`). A request carrying `Forwarded`, any `X-Forwarded-*` header Signet reads, or `X-Real-IP` never receives loopback trust; the daemon logs a warning and reports `hybridProxyDetected` in identity and status responses. A forwarder that adds none of those headers, such as an SSH tunnel or a port forward, still makes every request it forwards look local, so each one gets full access without a credential. Any local user or process on the daemon host gets the same access. Use `team` unless none of this applies.

Once an organization is claimed, including by `signet org convert`, the daemon stays in `team` mode: an `agent.yaml` change to `local` or `hybrid` is refused while it runs, and a daemon started that way serves only `/health` and the socket conversion routes (`503 organization_requires_team_mode`). Only `signet org convert --revert` returns a converted workspace to `local`.

In `local` mode, only the `login` limiter applies. See [Rate limits](#rate-limits).

### Open routes

These routes answer without a credential in every mode:

- `/health`, `/health/live`, `/health/ready`
- `/api/mode`, which returns `{ "mode": "...", "requiresAuth": true|false }`. `requiresAuth` is `false` only in `local` mode.
- `/api/auth/login`, `/api/auth/methods`, `/api/auth/whoami`, `/api/auth/handoff/redeem`
- `/api/auth/device/start`, `/api/auth/device/token`, `/api/auth/refresh`, `/api/auth/invites/accept`, `/api/auth/invites/lookup`, `/api/auth/password-reset/request`, `/api/auth/password-reset/complete`
- `/api/org/claim`, `/api/org/bootstrap`, `/api/org/remote/probe`
- `/api/auth/sso/*` and `/api/auth/saml/*`. OIDC sign-in works in a claimed organization with OIDC configured; otherwise these return `501`. SAML is not implemented.
- `GET` and `HEAD` requests for the dashboard page and its static files

`/api/auth/whoami` is the only open route that checks an API key sent to it. The other open routes ignore API keys.

## Organization sign-in

This section applies after an organization is claimed or converted; see [Set up an organization](/organization/setup/). Password sign-in creates a server-side browser session, not a stateless signed token. OIDC is available when configured; see [Single sign-on](/organization/people/#single-sign-on).

Browser sessions use `signet_session_<suffix>` (HttpOnly, SameSite=Lax) and `signet_csrf_<suffix>`. The suffix is derived from this Signet's auth secret, so it is stable across restarts and differs between instances. Browsers share cookies across ports on one host, so the suffix keeps a personal Signet and an organization Signet on the same machine from overwriting or sending each other's cookies. Every organization response names the current CSRF cookie in the `x-signet-csrf-cookie` header; the dashboard and SDK read the CSRF value from that cookie. Signing out clears only this instance's cookies. Cookie-authenticated writes require `x-signet-csrf` containing the CSRF secret. Each request picks its cookie names from its own transport: a request that arrived over HTTPS, directly or through a trusted proxy that sends `X-Forwarded-Proto: https`, gets Secure cookies with the `__Host-` prefix (`__Host-signet_session_<suffix>` and `__Host-signet_csrf_<suffix>`); a plain HTTP request, such as the loopback dashboard, uses the plain names. Turning on remote access therefore leaves a loopback browser signed in, and a browser on the HTTPS address signs in separately. Neither origin reads the other's cookies. Unsuffixed `signet_session` and `signet_csrf` cookies from older versions are ignored and not deleted, because another Signet on the same host may still own them. A session cookie that fails verification is treated as no credential on the dashboard page, its assets, and the open sign-in routes (`/api/auth/whoami`, `/api/auth/methods`, `/api/auth/login`, and the other routes that work without a session), so a stale cookie never locks you out of signing in again; other API routes answer `401`. Bearer-authenticated clients do not need CSRF headers.

CLI and desktop sessions use the device-code flow and rotating refresh tokens. Retrying a rotated-away refresh token returns the same current access/refresh pair until the client first uses that pair, up to 24 hours after rotation, including across daemon restarts. Using the new access token on an authenticated request or refreshing with the new refresh token ends the old token’s retry grace. Reusing the old token afterward revokes the session with `refresh_reuse`. Session, device, and key revocations and user deactivation are checked against server records on every request. Logout leaves connector keys intact; revoke the key or device to stop a connector.

Organization roles and their permissions are in [Roles and scopes](#roles-and-scopes). Connector permissions are bounded by their user and their enforced agent, harness, device, and project bindings. Actor headers cannot change the authenticated user.

A connector key is bound to one agent. A request that names a different agent in its body, query, session key, or `x-signet-agent-id` header is refused, not redirected; conflicting agent fields return `400 agent_conflict`. A credential limited to projects must write into one of them: a credential with one project uses it by default, a credential with several gets `403 project is required for this credential` when a request names none, and a project outside its list gets `403 project_not_permitted`.

Authentication failures return `401 { error, reason }` with `WWW-Authenticate: Bearer`. Authorization failures return `403 { error, reason, required? }`. A write to a destination whose classifications you cannot read returns `403` with reason `classified_destination`, even if you can act as its agent. Signet refuses the write before capturing content or looking for duplicates. `whoami.effectiveAccess` remains a boolean: local mode, trusted loopback access, or a valid authenticated credential makes it `true`. The additive `whoami.accessMode` field distinguishes `open`, `authenticated`, and `none`.

Hook `transcriptPath` and `transcript_path` fields are accepted only in
`local` mode. `hybrid` and `team` modes refuse them even over loopback or the
private local socket, regardless of credentials. Send transcript bytes inline
or use the [session-end upload flow](/api/sessions-hooks/) instead.

## Your profile and personal agent

`GET /api/auth/profile` returns your user, identity-provider ownership, and editable fields. Signed-in user sessions can send `PATCH /api/auth/profile` with `displayName` only. Any `email` field returns 403 `email_change_requires_admin`; administrators change email through `PATCH /api/org/users/:id`; neither endpoint accepts another user's identity. OIDC-managed names and email addresses are read-only. `whoami.user.ssoManaged` identifies an OIDC-managed profile, and each `whoami.user.groups` membership includes `managedBy` (`idp` or `signet`).

A member can rename their own active personal agent through `PATCH /api/agents/:id` with `{ name }`. This does not allow renaming another person's agent, transferring ownership, or archiving it. Agent-bound credentials cannot update a different agent. Profile and agent changes are audited.

SSO invitation acceptance returns an `ssoStartPath` containing only a single-use continuation code with a 60-second lifetime. The invitation token stays on the server through the OIDC flow. Submit invitation tokens in the acceptance JSON body, never as an SSO query parameter; interrupted continuations can be restarted by accepting the still-valid invitation again.

## Connector errors

`GET /api/auth/connector-keys/:id/errors` returns the owner's latest 10 authenticated connector failures from the past seven days as `{ keyId, since, limit, errors: [{ at, status, reason }] }`. It requires the owner's signed-in session; another user, including an administrator, cannot inspect that key through this account endpoint. Audit-authorized administrators can use the separate audit API.

The history keeps at most 10 errors per key, each at most seven days old, and survives daemon restarts. It contains no request bodies, credential secrets, URLs, or prompt content. Authentication failures are audited at most once per key per minute. A guessed key prefix with an invalid secret cannot add failures to another user's history. Key expiry, revocation, binding conflicts, and authorization failures are recorded only after the key secret has been verified.

## Agent preference

`PATCH /api/auth/preferences` accepts `{ defaultReadAgentId }` from a signed-in user session. It changes only your default read agent, not another user's preference or your default write ownership. The agent must exist and be unarchived; API keys cannot change the account preference. The change is audited and appears in `/api/auth/whoami`.

## API-key browser sign-in

`POST /api/auth/session` exchanges a personal API key supplied as a bearer credential for HttpOnly browser-session and CSRF cookies. The JSON response contains only `{ user, expiresAt, csrf }`. Shared, connector, and legacy keys cannot use this exchange. Do not persist the pasted key in browser storage.

The daemon stores the parent-key binding and issuance permission, agent, project, and expiry ceilings in the session. Every request checks the live parent key and user; revocation, expiration, and permission narrowing take effect on the next request. Extending or widening the key does not widen an existing browser session. Sliding expiry and dashboard handoff preserve these ceilings, including across daemon restarts. Device approval requires a direct user session, not an API key or a key-derived cookie. The approved device session keeps the approver's permission ceiling through token exchange, refresh, and dashboard handoff; later role promotions do not widen it.

Key-derived browser sessions cannot issue credentials, approve devices, or change account profile/preferences; sign in directly for those operations. Signing out everywhere requires an interactive user session or the `admin` session-management permission. A narrower key-derived session can sign out only its own browser session. Signing out with a bare API key never revokes the session that created the key; use key revocation to invalidate the key itself.

Device client type, device name, and platform are self-declared by the requester, not verified identities. The approval screen labels them accordingly. Approve only a code from the device you are signing in on.

Personal-key browser exchanges admit at most 20 active key-derived sessions per user and 1,000 globally. Handoffs admit at most five pending codes per source session, 20 per user, and 1,000 globally. Admission failures return HTTP 429 with `Retry-After`; revoking or expiring sessions releases exchange capacity, and redeeming or expiring codes releases handoff capacity.

## Dashboard handoff

A signed-in user session can call `POST /api/auth/handoff` to receive `{ code, expiresAt }`. The code expires after 60 seconds, is single use, and becomes invalid when its issuing session expires or is revoked. API keys cannot issue handoff codes directly; a key-derived browser session keeps its parent-key ceilings on redemption. Pending handoffs are bounded and are invalidated by a daemon restart.

The browser first posts `{ code }` to `POST /api/auth/handoff/redeem` to preview the account without changing cookies or consuming the code. It shows “Continue as <name> at <instance>?” and warns before replacing a different signed-in account. Only choosing Continue sends `{ code, confirm: true }`, consumes the code, sets the browser session and CSRF cookies, and returns `{ user, expiresAt, csrf }`, never a bearer token. Put the code in a URL fragment rather than a query string, clear it before redemption, and never put an access or refresh token in a URL.

## Reverse proxies and browser origins

`auth.trustedProxies` is an IP/CIDR list, empty by default. It is validated when configuration loads. List only proxies that you control:

```yaml
auth:
  mode: team
  trustedProxies:
    - 192.0.2.10
    - "2001:db8:1::/48"
```

When the socket peer is trusted, the daemon uses the rightmost untrusted `X-Forwarded-For` hop as the client address and honors `X-Forwarded-Proto` and `X-Forwarded-Host` for the browser-facing origin. Configure the proxy to replace client-supplied forwarding headers. Otherwise, forwarded headers do not change the client address or origin. Without a trusted-proxy entry, clients behind one proxy share its rate-limit bucket. Forwarding headers still disable hybrid loopback trust, even when the proxy is trusted.
If every `X-Forwarded-For` hop is trusted, the client address is the proxy peer.

Browser authentication writes accept the configured organization public URL or the request origin, including the origin supplied by a trusted proxy. Local and hybrid modes also accept the existing development dashboard origins, including `http://localhost:5173` and `http://127.0.0.1:5173`; team mode does not grant that development exception. Cookie-authenticated writes still require CSRF protection.

Password login allows five attempts per minute for each username and client address. Each open authentication endpoint, such as login, device start, invitation acceptance, and password reset, also allows 20 requests per minute per client address. Device start is also limited to 100 requests a minute across all clients. Full limiter maps evict their oldest-expiring entries rather than rejecting every new client.

### Tailscale serve and network binding

The recommended way to reach a Signet from your other devices is `signet remote enable`: the daemon stays on loopback and `tailscale serve` terminates HTTPS in front of it. The command first proves the public URL answers over HTTPS, and only then sets `auth.trustedProxies` to `127.0.0.1` and `::1` (so rate limits and the browser origin follow the tailnet client) and saves the URL. If any step fails, it undoes what it changed, including the serve handler it added. Signet never reads `Tailscale-User-*` headers; any local process can forge them on loopback, so they grant nothing. Do not use `tailscale funnel`, which publishes the instance to the internet: enable is refused while Funnel, or any other serve entry on any port, already forwards to Signet's port. Never point a proxy at the private local socket.

Local mode answers only programs on this machine that connect to it directly. A request from a non-loopback address, or one carrying `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, or `Tailscale-*` headers, gets `403 local_mode_loopback_only`, so a reverse proxy or `tailscale serve` in front of a local-mode daemon reaches nothing. Every change into local mode, whether by `signet org convert --revert` or an `agent.yaml` edit, first removes the remote access Signet set up (its serve handler, the public URL and `auth.trustedProxies`). If Signet cannot remove it, the change is refused and the daemon keeps its current mode. `signet remote status` and `signet remote disable` also work in local mode, so a leftover handler can always be removed.

`network.mode: tailscale` (a direct tailnet bind without HTTPS) behaves differently by auth mode:

- In `team` mode, the daemon listens on loopback plus the addresses it finds in the tailnet ranges `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. It never binds `0.0.0.0` or a LAN address. If no tailnet address exists at startup it stays on loopback; restart after Tailscale connects. This works for the CLI and connectors over HTTP; use `tailscale serve` for browsers and the desktop app.
- In `local` and `hybrid` modes the daemon refuses any non-loopback bind, from `network.mode: tailscale` or from `SIGNET_BIND`. Reaching Signet from other devices uses team mode or `signet remote enable`. It listens on `127.0.0.1` and logs a warning.

In team mode an explicit `SIGNET_BIND` is used as given. The same rule applies while the daemon runs: when `auth.mode` changes, the daemon closes every listener the new mode does not allow before the new mode takes effect. `/health` reports `binding: { addresses, status, reason }`, where `addresses` are the listeners actually bound (`unbound` lists any the plan wanted but could not bind) and `status` is `loopback`, `tailnet`, `open`, `unavailable`, or `refused` (reason `auth_mode_local` or `auth_mode_hybrid`).

## Before an organization is claimed

The configuration keys, signed tokens, and API-key commands below apply to `team` daemons that nobody has claimed ([Teams](/teams/)) and to `hybrid` deployments. Claimed organizations use the setup, invitation, and device sign-in flows in [Set up an organization](/organization/setup/) instead.

When you claim, API keys from before the organization upgrade keep working for 14 days. Keys created on the unclaimed daemon by this version stop working at once with `401 empty_scope` ([#2398](https://github.com/Signet-AI/signetai/issues/2398)), and signed tokens stop working with `401 legacy_token`. See [Upgrade an existing team workspace](/organization/setup/#upgrade-an-existing-team-workspace).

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
| `login.sso.enabled`, `login.saml.enabled` | `false` | Parsed but unused. OIDC sign-in is configured in organization settings; SAML login is not implemented. |
| `rateLimits.<name>.windowMs`, `rateLimits.<name>.max` | See [Rate limits](#rate-limits) | Must be positive. Unknown limiter names are ignored. |

`auth.mode` defaults to `local` when omitted. With `auth.mode: team`, `network.mode: tailscale` binds loopback and the machine's tailnet addresses only; see [Tailscale serve and network binding](#tailscale-serve-and-network-binding).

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

OIDC SSO is available in claimed organizations. SAML remains reserved. OIDC client secrets are resolved by name from Signet Secrets; organization settings never hold secret values.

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

A credential can also carry a permission list. A request then needs the permission in both the role and the list. API keys created for a connector (`--connector` in the CLI) get the list `recall`, `remember`, `documents` unless the request sets another. Keys created in the dashboard have no list, so their role alone applies.

A scope restricts a credential to one `agent`, `project`, or `user`. A request that names a different agent, project, or user gets `403`. Requests that name no agent use the scoped agent. `signet api-key create --agent-id <id>` and the dashboard's **Agent** field both set the agent scope.

- `admin` credentials ignore scope.
- A non-admin credential with no agent, user, or project scope is rejected with `401 empty_scope`. API keys created before the upgrade keep working during their migration grace period.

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
