---
title: "Organization API"
description: "HTTP routes for organization mode: sign-in, people, teams, agents, classifications, settings, and operator tasks."
---

Routes for a Signet instance in organization mode. For what organization mode
is and how to set it up, see [Organizations](/organization/). For roles,
permissions, and rate limits, see [Authentication](/auth/).

[Back to HTTP API overview](/api/).

## Conventions

- These routes answer only after the organization is claimed, unless a route
  says otherwise. Before that, most of them fall through to the local-mode
  route or return `404`.
- A claimed organization always runs in `team` auth mode. See
  [Health and status](/api/health-status/#get-health) for what happens when
  `agent.yaml` names another mode.
- Bodies are JSON. Errors are `{ "error": "...", "reason": "..." }`. A missing
  permission can add `required`. A `401` includes `WWW-Authenticate: Bearer`.
- Browser sessions use cookies. Cookie-authenticated `POST`, `PUT`, `PATCH`, and
  `DELETE` requests need the `x-signet-csrf` header. Bearer requests do not.
- "Admin" below means the `admin` role plus the `admin` permission on the
  credential. "Unrestricted" means the credential has no agent or project
  restriction. "User session" means a signed-in browser, CLI, or desktop
  session, not an API key or a session made from one.

### Open routes

These routes need no existing session. `POST /api/auth/session` takes an API
key instead. Each is [rate limited](/auth/#rate-limits) per client address.

`POST /api/auth/login`, `POST /api/auth/session`, `POST /api/auth/handoff/redeem`,
`POST /api/auth/refresh`, `POST /api/auth/device/start`,
`POST /api/auth/device/token`, `POST /api/auth/invites/lookup`,
`POST /api/auth/invites/accept`, `POST /api/auth/password-reset/request`,
`POST /api/auth/password-reset/complete`, `GET /api/auth/sso/start`,
`GET /api/auth/sso/callback`, `POST /api/org/claim`, `POST /api/org/bootstrap`.

`GET /api/auth/methods` and `GET /api/auth/whoami` are also open.

## Setup

### POST /api/org/claim

Claims an unclaimed `team` instance. Body:
`{ setupToken, organizationName, admin: { username, displayName, email?, password } }`.
Consumes the setup token, creates the first administrator, and sets browser
session cookies. Returns `{ user, expiresAt, csrf }`.

| Status | Reason | When |
|---|---|---|
| `401` | | Wrong setup token. |
| `403` | `org_policy` | The daemon is not in `team` mode. |
| `409` | `conversion_in_progress` | A conversion revert is unfinished. |

### POST /api/org/bootstrap

Prepares operator bootstrap on an unclaimed `team` instance. Takes the setup
nonce and a public URL, checked by the same rule as
[`PATCH /api/org/settings`](#organization-settings). Returns `409
conversion_in_progress` while a conversion revert is unfinished.

### Convert a personal workspace

These routes back `signet org convert` and the dashboard's conversion screen.
They run on the machine that hosts Signet: over the private socket, or from a
browser at a loopback address. Use the CLI rather than calling them directly.
See [Organizations](/organization/) for the flow.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/org/convert/browser` | Local mode, loopback browser only. Returns `{ csrf, suggestedUsername, suggestedDisplayName }` and sets the conversion cookie. Send `csrf` as `x-signet-convert-csrf`. |
| GET | `/api/org/convert` | Latest conversion as `{ conversion }`, or `{ conversion: null }`. |
| GET | `/api/org/convert/:id` | One conversion. |
| POST | `/api/org/convert/prepare` | Local mode only. `{ snapshot?, backupRoot? }`. Without `snapshot`, the daemon writes a backup under `backupRoot` or `~/.signet/backups`. A browser cannot set either field. Returns `{ jobId, phase, snapshot, inventory }`. `409 null_agent_rows` when some memories have no agent. |
| POST | `/api/org/convert/:id/commit` | Local mode only. `{ setupToken, organizationName, admin: { username, displayName, email?, password }, harnesses, legacyKeys?, hostFeatures?, deviceName? }`. Over the socket, returns `{ controlToken, session, keys[] }` once. From a browser, it also cuts over and returns `{ jobId, phase, mode, modeApplied, user, csrf, expiresAt }`. |
| POST | `/api/org/convert/:id/ack` | `{ keyIds, sessionStored }`. Revokes keys not listed. |
| POST | `/api/org/convert/:id/cutover` | Moves identity files under `agents/default/`, sets `auth.mode: team`, and switches the running daemon. Returns `{ phase, mode, modeApplied, listeners }`. Safe to repeat. |
| POST | `/api/org/convert/:id/labeling/retry` | Restarts failed labeling. `409` outside the `cutover` and `labeling` phases. |
| POST | `/api/org/convert/:id/revert` | Returns the workspace to `local` mode. See below. |

`username` is lowercase letters, numbers, dots, or dashes, starts and ends with
a letter or number, and is at most 64 characters.

The conversion view has `jobId`, `phase`, `status`, `mode`, `modeApplied`,
`revertAvailable`, `snapshot`, `organizationAgentId`, `labeling`,
`changedFiles`, and `error`. Phases, in order: `prepared`, `committed`,
`credentials_stored`, `files_relocated`, `cutover`, `labeling`, `complete`,
`reverting`, `reverted`. `modeApplied` is `false` when the running daemon's
mode does not match the phase. `error` is `labeling_failed` after a failed
labeling run, `unlabeling_incomplete` when private labels were not all
removed, or `revert_incomplete: <reason>` until a revert rerun completes.

Revert works only while the person who converted is the only user there has ever
been, and labeling is done. Otherwise it returns `409 conversion_has_members` or
`409 conversion_labeling`. Other errors:

| Status | Reason | Meaning |
|---|---|---|
| `503` | `remote_teardown_failed` | Signet could not remove its remote access. Nothing changed. |
| `503` | `conversion_unlabeling` | Removing private labels did not finish. The mode has not switched. Running revert again retries the removal. |
| `503` | `revert_incomplete` | Revert did not finish. The message gives the reason. Fix the cause and run revert again. |

A successful revert returns `{ phase, mode, modeApplied, changedFiles }`.

### POST /api/org/password-reset

Private socket only, from the daemon's OS user. Any other caller gets `403
host_operation_local_only`. Body `{ password }`, at least 12 characters. Works
only while exactly one user exists (`409 password_reset_requires_single_user`).
Revokes that user's sessions, but not API keys. Returns
`{ userId, revokedSessions }`.

## Sign-in and sessions

Routes shared with local and `team` mode, such as `GET /api/auth/whoami` and
`POST /api/auth/login`, are described in
[Core configuration](/api/core-configuration/#auth). In an organization they
behave as described here.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/auth/methods` | Open | `{ mode, organization: { name, claimed }, providers }`. |
| GET | `/api/auth/whoami` | Open | Organization (with `solo`), user (with `ssoManaged`), groups (each with `managedBy`: `idp` or `signet`), credential, permissions, default read and write agents, providers, `hybridProxyDetected`, and `accessMode` (`open`, `authenticated`, or `none`). |
| POST | `/api/auth/login` | Open | `{ username, password, client?: "browser" }`. Sets session cookies. Returns `{ user, expiresAt, csrf }`. |
| GET | `/api/auth/sso/start` | Open | Redirects to the OIDC provider. Optional `continuation` code from an invitation; never an invitation token. |
| GET | `/api/auth/sso/callback` | Open | Completes OIDC sign-in and redirects to `/`. For an answer to `POST /api/auth/identity/link`, links the identity instead and redirects to `/#settings/profile/<outcome>`. |
| POST | `/api/auth/logout` | User | `{ all?: boolean }`. Revokes this session, or all of your sessions. Connector keys stay. |
| GET | `/api/auth/sessions` | User | Your sessions. |
| DELETE | `/api/auth/sessions/:id` | User session, or admin | Revoke your session. An admin can revoke anyone's. API keys and sessions made from one need the `admin` permission. |
| POST | `/api/auth/session` | Personal API key | Empty body. Exchanges a personal API key sent as a bearer token for a browser session with the key's limits. Shared, connector, and legacy keys are refused. `429` with `Retry-After` when too many sessions are active. |
| POST | `/api/auth/handoff` | User session | Returns `{ code, expiresAt }`. The code works once and lasts 60 seconds. `429` with `Retry-After` when too many are pending. |
| POST | `/api/auth/handoff/redeem` | Open | `{ code }` returns `{ confirmationRequired: true, user, organization }`. `{ code, confirm: true }` sets session cookies and returns `{ user, expiresAt, csrf }`. |
| POST | `/api/auth/refresh` | Open | `{ refreshToken }`. Returns a new access and refresh token pair. |
| POST | `/api/auth/token` | | Always `403 org_policy` after claim. |

### Password, profile, and preferences

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/password` | Password session | `{ currentPassword, password }`, new password at least 12 characters. Returns `{ userId, revokedSessions }`; every other session of yours is revoked, API keys are not. Errors: `401 invalid_credential` (wrong current password), `403` for keys, `409 password_login_unavailable` for SSO-only accounts, `429 rate_limit`. |
| GET | `/api/auth/profile` | User | Your user record, `identityProvider`, `editableFields`, `passwordSet`, and `singleSignOn: { status, canUnlink }`. `status` is `unavailable`, `unlinked`, `linked`, or `other_provider` (linked to an issuer that is no longer configured). |
| PATCH | `/api/auth/profile` | User session | `{ displayName? }`. Any `email` field returns `403 email_change_requires_admin`. Names managed by SSO return `403 org_policy`. |
| PATCH | `/api/auth/preferences` | User session | `{ defaultReadAgentId }`. Changes only your default read agent. |
| GET | `/api/auth/onboarding` | Unrestricted user session | `{ version, acknowledged, complete }`. |
| POST | `/api/auth/onboarding` | Unrestricted user session | `{ action: "acknowledge", version: "organization-visibility-v1" }`, then `{ action: "complete" }`. Completing first returns `409 visibility_acknowledgement_required`. |

### Link single sign-on

People link their own identity. Both routes need an unrestricted user session;
API keys and sessions made from one get `403 permission`. Wrong passwords share
the limit of `POST /api/auth/password`.

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/identity/link` | `{ password }`. Returns `{ url }`, the provider address to open in the same browser, and sets the state cookie. The answer counts once, within ten minutes, and only in the session that asked. |
| POST | `/api/auth/identity/unlink` | `{ password }`. Removes the identity and the memberships the provider manages. Returns the profile. |

Errors: `403 wrong_password`, `403 org_policy` (SSO is not configured),
`409 password_login_unavailable` (the account has no password),
`409 already_linked`, `409 not_linked`, `409 sso_required` (unlinking would
remove the only way in), `429 rate_limit`.

The outcome in the callback redirect is `linked`, or why nothing was linked:
`link_expired` (too late, or another session), `identity_in_use`,
`already_linked`, `email_unverified`, `email_domain_not_allowed`, or another
reason when the provider did not confirm the sign-in. The audit log records
`user.sso_linked` and `user.sso_unlinked`.

### Password reset by email

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/password-reset/request` | Open | `{ email }`. Returns `202 { accepted: true }` whether or not an account matches. `404 password_reset_unavailable` when email, reset by email, password sign-in, or the public URL is off. `429` when rate limited. |
| POST | `/api/auth/password-reset/complete` | Open | `{ token, password }`. Sets the password and revokes every session. Returns `{ reset: true, revokedSessions }`. `400 invalid_reset_token` for an unknown, used, or expired link. |

Reset links are single-use, last 30 minutes, and point to `/auth/reset/<token>`
on the public URL.

### Devices and connector keys

The CLI and desktop app sign in with a device code.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/device/start` | Open | `{ client: "cli" \| "desktop", deviceName, platform? }`. Returns device and user codes, verification URLs, a poll interval, and an expiry. |
| GET | `/api/auth/device/:userCode` | User | Shows the device asking for approval. |
| POST | `/api/auth/device/approve` | User session | `{ userCode, decision: "approve" \| "deny" }`. `409 already_decided`. |
| POST | `/api/auth/device/token` | Open | `{ deviceCode }`. Returns tokens, or `428 authorization_pending`, `429 slow_down`, `403 denied`, `410 expired`. |
| GET | `/api/auth/devices` | User | Your devices and their keys. |
| PATCH | `/api/auth/devices/:id` | User session, or admin | `{ name }`. |
| DELETE | `/api/auth/devices/:id` | User session, or admin | Revokes the device, its sessions, and its keys. |
| POST | `/api/auth/connector-keys` | User session | `{ harness, deviceId, agentId? }`. Returns `201 { key, secret }`. The secret is shown once. |
| GET | `/api/auth/connector-keys` | User | `{ keys }`. |
| DELETE | `/api/auth/connector-keys/:id` | User session, or admin | Revoke your key. |
| GET | `/api/auth/connector-keys/:id/errors` | Owning user session | Up to 10 failures from the past seven days, each `{ at, status, reason }`. |

A connector key gets the `recall`, `remember`, `documents`, and `modify`
permissions you hold, and expires after the organization's connector key
lifetime.

### API keys

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/api-keys` | User | `{ name?, agentId?, permissions, expiresAt, kind?: "personal" \| "shared", allowedProjects? }`. Returns `201`. `permissions` and `expiresAt` are required (`400 permissions_required`, `400 expiry_required`). Personal keys expire within 365 days. |
| GET | `/api/auth/api-keys` | User | `{ apiKeys }`, your keys. `?all=1` lists every key and needs admin. |
| DELETE | `/api/auth/api-keys/:id` | User session, or admin | Revoke your key. An admin can revoke any key. |

A shared key needs `agentId` (`400 agent_required`) and either admin or
ownership of the agent's team. Sessions made from an API key cannot create
keys (`403 org_policy`).

## Invitations

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/org/invites` | Admin | `{ email?, role, groupIds }`. Returns `201 { inviteId, inviteUrl, linkWarning, expiresAt, email }`. |
| GET | `/api/org/invites` | Admin | Invitations with `email_status` (`queued`, `sent`, `failed`, `cancelled`), `email_error`, `email_sent_at`, and `email_attempts`. |
| POST | `/api/org/invites/:id/link` | Admin | `{}`. Replaces the copied link and returns `{ inviteId, inviteUrl, linkWarning }`. The emailed link keeps working. `409` once used or expired. |
| POST | `/api/org/invites/:id/resend` | Admin | `{}`. Replaces both links, extends the invitation seven days, and sends a new email. Same response as creating one. `409` with `invite_used`, `invite_without_address`, `email_not_configured`, or `public_url_required`. |
| DELETE | `/api/org/invites/:id` | Admin | Revokes the invitation and cancels its queued email. |
| POST | `/api/auth/invites/lookup` | Open | `{ token }`. Returns `{ organization: { name }, role, email? }`. |
| POST | `/api/auth/invites/accept` | Open | `{ token, username, displayName, password? }`. Returns a browser session, or `{ ssoStartPath }` when the organization requires SSO or no password was sent. A password while password sign-in is off returns `403 password_login_disabled`; the invitation stays usable. |

Creating an invitation:

- `inviteUrl` is a one-use link for the administrator. It uses the public URL,
  or the daemon's loopback address when no public URL is set.
  `linkWarning` is set when the link only works on the host machine.
- `email` is `{ status: "queued", to }` when email is set up, a public URL is
  set, and the invitation has an address. Otherwise it is
  `{ status: "not_sent", reason }` with `email_not_configured`,
  `no_public_url`, or `no_address`.
- An `email` that already belongs to an account returns `409 email_in_use`.
- Using either link accepts the invitation and ends both.

Accepting returns `404 not_found` for a used, expired, or unknown token, and
also when the invitation's address now belongs to an account. A taken username
returns `409 username_taken` and the invitation stays usable.

## People

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/users` | Admin | Filters: `status`, `role`, `group`, `q`. |
| GET | `/api/org/users/lookup` | Admin or compliance, unrestricted | Required `q`, 2 to 128 characters, matched against active names and emails. Optional `limit` (1 to 50, default 20) and `cursor`. Returns `{ users: [{ id, displayName, email }], nextCursor }`. `429` with `Retry-After` when rate limited. |
| PATCH | `/api/org/users/:id` | Admin | `{ role?, compliance?, displayName?, email? }`. An address another account uses returns `409 email_in_use`. You cannot demote yourself. |
| POST | `/api/org/users/:id/deactivate` | Admin | `{ mode: "keep" \| "transfer" \| "purge", transferTo?, dryRun? }`. `dryRun` defaults to `true` and returns the plan. `dryRun: false` returns `202 { jobId }`. With `keep` and `transfer`, the plan counts material up to 1,000 items of a kind; `truncatedCounts` names the kinds in `counts` whose number is only a minimum. It lists up to 1,000 owned agents, and `ownedAgentsTruncated` is `true` when there are more. A purge of too much material or more than 1,000 agents returns `400 plan_limit`. Returns `409` if the person was offboarded or the recipient deactivated during the request. You cannot deactivate yourself. |
| POST | `/api/org/users/:id/reactivate` | Admin | Revoked credentials stay revoked. |
| GET | `/api/org/access/:userId` | Admin, or compliance, with `audit` | Roles, teams, agents the person can use, and readable classifications. Lists include only what the caller can read. |
| GET | `/api/org/access/:userId/agents/:agentId` | Same | `{ allowed, reason, summary, team, permissions }` for one person and one agent. |

`reason` is one of `organization_agent`, `personal_owner`, `team_member`,
`administrator`, `not_owner`, `not_in_team`, `administrators_only`,
`classified`, `archived`, or `deactivated`.

## Teams

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/groups` | Member | Team directory. |
| POST | `/api/org/groups` | Admin | `{ name, description? }`. Returns `201`. |
| GET | `/api/org/groups/:id` | Member | The team and its members. Non-admins see only teams they belong to and get `404` for others. Only admins see the members of Everyone. |
| PATCH | `/api/org/groups/:id` | Admin | `{ name?, description? }`. |
| DELETE | `/api/org/groups/:id` | Admin | Deletes the team. |
| PUT | `/api/org/groups/:id/members/:userId` | Admin or team owner | `{ role: "owner" \| "member" }`. |
| DELETE | `/api/org/groups/:id/members/:userId` | Admin or team owner | Removes the member. |

Teams managed by an identity provider return `409 managed_by_idp` for manual
changes. Removing or demoting a team's last owner returns `409 last_owner`.

## Agents

In an organization, these routes replace the local
[agent roster routes](/api/runtime-extensions/#agents).

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/agents` | Member | Agents you can see, with kind, owner, archive state, and `canActAs`. |
| GET | `/api/agents/:id` | Member | One visible agent. |
| POST | `/api/agents` | Admin, or member with `modify` | `{ name, kind: "personal" \| "team", ownerGroupId?, newTeam?: { name, description? } }`. Returns `201`. The credential must be unrestricted. See below. |
| PATCH | `/api/agents/:id` | Admin, or the owner for some fields | `{ name?, ownerUserId?, ownerGroupId?, archived? }`. A non-admin with `modify` can only rename their own personal agent, and only while it is not archived. |
| DELETE | `/api/agents/:id` | | Always `409 org_policy`. Archive with `PATCH`, then purge. |
| POST | `/api/org/agents/:id/purge` | Unrestricted admin session | Empty body. The agent must be archived and not the organization agent. Returns `202 { jobId }`. |
| GET | `/api/org/agents/legacy` | Admin | Agents from before the claim that have no owner yet. |
| POST | `/api/org/agents/:id/map` | Admin | `{ kind, ownerUserId?, ownerGroupId? }`. |

Creating an agent:

- A personal agent needs self-service personal agents turned on
  (`403 org_policy` otherwise).
- A team agent needs `ownerGroupId` or `newTeam` (`400 team_required`), not
  both. You must own that team or be an admin. A team owner who is not an admin
  must use a user session, not an API key.
- `newTeam` is admin-only. It creates the team and the agent together.

### Who can use an agent

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/agents/:id/access` | Admin, or compliance, with `audit` | `{ agent, rule, team, people, classifications }`. `rule` is `everyone`, `owner`, `team`, `administrators`, or `nobody`. |
| POST | `/api/org/agents/:id/access` | Admin or team owner | `{ userId }`. Adds the person to the agent's team. Returns `{ granted, team, alsoGrants }`; `alsoGrants` lists the team's other agents. |
| DELETE | `/api/org/agents/:id/access/:userId` | Admin or team owner | Removes the person from the agent's team. Returns `{ revoked, team, alsoRevokes }`. |

Grant errors (`409`): `everyone_has_access`, `personal_agent`,
`administrators_only`, `team_required`, `archived`, `managed_by_idp`. Revoke
errors (`409`): `not_through_team`, `team_owner` (change their team role first).

### Upgrade a team workspace

These routes assign owners to agents and keys that existed before the claim.
All need an unrestricted admin.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/org/upgrade` | Unmapped agents and keys, owner choices, the legacy key deadline, and recent jobs. |
| POST | `/api/org/upgrade/preview` | `{ mappings: [{ agentId, kind, ownerUserId?, ownerGroupId? }], keys: [{ id, action: "assign", userId } \| { id, action: "revoke" }], legacyKeyDeadline }`. Returns `201` with a draft, its `revision`, and a `preview`. |
| GET | `/api/org/upgrade/:id` | Phase, status, preview, applied plan, progress, and error. |
| PUT | `/api/org/upgrade/:id` | `{ revision, plan }`. Replaces an unconfirmed draft. |
| POST | `/api/org/upgrade/:id/confirm` | `{ revision }`. Starts the reviewed plan. Returns `202`. |
| POST | `/api/org/upgrade/:id/cancel` | `{ revision }`. Cancels an unconfirmed draft. |
| POST | `/api/org/upgrade/:id/resume` | `{ revision }`. Continues an interrupted job. Returns `202`. |

A preview takes at most 256 agents and 1,000 keys. Agents you leave out become
organization-owned stores listed as `<name> (imported)`. Keys you leave out
stay unassigned until the deadline. A stale `revision` returns `409`.

## Classifications

Classifications limit who can read content, separately from who owns the
agent. See [Classifications](/classifications/) for the concepts.

Definitions are visible to their audience. Compliance officers with the
`classify` permission manage all definitions without reading their content.

| Method | Path | Who | Body / result |
|---|---|---|---|
| GET | `/api/classifications` | Member | Visible definitions. Managers also get `audience` and `appliers`. |
| GET | `/api/classifications/:id` | Member | One visible definition. |
| POST | `/api/classifications` | `classify` | `{ name, color?, description?, audience: [{ kind: "user" \| "group", id }], appliers? }`. Returns `201 { id }`. |
| PATCH | `/api/classifications/:id` | `classify` | `{ name?, color?, description?, archived? }`. |
| PUT | `/api/classifications/:id/audience` | `classify` | Array of `{ kind, id }`. Replaces the audience. |
| PUT | `/api/classifications/:id/appliers` | `classify` | Array of `{ kind, id }`. Replaces the appliers. |
| POST | `/api/classifications/:id/preview` | Anyone who can act as the target agent | `{ target }`. Returns `{ evidence, derived }` counts you can read. |
| POST | `/api/classifications/:id/apply` | Target owner or `classify` | `{ target }`. Returns `202 { jobId }`. |
| POST | `/api/classifications/:id/remove` | `classify` | `{ target }`. Returns `202 { jobId }`. |
| GET | `/api/classifications/jobs` | Job creator or admin, with no project restriction | Queued, running, and failed jobs, newest first: `{ jobs, nextCursor }`. `limit` is 1 to 100 (default 50). Admins see every job; other people see jobs they started. Agent-bound credentials see only jobs for their agent. The removal that undoes a cancelled job is not listed separately. |
| POST | `/api/classifications/jobs/:jobId/cancel` | `classify`, with no project restriction | Agent-bound credentials can cancel only jobs for their agent. On a failed job this retries a removal, undoes a partial application, or closes a job whose target is gone. Returns `202 { jobId, status }`, or `200` with `?wait=1`. |
| GET | `/api/classifications/:id/items` | Member | `{ items, nextCursor }`, up to 100 assignments you can read. |
| POST | `/api/classifications/:id/purge-author` | Compliance with `classify`, in the audience | `{ userId, dryRun? }` for a deactivated author. Previews counts by default. Running it returns `202 { jobId }`. Preview and purge cover only material the caller can read; if other material remains, the job finishes `incomplete`. |

A target is `{ kind: "memory" | "session" | "source" | "agent", id, agentId }`.
For an agent target, `id` and `agentId` must match.

- Applying needs ownership of the target and a place on the appliers list. An
  empty list admits owners.
- Applying an archived definition returns `409`.
- Add `?wait=1` to apply or remove to return only after the job finishes. The
  response is still `202 { jobId }`. Without it, `202` means accepted, not done.
- Content is hidden as soon as a classification is applied.
- Readers of overlapping classifications must be in every audience.
- A hidden definition returns `404 { "error": "Not found" }`, like a missing
  one.
- Applying or removing on an agent you cannot act as, or with a credential bound
  to another agent, returns `404`, the same answer as a missing agent. Compliance
  callers get the specific reason instead.
- Listing items through a credential bound to a missing or archived agent returns
  `404`, not an empty page.
- If the first batch of an apply or remove job fails, the job stays `pending`;
  it never reports `running` without committed progress.
- Cancelling a completed job returns `409`; remove the classification instead.

### Supersede audiences

A memory can only be superseded by one that every reader of the old memory can
also read: same agent and project, visibility at least as wide, and no extra
classification. `POST /api/memories/:id/supersede` and
`POST /api/memory/remember` with `supersedes` refuse a narrower successor with
`409` and `status: "supersede_narrows_audience"`.

If a classification later narrows a successor, the old memory becomes current
again until that classification is removed. Readers of the successor who cannot
read the predecessor see its fields as `null`.

An ontology proposal whose replacement would be narrower is rejected on apply
with `409` and `result: {"reason":"supersede_narrows_audience"}`.

## Reads and exports

In an organization, the organization agent reads across all non-archived
agents. Choosing a personal agent narrows that view. Classifications still
apply to administrators. List totals count only readable items.

Recall, search, MCP recall, and prompt context all take read access from the
credential. A request body cannot widen it. Content you cannot read does not
affect ranking.

Memory, document, artifact, and transcript responses include `authorUserId`.
Transcripts also include `speakerUserId`. These name the original contributor,
not the agent's current owner.

### GET /api/org/export

Exports contributions as NDJSON (`application/x-ndjson`). Needs `recall`.

| Query | Meaning |
|---|---|
| `author=<userId>` | Export one author's contributions. You can export your own; an admin can choose anyone. |
| `all=1` | Export every author. Unrestricted admin only. Do not combine with `author`. |
| `agentId` | Limit to one agent. |

Each line has `kind` (`memories`, `session_transcripts`, or
`memory_artifacts`) and public fields, including `authorUserId`. Credentials
in content are redacted. Documents and content you cannot read are left out.
The last line is `{"kind":"complete","counts":{...}}` with the number of lines
of each kind. If the export fails partway or runs longer than two minutes, the
last line is `{"kind":"error","reason":"..."}` instead (`export_timeout` for the
time limit). If it stops inside a record, the connection breaks without a last
line. Treat a file without the `complete` line as incomplete. Errors: `400` without `author` or `all`, `403 not_owner`.

### POST /api/result-attribution

Turns IDs into display names. Works in every mode. Needs `recall`. Body:
`{ authors?, agents?, memories?, artifactPaths? }`, each at most 100 items.
Other people are left out unless the credential is an unrestricted admin or
compliance officer. Missing and unreadable IDs look the same.

## Organization settings

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/settings` | Admin | Policy and OIDC settings. Never returns client secrets. |
| PATCH | `/api/org/settings` | Admin | Name, agent model, self-service, login policy, lifetimes, legacy key deadline, retention, public URL, and OIDC. |
| POST | `/api/org/sso` | Unrestricted admin session | Issuer, client ID, and at most one of `clientSecretRef` or `clientSecret`. Without either, the reference already set for this issuer stays, and a first setup uses `SIGNET_OIDC_CLIENT_SECRET`. Changing the issuer requires one of them. Answers `409 settings_changed` if the SSO settings changed during the request. Optional `allowedDomains`, `scopes`, `groupClaim`, and `groupMap` keep their value when omitted; `PATCH /api/org/settings` replaces `oidc` as a whole. Never returns the secret. |

When SSO is the only way to sign in (`requireSso: true` or `passwordLogin: false`),
an active administrator must be linked to the configured issuer. Turning that on,
or changing the issuer while it is on, fails with
`409 sso_administrator_required` until one is. Demoting or deactivating the last
linked administrator, including the dry run, fails with
`409 last_sso_administrator`.

`publicUrl` must be an `https://` origin, or `http://` on a loopback host, with
no credentials, path, query, or fragment (`400 invalid_public_url`). A stored
URL that fails this rule reads back as `publicUrl: null` with
`publicUrlInvalid: true`. Changing the public URL voids password reset links;
clearing it also cancels waiting mail.

### Email

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/email` | Admin | `{ configured, settings, presets, publicUrl, outbox: { queued, failedLastWeek } }`. `settings.passwordSet` says whether a password is stored. |
| PUT | `/api/org/email` | Unrestricted admin session | `{ preset, host, port, security: "tls" \| "starttls" \| "none", username?, password?, fromName, fromAddress, replyTo?, passwordReset? }`. |
| DELETE | `/api/org/email` | Unrestricted admin session | Turns email off and cancels queued mail. Returns `{ configured: false, cancelledMessages }`. |
| POST | `/api/org/email/test` | Admin | `{}`. Sends a test to your profile address. Returns `{ sent: true, to }`. |

Saving email settings:

- `security: "none"` is accepted only for a loopback host.
- The password is stored in Signet Secrets and checked before the settings are
  saved. Leave it out to keep the stored one. Changing `host`, `port`,
  `security`, or `username` needs it again (`400 smtp_password_required`).
- `503 secret_store_unavailable` when Secrets cannot store it.

Test errors: `502 email_send_failed` with the server's answer, `409
email_address_missing`, `409 email_not_configured`, and `429` when
rate limited.

### Operator settings

| Method | Path | Notes |
|---|---|---|
| GET | `/api/org/operator/settings` | Read the operator settings. |
| PATCH | `/api/org/operator/settings` | Change one section. |

Both need an unrestricted admin session. API keys and sessions made from keys
get `403`.

GET returns `{ inference, embedding, sourcesDefaults, instructions, complete,
trustedProxies }`. PATCH changes one section per request. The body is
`{ section, value }`, and the response has the same shape as GET:

```json
{ "section": "complete", "value": true }
```

Sections and their `value`:

- `inference` object

  `{ provider, model, endpoint, credentialRef, allowRemote }`. Providers:
  `none`, `openai-compatible`, `openai`, `anthropic`, `google`, `openrouter`.

- `embedding` object

  `{ provider, model, dimensions, endpoint, credentialRef }`. Providers: `none`,
  `native`, `ollama`, `llama-cpp`, `openai`. `dimensions` is 1 to 65,536.

- `sourcesDefaults` object

  `{ agentId, classificationId }`.

- `instructions` string

  Up to 65,536 bytes of UTF-8, saved as the instance's `AGENTS.md`.

- `complete` `true`

  Marks operator setup done.

- `trustedProxies` string array

  Up to 256 IP addresses or CIDRs, written to `auth.trustedProxies`
  (`400 invalid_trusted_proxies`).

Rules:

- Unknown fields return `400`.
- `credentialRef` is the name of an existing secret in Signet Secrets, not the
  secret itself. Hosted providers need one.
- Endpoints are HTTP(S) with no credentials, query, or fragment. Use `null` to
  clear optional values.
- A non-loopback inference endpoint needs `allowRemote: true`.
- A concurrent configuration change returns `409`.
- Saving an embedding change does not re-embed existing memories.

### Remote features

Some host tasks are blocked for network callers until the operator allows them.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/remote-features` | Admin, or the private socket | `{ features: [{ name, allowed }], neverRemote: ["METHOD /route", ...] }`. |
| POST | `/api/org/remote-features/:feature` | Private socket only | `{ allow: boolean }`. Unknown features return `400`. Network callers get `403 host_operation_local_only`. Takes effect without a restart. |

Feature names: `sources.github`, `sources.filesystem`, `sources.discord`,
`git.sync`, `plugins.manage`, `secrets.providers`, `inference.local`,
`harness.repair`, `config.apply`, `skills.manage`, `graphiq.manage`,
`daemon.update`. An allowed feature admits admin user sessions that are not
bound to an agent or a project list; API keys and restricted sessions still
get `403`. Routes in `neverRemote` cannot be allowed.

### Remote access

These routes set up Tailscale Serve and the public URL. They answer only to the
host operator: the private socket, or an admin browser session at a loopback
address on the host. Other callers get `403 host_operation_local_only`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/org/remote` | Also works in local mode. `{ enabled, publicUrl, publicUrlInvalid, backend, tailscale }`. `tailscale` is `{ available: true, host, funnel, handler, proxy, exposures }` or `{ available: false, reason, error }`. `exposures` lists other Serve, Funnel, or TCP entries that forward to Signet. |
| POST | `/api/org/remote/enable` | Organization mode only (`409 local_mode`). `{ publicUrl? }`. Returns `{ enabled, publicUrl, exposure, serve, trustedProxies, joinCommand }`. |
| POST | `/api/org/remote/disable` | Also works in local mode. Removes Signet's Serve handler and clears the public URL. Returns `{ enabled: false, serve, publicUrl: null }`. Safe to repeat. |
| POST | `/api/org/remote/probe` | Open. Used by enable to check the public URL. Do not call it yourself. |

Without `publicUrl`, enable sets up `tailscale serve`. It checks that the public
URL answers over HTTPS and trusts loopback as a proxy. If any step fails, it
undoes its changes.

| Status | Reason | Meaning |
|---|---|---|
| `409` | `tailscale_funnel_on` | Funnel is on for the handler or for an entry reaching Signet. |
| `409` | `tailscale_exposed_elsewhere` | Another Serve or TCP entry already forwards to Signet. |
| `409` | `tailscale_handler_taken` | Another app owns the handler. |
| `409` | `remote_access_busy` | Another change is running. |
| `503` | `public_url_unverified` | The public URL did not answer over HTTPS. |
| `503` | `remote_enable_rollback_failed` | Undoing a failed enable also failed. |

## Keys, audit, and jobs

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/keys` | Admin | Filters: `userId`, `deviceId`, `harness`, `agentId`, `legacy`. |
| POST | `/api/org/keys/revoke` | Admin | `{ ids: [] }`. Returns `202 { jobId }`. |
| PATCH | `/api/org/keys/:id` | Admin | `{ userId }`. Assigns a legacy key to an active user. |
| GET | `/api/org/audit` | `audit` | Actor, action, target, and time filters, plus `cursor` and `limit`. Returns `{ events, nextCursor }`. |
| GET | `/api/org/audit/export` | `audit` | NDJSON. A range that is too large returns `400 export_limit`; narrow it. |
| GET | `/api/org/jobs` | Admin | Optional `kind`. |
| GET | `/api/org/jobs/:id` | Job creator or admin, with exceptions below | Progress and final status. For classification jobs, `progress_json` holds only `{ "done": boolean }`, plus `"cancelling": true` while a cancellation is being carried out. |

Job read exceptions. Each returns `404`:

- Offboarding and classification-author-purge jobs are visible only to the person who started them, not to other admins.
- Upgrade jobs need an unrestricted admin.
- Restart and agent-purge jobs need a credential with no agent or project restriction.

## Operator

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/operator/doctor` | `diagnostics` | `{ identity, serverTime, diagnostics, status }`. Audited. |
| GET | `/api/org/operator/capabilities` | Admin | Whether a supervisor can restart the daemon. |
| POST | `/api/org/operator/restart` | Unrestricted admin session | Empty body. Returns `202 { accepted, jobId, status, supervisor }`. Poll the job to see when the daemon is ready. `409 restart_pending` while one is running. |
| POST | `/api/org/operator/jobs` | `admin` permission (`diagnostics` for an embedding audit) | Queue repair, embedding audit, or embedding backfill. Returns `202 { jobId }`. Busy queues return `503 busy` or `429 capacity` with `Retry-After`. |

See [Organization administration](/organization/administration/) for when to
use these.
