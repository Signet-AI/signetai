---
title: "HTTP API"
description: "Signet daemon HTTP API reference."
---

The Signet [Daemon](/daemon/) exposes a REST API on `http://localhost:3850` by default.
All requests and responses use JSON unless otherwise noted. The base URL and
port are configurable via environment variables (see [Configuration](/configuration/)).

> Path note: `$SIGNET_WORKSPACE` means your active Signet workspace path.
> Default is `~/.agents`, configurable via `signet workspace set <path>`.

## Connection

```
Base URL: http://localhost:3850
SIGNET_PORT  — override port (default: 3850)
SIGNET_HOST  — daemon host for local calls (default: 127.0.0.1)
SIGNET_BIND  — bind host override (defaults to the configured network mode:
               127.0.0.1 for localhost mode; for tailscale mode, loopback plus
               tailnet addresses in team mode; outside team mode any
               non-loopback bind is refused and the daemon stays on 127.0.0.1)
```

### Request and response conventions

- JSON is the default request and response format.
- Authenticated modes use `Authorization: Bearer ***
- Most list endpoints accept `limit` and `offset` or a route-specific bounded
  limit. Out-of-range values return `400` or are clamped where noted.
- Errors generally use `{ "error": "human-readable message" }`; route-specific
  errors may include structured fields such as `status`, `code`, or
  `missingCapabilities`.

## Local host transport and remote feature policy

The Unix private socket serves the same middleware and route stack as TCP. Its OS-user authority comes from the listener, never a request header. In claimed organizations it admits the `local` administrator principal, records uid and username in audit events, requires explicit agents for agent-targeted operations, and does not grant classification visibility. TCP cannot acquire this authority.

`GET /health` and `GET /api/status` include `binding: { addresses, status, reason }` for the daemon's current auth mode: `addresses` are the listeners actually bound, and `unbound` appears when the plan wanted an address that could not be bound. A mode change closes the listeners the new mode does not allow before it applies. `status` is `loopback`, `tailnet` (team mode with `network.mode: tailscale`: loopback plus tailnet addresses), `unavailable` (no tailnet address at startup, so loopback only, reason `no_tailnet_address`), `open` (an explicit team-mode bind), or `refused` (a non-loopback bind outside team mode; the daemon stays on `127.0.0.1` and the reason names the auth mode, such as `auth_mode_local`). `GET /health` includes `localEndpoint: { status: "available", path }` or `{ status: "unavailable", reason }`. The socket is unavailable on Windows, so host tasks there require stopping the daemon. There is no privileged TCP fallback.

### GET /api/org/remote-features

Requires administrator permission, or the private host socket. Returns `{ features: [{ name, allowed }], neverRemote: ["METHOD /route", ...] }`. Every host feature is denied remotely until allowed by the operator. The dashboard reads this projection without mutation controls.

### POST /api/org/remote-features/:feature

Private socket only. Accepts exactly `{ allow: boolean }`. An unknown feature, including `never-remote`, returns `400`; a network caller cannot change the policy and receives `403` with reason `host_operation_local_only`. Changes are persisted by the operator settings owner and audited with the OS identity. They take effect without restarting the daemon.

An allowed feature admits organization administrators with `admin` permission. Members and credentials without that permission remain denied. Arbitrary secret commands/status, troubleshooting execution, server-path imports, transcript-path reads, native pickers, and arbitrary GraphIQ indexing are not opt-in features. Raw configuration-file writes remain socket-only; when `config.apply` is allowed remotely, `POST /api/config` translates only the bounded operator-settings section payload into the existing settings owner.

See [Server tasks](/organization/#server-tasks) for the feature names and CLI commands.

## Operator instance settings

### GET /api/org/operator/settings

Returns only `{ inference, embedding, sourcesDefaults, instructions, complete, trustedProxies }`. It requires a claimed organization and an unrestricted administrator user session. API keys, members, compliance-only callers, bound-agent/project credentials and scope aliases are refused with HTTP 403. The general `/api/config` route is socket-only by default; its remote opt-in accepts these same bounded sections, not raw files.

### PATCH /api/org/operator/settings

Accepts exactly one section per request:

- `{ section: "inference", value: { provider, model, endpoint, credentialRef, allowRemote } }`. Providers: `none`, `openai-compatible`, `openai`, `anthropic`, `google`, `openrouter`. A configured provider needs a model; OpenAI-compatible targets need an endpoint. Non-loopback processing requires `allowRemote: true`.
- `{ section: "embedding", value: { provider, model, dimensions, endpoint, credentialRef } }`. Providers: `none`, `native`, `ollama`, `llama-cpp`, `openai`; dimensions are integers from 1 through 65,536. Configured embedding providers need a model; non-native endpoints are explicit.
- `{ section: "sourcesDefaults", value: { agentId, classificationId } }`. The agent must be available to the caller; a classification reference must be visible. These defaults do not replace the sources owner's write admission.
- `{ section: "instructions", value: "organization instructions" }`, at most 65,536 UTF-8 bytes, saved as the instance's `AGENTS.md`.
- `{ section: "complete", value: true }`, durably completing operator setup.
- `{ section: "trustedProxies", value: ["127.0.0.1", "::1"] }`, writing `auth.trustedProxies` (at most 256 IP addresses or CIDRs; anything else returns 400 `invalid_trusted_proxies`). The daemon applies it when it reloads `agent.yaml`. `POST /api/org/remote/enable` writes the same `auth.trustedProxies` key directly, only after its HTTPS check passes; GET returns the current list as `trustedProxies`.

Unknown fields are rejected. Endpoints are HTTP(S), without credentials, query strings or fragments. Optional endpoints and secret references use `null`. Secret references are existing uppercase Secrets names, not values; hosted provider credentials must use a reference. The response never returns secret values or other configuration sections. A successful PATCH returns the same constrained projection as GET. Publication uses the existing atomic runtime-config writer and excludes overlapping pipeline/config transitions; contention returns HTTP 409. Settings read/update and denied authorization events are audited without instruction text or secret values. An embedding configuration save does not claim that index migration has completed.

MCP tools `signet_operator_settings_get` and `signet_operator_settings_set` use these routes and the same administrator-session requirement.

## Organization reads and exports

In a claimed organization, the organization agent reads across non-archived
agents. Selecting a personal agent narrows that view; it does not grant mutation
authority over that agent. Classifications, including overlapping audiences,
still apply to administrators. An unreadable item returns the same response as a
missing item. List totals and pagination describe only readable items.

Local shared and group policies do not widen derived tables that lack a
visibility column: those reads stay within the selected agent. Content and
source duplicate lookups also require the prospective row's inherited
classifications, not just matching content. An idempotency key matches only the
same author's earlier write.

Memory, document, artifact, and transcript responses expose `authorUserId`.
Transcripts also expose `speakerUserId`. These identify the original contributor,
not the current owner of the agent.

| Method | Path | Query / result |
| --- | --- | --- |
| GET | `/api/org/export` | `author=<userId>`, optional `agentId`; recall permission and self or admin; readable authored rows as NDJSON |

`GET /api/org/export?author=<userId>` returns `application/x-ndjson`. A user can
export their own contributions; an administrator can select another author.
Both require the `recall` permission. By default, the export includes every agent
the caller can read; `agentId` narrows that selection.
The export still uses the caller's agent, project, and classification access.
Each line has `kind` (`memories`, `session_transcripts`, or `memory_artifacts`)
and explicit public fields, including `authorUserId`. Internal storage columns
are omitted, and credentials in content are redacted. It does not include
unreadable contributions or documents. Owner pages are bounded to about 4 MiB;
large content is fetched through byte-range reads and formatted outside the
daemon event loop, so the owner IPC limit does not truncate larger records. A failure after
streaming begins ends with a terminal `{"kind":"error"}` record rather than a
successfully truncated export. The response is not cached.

Source counts and health reflect the readable source population. Organization
views omit unscoped indexing-job progress and extraction outcomes. Source
snapshots accept up to 1,000 readable artifacts per request. Embedding projections
are computed outside the DB owner from bounded readable selections, with a
5,000-item maximum. Their cache is keyed by readable agents, compartments, and
project scope; a projection never reuses geometry from another audience.
UMAP fitting runs in a worker thread, with at most two concurrent content workers
and a 30-second fitting deadline. Request abort and daemon shutdown terminate
active workers. Population counts and pagination metadata are refreshed on each
request rather than cached with the geometry.

In organization mode, an imported file's `content` endpoint returns only its
readable inventoried JSONL records, in file order. It has
`X-Signet-Import-View: readable-records` and no original-file `Content-Length`.
Bulk transcript exports accept offsets up to 10,000, applied in the scoped SQL
query before streaming begins.
Records are unavailable until inventory has identified them. Import counters
exclude unreadable records and sources. Local-mode downloads retain the original
uploaded bytes.

## Classifications

Organization-mode classifications separate content access from agent ownership.
Definitions are visible to their audience; compliance officers can manage all
definitions without gaining access to their content. A hidden definition and a
missing definition return the same `404` body: `{ "error": "Not found" }`.

| Method | Path | Body / result |
| --- | --- | --- |
| GET | `/api/classifications` | Definition array, audience-filtered unless compliance; managers also receive `audience` and `appliers` with principal display names. |
| GET | `/api/classifications/:id` | One visible definition; principal metadata only for managers. |
| POST | `/api/classifications` | `{ name, color?, description?, audience: [{ kind: "user" \| "group", id }], appliers?: [] }`; compliance; `201 { id }` |
| PATCH | `/api/classifications/:id` | `{ name?, color?, description?, archived? }`; compliance |
| PUT | `/api/classifications/:id/audience` | Array of `{ kind, id }`; replaces the audience; compliance |
| PUT | `/api/classifications/:id/appliers` | Array of `{ kind, id }`; replaces appliers; compliance |
| POST | `/api/classifications/:id/preview` | `{ target }`; returns caller-readable `{ evidence, derived }` counts |
| POST | `/api/classifications/:id/apply` | `{ target }`; returns `202 { jobId }` |
| POST | `/api/classifications/:id/remove` | `{ target }`; compliance; returns `202 { jobId }` |
| POST | `/api/classifications/jobs/:jobId/cancel` | Compliance with unrestricted project access; requests cancellation of a pending/running apply job. Returns `202 { jobId, status }`, or `200` after durable cancellation with `?wait=1`. An agent-bound credential remains limited to its agent. Completed jobs and legacy jobs lacking prior-assignment state require explicit removal (`409`). |
| GET | `/api/classifications/:id/items` | `{ items, nextCursor }`; up to 100 assignments; opaque cursor |

A target is `{ kind: "memory" | "session" | "source" | "agent", id, agentId }`.
The agent target's `id` and `agentId` must agree. Apply requires compliance or
target ownership and admission by the appliers list (an empty list permits
owners). Removing requires compliance. Archived definitions reject apply with
`409`. Add `?wait=1` to apply or remove to wait for the job's terminal result.
A `202` without waiting reports acceptance, not completion. Large transitions
commit bounded batches and yield between them, moving each evidence row and
its directly derived copies atomically. A failed batch rolls back its moves and
cursor, not earlier batches. Pending and running jobs resume after restart;
only one classification job runs per agent at a time. Five consecutive batch
failures fail the job with a recorded error and audit event; queued jobs can
then proceed. Applying hides matching content immediately, although search
ranking statistics remain transitional until the batches finish. An applied
restriction survives a failed job until retry or removal. Preview requires acting
authority for the target agent, even when the caller may read its content.

Audience members receive only assignments whose content is readable under their
full scope. Memory items include `{ id, content }` in `memory`. Compliance
outside the audience receives target identifiers only, never memory content.
Credential agent and project bindings also restrict classification targets and
item listings. Definition management and compliance-only mutations require the
credential’s `classify` permission; an owner can apply an admitted classification
without that compliance permission.

Overlapping classifications require membership in every audience. Access and
membership changes invalidate the owner-side readable-compartment cache in the
same database transaction.

### Recall and prompt context

`POST /api/memory/recall`, `GET /api/memory/search`, and MCP recall use the same
retrieval operation. The daemon resolves read access from the authenticated
principal; a request body cannot supply or widen its `readScope`. Organization
agent reads cover non-archived agents, while personal and team agent reads stay
within the selected agent. Classification audiences and credential project
bindings apply before candidate ranking and result limits. Unreadable
compartments do not contribute to the reader's full-text or vector ranking.
A readable memory stays current for a reader who cannot read its successor.
Recall and prompt context follow the same rule as memory detail, history, and
lineage reads; a hidden successor does not suppress its predecessor.

### Supersede audiences

A supersede link may only point to a memory that every reader of the
superseded memory can also read: the same agent and project, visibility at
least as broad, and no classification the superseded memory lacks.
`POST /api/memories/:id/supersede` and `POST /api/memory/remember` with
`supersedes` refuse a narrower successor with HTTP 409 and
`status: "supersede_narrows_audience"`. The caller can read both memories, so
the refusal reveals nothing hidden.

When classification makes an existing successor narrower than its predecessor,
the same owner transaction detaches the link. The predecessor becomes current
again for every reader and its evidence is unchanged. A `supersede_detached`
history event on the successor records the predecessor and the original
supersede time and reason; only the successor's audience can read it, and a
reader of the successor who cannot read the predecessor sees the predecessor
id, time, reason, and restored-record id as `null`. When the
classification is removed, or the predecessor is classified to match, the link
is restored from that event and a `supersede_restored` event is added. A
classification job labels its targets while it is pending or running, so a
supersede in that window can detach a link too. If the job is cancelled, is
reversed before it publishes, or fails before it starts, links detached during
its window are restored with a `supersede_restored` event whose reason is
`classification_cancelled` or `classification_failed`. Only records on the job's
own target memories in the job's agent are considered. The first bounded batch
is restored in the same transaction; a larger window continues in a resumable
`supersede-restore` job owned by the job's creator, and a cancelled job reports
`cancelled` only after that restore completes. If the restore job fails, the
cancel fails with HTTP 409 `supersede_restore_failed`; cancelling the job again
resumes the restore. A job that fails while it still fences its target re-runs the
narrowing-link repair. A memory has at most one successor: when it was
superseded again after a detach, only its newest successor is restored, and an
older detached successor stays recorded in its own history. History event ids
for these records are opaque and say nothing about other successors.
Organization databases upgraded with narrowing links detach them in a bounded,
resumable background repair. Local mode has no classifications and is
unaffected.

An ontology proposal whose replacement memory would be narrower than the claim
memory it supersedes cannot be applied. Applying it returns HTTP 409 and ends
the proposal `rejected`, with `rejected_by: "signet:supersede-audience"` and
`result: {"reason":"supersede_narrows_audience"}`. The proposal keeps the
replacement's labels, so only readers of the narrower material see it, and
nothing is recorded on the superseded memory.

`GET /api/memory/:id/lineage` follows live `superseded_by` links only. While a
link is detached the predecessor is current, so lineage does not show it; the
successor's `GET /api/memory/:id/history` is where readers of the successor see
the detached relationship.

Session-start and prompt-submit context use that same read access, independently
of a redirected personal write agent. Generated `MEMORY.md` context is rendered
from readable, still-supported entries rather than injecting the shared disk
projection. It does not report omitted entries.

Recall responses never include read provenance or compartment ids. The daemon
keeps that provenance internally so recall telemetry and the session recall
ledger still carry the labels of copied inputs, including inputs omitted from a
model summary's final result list.

Native artifact results use ids of the form `native-artifact:<digest>`. The
digest comes from the artifact's agent and source path, so the id stays the same
across re-indexing and does not change when other rows are inserted. Earlier
releases returned `native-artifact:<number>` ids. Feedback still accepts an
older id that was recorded for the session, but new responses never return
them. Recall dedupe treats the new id as a different item, so an artifact already
shown in the current context can appear once more after an upgrade.

## Authentication

The daemon supports three [Auth](/auth/) modes, set in `agent.yaml`:

- `local` — no authentication required. All requests are trusted. This is
  the default for single-user local installs.
- `team` — all requests require a `Bearer` token in the `Authorization`
  header.
- `hybrid` — requests from `localhost` are trusted without a token; requests
  from any other origin require a `Bearer` token.

Tokens use Signet's signed bearer-token format with a role, optional scope, and
optional permissions. Dashboard password login uses `POST /api/auth/login` to
exchange the configured admin username/password for an admin session token, and
`POST /api/auth/session` exchanges any valid credential, including an API key,
for a session with the same claims. The dashboard shell, `/api/auth/login`,
`/api/auth/methods`, `/api/auth/whoami`, `/api/auth/handoff/redeem`, and
reserved `/api/auth/sso/*` and `/api/auth/saml/*` provider paths are reachable
without an existing bearer token so users can sign in. Other daemon API routes
remain protected in `team` mode. See [Core configuration](/api/core-configuration/#auth).

### Organization identity API

After a team workspace is claimed, credentials resolve a server-side principal. User deactivation, session revocation, device revocation, and key revocation take effect on the next request. Legacy signed tokens are rejected with `401 legacy_token`. Existing API keys keep their migration grace period; new credentials must have an owned identity or explicit scope.

Browser login and claim responses set `signet_session_<suffix>` and `signet_csrf_<suffix>`, where the suffix identifies this instance; the `x-signet-csrf-cookie` response header names the CSRF cookie (see [Authentication](/auth/)). Cookie-authenticated POST, PUT, PATCH, and DELETE requests require `x-signet-csrf`. Device sessions use `sig_ses_` access and `sig_ref_` rotating refresh tokens. Bearer requests do not require CSRF. `whoami` returns organization (with `solo: true` while exactly one active user exists and no invitation is pending), user, groups, credential, effective permissions, default read/write agents, providers, and `hybridProxyDetected`; `effectiveAccess` remains a boolean; the new `accessMode` field is `open`, `authenticated`, or `none`.

All organization API bodies are JSON. Error responses include `error` and `reason`; missing permissions may also name `required`. `401` responses include `WWW-Authenticate: Bearer`. Invitation, device-start, device-token, refresh, claim, login, methods, and OIDC entry points are open. Other operations require authentication and the authority noted below.

| Method | Path | Body or behavior |
|---|---|---|
| GET | `/api/auth/methods` | Mode, organization claim state, and available password/OIDC providers. |
| GET | `/api/auth/whoami` | Resolved identity and effective access; safe without a credential. |
| GET | `/api/auth/profile` | Own profile, `identityProvider` ownership metadata and `editableFields`; never accepts another user's identity. |
| PATCH | `/api/auth/profile` | User session; `{ displayName? }`; any `email` field returns 403 `email_change_requires_admin`. Admins change email through the org users API. SSO-managed identity fields are read-only. |
| POST | `/api/auth/password` | Password session only (keys get 403, SSO-only accounts 409 `password_login_unavailable`); `{ currentPassword, password }` with a new password of at least 12 characters. A wrong current password returns 401 `invalid_credential`. Attempts are throttled like `POST /api/auth/login`, per user and per client, before the password is checked, so a throttled right guess and a throttled wrong guess both get `429 rate_limit` with `Retry-After`. Revokes every other session of the user, browser, CLI and desktop, with their refresh tokens; only the calling session stays. API keys are not revoked. Returns `{ userId, revokedSessions }`. |
| GET | `/api/auth/onboarding` | Unrestricted user session; own `{ version, acknowledged, complete }` visibility acknowledgement. No identity or scope parameters. |
| POST | `/api/auth/onboarding` | Unrestricted user session; `{ action: "acknowledge", version: "organization-visibility-v1" }` records the human visibility acknowledgement, or `{ action: "complete" }` completes onboarding after acknowledgement. Audited and durable; credentials cannot acknowledge for another user. |
| PATCH | `/api/auth/preferences` | User session; `{ defaultReadAgentId }` sets only the caller's default read agent. |
| POST | `/api/auth/login` | `{ username, password, client?: "browser" }`; returns user, expiry, CSRF, and session cookies. Rate limited by account plus client IP, and by client IP. Existing passwords remain valid; setting a new local-account password requires at least 12 characters. |
| GET | `/api/auth/sso/start` | OIDC authorization redirect; optional `continuation` is a single-use code with a 60-second TTL, never an invitation token. |
| GET | `/api/auth/sso/callback` | PKCE code exchange with one-use state and nonce validation. |
| POST | `/api/auth/logout` | `{ all?: boolean }`; revoke this session or all of your sessions, not connector keys. With no session and `all` omitted/false, returns `{ ok: true, revoked: 0 }` without recording a logout. Session-management mutations require an interactive session or `admin` permission. |
| GET | `/api/auth/sessions` | Your sessions, without token hashes. |
| DELETE | `/api/auth/sessions/:id` | Revoke an owned session; admin may revoke another user's. |
| POST | `/api/auth/device/start` | `{ client: "cli" | "desktop", deviceName, platform? }`; returns device/user codes, verification URLs, 2-second poll interval, 600-second expiry. Limited to 20 starts per IP and 100 globally per minute. Device sessions use the 30-day default refresh lifetime independently of the approver’s session. Continued access and refresh respect explicit device/session revocation. |
| GET | `/api/auth/device/:userCode` | Signed-in user previews the device requesting approval. |
| POST | `/api/auth/device/approve` | `{ userCode, decision: "approve" | "deny" }`. |
| POST | `/api/auth/device/token` | `{ deviceCode }`; `428 authorization_pending`, `429 slow_down`, `403 denied`, `410 expired`, or access/refresh tokens. |
| POST | `/api/auth/refresh` | `{ refreshToken }`; rotate both tokens. A rotated-away token returns the same current pair until the new access token or refresh token is first used, bounded by 24 hours. Later reuse revokes the session with `refresh_reuse`. |
| GET | `/api/auth/devices` | Your devices and connector keys. |
| PATCH | `/api/auth/devices/:id` | `{ name }`; owned device only. |
| DELETE | `/api/auth/devices/:id` | Revoke the owned device, its sessions, and its keys. |
| GET | `/api/auth/connector-keys/:id/errors` | Owning user session only; latest 10 verified-key failures in seven days, as `{ at, status, reason }`; no request bodies. |
| POST | `/api/auth/connector-keys` | User session required. `{ harness, deviceId, agentId? }`; `201 { key, secret }`, secret shown once. |
| GET | `/api/auth/connector-keys` | Your connector keys. |
| DELETE | `/api/auth/connector-keys/:id` | Revoke your key. |
| POST | `/api/auth/api-keys` | `{ name, agentId?, permissions, expiresAt, kind?: "personal" | "shared" }`; personal keys expire within 365 days. Shared requires an agent and `admin` permission or an interactive group owner with `modify`. |
| GET | `/api/auth/api-keys` | Your keys; `?all=1` requires admin. |
| DELETE | `/api/auth/api-keys/:id` | Revoke an owned key; admin may revoke any key. |
| GET | `/api/org/convert/browser` | Local mode, from a browser at a loopback `Host` with a same-origin request over loopback. Issues the per-daemon conversion token (`SameSite=Strict` cookie plus the `csrf` value to send as `x-signet-convert-csrf`) and suggests `suggestedUsername` and `suggestedDisplayName` from the host account. |
| GET | `/api/org/convert` | Private socket (Windows: loopback with `x-signet-conversion-token`); a loopback caller while still in local mode; or, after conversion, the converting administrator's own session. While a revert is `reverting` and the organization is already unclaimed, the private socket (the daemon's own OS user) is admitted here, to `/api/org/convert/:id` and to `/revert` of that job, and nowhere else; TCP stays `401`. Latest personal-workspace conversion: `{ conversion: { jobId, phase, status, mode, modeApplied, revertAvailable, snapshot, organizationAgentId, labeling: { done, pending?, failed?, complete?, errors?, agents? }, changedFiles, error } \| null }`. `modeApplied` is false when the daemon's live mode does not match the phase. `labeling.agents` lists `{ agentId, status, labeled, error }`. Phases: `prepared`, `committed`, `credentials_stored`, `files_relocated`, `cutover`, `labeling`, `complete`, `reverting`, `reverted`. A failed run reports `error: "labeling_failed"`; a revert that could not finish reports `error: "revert_incomplete: <reason>"` until a rerun completes. |
| GET | `/api/org/convert/:id` | Same admission; one conversion's view. |
| POST | `/api/org/convert/prepare` | Local mode only; socket, a loopback browser with the conversion token, or loopback without `Origin` when the socket is unavailable. `{ snapshot? , backupRoot? }`: without `snapshot` the daemon writes the snapshot itself (files copied, database through `VACUUM INTO`), under `backupRoot` or `~/.signet/backups`; a browser cannot choose either. Returns `{ jobId, phase, snapshot, inventory }`, plus the one-time `setupToken` over the socket or to the browser. `409 null_agent_rows` while evidence has no agent. |
| POST | `/api/org/convert/:id/commit` | Local mode only. `{ setupToken, organizationName, admin: { username, displayName, email?, password }, harnesses, legacyKeys?, hostFeatures?, deviceName? }`. `username` must be lowercase letters, numbers, dots or dashes, starting and ending with a letter or number, at most 64 characters. Over the socket, one transaction claims the instance, makes every agent the claimant's private personal agent, creates the organization agent, and mints a host device, CLI session and connector keys; it returns `{ controlToken, session, keys[] }` once, with `Cache-Control: no-store`. From a loopback browser it mints only a browser session (set as cookies), acknowledges and cuts over in the same request, and returns `{ jobId, phase, mode, modeApplied, user, csrf, expiresAt }`. |
| POST | `/api/org/convert/:id/ack` | `{ keyIds, sessionStored }`; revokes keys not listed and records `credentials_stored`. |
| POST | `/api/org/convert/:id/cutover` | Moves root identity files under `agents/default/`, writes host feature policy, sets `auth.mode: team` and switches the running daemon to organization mode without a restart; returns `{ phase, mode, modeApplied, listeners }`. Idempotent on resume. |
| POST | `/api/org/convert/:id/labeling/retry` | Socket, control token, or the converting administrator's session. Re-arms failed labeling jobs, clears `labeling_failed`, audits `conversion.labeling_retried`, and resumes labeling without a restart; returns the conversion view plus `rearmed`. `409` outside `cutover` and `labeling`. |
| POST | `/api/org/convert/:id/revert` | Socket (Windows: loopback with control token) or the converting administrator's loopback browser session. Only while the claimant is the only user who has ever existed and labeling is done; otherwise `409 conversion_has_members` or `409 conversion_labeling`. First removes Signet's remote access (serve handler, public URL, `auth.trustedProxies`); if it cannot, `503 remote_teardown_failed` and nothing changes. Then moves the job to `reverting`, expires unused invites and removes the private labels while organization credentials keep working. The switch to personal mode is one step: requests that arrive during it are held, not refused; harness turns already admitted finish first, and if they do not within 30 s the answer is `503 authority_busy` with nothing switched. In that step the organization is unclaimed, the claimant's sessions, devices and keys are revoked, and their session speaker bindings are cleared. It then writes `auth.mode: local` and switches the running daemon back without a restart; `{ phase, mode, modeApplied, changedFiles }`. Rerunning it after an interruption continues from where it stopped. If restoring files, settings or the mode fails after the switch, the reason is recorded on the job and the answer is `503 revert_incomplete`; fix the cause and rerun. |
| POST | `/api/org/password-reset` | Private socket from the daemon's OS user only (`403 host_operation_local_only` otherwise). `{ password }` (12+ characters). Only while exactly one user exists (`409 password_reset_requires_single_user`). Sets the password, revokes every session of that user (browser, CLI and desktop, with their refresh tokens; API keys are not revoked), audits `user.password_reset`; returns `{ userId, revokedSessions }`. |
| POST | `/api/org/claim` | `{ setupToken, organizationName, admin: { username, displayName, email?, password } }`; consumes setup token and creates the first admin/browser session. `409 conversion_in_progress` to a valid setup token while a conversion revert is unfinished (a wrong token is `401`); a prepared, uncommitted conversion is cancelled by the claim. |
| POST | `/api/auth/invites/lookup` | JSON `{ token }`; returns organization, role, and optional invite email. Tokens never appear in API paths. |
| POST | `/api/auth/invites/accept` | `{ token, username, displayName, password? }`; browser session or `ssoStartPath`. A used, expired or unknown token, including one used by a concurrent accept, is `404 not_found`. A username someone already has is `409 username_taken`, and the invitation stays usable. If the invitation's email address has meanwhile come to belong to an account (compared ignoring letter case), the answer is the same `404 not_found` as a used invitation, because whether an address has an account is not shown to people who are not signed in. |
| GET | `/api/org/users` | Admin; optional `status`, `role`, `group`, `q`. |
| POST | `/api/classifications/:id/purge-author` | Classification manager in the audience; `{ userId, dryRun? }` for a deactivated author. Previews actor-readable counts by default; execution returns 202 `{ jobId }`. Hidden rows remain untouched; the initiating actor’s private job reports `incomplete` / `hidden_material_remains` without hidden counts or IDs. |
| GET | `/api/org/users/lookup` | Admin or compliance, without agent/project restrictions; required `q` (2–128 characters) searches active display names/emails. Limited to 30 queries per principal per minute (429 with `Retry-After`). Returns `{ users: [{ id, displayName, email }], nextCursor }`; optional `limit` (1–50, default 20) and `cursor`. |
| PATCH | `/api/org/users/:id` | Admin; `{ role?, compliance?, displayName?, email? }`; an `email` another account uses, ignoring letter case, is `409 email_in_use`. |
| POST | `/api/org/users/:id/deactivate` | Admin; `{ mode: "keep" | "transfer" | "purge", transferTo?, dryRun?: true }`; plan, or `202 { jobId }` when `dryRun: false`. |
| POST | `/api/org/users/:id/reactivate` | Admin; does not restore revoked credentials. |
| POST | `/api/org/invites` | Admin; `{ email?, role, groupIds }`; an `email` that already belongs to an account, ignoring letter case, is `409 email_in_use`; returns `{ inviteId, inviteUrl, linkWarning, expiresAt, email }`. `inviteUrl` is always a one-use link for the administrator; it uses the public URL or, without one, the daemon's own loopback address, never the request's `Host`. An emailed invitation gets its own separate link when the email is sent; using either link accepts the invitation and ends both. `email` is `{ status: "queued", to }` when email is set up, a public URL is set and the invitation has an address, otherwise `{ status: "not_sent", reason: "email_not_configured" \| "no_public_url" \| "no_address" }`. `linkWarning` is set when the link only works on the host machine. |
| GET | `/api/org/invites` | Admin; invitation metadata with the latest email's `email_status` (`queued`, `sent`, `failed`, `cancelled`), `email_error`, `email_sent_at` and `email_attempts`; never token hashes. Mail that was waiting when email was turned off or the public URL was cleared is `cancelled` with `email_error` starting `Not sent:`. |
| POST | `/api/org/invites/:id/link` | Admin; `{}`. Replaces the administrator's link for a pending invitation and returns `{ inviteId, inviteUrl, linkWarning }`; the previously copied link stops working, an emailed link keeps working. 409 when the invitation was used or expired. |
| DELETE | `/api/org/invites/:id` | Admin; revoke invitation and cancel its queued email. |
| POST | `/api/org/invites/:id/resend` | Admin; `{}`. Replaces both of the invitation's links, extends it seven days and queues a new email; every earlier link stops working. 409 `invite_used`, `invite_without_address`, `email_not_configured` or `public_url_required`. Same response shape as creating an invitation, including a new `inviteUrl`. |
| GET | `/api/org/email` | Admin; `{ configured, settings, presets, publicUrl, outbox: { queued, failedLastWeek } }`. `settings.passwordSet` says whether a password is stored; the password is never returned. |
| PUT | `/api/org/email` | Unrestricted admin session (API keys and key-derived sessions receive 403); `{ preset, host, port, security: "tls" \| "starttls" \| "none", username?, password?, fromName, fromAddress, replyTo?, passwordReset? }`. `none` is accepted only for a loopback host. A write-only `password` is stored in Signet Secrets and verified before the settings are published; omit it to keep the stored one, unless `host`, `port`, `security` or `username` changes, which needs it again (`400 smtp_password_required`, nothing changed). A bracketed IPv6 `host` is stored without brackets. 503 `secret_store_unavailable` when Secrets can't store it. |
| DELETE | `/api/org/email` | Unrestricted admin session; turns email off, cancels queued messages and removes the stored password. Returns `{ configured: false, cancelledMessages }`. |
| POST | `/api/org/email/test` | Admin; `{}`. Sends a test email to the caller's profile address within 20 seconds. `{ sent: true, to }`, or 502 `email_send_failed` with the server's answer (secrets redacted), 409 `email_address_missing` or `email_not_configured`, 429 after five tests a minute. |
| POST | `/api/auth/password-reset/request` | Open; `{ email }`. Always `202 { accepted: true }` when reset by email is available, whether or not an account matches; 404 `password_reset_unavailable` when it isn't (email off, reset off, password sign-in off or no public URL, all with the same answer); 429 past ten requests per client in 15 minutes. Emails a 30-minute single-use link to `/auth/reset/<token>` on the public URL. Earlier links keep working; an account has at most three, and a fourth retires the oldest. At most three emails per address an hour, without a different answer past that. |
| POST | `/api/auth/password-reset/complete` | Open; `{ token, password }` with a new password of at least 12 characters. Sets the password, voids the person's other reset links and revokes every session and refresh token. Returns `{ reset: true, revokedSessions }`; 400 `invalid_reset_token` for an unknown, used or expired link or when reset by email was turned off. |
| GET | `/api/org/remote` | Host operator only: the private socket, or an admin browser session at a loopback address on the instance host (same-origin, not forwarded); everything else gets 403 `host_operation_local_only`. Also available in local mode (socket or loopback browser), so leftover exposure stays visible. Returns `{ enabled, publicUrl, publicUrlInvalid, backend, tailscale }`; a stored public URL that fails the public URL rule reads as `publicUrl: null` with `publicUrlInvalid: true`; `tailscale` is `{ available: true, host, funnel, handler: "signet" \| "absent" \| "foreign", proxy, exposures }` or `{ available: false, reason, error }`. `exposures` lists every other serve, Funnel or TCP entry, on any port, that forwards to Signet's port: `{ where, path, target, funnel }`. |
| POST | `/api/org/remote/enable` | Same admission. `{ publicUrl? }`. Without `publicUrl`, runs `tailscale serve --bg --https=443 http://127.0.0.1:<port>`; refuses while Funnel is on for that handler or any entry reaching Signet (409 `tailscale_funnel_on`), while another serve or TCP entry on any port already forwards to Signet (409 `tailscale_exposed_elsewhere`), or when another app owns the handler (409 `tailscale_handler_taken`). Organization mode only (409 `local_mode`). Proves the public URL answers over HTTPS with a one-time `POST /api/org/remote/probe` through it (503 `public_url_unverified` otherwise); only then sets `auth.trustedProxies` to loopback and saves the URL. A failure after any change undoes every change, including a serve handler it added; if undoing fails it returns 503 `remote_enable_rollback_failed`. Returns `{ enabled, publicUrl, exposure, serve, trustedProxies, joinCommand }`. One change runs at a time (409 `remote_access_busy`); each `tailscale` call has a 15-second deadline and is cancelled at shutdown. |
| POST | `/api/org/remote/disable` | Same admission, in organization or local mode. Removes only Signet's serve handler, clears the public URL, and removes `auth.trustedProxies` when it is the loopback list Signet set (in local mode, always); `{ enabled: false, serve: "removed" \| "absent" \| "foreign" \| "unavailable", publicUrl: null }`. Idempotent. |
| POST | `/api/org/remote/probe` | Unauthenticated one-time check used by enable. `{ nonce }`; an unknown or used nonce returns 409 `invalid_nonce`, a plain-HTTP arrival 400 `public_url_not_https`, another origin 409 `public_url_mismatch`. |
| GET | `/api/org/groups` | Group directory. |
| POST | `/api/org/groups` | Admin; `{ name, description? }`. |
| GET | `/api/org/groups/:id` | Group and its members. Administrators (admin role and `admin` permission) see any team's members; other people see only teams they belong to, and get the same `404 not_found` for any other team as for one that does not exist. Only administrators get the member list of Everyone; others get the team without `members`. |
| PATCH | `/api/org/groups/:id` | Admin; `{ name?, description? }`. |
| DELETE | `/api/org/groups/:id` | Admin; remove group membership. |
| PUT | `/api/org/groups/:id/members/:userId` | Admin or group owner; `{ role: "owner" | "member" }`. Demoting the team's last owner returns `409 last_owner`. |
| DELETE | `/api/org/groups/:id/members/:userId` | Admin or group owner. Provider-managed groups reject manual edits with `409 managed_by_idp`. Removing the team's last owner returns `409 last_owner`; make someone else an owner first or delete the team. |
| GET | `/api/agents` | Visible agents only, with kind, owner user/group, archive state, and `canActAs`. Agent-target classifications hide the identity as well as content. |
| GET | `/api/agents/:id` | Visible agent metadata; hidden and unknown IDs both return `404 not_found`. This applies to every by-ID agent route. |
| POST | `/api/agents` | `{ name, kind: "personal" | "team", ownerGroupId?, newTeam?: { name, description? } }`; self-service personal policy or team ownership/admin required. A team agent needs `ownerGroupId` or `newTeam` (`400 team_required`); `newTeam` is administrator-only and creates the team and agent in one write, returning `{agentId, groupId}`. |
| PATCH | `/api/agents/:id` | Admin; `{ name?, ownerUserId?, ownerGroupId?, archived? }`. |
| GET | `/api/org/agents/legacy` | Admin; legacy agents awaiting mapping. |
| POST | `/api/org/agents/:id/map` | Admin; `{ kind, ownerUserId?, ownerGroupId? }`. |
| GET | `/api/org/upgrade` | Unrestricted admin; bounded legacy agent/key inventory, active owner choices, deadline, and recent jobs. |
| POST | `/api/org/upgrade/preview` | Unrestricted admin; `{ mappings: [{ agentId, kind, ownerUserId?, ownerGroupId? }], keys: [{ id, action: "assign", userId } \| { id, action: "revoke" }], legacyKeyDeadline }`; `201` durable draft with `revision` and authoritative `preview`. |
| GET | `/api/org/upgrade/:id` | Unrestricted admin; durable phase, status, preview, applied plan, step progress, and error. |
| PUT | `/api/org/upgrade/:id` | Unrestricted admin; `{ revision, plan }` replaces an unconfirmed draft and issues a new revision. |
| POST | `/api/org/upgrade/:id/confirm` | Unrestricted admin; `{ revision }`; validates inventory and starts the exact reviewed plan, `202`. |
| POST | `/api/org/upgrade/:id/cancel` | Unrestricted admin; `{ revision }`; cancels an unconfirmed draft without ownership/key/deadline writes. |
| POST | `/api/org/upgrade/:id/resume` | Unrestricted admin; `{ revision }`; continues an interrupted applying job, `202`, never reapplies committed steps. |
| GET | `/api/org/access/:userId` | Administrator role or compliance authority plus the credential’s `audit` permission; effective roles, groups, `teams` (`{id, name, role, managedBy}`), visible act-as agents (team rows include `team: {id, name}`), and readable classifications. Every list is limited to what the caller can read: an agent or classification outside the caller's own audience never appears, not even as a count, so the answer is the same as if it did not exist. |

| GET | `/api/org/access/:userId/agents/:agentId` | Same authority as above. `{allowed, reason, summary, team, permissions}`: whether one person can use one agent and why, in one sentence. `reason` is `organization_agent`, `personal_owner`, `team_member`, `administrator`, `not_owner`, `not_in_team`, `administrators_only`, `classified`, `archived` or `deactivated`. An agent the caller cannot see returns the same `404` as an unknown agent. |
| GET | `/api/org/agents/:id/access` | Same authority. `{agent, rule, team, people, classifications}`: who can use the agent (`rule` is `everyone`, `owner`, `team`, `administrators` or `nobody`), each person's memory permissions and `via`, and the agent's classifications. People outside an agent classification's audience are omitted. |
| POST | `/api/org/agents/:id/access` | Administrator, or a signed-in owner of the agent's team. Body `{userId}`. Adds the person to the team agent's team; returns `{granted, team, alsoGrants}` naming the other team agents the change affects. `409` with `everyone_has_access`, `personal_agent`, `administrators_only`, `team_required`, `archived` or `managed_by_idp` otherwise. |
| DELETE | `/api/org/agents/:id/access/:userId` | Same authority. Removes the person from the team agent's team; returns `{revoked, team, alsoRevokes}`. `409 not_through_team` when their access does not come from that team. Removes only `member` memberships: a team owner returns `409 team_owner`, and nothing changes; change their team role first. |
| GET | `/api/org/settings` | Admin; organization policy and OIDC configuration, never client-secret values. A stored public URL that fails the public URL rule reads as `publicUrl: null` with `publicUrlInvalid: true`. |
| PATCH | `/api/org/settings` | Admin; name, agent model, self-service, login policy, TTLs, legacy deadline, retention, public URL, OIDC. `publicUrl` must be an `https://` origin (`http://` only on a loopback host) without credentials, path, query or fragment; it is stored without a trailing slash, otherwise `400 invalid_public_url`. Clearing it marks waiting mail not sent and voids reset links; changing it to another origin voids reset links, in the same transaction. |
| GET | `/api/org/keys` | Admin; filter by `userId`, `deviceId`, `harness`, `agentId`, `legacy`. |
| POST | `/api/org/keys/revoke` | Admin; `{ ids: [] }`; `202 { jobId }`. |
| PATCH | `/api/org/keys/:id` | Admin; `{ userId }` assigns a legacy key to an active user. |
| GET | `/api/org/audit` | Audit permission; actor/action/target/time filters, cursor, limit; `{ events, nextCursor }`. |
| GET | `/api/org/audit/export` | Audit permission; NDJSON; narrow the time range for large exports. |
| GET | `/api/org/jobs` | Admin; optional `kind`. Operator jobs outside the viewer’s act-as reach are omitted before limiting. Reaps orphaned operator work in bounded batches. |
| GET | `/api/org/jobs/:id` | Issuing user or admin; durable progress and terminal status. Classification, recompute and supersede repair or restore jobs report progress only as `{"done": boolean}`, because their counts and cursors span rows the viewer may not read. An inaccessible operator job returns the same `404 not_found` as a nonexistent job, including through MCP. |

The upgrade API and MCP `signet_org_upgrade` require an active administrator with unbound agent/project authority. A preview admits at most 256 legacy agents and 1,000 unowned keys; omitted agents become organization-owned retained stores, and omitted keys remain unassigned until the deadline. `preview.retainedStorePolicy` explains this in plain words. Original evidence and store IDs are not merged or rewritten. Organization reach includes imported stores under existing classification gates. `/api/agents` labels them `<name> (imported)` with `kind: "organization"`; only explicitly targeted administrator writes are allowed. Non-upgrade map calls retain the default-only organization restriction. Jobs apply eight configuration steps per owner transaction, persist an audit and cursor with every batch, and report `appliedPlan` only after durable completion. Stale revisions/inventory return `409`; narrowed or non-admin credentials receive `403` without job details. Eight unconfirmed drafts and one running upgrade are admitted at a time.

`POST /api/auth/token` is disabled after claim (`403 org_policy`). `POST /api/auth/session` accepts a personal API key as a bearer credential and returns cookie authentication with durable parent-key permission, agent, project, and expiry ceilings; it rejects shared, connector, and legacy keys and never returns a bearer token. `POST /api/auth/handoff` requires a user session and issues a single-use 60-second code; `POST /api/auth/handoff/redeem` accepts JSON `{ code }` to preview `{ confirmationRequired: true, user, organization }` without changing cookies. After an explicit user confirmation, `{ code, confirm: true }` consumes the code, sets browser session/CSRF cookies, and returns `{ user, expiresAt, csrf }` without a bearer. Revoking or expiring the issuing session invalidates the code. Codes are held in a bounded, restart-invalidated store. `PATCH /api/auth/preferences` accepts `{ defaultReadAgentId }` from a user session and changes only that user's default read agent. OIDC settings accept a Signet Secrets `clientSecretRef` or a write-only `clientSecret`; MCP accepts references only. See [Organizations](/organization/) for provisioning, ownership, and migration behavior.

Roles and their permissions:

| Role       | Permissions                                                          |
|------------|----------------------------------------------------------------------|
| `admin`    | all permissions except classify                                                      |
| `operator` | remember, recall, modify, forget, recover, documents, connectors, diagnostics, analytics |
| `member`   | remember, recall, modify, forget, recover, documents |
| `agent`    | remember, recall, modify, forget, recover, documents                 |
| `readonly` | recall only                                                          |

Token scopes (`project`, `agent`, `user`) restrict mutations to records
matching the scope. In organization mode, credential agent and project ceilings
still apply to administrators; an admin role never bypasses classification
audiences. Unscoped credentials retain only their role permissions and audience
access.

Rate limits and their defaults are listed in [Authentication](/auth/#rate-limits).

Errors follow a consistent shape:

```json
{ "error": "human-readable message" }
```

Rate-limit rejections return `429`. Auth failures return `401`. Permission
violations return `403`. Version conflicts and state violations return `409`.
Mutations blocked by the kill switch return `503`.

Prompt submission (`/api/hooks/user-prompt-submit`), memory capture
(`/api/memory/remember`), stop hooks (`/api/hooks/stop`), and MCP (`/mcp`) each
have a separate eight-slot pool. At capacity, up to 64 requests wait for at most
two seconds. Waiting requests rotate across authenticated principals rather than
sharing one FIFO queue. The principal key is the token's `scope.user` when present,
otherwise its credential subject (`sub`). An authenticated credential without either
uses `anonymous-credential`; unauthenticated local and trusted loopback requests
share `local`.

Fairness applies to slots freed after a competing principal starts waiting. No
running request is preempted. While competitors wait, a principal cannot receive
another slot if it already holds half the capacity (rounded up). If all slots stay
occupied longer than the wait limit, a waiting request can still be refused.
Cancelled waiters leave the queue immediately. Cancellation detected immediately
after a grant releases that slot without starting the admitted work.

When admission cannot grant a slot, the hook and capture routes return `503` with
`{ "error": "...", "reason": "admission" }`. MCP preserves its JSON-RPC error
envelope and adds `reason: "admission"`. All include `Retry-After` in seconds,
estimated from queue position times recent mean slot hold time divided by capacity,
rounded up and clamped to 1–30 seconds. A refusal does not mean the requested
capture or hook completed; retry explicitly if delivery is required.

DB owner unavailability, including `owner_retired`, is retryable HTTP `503` with
`Retry-After: 1`. Hook session-start, stop, and session-end responses include
`retryable: true` and the owner `code`. A dispatched write interrupted by owner
loss can have an unknown outcome; a retryable response does not assert rollback.

If another owner takes over the workspace, writes return `503` with
`code: "STALE_EPOCH"` and `error: "another owner took over this workspace"`.
Health reports `dbOwner.state: "retired"` and that reason in `dbOwner.lastError`,
not an integrity failure or repair guidance. Reads, including recall, remain
available while the retired owner can serve them. Once its process exits,
application routes return `503` with the retired reason. The daemon does not
silently take ownership back; an operator must resolve ownership before restarting it.

Background document ingestion uses a separate two-slot pool shared across its
workers. Polling ticks use non-waiting admission: if no slot is available, they skip
the tick rather than queue or reserve future capacity. Unleased durable jobs remain
pending for a later poll; this background decision has no HTTP response.

## Transcript deletion

`DELETE /api/sessions/:key/transcript` removes an owning agent's transcript
without creating a summary. It requires `forget` permission and returns a
resumable `complete` or `pending` receipt with counts and a capture generation.
`?purge=hard` requires `admin` permission instead of `forget`, plus an authenticated
admin role in team and hybrid modes. Optional `generation=N` makes retries fail
with `409` if the capture generation changed. Pinned
memories remain; memories with other evidence are retained for Dreaming
re-evaluation. See [transcript deletion](/api/sessions-hooks/#delete-apisessionskeytranscript)
for identity, live-session bypass, key-reuse, and retry semantics. Resumed keys
drop only an exact replayed prefix, using the deleted generation's record count
and ordered SHA-256 chain. Later identical turns and fresh snapshots that do not
replay that prefix remain eligible. Records dated after the deletion watermark
remain eligible even when they match the deleted prefix. Usable record timestamps
at or before the watermark are still dropped. Receipts retain counts and chain
hashes, not removed content. Starts received during pending cleanup are applied
when it completes.
A failure-only start/end intent outbox retries owner contact; it is not deletion
state and drained files are removed.

For harnesses whose snapshot records carry no timestamp, a lagging stored copy
limits replay protection: records that existed in the harness file but had not
yet been captured when deletion ran are not covered by the fence and can be
captured again by the next generation.

## Reference sections

| Section | Contents |
|---|---|
| [Health and status API](/api/health-status/) | Health, status, and runtime feature endpoints. |
| [Inference API](/api/inference/) | Inference routing, execution, streaming, and OpenAI-compatible gateway endpoints. |
| [Core configuration API](/api/core-configuration/) | Auth, config, and identity endpoints. |
| [Memory API](/api/memory/) | Memory, embedding, recall, and similarity endpoints. |
| [Documents and sources API](/api/documents-sources/) | Document ingestion and source-backed recall endpoints. |
| [Runtime extensions API](/api/runtime-extensions/) | Connector, agent, skill, harness, plugin, and secret endpoints. |
| [Sessions and hooks API](/api/sessions-hooks/) | Harness hook and session lifecycle endpoints. |
| [Operations API](/api/operations/) | Git sync, updates, diagnostics, repair, and pipeline operation endpoints. |
| [Knowledge and ontology API](/api/knowledge-ontology/) | Knowledge navigation, ontology proposal, dreaming, and checkpoint endpoints. |
| [Telemetry and logs API](/api/telemetry-logs/) | Analytics, telemetry, log, and MCP endpoints. |
| [Additional route inventory](/api/route-inventory/) | Support, dashboard, repair, marketplace, and runtime routes not expanded in the main API reference. |

## Maintenance

Route details live in `docs/api/` so the root API page stays readable. When
adding or changing daemon routes, update the matching reference file and run
`bun scripts/doc-drift.ts --markdown`.


## Agent policy

`GET /api/agents/:name` returns the agent's `read_policy`, optional `policy_group`, timestamps, and resolved `effective_scope` (`agent`, `global`, or `group`). `POST /api/agents` and `PATCH /api/agents/:name` accept `isolated`, `shared`, or `group`; `group` requires a group name and the other policies reject one. The daemon validates at the boundary and never falls back to local `agent.yaml` state. `signet agent set` uses PATCH, `signet agent show` uses GET, and `signet agent info` remains a compatibility alias.

## Onboarding

The dashboard modal at `/#setup` uses the existing configuration, inference/OAuth,
Sources, pipeline, and scoped memory APIs. It does not expose a second setup-plan
executor. `GET /api/inference/catalog` includes `recommendedModels`, an optional
provider-to-model-ID map drawn from curated defaults only when the provider's
current catalog contains that model. Absence requires an explicit model choice.

`POST /api/harnesses/:id/disconnect` requires admin permission. It runs the
connector's uninstall method in the same bounded worker used for installation,
then verifies that the integration is no longer installed. It removes Signet's
harness integration, not the harness application or Signet memories. Responses
include `success`, `id`, `action`, and `message`; failures return an error.

`POST /api/harnesses/:id/connect` requires admin permission and accepts
`claude-code`, `codex`, `hermes-agent`, `opencode`, `openclaw`, `gemini`,
`pi`, `oh-my-pi`, `kimi`, `muse-code`, or `forge`. It installs into the daemon host's agent
configuration using the same connector implementation as the CLI, with the
resolved daemon workspace. No request body or arbitrary filesystem path is
accepted. Success returns `{success: true, id}` after connector verification and
worker exit. Unsupported IDs return 400, concurrent installation returns 409,
and failures return 500 with an error. One installation is admitted at a time;
it has a 30-second deadline and a two-second forced-stop grace period. Cancellation
or failure may leave partial integration files; retry the same operation to
reconcile them. OpenClaw preserves its configured runtime path and requires the
existing CLI-managed plugin package for plugin mode; missing packages fail
explicitly before configuration is written.

`GET /api/harnesses` includes `connectors` with independent installation and health
observations. `installed` means the connector found its Signet installation files;
`detected` means only that the harness configuration exists. A workspace connection
record or previous activity does not prove a current installation. The dashboard
lists installed connectors and retains its last known installations while checks
are unavailable. A completed inspection reporting `installed: false` removes the
connector from that list.

`inspectionStatus` is `complete` when inspection returns a result, or `unavailable`
when the inspector cannot complete. Inspection timeouts, cancellation, loader
failures, and thrown probes report health `unknown`, not `unhealthy`. Installation
files alone do not establish runtime health; connectors without a runtime probe
also report `unknown`. The dashboard presents those installations as Installed,
without suggesting repair. Repair and reinitialization controls appear in connector details only for a
completed check reporting a concrete problem. Request failures also preserve the
Home page connection record instead of suggesting setup or repair.

`GET /api/harnesses` also reports each harness's home-directory `exists` state plus
`configuredHarnesses`: the harness ids recorded as connected in the workspace's
agent.yaml, written when a connect (or `signet setup`) succeeds. `configuredHarnesses`
is the Signet-owned connection record; `exists` alone proves only that a harness
is installed on the machine, never that Signet was connected to it. Clients
deciding whether onboarding is still needed must gate on `configuredHarnesses`
(the field is absent on older daemons; treat absence as unknown and fall back
without hiding setup affordances).

### Canonical result attribution

| Method | Path | Behavior |
|---|---|---|
| POST | `/api/result-attribution` | Requires recall; accepts `authors`, `agents`, and `memories` identifier arrays and `artifactPaths`, each capped at 100. Memory identities are resolved inside the caller’s read scope. Returns canonical display names and handles; other people are omitted unless the credential has unrestricted administrator or compliance directory access. Missing and inaccessible identities are indistinguishable. |

### Organization setup and operations

Organization log snapshots (`GET /api/logs`) and SSE streams (`GET /api/logs/stream`) require an unrestricted administrator device or SSO session with `admin` and `diagnostics`; API keys and key-derived sessions receive `403`. Unreadable item metadata and unattributed content-pipeline events are omitted, not replaced by placeholders. Snapshot history is organization-visible only; attributed stream events follow the caller's compartment audience. Opens coalesce to one audit event per principal per minute. Streams recheck credential authority every two seconds and terminate with `scope_changed` on revocation or changed access; verification has a one-second owner deadline.

`POST /api/pipeline/pause` and `/api/pipeline/resume` persist their setting through a serialized, durable atomic write. Symlinked configuration returns `409 config_symlink` without reading or replacing the symlink target.

| Method | Path | Behavior |
|---|---|---|
| POST | `/api/org/bootstrap` | Unclaimed team instance only; setup nonce and checked public URL (same rule as `PATCH /api/org/settings`). `409 conversion_in_progress` to a valid setup token while a conversion revert is unfinished (a wrong token is `401`). |
| POST | `/api/org/sso` | Unrestricted admin device or SSO session (API keys and key-derived sessions receive 403); issuer/client ID and exactly one `clientSecretRef` or write-only `clientSecret`. Verifies Signet Secrets storage, then publishes settings and audit through the DB owner. Never returns secret values. MCP `signet_org_sso_set` accepts references only. |
| POST | `/api/org/agents/:id/purge` | Unrestricted admin; empty body and archived non-organization agent; `202 {jobId}`. Poll the job for durable evidence and file cleanup. MCP `signet_agent_purge` requires `confirm: true`. |
| GET | `/api/org/operator/doctor` | Audited identity, clock, and DB-owner diagnostics. |
| GET | `/api/org/operator/capabilities` | Admin; verified supervisor availability. |
| POST | `/api/org/operator/restart` | Unrestricted admin device or SSO session (API keys and key-derived sessions receive 403); empty JSON body; `202 {accepted, jobId, status, supervisor}`. Poll the job for actual readiness, not just acceptance. |
| POST | `/api/org/operator/jobs` | Scoped queue repair, embedding audit, and embedding backfill; `202 {jobId}`. Admission overflow is `503 busy` or `429 capacity` with `Retry-After`. See Organizations for action schemas, admission limits, retention, and incomplete-job semantics. |
