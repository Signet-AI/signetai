---
title: Administer an organization
description: Run server tasks, check health, read logs, repair queues, restart, export, import, and purge on an organization instance.
---

This page is for administrators of a claimed [organization](/organization/) instance. Each task says when you need it, which command to run, and what you will see. For every flag, see the [organization CLI reference](/cli/organization/). For request and response shapes, see the [organization API](/api/organization/). To host or claim an instance, see [Set up an organization](/organization/setup/). To deactivate someone and hand over their agents, see [Offboard someone](/organization/people/#offboard-someone).

Most commands here run from any signed-in machine. Tasks marked "server only" run on the machine that hosts the instance.

## Server tasks

Being an organization administrator does not give you access to the host machine. Host features are server-only by default. A request from the network gets `403` with reason `host_operation_local_only` unless the server operator has allowed that feature.

On the server, the CLI reaches its own daemon through a private local socket (Unix only; there is no socket on Windows). Use these global flags when you need to choose the target:

| Flag | Use it when |
| --- | --- |
| `--local` | Your usual target is a remote organization, but you want the daemon on this machine. |
| `--socket <path>` | You want a specific socket. |
| `--no-socket` | You want TCP instead of the socket. |

The socket only accepts requests from the operating-system user that runs the daemon, and it refuses proxied requests. Requests through it without a credential act as the server operator with administrator permissions. A request that carries a session or API key acts as that user, with only that user's permissions, and an invalid, expired, or revoked credential is refused with `401`; it never falls back to the operator. Operator requests still cannot read classified material outside the operator's [audience](/classifications/). Commands that act on an agent still need `--agent <id>`.

### Allow a feature remotely

Run these on the server while its daemon is running:

```bash
signet --local org remote-features list
signet --local org remote-features allow git.sync
signet --local org remote-features deny git.sync
```

Changes take effect immediately and survive a restart. Only the server can change this list. Administrators can read it from anywhere, and **Settings → Instance health** shows it with the command to copy.

An allowed feature works remotely only for an administrator signed in through a device or SSO session. API keys, sessions created from keys, and sessions limited to one agent or project still get `host_operation_local_only`. Allowing a feature does not raise a member's role or bypass a classification. Each remote use is recorded in the audit log.

| Feature | What it covers |
| --- | --- |
| `sources.github` | GitHub repository sources. |
| `sources.filesystem` | Obsidian and filesystem sources. |
| `sources.discord` | Discord sources. |
| `git.sync` | Git status, configuration, pull, push, and sync. |
| `plugins.manage` | Installed plugin management. |
| `skills.manage` | Installed skill management. |
| `graphiq.manage` | GraphIQ status, install, removal, and updates. |
| `secrets.providers` | The Bitwarden and 1Password integrations. Not arbitrary secret commands. |
| `inference.local` | Host inference, model discovery, and provider sign-in. |
| `harness.repair` | Host harness inspection, configuration, and repair. |
| `config.apply` | The operator settings sections. Not raw configuration files or authentication changes. |
| `daemon.update` | Update checks, update settings, and managed updates. |

If `remote-host-features.json` in the workspace is invalid or unsafe, every remote feature is off. The daemon still starts, and `/health` reports `remoteFeatures: invalid(<reason>)`. Fix it with `signet --local org remote-features allow|deny`, which rewrites the file. If `remote-host-features.json` is a directory, the commands cannot replace it; remove the directory first.

### Always server-only

No feature can enable these over the network:

- Running commands with secrets: `POST /api/secrets/exec`, `POST /api/secrets/:name/exec`, and `GET /api/secrets/exec/:jobId`.
- `POST /api/troubleshoot/exec`.
- Local workspace maintenance through `POST /api/maintenance/core`, and renewing or releasing its snapshots with `POST` and `DELETE /api/maintenance/core/snapshots/:id`. The CLI uses these on the instance host for inspection, bundle export, and setup snapshots.
- Imports that name a path on the server. Upload the file bytes instead (see [Import evidence](#import-evidence)).
- Hook requests with `transcriptPath` or `transcript_path` set to any value other than `null` or `""`. These require `local` auth mode; neither `team` nor `hybrid` accepts them, even over the private local socket. Omit the fields or leave them empty and send the transcript content instead. When the request has a session key, pre-compaction scans inline content for skill usage in the background, as it does for local transcript paths.
- Indexing an arbitrary project path with `POST /api/graphiq/index`, and the native file and directory pickers.

## Check instance health

Run this when commands fail, credentials look wrong, or a connector stops working:

```bash
signet doctor --org
```

It reports:

- Your identity and when your credential expires.
- Whether the instance database is available.
- Clock skew between your machine and the instance. More than 30 seconds is a finding.
- Local harness configurations that hold an inline key instead of a protected key file.
- Connectors that point at this instance and whether their keys still authenticate. Other instances are never contacted.

Each finding includes a suggested fix, such as `signet connect <harness>` or `signet login`. No key value is printed, no local daemon starts, and no local database opens.

| Exit code | Meaning |
| --- | --- |
| 0 | No findings. |
| 2 | The check ran and found problems. |
| 3 | Authentication failed. |
| 4 | Permission denied. |

The check needs the `diagnostics` permission, which the `admin` role has (see [roles](/auth/#roles-and-scopes)). Each run is audited. In the dashboard, open **Settings → Instance health** and choose **Run check** under **Diagnostics**. The dashboard runs only the instance-side part: database and server status. Use the CLI to check credential expiry, clock skew, local harnesses, and connectors.

## Read operator logs

```bash
signet logs                      # last 50 events
signet logs --level warn         # warn and error only
signet logs --category system
signet logs --follow             # stream new events
signet logs --follow --json      # NDJSON, starting with a "connected" record
```

You need the `admin` role and a signed-in session. API keys and sessions limited to one agent or project are refused.

Organization logs are redacted. Each event shows only its time, level, and category. Messages and other details are never sent. You see events for agents you can use and for system categories. `--level` shows that level and everything more severe.

`--lines` accepts 1 to 500 and defaults to 50. With `--follow`, the stream stops after 60 seconds or after `--lines` events, whichever comes first. It does not reconnect; run the command again. Press Ctrl-C to stop early.

A person can hold two streams at once, and the instance allows 32 in total. Past that, the request fails with `log_capacity`. If your access changes while you follow, the stream ends with `scope_changed`.

## Pause and resume extraction workers

Pause workers before maintenance that should not race with new extraction:

```bash
signet pause
signet resume
```

You need the `admin` role without an agent or project restriction. The setting is saved in the instance configuration, so it survives a restart. Running the same command twice succeeds with `changed: false`. If the configuration file is a symlink, the daemon refuses with `config_symlink` and changes nothing.

## Repair queues and embeddings

Use these when the pipeline has failed jobs, or when memories are missing embeddings. Each command starts a tracked job on the instance.

```bash
signet repair queue requeue --wait --json                 # preview failed jobs
signet repair queue requeue --apply --wait --json         # requeue them
signet repair queue requeue --tables capture --apply --wait
signet repair queue cancel --wait
signet repair queue prune --wait
signet embed audit --wait --json
signet embed backfill --dry-run --wait --json
```

- Queue commands preview by default. Add `--apply` to make changes.
- `--tables capture` retries quarantined transcript captures for the selected agent. **Settings → Instance health** shows how many are quarantined.
- Against an organization, `--max-batch` defaults to 20 rows and accepts at most 100.
- Queue changes and backfills need the `admin` role. `signet embed audit` needs `diagnostics`.
- Pass `--agent <id>` to choose the agent. Otherwise backfill uses your default write agent.
- `signet embed backfill --model-mismatch` and `--all` (embedding-profile migrations) run only on the server, with `--local`.
- A backfill that needs more than one batch finishes as `incomplete`. Run it again or inspect the job.

A job reply means the instance accepted the work, not that it finished. `--wait` follows the job for up to five minutes. To check later, run `signet org jobs <job-id>`. A wait that times out does not cancel the job.

The instance limits how many jobs start at once. A busy instance answers `503 busy` or `429 capacity` with a `Retry-After` header. Wait and try again.

In the dashboard, **Settings → Instance health → Diagnostics → Maintenance job** starts the same jobs with **Preview only** on by default.

## Restart the daemon

```bash
signet restart --org --wait --json
```

Use this when the instance needs a restart and you are not on the server. It works only when a service manager that Signet can verify runs the daemon: its own systemd service, or its workspace launchd job with `KeepAlive`. A daemon started any other way refuses with `supervisor_required`. Restart it on the server instead.

You need an administrator device or SSO session. API keys are refused. The reply means the restart was accepted, not finished. `--wait` waits through the short disconnect and reports when the new daemon is listening.

In the dashboard, use **Restart** under **Settings → Instance health → Diagnostics**.

## Export organization evidence

```bash
signet export --org --output my-evidence.ndjson --json
signet export --org --author <user-id> --output alice.ndjson
signet export --org --all --output everything.ndjson
```

By default you export the memories, transcripts, and artifacts you authored that you can read. `--author` and `--all` are for administrators. `--all` needs an administrator without an agent or project restriction. Every export still leaves out material outside your classification audiences.

The output is NDJSON evidence, not a workspace bundle. It has no embedding vectors and no identity or configuration files, and `--include-embeddings` is refused.

- Without `--output`, records go to standard output.
- With `--output`, the file is private, appears only when the export finishes, and never replaces an existing file.
- The default size limit is 64 MiB. `--max-bytes` raises it to at most 1 GiB.
- The request times out after two minutes.
- A failed, cut-off, or cancelled export exits non-zero and writes no file.

Administrators can also download the whole organization's export from **Settings → Instance health → Export → Download**. That row names a `signet org export` command, which does not exist; use `signet export --org --all` ([#2403](https://github.com/Signet-AI/signetai/issues/2403)).

## Import evidence

```bash
signet import notes.md --agent <agent-id> --classification <id-or-name> --json
signet import notes.md --agent <agent-id> --unclassified
signet import export.ndjson --agent <agent-id> --unclassified --as-evidence
```

Organization imports need `--agent`. You also choose a classification. In a terminal, Signet asks which one, listing only the ones you can use. With `--json`, `--non-interactive`, or a pipe, you must pass `--classification` or `--unclassified`.

The CLI uploads one regular file of at most 16 MiB. It never sends a server path and never opens a local database. The label is applied before anyone can read the imported material. The command reports the instance's import result.

JSON, JSONL, and NDJSON files need `--as-evidence`. Without it, the CLI refuses with `derived_state_restore_forbidden`. With it, Signet stores the file as source evidence only. Authors, entities, relationships, and configuration inside the file are not restored. [Dreaming](/pipeline/) builds new memories from that evidence. Directories and local portable bundles cannot be imported into an organization.

To import from the dashboard, see [Importing files and transcripts](/organization-dashboard/#importing-files-and-transcripts).

## Purge an archived agent

Purging permanently deletes an agent's evidence, derived memory, and connector credentials. It does not delete files in anyone's local workspace. Audit history stays.

1. Archive the agent:

   ```bash
   signet agent remove <agent>
   ```

2. Purge it:

   ```bash
   signet agent purge <agent> --confirm --wait --json
   ```

You need the `admin` role without an agent or project restriction. Without `--confirm`, the command refuses with `confirmation_required`.

The purge refuses when:

| Reason | Cause |
| --- | --- |
| `purge_requires_archive` | The agent is not archived. |
| `protected_agent` | The agent is the organization agent. |
| `purge_limit` | The agent has more than 1,000 rows of data. |

If the purge cannot finish, the job reports `failed` or `incomplete` instead of success. Inspect it with `signet org jobs <job-id>`, fix the cause, and run the purge again.

## Look up people for compliance

Administrators and compliance officers can search active people by name or email without full access to the user directory:

```text
GET /api/org/users/lookup?q=<name-or-email>
```

Results contain only `id`, `displayName`, and `email`. The search needs 2 to 128 characters and is case-insensitive. Pages hold 20 people by default (`limit` up to 50); pass `nextCursor` back as `cursor` for the next page. Each person can search 30 times a minute; more returns `429` with `Retry-After`. Credentials limited to one agent or project are refused. Searches are audited without the search text.

The dashboard's **Author** filter uses this lookup. Agents can use the MCP tool `signet_org_user_lookup`.

## Review memory by author, team, or classification

- **Dashboard:** On Home, **Recently saved** has **Author**, **Team**, and **Classification** filters. See [Reading shared memory](/organization-dashboard/#reading-shared-memory).
- **API:** `GET /api/memories` accepts `author` (user ID), `team` (owning team ID), and `classification` (classification ID).
- **MCP:** `memory_list` accepts the same three filters.

Results and totals count only memories you can read. An unknown classification and one you cannot read both return no results. Classified rows include `classifications: [{ id, name }]` only for members of the audience.

Dreaming passes carry review labels too: the author `Dreaming`, the owning team, and their classifications, shown only to the audience. In the dashboard, **Dreams → Recent passes** can be filtered by classification.

## Scripts and exit codes

| Exit code | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | Other failure. |
| 2 | `signet doctor` found problems. |
| 3 | Authentication failed. The message names the instance, for example ``Session expired for `acme.example`. Run `signet login`.`` |
| 4 | Permission denied. The message names the missing requirement. |
| 5 | No running daemon was found. Only [some commands](/cli/environment/#daemon-not-running) use this code. |

After an authentication or permission failure, the CLI never retries against a local daemon.

With `--json`, errors go to standard error as one JSON object with `error`, `reason`, and `status`. A `403` also includes `required` when the instance provides it. Bad command arguments report `invalid_arguments`. Global flags work before or after the command, for example `signet --json whoami`.

For unattended scripts:

- Pass `--non-interactive`. It refuses browser sign-in, opening the dashboard, keychain prompts, and purges without `--confirm`.
- Supply a key through `SIGNET_API_KEY` or a protected `SIGNET_API_KEY_FILE` (see [environment variables](/configuration/environment/)).
- Pass `--classification` or `--unclassified` to imports, and `--confirm --wait` to destructive jobs.

## Names in command results

`signet recall`, `signet search`, `signet memory list` and `show`, sessions, sources, Dreaming passes, and audit output show the author's and agent's display names. A handle follows the name when it differs. Authors you cannot look up appear as **Another person**. `--json` keeps the IDs for scripts.

## Profile slow requests

These are for local diagnosis on the server.

- `/health` includes `dbOwnerLiveness`: when the database owner last answered and whether that is stale. No answer in five seconds makes health `degraded`.
- To see which database operations a slow request waited on, start the daemon with `SIGNET_DB_PROFILE=1`. See [Environment variables](/configuration/environment/) for what it adds. Leave it off outside a controlled test.
