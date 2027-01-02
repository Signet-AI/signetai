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
  says otherwise.
- Bodies are JSON. Errors include `error` and usually `reason`. A missing
  permission can add `required`.
- Browser sessions use cookies. Cookie-authenticated `POST`, `PUT`, `PATCH`, and
  `DELETE` requests need the `x-signet-csrf` header. Bearer requests do not.
- "Open" below means the route needs no existing session. "Admin" means the
  `admin` role plus the `admin` permission on the credential. "Unrestricted"
  means the credential has no agent or project restriction. "User session" means
  a signed-in browser, CLI, or desktop session, not an API key or a session made
  from one.
- Sign-in routes are [rate limited](/auth/#rate-limits).

## Setup

### POST /api/org/claim

Claims an unclaimed `team` instance. Body:
`{ setupToken, organizationName, admin: { username, displayName, email?, password } }`.
Consumes the setup token, creates the first administrator, and sets browser
session cookies. Returns `{ user, expiresAt, csrf }`. A wrong token returns
`401`. A daemon that is not in `team` mode returns `403 org_policy`.

### POST /api/org/bootstrap

Prepares operator bootstrap on an unclaimed `team` instance. Takes
`setupToken` and a [public URL](#organization-settings).

### Convert a personal workspace

These routes back `signet org convert` and the dashboard's conversion screen,
and answer only on the machine that hosts Signet. Use the CLI rather than
calling them directly. See
[Convert a personal workspace](/organization/setup/#convert-a-personal-workspace).

| Method | Path | Notes |
|---|---|---|
| GET | `/api/org/convert/browser` | Prepares a browser on the host for conversion. Returns `{ csrf, suggestedUsername, suggestedDisplayName }`. |
| GET | `/api/org/convert` | Latest conversion as `{ conversion }`, or `{ conversion: null }`. |
| GET | `/api/org/convert/:id` | One conversion. |
| POST | `/api/org/convert/prepare` | Prepares or resumes the conversion and returns `{ jobId, phase, snapshot }`. |
| POST | `/api/org/convert/:id/commit` | `{ setupToken, organizationName, admin: { username, displayName, email?, password }, harnesses, legacyKeys?, hostFeatures?, deviceName? }`. Creates the organization and its first administrator. |
| POST | `/api/org/convert/:id/ack` | `{ keyIds, sessionStored }`. Revokes keys not listed. |
| POST | `/api/org/convert/:id/cutover` | Moves identity files, sets `auth.mode: team`, and switches the running daemon. |
| POST | `/api/org/convert/:id/labeling/retry` | Restarts failed labeling. |
| POST | `/api/org/convert/:id/revert` | Returns the workspace to `local` mode. |

Revert works only while the person who converted is the only user there has ever
been, and labeling is done. Otherwise it returns `409 conversion_has_members` or
`409 conversion_labeling`. If revert stops partway, fix the cause in the message
and run it again.

### POST /api/org/password-reset

Private socket only, from the daemon's OS user. Body `{ password }`, at least 12
characters. Works only while exactly one user exists
(`409 password_reset_requires_single_user`). Revokes that user's sessions, but
not API keys. Returns `{ userId, revokedSessions }`.

## Sign-in and sessions

Routes shared with local and `team` mode, such as `GET /api/auth/whoami` and
`POST /api/auth/login`, are described in
[Core configuration](/api/core-configuration/#auth). In an organization they
behave as described here.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/auth/methods` | Open, also before claim | `{ mode, organization: { name, claimed }, providers }`. |
| GET | `/api/auth/whoami` | Open | Organization (with `solo`), user (with `ssoManaged`), groups (each with `managedBy`: `idp` or `signet`), credential, permissions, default read and write agents, providers, `hybridProxyDetected`, and `accessMode` (`open`, `authenticated`, or `none`). |
| POST | `/api/auth/login` | Open | `{ username, password, client?: "browser" }`. Sets session cookies. Returns `{ user, expiresAt, csrf }`. |
| GET | `/api/auth/sso/start` | Open | Redirects to the OIDC provider. Optional `continuation` code from an invitation; never an invitation token. |
| GET | `/api/auth/sso/callback` | Open | Completes OIDC sign-in and redirects to `/`. For an answer to `POST /api/auth/identity/link`, links the identity instead and redirects to `/#settings/profile/<outcome>`. |
| POST | `/api/auth/logout` | User | `{ all?: boolean }`. Revokes this session, or all of your sessions. Connector keys stay. |
| GET | `/api/auth/sessions` | User | Your sessions. |
| DELETE | `/api/auth/sessions/:id` | User session, or admin | Revoke your session. An admin can revoke anyone's. API keys and sessions made from one need the `admin` permission. |
| POST | `/api/auth/session` | Personal API key | Empty body. Exchanges a personal API key sent as a bearer token for a browser session with the key's limits. Shared, connector, and legacy keys are refused. |
| POST | `/api/auth/handoff` | User session | Returns `{ code, expiresAt }`. The code works once and lasts 60 seconds. |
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

People link their own identity. Both routes need an unrestricted user session.

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/identity/link` | `{ password }`. Returns `{ url }`, the provider address to open in the same browser within ten minutes, and sets the state cookie. |
| POST | `/api/auth/identity/unlink` | `{ password }`. Removes the identity and the memberships the provider manages. Returns the profile. |

Errors: `403 wrong_password`, `403 org_policy` (SSO is not configured),
`409 password_login_unavailable` (the account has no password),
`409 already_linked`, `409 not_linked`, `409 sso_required` (unlinking would
remove the only way in), `429 rate_limit`.

The outcome in the callback redirect is `linked`, or why nothing was linked:
`link_expired` (too late, or another session), `identity_in_use`,
`already_linked`, `email_unverified`, `email_domain_not_allowed`, or another
reason when the provider did not confirm the sign-in.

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
| PATCH | `/api/auth/devices/:id` | User session, or a credential with `admin` | `{ name }`. Your own devices only. |
| DELETE | `/api/auth/devices/:id` | User session, or a credential with `admin` | Revokes your device, its sessions, and its keys. |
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
| GET | `/api/auth/api-keys` | User | `{ apiKeys }`, your keys. `?all=1` includes other people's keys and needs admin. |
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
| POST | `/api/auth/invites/accept` | Open | `{ token, username, displayName, password? }`. Returns a browser session, or `{ ssoStartPath }` when the organization requires SSO or no password was sent. |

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
`409 username_taken` for a taken username.

## People

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/users` | Admin | Filters: `status`, `role`, `group`, `q`. |
| GET | `/api/org/users/lookup` | Admin or compliance, unrestricted | Required `q`, 2 to 128 characters, matched against active names and emails. Optional `limit` (1 to 50, default 20) and `cursor`. Returns `{ users: [{ id, displayName, email }], nextCursor }`. `429` with `Retry-After` when rate limited. |
| PATCH | `/api/org/users/:id` | Admin | `{ role?, compliance?, displayName?, email? }`. An address another account uses returns `409 email_in_use`. You cannot demote yourself. |
| POST | `/api/org/users/:id/deactivate` | Admin | `{ mode: "keep" \| "transfer" \| "purge", transferTo?, dryRun? }`. `dryRun` defaults to `true` and returns the plan, with impact counts and owned agents. `dryRun: false` returns `202 { jobId }`. `400 plan_limit` when there is too much for a purge. You cannot deactivate yourself. |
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
| POST | `/api/org/agents/:id/purge` | Unrestricted admin session | Empty body. The agent must be archived and not the organization agent. Returns `202 { jobId }` after the write fence is durable. Poll `GET /api/org/jobs/:id` until `complete`. Any unrestricted administrator can resume an `incomplete` purge under the same job ID. |
| GET | `/api/org/agents/legacy` | Admin | Agents from before the claim that have no owner yet. |
| POST | `/api/org/agents/:id/map` | Admin | `{ kind, ownerUserId?, ownerGroupId? }`. |

Archive and restore use `PATCH` with `archived: true` and `archived: false`,
respectively. Restore is refused after a purge is admitted, even if it is
incomplete. The purge response means the job was accepted, not that any
data was erased. A retry after `incomplete` starts a new attempt under the
same job ID; a running job resumes after a daemon restart.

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

Agents you leave out of a plan become organization-owned stores listed as
`<name> (imported)`. Keys you leave out stay unassigned until the deadline. A
stale `revision` returns `409`.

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
| POST | `/api/classifications/:id/apply` | [Who can apply](/classifications/#who-can-apply-and-remove) | `{ target }`. Returns `202 { jobId }`. |
| POST | `/api/classifications/:id/remove` | Usually `classify` | `{ target }`. Returns `202 { jobId }`. |
| GET | `/api/classifications/jobs` | Job creator or admin, with no project restriction | Queued, running, and failed jobs, newest first: `{ jobs, nextCursor }`. `limit` is 1 to 100 (default 50). |
| POST | `/api/classifications/jobs/:jobId/cancel` | `classify`, with no project restriction | On a failed job this retries a removal or undoes a partial application. Returns `202 { jobId, status }`, or `200` with `?wait=1`. |
| GET | `/api/classifications/:id/items` | Member | `{ items, nextCursor }`, up to 100 assignments you can read. |
| POST | `/api/classifications/:id/purge-author` | Compliance with `classify`, in the audience | `{ userId, dryRun? }` for a deactivated author. Previews counts by default. Running it returns `202 { jobId }`. Preview and purge cover only material the caller can read; if other material remains, the job finishes `incomplete`. |

A target is `{ kind: "memory" | "session" | "source" | "agent", id, agentId }`.
For an agent target, `id` and `agentId` must match.

- Applying an archived definition returns `409`.
- Add `?wait=1` to apply or remove to return only after the job finishes.
  Without it, `202` means accepted, not done.
- A hidden definition or agent returns `404`, like a missing one.
- Cancelling a completed job returns `409`; remove the classification instead.

### Supersede audiences

A memory can only be superseded by one that every reader of the old memory can
also read. `POST /api/memories/:id/supersede` and
`POST /api/memory/remember` with `supersedes` refuse a narrower successor with
`409` and `status: "supersede_narrows_audience"`. Applying an ontology proposal
with a narrower replacement returns the same reason in `result`.

If a classification later narrows a successor, the old memory becomes current
again until that classification is removed.

## Reads and exports

In an organization, the organization agent reads across all non-archived
agents. Choosing a personal agent narrows that view. Classifications still
apply to administrators.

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
`memory_artifacts`) and public fields, including `authorUserId`. Content you
cannot read is left out. The last line is `{"kind":"complete","counts":{...}}`.
An export without that line is incomplete; it can end with
`{"kind":"error","reason":"..."}` instead. Errors: `400` without `author` or
`all`, `403 not_owner`.

### POST /api/result-attribution

Turns IDs into display names. Works in every mode. Needs `recall`. Body:
`{ authors?, agents?, memories?, artifactPaths? }`, each at most 100 items.
Other people are left out unless the credential is an unrestricted admin or
compliance officer.

## Organization settings

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/settings` | Admin | Policy and OIDC settings. Never returns client secrets. |
| PATCH | `/api/org/settings` | Admin | Name, agent model, self-service, login policy, lifetimes, legacy key deadline, retention, public URL, and OIDC. |
| POST | `/api/org/sso` | Unrestricted admin session | `{ issuer, clientId, clientSecretRef?, clientSecret?, allowedDomains?, scopes?, groupClaim?, groupMap? }`. Send at most one of the secret fields; changing the issuer needs one. Omitted fields keep their value. Never returns the secret. `PATCH /api/org/settings` replaces `oidc` as a whole instead. |

When SSO is the only way to sign in (`requireSso: true` or `passwordLogin: false`),
an active administrator must be linked to the configured issuer.
`409 sso_administrator_required` means a settings change would break this rule;
`409 last_sso_administrator` means demoting or deactivating a person would.

`publicUrl` must be an `https://` origin, or `http://` on a loopback host, with
no credentials, path, query, or fragment (`400 invalid_public_url`). Changing the
public URL voids password reset links.

### Email

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/email` | Admin | `{ configured, settings, presets, publicUrl, outbox: { queued, failedLastWeek } }`. `settings.passwordSet` says whether a password is stored. |
| PUT | `/api/org/email` | Unrestricted admin session | `{ preset, host, port, security: "tls" \| "starttls" \| "none", username?, password?, fromName, fromAddress, replyTo?, passwordReset? }`. |
| DELETE | `/api/org/email` | Unrestricted admin session | Turns email off and cancels queued mail. Returns `{ configured: false, cancelledMessages }`. |
| POST | `/api/org/email/test` | Admin | `{}`. Sends a test to your profile address. Returns `{ sent: true, to }`. |

Saving email settings:

- `security: "none"` is accepted only for a loopback host.
- The password is stored in Signet Secrets. Leave it out to keep the stored one.
  Changing `host`, `port`, `security`, or `username` needs it again
  (`400 smtp_password_required`).

Test errors: `502 email_send_failed` with the server's answer, `409
email_address_missing`, and `409 email_not_configured`.

### Operator settings

| Method | Path | Notes |
|---|---|---|
| GET | `/api/org/operator/settings` | Read the operator settings. |
| PATCH | `/api/org/operator/settings` | Change one section. |

Both need an unrestricted admin session.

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

- `credentialRef` is the name of an existing secret in Signet Secrets, not the
  secret itself. Hosted providers need one.
- Use `null` to clear optional values.
- A non-loopback inference endpoint needs `allowRemote: true`.
- Saving an embedding change does not re-embed existing memories.

### Remote features

Some host tasks are blocked for network callers until the operator allows them.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/remote-features` | Admin, or the private socket | `{ features: [{ name, allowed }], neverRemote: ["METHOD /route", ...] }`. |
| POST | `/api/org/remote-features/:feature` | Private socket only | `{ allow: boolean }`. Unknown features return `400`. Network callers get `403 host_operation_local_only`. Takes effect without a restart. |

For the feature names and what each covers, see
[Allow a feature remotely](/organization/administration/#allow-a-feature-remotely).
An allowed feature admits unrestricted admin user sessions, not API keys. Routes
in `neverRemote` cannot be allowed.

### Remote access

These routes set up Tailscale Serve and the public URL. They answer only to the
host operator: the private socket, or an admin browser session at a loopback
address on the host. Other callers get `403 host_operation_local_only`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/org/remote` | Also works in local mode. Returns `{ enabled, publicUrl, publicUrlInvalid, backend, tailscale }`. |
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
| `503` | `public_url_unverified` | The public URL did not answer over HTTPS. |

## Keys, audit, and jobs

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/keys` | Admin | Filters: `userId`, `deviceId`, `harness`, `agentId`, `legacy`. |
| POST | `/api/org/keys/revoke` | Admin | `{ ids: [] }`. Returns `202 { jobId }`. |
| PATCH | `/api/org/keys/:id` | Admin | `{ userId }`. Assigns a legacy key to an active user. |
| GET | `/api/org/audit` | `audit` | Actor, action, target, and time filters, plus `cursor` and `limit`. Returns `{ events, nextCursor }`. |
| GET | `/api/org/audit/export` | `audit` | NDJSON. A range that is too large returns `400 export_limit`; narrow it. |
| GET | `/api/org/jobs` | Admin | Optional `kind`. |
| GET | `/api/org/jobs/:id` | Job creator or admin, with exceptions below | Progress and final status. |

Offboarding and author-purge jobs are visible only to the person who started
them. Upgrade, restart, and agent-purge jobs need an unrestricted credential.
Otherwise the route returns `404`.

## Operator

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/org/operator/doctor` | `diagnostics` | `{ identity, serverTime, diagnostics, status }`. Audited. |
| GET | `/api/org/operator/capabilities` | Admin | Whether a supervisor can restart the daemon. |
| POST | `/api/org/operator/restart` | Unrestricted admin session | Empty body. Returns `202 { accepted, jobId, status, supervisor }`. Poll the job to see when the daemon is ready. `409 restart_pending` while one is running. `409 restart_refused` when a new daemon could not start with the current `agent.yaml`; the running daemon stays up. |
| POST | `/api/org/operator/jobs` | `admin` permission (`diagnostics` for an embedding audit) | Queue repair, embedding audit, or embedding backfill. Returns `202 { jobId }`. Busy queues return `503 busy` or `429 capacity` with `Retry-After`. |

See [Organization administration](/organization/administration/) for when to
use these.
