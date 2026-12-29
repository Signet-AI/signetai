---
title: Administer an organization
description: Run server tasks, check health, read logs, repair queues, restart, export, import, and purge on an organization instance.
---

This page is for administrators of a claimed [organization](/organization/) instance. For every flag, see the [organization CLI reference](/cli/organization/) and [Runtime operations](/cli/operations/). For request and response shapes, see the [organization API](/api/organization/).

Most commands here run from any signed-in machine. Tasks marked "server only" run on the machine that hosts the instance.

## Server tasks

Being an organization administrator does not give you access to the host machine. Host features are server-only by default. A request from the network gets `403` with reason `host_operation_local_only` unless the server operator has allowed that feature.

On the server, pass `--local` to reach its own daemon through a [private local socket](/cli/organization/#private-host-socket). Without a credential, the CLI then acts as the server operator with administrator permissions. The operator still cannot read classified material outside their [audience](/classifications/). Commands that act on an agent still need `--agent <id>`.

### Allow a feature remotely

Server only. Run these while the daemon is running:

```bash
signet --local org remote-features list
signet --local org remote-features allow git.sync
signet --local org remote-features deny git.sync
```

Changes take effect immediately and survive a restart. Administrators can see the list from anywhere in **Settings → Instance health**.

An allowed feature works remotely only for an administrator signed in through a device or SSO session, not with an API key. Each remote use is recorded in the audit log.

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

If `/health` reports `remoteFeatures: invalid(<reason>)`, every remote feature is off. Run `allow` or `deny` on the server to rewrite the list.

### Always server-only

No feature can enable these over the network:

- Running commands with secrets.
- Troubleshooting commands (`POST /api/troubleshoot/exec`).
- Local workspace maintenance and its snapshots.
- Imports that name a path on the server. [Upload the file](#import-evidence) instead.
- Hook requests that name a transcript path. Send the transcript content instead.
- Indexing an arbitrary project path with GraphIQ, and the native file and directory pickers.

## Check instance health

Run this when commands fail, credentials look wrong, or a connector stops working:

```bash
signet doctor --org
```

It checks:

- Your identity and when your credential expires.
- Whether the instance database is available.
- Clock skew between your machine and the instance.
- Local harness configurations that hold an inline key instead of a protected key file.
- Connectors that point at this instance and whether their keys still authenticate.

Each finding includes a suggested fix, such as `signet connect <harness>` or `signet login`. The command exits `2` when it finds problems.

The check needs the `diagnostics` permission, which the `admin` role has (see [roles](/auth/#roles-and-scopes)). In the dashboard, **Settings → Instance health → Diagnostics → Run check** checks only the database and server status.

## Read operator logs

```bash
signet logs                      # last 50 events
signet logs --level warn         # warn and error only
signet logs --category system
signet logs --follow             # stream new events
```

You need an unrestricted administrator session, not an API key.

Organization logs show only each event's time, level, and category. You see events for agents you can use and for system categories.

`--follow` stops after 60 seconds or after `--lines` events (default 50, at most 500). Run the command again to keep watching.

## Pause and resume extraction workers

Pause workers before maintenance that should not race with new extraction:

```bash
signet pause
signet resume
```

You need the `admin` role without an agent or project restriction. The setting survives a restart.

## Repair queues and embeddings

Use these when the pipeline has failed jobs, or when memories are missing embeddings. Each command starts a tracked job on the instance.

```bash
signet repair queue requeue --wait                 # preview failed jobs
signet repair queue requeue --apply --wait         # requeue them
signet repair queue requeue --tables capture --apply --wait
signet repair queue cancel --wait
signet repair queue prune --wait
signet embed audit --wait
signet embed backfill --dry-run --wait
```

- Queue commands preview by default. Add `--apply` to make changes.
- `--tables capture` retries quarantined transcript captures for the selected agent.
- Queue changes and backfills need the `admin` role. `signet embed audit` needs `diagnostics`.
- Pass `--agent <id>` to choose the agent. Otherwise backfill uses your default write agent.
- `signet embed backfill --model-mismatch` and `--all` are server only. Add `--local`.
- A backfill that needs more than one batch finishes as `incomplete`. Run it again.

Without `--wait`, a reply means the instance accepted the job, not that it finished. If a wait times out, the job keeps running. Check it with `signet org jobs <job-id>`. If the instance answers `503 busy` or `429 capacity`, wait and try again.

In the dashboard, **Settings → Instance health → Diagnostics → Maintenance job** starts the same jobs.

## Restart the daemon

```bash
signet restart --org --wait
```

Use this when the instance needs a restart and you are not on the server. The daemon must run as a systemd service or Signet's launchd job. Otherwise the command refuses with `supervisor_required`, and you restart it on the server.

You need an administrator device or SSO session, not an API key. In the dashboard, use **Restart** under **Settings → Instance health → Diagnostics**.

## Export organization evidence

```bash
signet export --org --output my-evidence.ndjson
signet export --org --author <user-id> --output alice.ndjson
signet export --org --all --output everything.ndjson
```

By default you export the memories, transcripts, and artifacts you authored that you can read. Only administrators can use `--all` or export another author. Every export leaves out material outside your classification audiences.

The output is NDJSON evidence, not a workspace bundle. It has no embeddings, identity files, or configuration.

- The default size limit is 64 MiB. `--max-bytes` raises it to at most 1 GiB.
- An export can run for two minutes. For a large organization, export one author at a time with `--author`.
- The last line of a finished export is `{"kind":"complete","counts":{…}}`, with the number of records of each kind. The CLI fails when the instance does not send that line, for example because the time ran out. With `--output`, it then leaves no file. If you redirect the output instead, check the exit status: the file can be incomplete. Upgrade the instance and the CLI together: older instances do not send the line, and older CLIs refuse it.
- `--output` never replaces an existing file.

Administrators can also download the export from **Settings → Instance health → Export → Download**. The browser saves a file only when the export is complete.

## Import evidence

```bash
signet import notes.md --agent <agent-id> --classification <id-or-name>
signet import notes.md --agent <agent-id> --unclassified
signet import export.ndjson --agent <agent-id> --unclassified --as-evidence
```

Organization imports need `--agent` and a classification choice. In a terminal, Signet asks for the classification. With `--json`, `--non-interactive`, or a pipe, pass `--classification` or `--unclassified`. The label is applied before anyone can read the material.

Import one file of at most 16 MiB at a time. Directories and portable bundles cannot be imported into an organization.

JSON, JSONL, and NDJSON files need `--as-evidence`. Signet stores the file as source evidence only and does not restore the authors, entities, relationships, or configuration inside it. [Dreaming](/pipeline/) builds new memories from that evidence.

To import from the dashboard, see [Importing files and transcripts](/organization-dashboard/#importing-files-and-transcripts).

## Purge an archived agent

Purging permanently deletes an agent's evidence, derived memory, and connector credentials. It removes Signet-managed copies and generated memory files, not the original files in your projects or connected sources. Audit history stays.

1. Archive the agent:

   ```bash
   signet agent remove <agent>
   ```

2. Purge it:

   ```bash
   signet agent purge <agent> --confirm --wait
   ```

You need the `admin` role without an agent or project restriction. The purge refuses when:

| Reason | Cause |
| --- | --- |
| `purge_requires_archive` | The agent is not archived. |
| `protected_agent` | The agent is the organization agent. |
| `capacity` | Two agent purges are already running. |

After Signet accepts the job, the agent cannot be restored or receive writes. A daemon restart resumes a running purge. If the job reports `incomplete`, inspect it with `signet org jobs <job-id>` and fix the cause. Any unrestricted administrator can then retry the purge; the original job ID and creator stay the same.

## Look up people for compliance

Administrators and compliance officers can search active people by name or email. The dashboard's **Author** filter uses this lookup, and agents can use the MCP tool `signet_org_user_lookup`. For the route, see [People](/api/organization/#people).

## Review memory by author, team, or classification

- **Dashboard:** On Home, **Recently saved** has **Author**, **Team**, and **Classification** filters. See [Reading shared memory](/organization-dashboard/#reading-shared-memory).
- **API:** `GET /api/memories` accepts `author` (user ID), `team` (owning team ID), and `classification` (classification ID).
- **MCP:** `memory_list` accepts the same three filters.

Results and totals count only memories you can read.

## Unattended scripts

- Pass `--non-interactive`, so the CLI never opens a browser or prompts.
- Supply a key through `SIGNET_API_KEY` or a protected `SIGNET_API_KEY_FILE` (see [environment variables](/configuration/environment/)).
- Pass `--classification` or `--unclassified` to imports, and `--confirm --wait` to destructive jobs.
- With `--json`, errors go to standard error as one JSON object. See [Output and exit codes](/cli/organization/#output-and-exit-codes).

## Diagnose slow requests

Server only. Start the daemon with `SIGNET_DB_PROFILE=1` to see which database operations a slow request waited on. See [Environment variables](/configuration/environment/). Turn it off when you are done.
