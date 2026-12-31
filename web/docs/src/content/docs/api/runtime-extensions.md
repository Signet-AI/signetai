---
title: "Runtime extensions API"
description: "Retired connector, agent, skill, marketplace review, harness, GraphIQ, plugin, and secret endpoints."
---

[Back to HTTP API overview](/api/).

## Permissions on this page

Route permissions depend on the [authentication mode](/auth/#modes) and the
caller's [role and scope](/auth/#roles-and-scopes). A missing permission returns
`403` with `{ "error", "reason": "permission", "required" }`.

In a claimed organization, routes marked **host route** run only through the
instance host's private socket, unless an administrator allows the matching
remote host feature for unrestricted admin sessions. Other callers get `403`
with `reason: "host_operation_local_only"`. See
[Remote features](/api/organization/#remote-features).

## Connectors

### ALL /api/connectors

### ALL /api/connectors/*

The filesystem document connector routes were retired. Every `/api/connectors`
route returns `410` with `code: "CONNECTORS_RETIRED"`. Use the
[Sources API](/api/documents-sources/) to index folders.

## Agents

Agent roster routes. Each agent has a read policy that controls which other
agents' memories it can read.

In a claimed organization, `GET`, `POST`, `PATCH`, and `DELETE` on these routes
follow the organization rules instead. See
[Organization API: Agents](/api/organization/#agents).

An agent record has `id`, `name`, `read_policy`, `policy_group`, `created_at`,
and `updated_at`. `read_policy` is one of:

| Value | `effective_scope` |
|---|---|
| `isolated` | `agent` |
| `shared` | `global` |
| `group` | `group` |

`policy_group` is required for `group` (1 to 128 characters) and must be
absent or `null` for the other policies.

### GET /api/agents

List agents, ordered by name.

**Response:** `{ "agents": [AgentRecord] }`.

### GET /api/agents/:name

Return one agent by name, plus `effective_scope`. `404` if not found.

### POST /api/agents

Register an agent. Requires `remember`. Registering with `shared` or `group`
also requires `admin`. A credential scoped to an agent can register only that
agent; another `name` returns `403`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | Also used as the agent `id`. |
| `read_policy` | string | no | Default `isolated`. |
| `policy_group` | string or null | for `group` | See above. |

**Response:** `201` with the created agent record.

**Errors:** `400` for invalid JSON, a missing `name`, or an invalid policy.
`409` if the agent exists.

### PATCH /api/agents/:name

Change an agent's read policy and group. Requires `admin`. The `default` agent
cannot be changed (`400`).

| Field | Type | Notes |
|---|---|---|
| `memory` or `read_policy` | string | New read policy. Defaults to the current value. |
| `group` or `policy_group` | string or null | New group. Defaults to the current value. |

Changing from `group` to another policy requires clearing the group.

**Response:** the updated agent record plus `effective_scope`.

**Errors:** `400` for invalid JSON or an invalid policy/group combination.
`404` if the agent does not exist.

### DELETE /api/agents/:name

Remove an agent. Requires `admin`; a credential limited to an agent or project
gets `403`. The `default` agent cannot be removed
(`400`).

Without `purge=true`, the daemon fences the agent against writes, archives its
records, then removes it from the local roster. An interrupted archive continues
by itself after a daemon or database restart. `GET /api/agents` marks unfinished archives with
`status: "archiving"`. This is not the reversible archive operation available
in an [organization](/api/organization/#agents).

An unscoped administrator can send `Prefer: respond-async` to receive
`202` and a `Location` header if archiving continues after admission. Poll
`GET /api/agents/:id?archiveStatus=true` for `running`, `paused`, or `complete`.
An archive pauses only after 30 minutes without progress; repeat the DELETE to
resume it. The same preference makes a
repeat request for a completed archive return success without archiving again.
`signet agent remove <name>` waits up to one minute after admission. If it is
still running, `signet agent remove <name> --status` checks without restarting it.

With `purge=true`, the daemon fences the agent and waits for deletion to finish.

| Query | Description |
|---|---|
| `purge` | `true` to delete instead of archive. |

**Response:**

```json
{
  "success": true,
  "purged": true,
  "mode": "purge",
  "rows": { "memories": 12, "embeddings": 12, "entities": 4, "agents": 1 }
}
```

`rows` counts changed rows by kind; keys vary with what the agent owned.

The agent is also taken out of `agents.roster` in `agent.yaml`. If Signet
cannot do that, for example because `agent.yaml` links to a read-only file, the
removal still succeeds and the response has a `warning` that names the file.
Delete the entry yourself, or make the file writable and restart the daemon.
Don't repeat the removal. Background removals report the same `warning` in
their `complete` status, and the CLI prints it and exits `0`.

**Errors:** `404` if the agent does not exist; `409` with
`reason: "already_archived"` if you repeat a completed archive without
`Prefer: respond-async`; `409` with
`reason: "purge_already_admitted"` if a purge is already running. `503` with
`reason: "purge_incomplete"` means deletion started but did not finish. It can
resume after restart; retry the same request if the job is incomplete.

## Skills

Skills are directories under `$SIGNET_WORKSPACE/skills/` that contain a
`SKILL.md` file. All routes except analytics are host routes.

### GET /api/skills

List installed skills.

**Response:** `{ "skills": [Skill], "count": number }`. Each skill has `name`,
`path`, and the frontmatter fields `description`, `version`, `author`,
`maintainer`, `license`, `user_invocable`, `arg_hint`, `verified`, and
`permissions` when present.

### GET /api/skills/browse

List installable skills from the bundled Signet skills, the skills.sh catalog,
and the ClawHub catalog.

**Response:** `{ "results": [BrowseResult], "total": number }`, sorted by
`popularityScore` descending. Each result has `name`, `fullName`, `catalogKey`,
`installs` (display string), `installsRaw`, `popularityScore`, `description`,
`installed`, `provider` (`signet`, `skills.sh`, or `clawhub`), and `category`.

Pass `fullName` as `source` to `POST /api/skills/install`.

### GET /api/skills/search

Search the bundled Signet skills, skills.sh, and the most downloaded ClawHub skills.

| Query | Required | Description |
|---|---|---|
| `q` | yes | Search text. |

**Response:** `{ "results": [BrowseResult], "unavailable": [string] }`, with
the same item shape as `GET /api/skills/browse`. `unavailable` names registries
whose results may be incomplete. `400` if `q` is missing.

### GET /api/skills/analytics

Usage analytics for recorded skill invocations. Requires `analytics`.

| Query | Description |
|---|---|
| `agent_id` | Agent to report on. Defaults to the credential's agent or `default`. A scoped credential asking for another agent gets `403`. |
| `since` | UTC timestamp in the form `YYYY-MM-DDTHH:MM:SS[.sss]Z`. |
| `limit` | Number of top skills. Default `10`, clamped to `1`-`100`. |

**Response:**

```json
{
  "totalCalls": 12,
  "successRate": 0.917,
  "topSkills": [{ "skillName": "web-search", "count": 5, "successCount": 5, "avgLatencyMs": 184 }],
  "latency": { "p50": 160, "p95": 310 }
}
```

**Errors:** `400` if `since` has another format.

### GET /api/skills/:name

Return one skill's metadata and full `SKILL.md`, from the workspace, the
bundled Signet skills, or GitHub. For a skill on GitHub, the optional `source`
query (`owner/repo@skill`) names its repository.

**Response:** `name`, frontmatter fields, and `content`. Installed skills add
`path`; bundled skills add `official: true`.

**Errors:** `400` for an invalid name. `404` if not found.

### POST /api/skills/install

Install a skill into the workspace's `skills/` directory.

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | Letters, digits, `_`, `-`, `.`, and `/`. |
| `source` | string | no | Package to install, for example a `fullName` from browse. `clawhub@<slug>` installs from ClawHub. |

**Response:** `{ "success": true, "name": "...", "output": "...", "paths": ["..."] }`.
`paths` lists the installed skill directories.

**Errors:** `400` for invalid JSON, a missing `name`, or an invalid `name`.
`500` with `{ "success": false, "error" }` if the install fails or times out,
or if a skill has the name of a skill that is already installed.

### DELETE /api/skills/:name

Remove an installed skill's directory.

**Response:** `{ "success": true, "name": "...", "message": "Removed <name>" }`.

**Errors:** `400` for an invalid name. `404` if not installed.

## Marketplace reviews

Local reviews of skills, stored in the workspace. Reviews can be sent to a
sync endpoint. Only `skill` reviews are listed, changed, or synced.

A review has `id`, `targetType` (`skill`), `targetId`, `displayName`, `rating`
(integer 1 to 5), `title`, `body`, `source` (`local` or `synced`),
`createdAt`, `updatedAt`, and `syncedAt`.

### GET /api/marketplace/reviews

List reviews, most recently updated first.

| Query | Description |
|---|---|
| `type` | `skill`. Any other value returns `400`. |
| `id` | Filter by `targetId`. |
| `limit` | Default `20`, clamped to `1`-`100`. |
| `offset` | Default `0`. |

**Response:** `{ "reviews": [Review], "total", "limit", "offset", "summary": { "count", "avgRating" } }`.
`total` and `summary` cover all filtered reviews, not only the page.

### POST /api/marketplace/reviews

Create a review. All fields are required: `targetType` (`skill`), `targetId`,
`displayName`, `rating` (1 to 5), `title`, `body`. Strings must not
be empty.

**Response:** `{ "success": true, "review": Review }`. `400` for invalid input.

### PATCH /api/marketplace/reviews/:id

Update `displayName`, `rating`, `title`, or `body`. Omitted fields keep their
values. The update clears `syncedAt`, so the review syncs again.

**Response:** `{ "success": true, "review": Review }`.

**Errors:** `400` for invalid JSON or an invalid field. `404` if the review
does not exist.

### DELETE /api/marketplace/reviews/:id

Delete a review. **Response:** `{ "success": true, "id": "..." }`. `404` if
not found.

### GET /api/marketplace/reviews/config

**Response:**

```json
{
  "enabled": false,
  "endpointUrl": "https://reviews.signetai.sh/api/reviews/sync",
  "lastSyncAt": null,
  "lastSyncError": null,
  "pending": 2
}
```

`pending` counts reviews never synced or changed since their last sync.

### PATCH /api/marketplace/reviews/config

Update sync settings. `enabled` (boolean) and `endpointUrl` (string)
are optional; omitted fields keep their values.

**Response:** `{ "success": true, "config": ReviewsConfig }` (without
`pending`).

### POST /api/marketplace/reviews/sync

Send pending reviews to `endpointUrl`. Do not create, edit, or delete reviews
until the sync finishes, or those changes can be lost
([#2456](https://github.com/Signet-AI/signetai/issues/2456)).

**Response:** `{ "success": true, "sent": n, "synced": n, "syncedAt": "..." }`,
or `{ "success": true, "sent": 0, "synced": 0, "message": "No pending reviews" }`.

**Errors:**

| Status | Meaning |
|---|---|
| `400` | Sync is disabled or `endpointUrl` is empty. |
| `502` | The endpoint returned a non-2xx status, timed out, or failed. Pending reviews stay pending; `lastSyncError` records the failure. |

## Harnesses

Harness connector routes report and change Signet's integration with agent
harnesses on the daemon's machine. All harness routes are host routes.

Supported ids: `claude-code`, `codex`, `hermes-agent`, `opencode`, `openclaw`,
`gemini`, `pi`, `oh-my-pi`, `kimi`, `muse-code`, `forge`.

A connector status has:

| Field | Description |
|---|---|
| `id`, `displayName`, `icon`, `kind`, `description` | Identity. `kind` is `harness`. `icon` may be `null`. |
| `available` | The connector code loaded. |
| `configured` | The id is recorded as connected in `agent.yaml`. |
| `detected` | The harness's configuration was found on this machine. |
| `installed` | Signet's integration files were found. |
| `relevant` | Any of `configured`, `detected`, `installed`, or a recorded `lastSeen`. |
| `configPath` | Harness config path, or `null`. |
| `lastSeen` | Last time the daemon saw this harness, or `null`. |
| `capabilities` | `{ repair, reinitialize, reinitializeRequiresConfirmation }`. |
| `inspectionStatus` | `complete`, or `unavailable` when the check did not finish. `health` is then `unknown`. |
| `health` | `{ status, message, checkedAt }`. `status` is `healthy`, `degraded`, `unhealthy`, `needs-auth`, or `unknown`. |

### GET /api/harnesses

List every supported harness.

**Response:**

- `harnesses`: one entry per id with `name` (the display name), `id`, `icon`,
  `path` (config path or `""`), `exists` (same as `detected`), and `lastSeen`.
- `connectors`: the full connector status for each id.
- `configuredHarnesses`: ids recorded as connected in `agent.yaml` by a
  successful connect or `signet setup`. Use this field, not `exists`, to decide
  whether setup is still needed.

### GET /api/harnesses/:id/health

One connector status. `404` for an unsupported id.

Each check runs in its own process, and the daemon runs at most two at a time,
for this route and `GET /api/harnesses` together. Others wait their turn, so
listing can take longer than one check. Every check has a result within about
nine seconds, waiting included. A check that waits for more than seven seconds
does not run. It reports `inspectionStatus: "unavailable"` and health
`unknown`, with a message that starts with `Not checked`. Repair and
reinitialize return `503` with that message.

### POST /api/harnesses/:id/connect

Install Signet's integration for a harness. Requires `admin`. Takes no body.
One harness action runs at a time.

**Response:** `{ "success": true, "id", "action": "connect", "message", "kept": [] }`.

| Status | Meaning |
|---|---|
| `400` | Unsupported id. Use the CLI for that integration. |
| `409` | Another harness action is running. |
| `500` | The action failed, timed out, or was cancelled. A failed connect undoes its changes. If `error` says some files may remain, run the same action again. |

### POST /api/harnesses/:id/disconnect

Remove Signet's integration for a harness. It does not remove the harness or
any memories. Same permission, response shape, and errors as connect. `kept`
lists the files left in place. Returns `500` when the harness is connected to
another workspace.

### Repair and reinitialize

`POST /api/harnesses/:id/repair` repairs Signet's integration for a harness.
`POST /api/harnesses/:id/reinitialize` rewrites it. Both require `admin`, take
no body (except the confirmation below), and run only when the connector's
`capabilities` allow the action.

When the connector reports `reinitializeRequiresConfirmation`, reinitialize
needs the body `{ "confirm": true }`; otherwise it returns `400` with
`confirmationRequired: true`.

**Response:** `{ "success": true, "id", "action", "message", "warnings": [] }`.

| Status | Meaning |
|---|---|
| `400` | Unsupported id, the connector does not support the action, or confirmation is missing. |
| `409` | Another harness action is running. |
| `500` | `{ "success": false, "id", "action", "error" }`. The action failed or timed out. |
| `503` | The connector is unavailable. |

### POST /api/harnesses/regenerate

Rebuild the generated [identity file](/harnesses/#identity-file-sync) of each
connected harness that has one. When the identity mode is not `managed`, remove
those files instead. Files Signet did not generate are left unchanged.

**Response:** `{ "success": true, "message": "Configs regenerated successfully", "output": "...", "skipped": [], "omitted": [] }`.
`output` lists the files written or removed. `omitted` names identity files that
were left out. `skipped` lists harnesses installed for another workspace.

**Errors:** `404` if there is no `AGENTS.md` to build from. `409` if `agent.yaml` is
invalid. `500` if regeneration fails.

## GraphIQ

GraphIQ is a code index used by the bundled `signet.graphiq` plugin. All
GraphIQ routes require `admin` and are host routes. `POST /api/graphiq/index`
never runs remotely.

### GET /api/graphiq/status

**Response:**

```json
{
  "installed": true,
  "pluginEnabled": true,
  "pluginState": "active",
  "activeProject": "/home/me/project",
  "indexedProjects": [
    { "path": "/home/me/project", "lastIndexedAt": "2026-12-01T10:00:00.000Z", "files": 120, "symbols": 900, "edges": 2400 }
  ],
  "installSource": "script"
}
```

`installed` means the GraphIQ binary was found. `pluginState` is
`not-registered` when the plugin is missing.

### POST /api/graphiq/install

Install GraphIQ if it is not present, and enable the plugin.

**Response:** `{ "success": true, "message", "source" }`, without `source` if
GraphIQ was already installed.

**Errors:** `500` with `{ "success": false, "error" }` if the install fails.

### POST /api/graphiq/update

Update GraphIQ.

**Response:** `{ "success": true, "message": "GraphIQ updated via script" }`.
`500` with `error` on failure.

### POST /api/graphiq/uninstall

Disable the GraphIQ plugin. The binary and indexes stay on disk.

**Response:** `{ "success": true, "message": "GraphIQ plugin disabled" }`.

### POST /api/graphiq/index

Index a project directory and make it the active project. Installs GraphIQ
first if needed.

| Field | Type | Required | Notes |
|---|---|---|---|
| `path` | string | yes | An existing, readable directory on the daemon's machine. |

**Response:** `{ "success": true, "project": "/abs/path", "stats": { "files", "symbols", "edges" } }`.

**Errors:** `400` if `path` is not an existing, readable directory. `500` if
installation or indexing fails.

## Plugins

Plugin routes expose the daemon's plugin registry. Bundled plugins are
`signet.secrets` and `signet.graphiq`. All plugin routes require `admin` and
are host routes.

A plugin record has `id`, `name`, `version`, `publisher`, `source`
(`bundled`, `local`, or `marketplace`), `trustTier`, `enabled`, `state`
(`installed`, `blocked`, `active`, `degraded`, or `disabled`), optional
`stateReason`, `declaredCapabilities`, `grantedCapabilities`,
`pendingCapabilities`, `surfaces`, optional `health`, `installedAt`, and
`updatedAt`. `surfaces` has `daemonRoutes`, `cliCommands`, `mcpTools`,
`dashboardPanels`, `sdkClients`, `connectorCapabilities`, and
`promptContributions`.

### GET /api/plugins

**Response:** `{ "plugins": [PluginRecord] }`.

### GET /api/plugins/:id

**Response:** one plugin record. `404` if not registered.

### GET /api/plugins/:id/diagnostics

**Response:** `{ "plugin": { "record", "manifest", "activeSurfaces", "plannedSurfaces", "promptContributions", "promptContributionDiagnostics", "validationErrors" } }`.
`404` if not registered.

### GET /api/plugins/prompt-contributions

Active prompt contributions from enabled plugins.

**Response:**

```json
{
  "contributions": [
    {
      "id": "signet.secrets.credential-guidance",
      "pluginId": "signet.secrets",
      "target": "session-start",
      "mode": "context",
      "priority": 420,
      "maxTokens": 80,
      "content": "..."
    }
  ],
  "activeCount": 1
}
```

`target` is `system` or `session-start`; `mode` is `append` or `context`.

### GET /api/plugins/audit

Plugin audit events, newest first.

| Query | Description |
|---|---|
| `pluginId` | Exact plugin id. |
| `event` | Exact event name, for example `plugin.enabled`. |
| `since`, `until` | Timestamps. |
| `limit` | Default `100`, clamped to `1`-`500`. |

**Response:** `{ "events": [{ "id", "timestamp", "event", "pluginId", "result", "source", "data" }], "count": number }`.

### PATCH /api/plugins/:id

Enable or disable a plugin.

| Field | Type | Required | Notes |
|---|---|---|---|
| `enabled` | boolean | yes | |

Disabling `signet.secrets` stops its routes and prompt contribution. It does
not delete stored secrets.

**Response:** `{ "plugin": PluginRecord }`.

**Errors:** `400` for invalid JSON or a missing `enabled`. `404` if not
registered.

## Secrets

Secrets belong to the bundled `signet.secrets` plugin. Local secrets are stored
encrypted under `$SIGNET_WORKSPACE/.secrets/`. See
[Secrets](/secrets/) for the CLI and storage.

All secrets routes require `admin`. All are host routes except
`GET /api/secrets`, `POST /api/secrets/:name`, and
`DELETE /api/secrets/:name`. The exec routes never run remotely.

Each route also needs the matching `signet.secrets` capability. If the plugin is
missing, disabled, or lacks the capability, the route returns `404`, `403`, or
`503` with `{ "error", "pluginId", "status", "missingCapabilities" }`.

Secret names use letters, digits, and underscores, and must not start with a
digit.

### GET /api/secrets

List secret names from the active provider.

**Response:** `{ "secrets": ["OPENAI_API_KEY", "GITHUB_TOKEN"], "provider": "local" }`.
`provider` is `local` or `bitwarden`.

### POST /api/secrets/:name

Store or overwrite a secret. When Bitwarden is the active provider, the value
is written to Bitwarden.

| Field | Type | Required | Notes |
|---|---|---|---|
| `value` | string | yes | Must not be empty. |
| `authorizeKeyring` | boolean | no | `true` lets the daemon show an OS keyring authorization prompt. |

**Response:** `{ "success": true, "name": "OPENAI_API_KEY" }`.

**Errors:** `400` for a missing value or an invalid name. `423` with
`code: "keyring-locked"` and `authorizationRequired` when the system keyring is
locked or denied access; the secret was not saved.

### DELETE /api/secrets/:name

Delete a secret from the active provider.

**Response:** `{ "success": true, "name": "OPENAI_API_KEY" }`. `404` if the
secret does not exist.

### POST /api/secrets/exec

Queue a command with secrets injected as environment variables. The route
returns `202` at once; poll `GET /api/secrets/exec/:jobId` for the result.

| Field | Type | Required | Notes |
|---|---|---|---|
| `command` | string | yes | Program and arguments. |
| `secrets` | object | yes | Non-empty map of environment variable name to Signet secret name. |
| `timeoutMs` | number | no | Default 5 minutes, clamped to 1 second through 30 minutes. |

The command is not run through a shell. It is split into arguments on
whitespace, with single or double quotes grouping an argument. Commands that
contain any of `` ; & | ` $ ( ) { } [ ] < > ! \ `` are not run; the job
completes with code `1` and an error in `stderr`. `$VAR` is not
expanded; the program must read the variable from its environment.

```json
{
  "command": "my-deploy-script --env prod",
  "secrets": { "DEPLOY_TOKEN": "DEPLOY_TOKEN" }
}
```

**Response (`202`):**

```json
{ "id": "uuid", "status": "queued", "createdAt": "...", "timeoutMs": 300000 }
```

**Errors:** `400` for a missing `command` or an empty or invalid `secrets` map.
`429` when the queue is full.

### GET /api/secrets/exec/:jobId

Return a queued job.

| Field | Description |
|---|---|
| `id`, `createdAt`, `timeoutMs` | As queued. |
| `status` | `queued`, `running`, `completed`, or `failed`. |
| `startedAt`, `completedAt` | Set when the job starts and ends. |
| `result` | On `completed`: `{ stdout, stderr, code, timedOut }`. |
| `error` | On `failed`: why the job could not run, for example a missing secret. |

`stdout` and `stderr` are each cut at 1 MiB. A timed-out command finishes with
`code: 124` and `timedOut: true`.

Results are kept for up to one hour after a job finishes and are lost when the
daemon restarts. `404` if the job is unknown or expired.

### POST /api/secrets/:name/exec

Legacy single-secret form of `POST /api/secrets/exec`; prefer that route.
`secrets` is optional here: when omitted, the secret `name` is injected under
its own name.

### GET /api/secrets/bitwarden/status

Bitwarden provider status. Bitwarden is opt-in; local secrets stay active
until it is connected and activated.

**Response:** `{ "configured", "connected", "activeProvider" }`. When
connected, also `userEmail`, `serverUrl`, and `folders`. On a failed check,
`connected: false` with `error`.

### POST /api/secrets/bitwarden/connect

Validate and store a Bitwarden CLI session token (from `bw unlock --raw`).

| Field | Type | Required | Notes |
|---|---|---|---|
| `session` | string | yes | Stored as sent. |
| `activate` | boolean | no | `true` makes Bitwarden the active provider for new secret writes. Default `false`. |
| `folderId` | string | no | Bitwarden folder for Signet-managed items. Omitting it clears a stored folder. |

**Response:** `{ "success": true, ...status, "activeProvider": boolean }`.

**Errors:** `400` for a missing or unconnected session.

### DELETE /api/secrets/bitwarden/connect

Remove the stored Bitwarden session and folder and switch the active provider
to `local`. Local secrets are not deleted.

**Response:** `{ "success": true, "disconnected": true, "existed": boolean, "activeProvider": false }`.

### POST /api/secrets/bitwarden/provider

Switch the active provider.

| Field | Type | Required | Notes |
|---|---|---|---|
| `provider` | string | yes | `local` or `bitwarden`. `bitwarden` requires a connected session. |

**Response:** `{ "success": true, "provider": "local" }`. `400` for an invalid
provider or a missing or unconnected session.

### GET /api/secrets/bitwarden/folders

**Response:** `{ "folders": [...], "count": number }`. `400` if Bitwarden is
not connected or the CLI fails.

### POST /api/secrets/bitwarden/migrate

Copy local secrets into Bitwarden.

| Field | Type | Default | Notes |
|---|---|---|---|
| `dryRun` | boolean | `true` | Report what would be copied without writing. |
| `overwrite` | boolean | `false` | Replace existing Bitwarden items. |
| `deleteLocal` | boolean | `false` | Delete each local copy after it migrates. |
| `folderId` | string | none | Target folder. |

**Response:** `{ "success": true, "dryRun", "deleteLocal", "migratedCount", "skippedCount", "deletedLocalCount", "errorCount", "results" }`.
Each `results` entry has `name`, `action` (`migrated`, `skipped`, or
`deleted-local`), and optional `itemId` and `error`. `400` on failure,
including when Bitwarden is not connected.

### GET /api/secrets/1password/status

**Response:** `{ "configured": false, "connected": false, "vaults": [] }` when
no service account token is stored; otherwise `configured: true`, `connected`,
`vaults`, and `vaultCount`, or `error` when the check fails.

### POST /api/secrets/1password/connect

Validate a 1Password service account token by listing vaults, then store it.

**Request:** `{ "token": "ops_..." }` (required).

**Response:** `{ "success": true, "connected": true, "vaultCount", "vaults" }`.
`400` for a missing or rejected token.

### DELETE /api/secrets/1password/connect

Remove the stored service account token.

**Response:** `{ "success": true, "disconnected": true, "existed": boolean }`.

### GET /api/secrets/1password/vaults

**Response:** `{ "vaults": [...], "count": number }`. `400` if no token is
stored or the request fails.

### POST /api/secrets/1password/import

Import password-like fields from 1Password items as Signet secrets.

| Field | Type | Default | Notes |
|---|---|---|---|
| `vaults` | string[] | all accessible vaults | Vault ids or names (names match case-insensitively). |
| `prefix` | string | `OP` | Prefix for imported secret names. |
| `overwrite` | boolean | `false` | Replace existing secrets. |
| `token` | string | stored token | Service account token for this import only. |

**Response:** `{ "success": true, "vaultsScanned", "itemsScanned", "importedCount", "skippedCount", "errorCount", "imported", "skipped", "errors" }`.
`400` on failure, including a requested vault that does not exist.
