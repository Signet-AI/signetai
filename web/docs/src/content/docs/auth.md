---
title: "Authentication"
description: "Configure daemon authentication for local, hybrid, and team deployments."
---

Authentication is optional for a single local machine. Use `team` mode for a daemon shared over a network or by multiple people. Do not expose a daemon that remains in `local` mode.

Setting up a daemon for several people? Start with [Organizations](/organization/) for individual accounts, device sign-in, and revocable connector credentials. An existing unclaimed team workspace keeps its legacy authentication until an administrator claims it.

## Modes

- **`local`**: no bearer credential is required. This is the default, and the daemon only listens on loopback in this mode.
- **`team`**: every protected request requires a valid credential. Claimed organizations accept user sessions and owned API keys; browsers use session cookies with CSRF protection.
- Once an organization is claimed, including by `signet org convert`, the daemon stays in `team` mode: an `agent.yaml` change to `local` or `hybrid` is refused while it runs, and a daemon started that way serves only `/health` and the socket conversion routes (`503 organization_requires_team_mode`). Only `signet org convert --revert` returns a converted workspace to `local`.
- **`hybrid`**: direct localhost requests can proceed without a credential; remote requests require one. A request carrying `Forwarded`, any supported `X-Forwarded-*` header, or `X-Real-IP` never receives loopback trust. The daemon warns and exposes `hybridProxyDetected` through identity and status responses. Use team mode behind a reverse proxy.

## Organization sign-in

An unclaimed team daemon prints a one-time setup token. Claim it through `POST /api/org/claim`; the setup token is then consumed. Password sign-in creates a server-side browser session, not a stateless signed token. OIDC is available when configured through organization settings.

Browser sessions use `signet_session_<suffix>` (HttpOnly, SameSite=Lax) and `signet_csrf_<suffix>`. The suffix is derived from this Signet's auth secret, so it is stable across restarts and differs between instances. Browsers share cookies across ports on one host, so the suffix keeps a personal Signet and an organization Signet on the same machine from overwriting or sending each other's cookies. Every organization response names the current CSRF cookie in the `x-signet-csrf-cookie` header; the dashboard and SDK read the CSRF value from that cookie. Signing out clears only this instance's cookies. Cookie-authenticated writes require `x-signet-csrf` containing the CSRF secret. Each request picks its cookie names from its own transport: a request that arrived over HTTPS, directly or through a trusted proxy that sends `X-Forwarded-Proto: https`, gets Secure cookies with the `__Host-` prefix (`__Host-signet_session_<suffix>` and `__Host-signet_csrf_<suffix>`); a plain HTTP request, such as the loopback dashboard, uses the plain names. Turning on remote access therefore leaves a loopback browser signed in, and a browser on the HTTPS address signs in separately. Neither origin reads the other's cookies. Unsuffixed `signet_session` and `signet_csrf` cookies from older versions are ignored and not deleted, because another Signet on the same host may still own them. A session cookie that fails verification is treated as no credential on the dashboard page, its assets, and the open sign-in routes (`/api/auth/whoami`, `/api/auth/methods`, `/api/auth/login`, and the other routes that work without a session), so a stale cookie never locks you out of signing in again; other API routes answer `401`. Bearer-authenticated clients do not need CSRF headers.

CLI and desktop sessions use the device-code flow and rotating refresh tokens. Retrying a rotated-away refresh token returns the same current access/refresh pair until the client first uses that pair, up to 24 hours after rotation, including across daemon restarts. Using the new access token on an authenticated request or refreshing with the new refresh token ends the old token’s retry grace. Reusing the old token afterward revokes the session with `refresh_reuse`. Session, device, and key revocations and user deactivation are checked against server records on every request. Logout leaves connector keys intact; revoke the key or device to stop a connector.

The `member` role has core memory and document permissions. Admin adds administration and audit, not classification authority. A compliance flag adds `classify` and `audit`. Connector permissions are bounded by their user and their enforced agent, harness, device, and project bindings. Actor headers cannot change the authenticated user.

Authentication failures return `401 { error, reason }` with `WWW-Authenticate: Bearer`. Authorization failures return `403 { error, reason, required? }`. A write to a destination whose classifications you cannot read returns `403` with reason `classified_destination`, even if you can act as its agent. Signet refuses the write before capturing content or looking for duplicates. `whoami.effectiveAccess` remains a boolean: local mode, trusted loopback access, or a valid authenticated credential makes it `true`. The additive `whoami.accessMode` field distinguishes `open`, `authenticated`, and `none`.

## Your profile and personal agent

Connector error history is held by the database owner in a per-key ring: at most 10 sanitized errors, each at most seven days old. It survives owner restarts and does not write `connector.error` compliance audit events. Authentication failures are audited at most once per key per minute.

`GET /api/auth/profile` returns your user, identity-provider ownership, and editable fields. Signed-in user sessions can send `PATCH /api/auth/profile` with `displayName` only. Any `email` field returns 403 `email_change_requires_admin`; administrators change email through `PATCH /api/org/users/:id`; neither endpoint accepts another user's identity. OIDC-managed names and email addresses are read-only. `whoami.user.ssoManaged` identifies an OIDC-managed profile, and each `whoami.user.groups` membership includes `managedBy` (`idp` or `signet`).

A member can rename their own active personal agent through `PATCH /api/agents/:id` with `{ name }`. This does not allow renaming another person's agent, transferring ownership, or archiving it. Agent-bound credentials cannot update a different agent. Profile and agent changes are audited.

SSO invitation acceptance returns an `ssoStartPath` containing only a single-use continuation code with a 60-second lifetime. The invitation token stays on the server through the OIDC flow. Submit invitation tokens in the acceptance JSON body, never as an SSO query parameter; interrupted continuations can be restarted by accepting the still-valid invitation again.

## Connector errors

`GET /api/auth/connector-keys/:id/errors` returns the owner's latest 10 authenticated connector failures from the past seven days as `{ keyId, since, limit, errors: [{ at, status, reason }] }`. It requires the owner's signed-in session; another user, including an administrator, cannot inspect that key through this account endpoint. Audit-authorized administrators can use the separate audit API.

The summary is backed by durable audit records and survives daemon restarts. It contains no request bodies, credential secrets, URLs, or prompt content. A guessed key prefix with an invalid secret cannot add failures to another user's history. Key expiry, revocation, binding conflicts, and authorization failures are recorded only after the key secret has been verified.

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

Password login allows five attempts per minute for each username/client-address pair and at most 30 per username across clients. Open authentication endpoints also have per-client admission limits. Full limiter maps evict their oldest-expiring entries rather than rejecting every new client.

### Tailscale serve and network binding

The recommended way to reach a Signet from your other devices is `signet remote enable`: the daemon stays on loopback and `tailscale serve` terminates HTTPS in front of it. The command first proves the public URL answers over HTTPS, and only then sets `auth.trustedProxies` to `127.0.0.1` and `::1` (so rate limits and the browser origin follow the tailnet client) and saves the URL. If any step fails, it undoes what it changed, including the serve handler it added. Signet never reads `Tailscale-User-*` headers; any local process can forge them on loopback, so they grant nothing. Do not use `tailscale funnel`, which publishes the instance to the internet: enable is refused while Funnel, or any other serve entry on any port, already forwards to Signet's port. Never point a proxy at the private local socket.

Local mode answers only programs on this machine that connect to it directly. A request from a non-loopback address, or one carrying `Forwarded`, `X-Forwarded-*`, `X-Real-IP`, or `Tailscale-*` headers, gets `403 local_mode_loopback_only`, so a reverse proxy or `tailscale serve` in front of a local-mode daemon reaches nothing. Every change into local mode, whether by `signet org convert --revert` or an `agent.yaml` edit, first removes the remote access Signet set up (its serve handler, the public URL and `auth.trustedProxies`). If Signet cannot remove it, the change is refused and the daemon keeps its current mode. `signet remote status` and `signet remote disable` also work in local mode, so a leftover handler can always be removed.

`network.mode: tailscale` (a direct tailnet bind without HTTPS) behaves differently by auth mode:

- In `team` mode, the daemon listens on loopback plus the addresses it finds in the tailnet ranges `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. It never binds `0.0.0.0` or a LAN address. If no tailnet address exists at startup it stays on loopback; restart after Tailscale connects. This works for the CLI and connectors over HTTP; use `tailscale serve` for browsers and the desktop app.
- In `local` and `hybrid` modes the daemon refuses any non-loopback bind, from `network.mode: tailscale` or from `SIGNET_BIND`. Reaching Signet from other devices uses team mode or `signet remote enable`. It listens on `127.0.0.1` and logs a warning.

In team mode an explicit `SIGNET_BIND` is used as given. The same rule applies while the daemon runs: when `auth.mode` changes, the daemon closes every listener the new mode does not allow before the new mode takes effect. `/health` reports `binding: { addresses, status, reason }`, where `addresses` are the listeners actually bound (`unbound` lists any the plan wanted but could not bind) and `status` is `loopback`, `tailnet`, `open`, `unavailable`, or `refused` (reason `auth_mode_local` or `auth_mode_hybrid`).

## Legacy team configuration

The following configuration and signed-token commands apply before an organization is claimed, and to hybrid deployments. Claimed organizations use the setup, invitation, and device provisioning flows described above. Non-admin legacy signed credentials with no agent, user, or project scope are rejected with `empty_scope`. Pre-upgrade API keys retain their explicit migration grace period.

### Configure a team daemon

Set the mode explicitly in the workspace `agent.yaml` used by the daemon:

```yaml
network:
  mode: tailscale

auth:
  mode: team
```

`auth.mode` defaults to `local` when omitted. With `auth.mode: team`, `network.mode: tailscale` binds loopback and the machine's tailnet addresses only; see [Tailscale serve and network binding](#tailscale-serve-and-network-binding).

Start the daemon with the password-login bootstrap supplied through a secret-safe environment mechanism:

```bash
SIGNET_ADMIN_USERNAME=admin \
SIGNET_ADMIN_PASSWORD='load-this-from-a-secret-manager' \
signet daemon start
```

The daemon creates its signing secret under `runtime/auth-secret` for non-local modes. Do not copy, commit, or distribute that file. The password value is not written to `agent.yaml`; a persisted configuration may contain only a password hash.

`signet daemon` by itself prints the command group help. The command that starts the service is `signet daemon start`.

## Bootstrap credentials safely

In team mode, token and API-key creation are admin-protected endpoints. A new server therefore needs an initial admin authentication path before it can issue API keys:

1. Set `SIGNET_ADMIN_PASSWORD` or `SIGNET_ADMIN_PASSWORD_HASH` when starting the daemon, as above.
2. Sign in to the dashboard with that admin credential, or authenticate against `POST /api/auth/login` from a secret-aware client. The dashboard also accepts an API key, which it exchanges for a browser session, and `signet dashboard` opens it signed in when `SIGNET_API_KEY` is set. See [Dashboard](/dashboard/#signing-in).
3. Use the resulting short-lived admin bearer session to create scoped API keys or tokens.
4. Store each issued key only in the remote consumer's secret store. The raw API key is shown once.

Do not put the bootstrap password, admin bearer token, or issued key into shell history, source files, screenshots, or `agent.yaml`. `SIGNET_API_KEY` is the normal client environment variable; `SIGNET_TOKEN` remains an older alias.

## Create and use API keys

Admins signed in to the dashboard can create, list, and revoke keys under **Settings → API keys**. From the CLI, once an admin bearer credential is available as `SIGNET_API_KEY`, create a named, scoped remote-client key:

```bash
signet api-key create \
  --name "work-laptop-pi" \
  --connector pi \
  --agent-id pi-work-laptop

signet api-key list
signet api-key revoke <id-or-prefix>
```

`--agent-id` restricts the credential to that agent scope. Connector keys are intended for remote connectors and receive their connector permission set. Clients send keys as bearer credentials:

```bash
SIGNET_DAEMON_URL=https://signet.example.test:3850 \
SIGNET_API_KEY='store-in-a-secret-manager' \
signet connector install pi --agent-id pi-work-laptop
```

Verify an installed remote client without printing its key:

```bash
curl -fsS "$SIGNET_DAEMON_URL/api/auth/whoami" \
  -H "Authorization: Bearer ***"
```

## Roles and scopes

| Role | Intended access |
|---|---|
| `admin` | Administrative actions and all lower-level permissions. |
| `operator` | Operational access without the admin permission. |
| `agent` | Core memory and document operations. |
| `readonly` | Recall only. |

A scope can restrict a credential by agent, project, or user. Use the narrowest role and scope that a remote client needs. Admin credentials bypass normal scope restrictions, so keep them short-lived and tightly controlled.

### Transcript deletion authorization

`DELETE /api/sessions/:key/transcript` requires `forget` permission in soft mode
or `admin` permission for `?purge=hard`, and an
explicit agent identity outside local mode. An agent-scoped credential supplies
that identity; an unscoped credential must send it. Session ownership and project
scope are checked before capture is bypassed or any evidence changes. Missing
and out-of-scope sessions both return `404`. Hard purge (`?purge=hard`) requires
an authenticated admin role in both team and hybrid modes, including localhost.
An admin credential restricted to `["admin"]` may hard-purge but may not soft-delete;
a credential restricted to `["forget"]` may soft-delete but may not hard-purge.
Pinned memories are retained in either mode. See the
[API contract](/api/sessions-hooks/#delete-apisessionskeytranscript).

## Password login configuration

Password login is enabled when one of these is available: `SIGNET_ADMIN_PASSWORD`, `SIGNET_ADMIN_PASSWORD_HASH`, or `auth.login.password.passwordHash` in `agent.yaml`. The default username is `admin`; set `SIGNET_ADMIN_USERNAME` or `auth.login.password.username` to change it. Persist a `pbkdf2-sha256$...` hash rather than a plaintext password.

OIDC SSO is available in claimed organizations. SAML remains reserved. OIDC client secrets are resolved by name from Signet Secrets; organization settings never hold secret values.

## Rotate and recover

Revoking an API key prevents further use of that key. The daemon rejects every request whose key check starts after the revocation is saved. A request whose key check was already running when the revocation was saved can still complete. Replacing or deleting the daemon signing secret invalidates existing signed tokens and dashboard sessions; restart the daemon afterward and issue fresh credentials. Treat this as an incident-recovery operation, not routine maintenance.
