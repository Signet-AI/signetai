---
title: "Data and portability commands"
description: "Export and import bundles and transcripts, migrate the database and vectors, take setup snapshots, and audit embeddings."
---

## Export and import a portable bundle

```bash
signet export
signet export --json
signet export bundle --output ./backup
signet import ./signet-export-2026-12-09
signet import ./signet-export-2026-12-09.json --json --agent alice
```

`signet export` is the same as `signet export bundle`.

### `signet export bundle` on a personal workspace

Exports identity files, `agent.yaml`, memories, entities, relations, and installed skills. Other knowledge graph data, such as aspects and attributes, is not included. Each memory keeps its `agent_id`, `scope`, and `visibility`; each entity keeps its `agent_id`.

| Option | Default | Meaning |
|---|---|---|
| `-o, --output <path>` | `signet-export-<date>` | Output directory, or file with `--json`. |
| `--json` | off | Write one JSON file instead of a directory. |
| `--include-embeddings` | off | Include stored vectors for the active embedding model and dimensions, along with that profile in the manifest. Import restores them only when the target's active model and dimensions match. |

- Export reads through the running daemon when it owns the workspace, so you do not need to stop it. Without a daemon, the CLI reads the database directly under the workspace lock. Export fails if there is no database.
- Each native export snapshot reads one database version across pages, even while the daemon keeps writing.
- The output path must not exist yet, or must be an empty directory. Export never overwrites a file or a nonempty directory, and it creates missing parent directories.
- Files are created private (`0600` on Unix). A directory bundle's `manifest.json` is written last, and import requires it, so an interrupted export is not a usable bundle. A `--json` file is written to a temporary file and then published without replacing another file. Both formats publish with a hard link (the directory format for its `manifest.json`), so on a filesystem without hard-link support, export fails with `EXPORT_PUBLISH_UNSUPPORTED`.
- One record can be at most 16 MiB minus 64 KiB. A larger or malformed record stops the export with an error naming its table and row. A record larger than the normal 1 MiB page budget is exported on its own.
- Unreadable skill files and directories are skipped with warnings.

In a claimed organization, an export through the running daemon contains only what the signed-in owner can read under their classifications, including those being applied. The audience filters memories, entities, and both relation endpoints. An agent export also leaves out other users' non-global memories. The manifest marks this with `audienceScoped: true`; it is not a full-workspace backup. Run it on the instance host as `signet export --local` while signed in as the owner, either with `signet login` against the daemon that owns the workspace, or with `SIGNET_API_KEY` set to the owner's session and `SIGNET_DAEMON_URL` set to that daemon's address. The CLI sends that session with the export's maintenance requests only over the host's private socket, never over TCP; if the socket is unavailable, those requests fail instead of falling back to TCP. When a stored `signet login` session has expired, the CLI refreshes it by sending the refresh token to the same daemon's loopback `/api/auth/refresh` over TCP, as every login refresh does. It uses only a credential for the daemon that owns the workspace, and sends none if `SIGNET_DAEMON_URL` or the saved login URL points at another instance. Without a session the socket request acts as the host operator and is refused with "Organization owner required for audience-scoped maintenance"; another user's session is refused with "Local workspace owner required", and an expired or revoked one fails with `401`. Over TCP, even direct loopback, the daemon refuses it with `host_operation_local_only`. An export with the daemon stopped is a full-workspace backup, as is every export of a personal or unclaimed workspace.

An audience-scoped export rechecks the owner's permissions on every page. If a group, classification audience, label or agent archive changes while it runs, the daemon refuses the next page with `AUTHORITY_CHANGED` and closes the export. The CLI then discards the partial output, prints `export restarted: permissions changed during export (n/2)`, and starts over under the new permissions, at most twice. A third change fails with `export failed: permissions changed three times; run the export again` and publishes nothing. One bundle never mixes rows from two permission states.

The `--json` help text says the default is a ZIP file, but the default is a directory ([#2407](https://github.com/Signet-AI/signetai/issues/2407)).

The bundle format is still manifest version `1.0`, but output is not byte-identical to older releases: absent optional fields are omitted instead of written as `null`, and records are ordered by ID rather than creation time. Memory rows can also carry `source_id`, `session_key`, `author_user_id`, `compartment_id`, `content_hash`, and `embedding`; entity rows can carry `compartment_id`. The manifest adds `audienceScoped` and an optional `embeddingProfile`. Read fields by key; do not depend on field order or explicit nulls.

### `signet export bundle` against an organization

Streams your organization evidence as newline-delimited JSON (`signet-org-ndjson`).

| Option | Default | Meaning |
|---|---|---|
| `--author <id>` | you | Export one person's evidence. |
| `--all` | off | Export all evidence you can read. Administrators only. Cannot be combined with `--author`. |
| `--max-bytes <n>` | 64 MiB | Stop if the export grows past this size. |
| `-o, --output <path>` | stdout | Write to a file. The file appears only when the export completes. |

`--include-embeddings` is refused: organization exports contain evidence, not derived vectors. See [Administration](/organization/administration/) for evidence export and import.

### `signet import` on a personal workspace

Restores a bundle into the workspace database.

| Option | Meaning |
|---|---|
| `--json` | The input is a JSON bundle. |
| `--agent <id>` | Put every memory and entity under this agent. Required for bundles from older releases, which carry no agent; those memories become `private` to that agent. |

- Import writes the database directly, so it refuses to run while the daemon owns the workspace. Run `signet daemon stop`, import, then start the daemon.
- A database that belongs to a claimed organization refuses offline import with `org_policy`.
- Import runs in one database transaction, streaming records from the bundle in chunks. A failed chunk, a cancelled import, or a process killed before the database commit rolls back every imported record. There is no limit on the number of records or the bundle size.
- An import must finish within six hours, and each chunk must follow the last within five minutes. Restart an import that runs out of time.
- Import checks `manifest.json` before it opens the database. A schema upgrade, if one is needed, commits on its own before records are restored, so it stays in place if the import then fails.
- One record or metadata file can be at most 16 MiB minus 64 KiB. Metadata is limited to 32 MiB and 10,000 files in total.
- When the manifest has statistics, the memory, entity, relation, and skill totals must match the bundle, or the import rolls back.
- A memory's `content_hash`, when present, must be the SHA-256 of its normalized text (lowercased, whitespace collapsed, trailing `.`, `,`, `!`, `?`, `;`, and `:` removed), or of the lowercased text when normalization leaves nothing.
- Errors about a specific record line, such as invalid JSON, give the line number in the original file. A record over the size limit is reported without a line number.
- Identity and skill files are written after the database commit. If one of those writes fails, the command reports a partial import; the database records stay imported.
- Existing memories are never changed. A memory whose ID already exists is skipped.
- Import reports restored and skipped embedding counts. Vectors with a missing or mismatched profile, wrong dimensions, or an existing memory ID are skipped; the memory content can still import. A new workspace without an active profile does not adopt the bundle's model. Regenerate skipped vectors using the target workspace's embedding configuration.

### `signet import` against an organization

Uploads source evidence. It never restores memories, entities, or relations as authority; Dreaming rebuilds them.

| Option | Meaning |
|---|---|
| `--agent <id>` | Required. Agent that receives the evidence. |
| `--classification <id>` | Classification to apply. |
| `--unclassified` | Import without a classification. |
| `--as-evidence` | Required for `.json`, `.jsonl`, and `.ndjson` files. Stores them as evidence. |
| `--json` | Print a JSON acknowledgment. |

- Pass `--classification` or `--unclassified`. If you pass neither, the command asks in a terminal. With `--json`, `--non-interactive`, or no terminal, it fails with `classification_required` instead.
- The input must be a regular file of at most 16 MiB. Directories are refused.

Treat every export as sensitive. It can contain private identity and memory data. Encrypt it at rest.

## Export transcripts

```bash
signet export transcripts --output ./conversations.jsonl
signet export transcripts --harness hermes-agent --agent ant
signet export transcripts --since 2026-06-01 --until 2026-07-01
signet export transcripts --limit 5000 --offset 5000 --output ./part-2.jsonl
```

Writes one conversation per line as JSONL. Needs the daemon. Exports only transcripts your credential can read.

| Option | Default | Meaning |
|---|---|---|
| `-o, --output <path>` | stdout | Output file. It must not exist yet. |
| `--harness <name>` | all | Only this harness. Repeatable. |
| `--agent <name>` | your default agent | The agent to export. One export covers one agent; naming two different agents is refused. |
| `--since <iso>`, `--until <iso>` | | Only transcripts created in this range. |
| `--limit <n>` | all | Most conversations. |
| `--offset <n>` | `0` | Skip this many, to resume an export. |
| `--messages-only` | off | Leave out system and tool messages. |
| `--json` | off | Write a JSON array instead of JSONL. |

Transcripts can contain credentials, personal data, and private project context. Check who can read an export before you use it for training or analysis.

## Import exported transcripts

```bash
signet sources import ./conversations.jsonl --kind transcripts --schema signet --agent <id>
signet sources imports status <job-id> --agent <id> --watch
```

`signet sources import` uploads files from `signet export transcripts` as a durable import job. `--agent` is the target agent; an `agent_id` inside the file does not change it.

| Command | What it does |
|---|---|
| `signet sources imports list` | List import jobs. |
| `signet sources imports status <jobId>` | Show one job. `--watch` polls every half second and stops when the job is `completed`, `completed_with_rejections`, `cancelled`, or `failed`, or after 120 polls. |
| `signet sources imports pause <jobId>` | Pause it. |
| `signet sources imports resume <jobId>` | Resume it. |
| `signet sources imports retry <jobId>` | Retry it. |
| `signet sources imports cancel <jobId>` | Cancel it. |
| `signet sources imports upload <jobId> <fileId> <file>` | Resume an interrupted upload. |

All of them accept `--agent <id>`. `list`, `status`, and the control commands also accept `--json`.

What to expect:

- Whitespace, multi-line messages, roles, projects, timestamps, and sources are kept exactly.
- A conversation already imported with the same content is counted as `duplicate`. The same conversation with different content is rejected as `conversation_identity_conflict`. Blank lines are ignored.
- `upload` checks that your local file matches what was already uploaded before it continues.
- Job states: `staging`, `inventorying`, `queued`, `running`, `paused`, `completed`, `completed_with_rejections`, `cancelled`, `failed`. A `completed` or `completed_with_rejections` job has `total = imported + duplicate + rejected`. A cancelled or failed job can stop with records still pending.
- One job and one file at a time. Limits: 16 MiB per record, 4 MiB per message, 50,000 messages.
- Removing the source deletes the stored bytes.

Upload limits and disk-space rules are in the [import API](/api/documents-sources/#durable-transcript-imports).

## Schema and vector migrations

```bash
signet migrate-schema
signet migrate-schema --path /custom/path

signet migrate-vectors --dry-run
signet migrate-vectors --yes
signet migrate-vectors --yes --remove-zvec
```

Back up the workspace and check which workspace is selected before you migrate.

`signet migrate-schema` checks the selected workspace's schema. With a running daemon it only inspects: it reports whether the schema is current and exits `1` if the schema is behind or cannot be read. It never stops or restarts the daemon. To upgrade, stop the daemon, back up the workspace, and run the command again. Offline migration holds the workspace lock; if the lock is held and no daemon answers, the command fails instead of opening a second writer. `-p, --path <path>` selects the workspace.

`signet migrate-vectors` rebuilds vector storage offline.

| Option | Meaning |
|---|---|
| `--dry-run` | Inspect vector storage without changing it. |
| `--yes` | Run without the confirmation prompt. |
| `--remove-zvec` | Delete the old `vectors.zvec` file after the rebuild is verified. |
| `--keep-blobs` | Accepted for compatibility. Vector data is always kept. |
| `--rollback` | Fails: rollback is not supported. Restore a backup instead. |

- Stop the daemon first. The command refuses while the daemon owns the workspace or holds its lock.
- It does not run against a remote target.
- If it stops partway, run it again to continue from its checkpoint.
- An empty legacy vector table does not mean an organization workspace still needs migrating.

## Setup workspace snapshots

When setup protects a workspace with a local snapshot (`--create-local-backup`; see [Headless setup](/getting-started/setup/#headless-setup)), it copies the workspace into a new directory under `~/.signet/backups`. If that directory is inside the workspace (for example, a workspace at `~/.signet`), it uses `~/.signet-backups` instead, and if both are inside the workspace, a `signet-backups` directory in the system temp directory.

- The database is copied through its current owner. With a running daemon, the daemon writes a verified copy under the workspace's `backups/core` directory; the CLI copies it into the snapshot and then releases it, also when the copy fails. Without a daemon, the CLI writes the copy itself under the workspace lock. Snapshots never include `backups/core`.
- The database copy has a 30-second deadline and a 1 GiB size limit, so a workspace whose database is larger than 1 GiB cannot be snapshotted ([#2503](https://github.com/Signet-AI/signetai/issues/2503)). On slow storage, a smaller database can still miss the deadline. A failure is an error and leaves no partial snapshot. Keep a separate verified backup if the snapshot cannot finish.
- In a claimed organization, the daemon makes this copy only for a CLI on the instance host using its private Unix socket, never for a dashboard session.
- The CLI renews the daemon's copy while it copies. An abandoned copy expires five minutes after it was created or last renewed, and never lasts more than six hours. If the daemon already removed it, the CLI warns with `SNAPSHOT_EXPIRED`; a finished copy is still valid.
- After a restart, the daemon removes only the copies it recorded. UUID-named `.db` files left in `backups/core` by older releases are not removed automatically; delete them by hand.

## Audit embedding coverage

```bash
signet embed audit
signet embed backfill --dry-run
signet embed backfill --batch-size 100
signet embed backfill --model-mismatch --dry-run
```

`signet embed audit` reports how many memories have embeddings: total, embedded, missing, and coverage.

`signet embed backfill` creates missing embeddings.

| Option | Default | Meaning |
|---|---|---|
| `--dry-run` | off | Show what would change. |
| `--batch-size <n>` | `50` locally, `20` against an organization | Memories per batch. |
| `--model-mismatch` | off | Re-embed vectors stored under a different model or dimension. |
| `--all` | off | Re-embed every active memory. Requires `--dry-run` or `--model-mismatch`. |
| `--json` | off | Print JSON. |
| `--wait` | off | Organization targets: wait for the job. |

Both commands need the daemon and exit `5` when the [daemon check](/cli/environment/#daemon-not-running) fails. Against a signed-in organization they skip that check, run as tracked jobs, exit `1` when the instance cannot be reached, and refuse `--all` and `--model-mismatch`; run those on the host with `--local`. See [Daemon commands](/cli/operations/#daemon-commands) if the daemon is not running.
