---
title: "Data and portability commands"
description: "Export and import bundles and transcripts, migrate the database and vectors, and audit embeddings."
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

Local export uses the running daemon when available, otherwise an offline read host, and fails if there is no database. Choose a new output path or an existing empty directory for every export; nonempty destinations are never overwritten, and missing parents are created. Single-file JSON publication requires filesystem hard-link support; unsupported filesystems return `EXPORT_PUBLISH_UNSUPPORTED` rather than weakening the atomic no-replace guarantee. Export files are created privately (`0600` on Unix). A directory's `manifest.json` is published last by atomic rename and is required to import the bundle. Single-file JSON exports are written to a private temporary file and published atomically without replacing another file. An interrupted export is not a completed bundle. Individual portable records are limited to 16 MiB minus 64 KiB; a single record larger than the normal 1 MiB page budget is exported on its own. An oversized or malformed record produces an error identifying its table and row rather than a successful partial bundle. Unreadable skill files and directories are skipped with warnings.

A claimed organization's export through the running daemon's local maintenance API applies the signed-in owner's classification audience to memories, entities, and both relation endpoints, including classifications being applied. Its manifest records `audienceScoped: true`; it is not a full-workspace backup. Agent-scoped owner exports also omit non-global memories authored by other users. Online claimed-owner export requires a signed-in session over direct loopback, not the host socket, whose OS principal has no `userId`. Offline OS-level exports remain full-workspace backups, as do personal and unclaimed exports. An audience-scoped export rechecks the owner's permissions on every page. If a group, classification audience, label or agent archive changes while it runs, the daemon refuses the next page with `AUTHORITY_CHANGED` and closes the export. The CLI then discards the partial output, prints `export restarted: permissions changed during export (n/2)`, and starts over under the new permissions, at most twice. A third change fails with `export failed: permissions changed three times; run the export again` and publishes nothing. One bundle never mixes rows from two permission states. The `--json` help text says the default is a ZIP file, but the default is a directory ([#2407](https://github.com/Signet-AI/signetai/issues/2407)).

The portable JSON format still uses manifest version `1.0`, but output is not byte-identical to older releases: absent optional fields are omitted instead of written as `null`, and record files are ordered by ID rather than creation time. Memory rows can additionally carry `source_id`, `session_key`, `author_user_id`, `compartment_id`, `content_hash`, and an optional `embedding`; entity rows can carry `compartment_id`. The manifest adds `audienceScoped` and optional `embeddingProfile`. Consumers should read keys rather than depend on field order or explicit nulls.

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
- Records stream in bounded chunks inside one offline database transaction; there is no total record or bundle-byte cap. Import and export resources expire after five minutes idle, renewed by each successful chunk or page, and always end after six hours. The hard limit permits long large-corpus transfers while bounding retained transactions and WAL growth; a transfer that exceeds six hours must be restarted. A failed chunk, cancelled import, expiry, or terminated process rolls back all imported records. Schema initialization or upgrades commit separately, after manifest validation and before restoring records.
- Individual records and metadata files are limited to 16 MiB minus 64 KiB; metadata is also limited to 32 MiB total and 10,000 files. JSON record files are streamed from the original bundle without a plaintext temporary corpus. The completion manifest is parsed and validated before schema initialization; a supplied memory `content_hash` must match SHA-256 of the shared normalized hash basis (lowercased, whitespace-collapsed, with trailing punctuation removed), not the raw stored text. If normalization leaves an empty basis, it hashes the lowercased stored content instead. When manifest statistics are present, memory, entity, relation, and skill totals must match the bundle; mismatched record totals roll back the import before commit. Import diagnostics use original file line positions. Identity and skill files are restored after the database commit; a file-write failure is reported as partial, not as a rolled-back database import.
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
| `signet sources imports status <jobId>` | Show one job. `--watch` polls every half second, but it does not detect when the job finishes: it stops after 120 polls and reports failure ([#2411](https://github.com/Signet-AI/signetai/issues/2411)). Run `status` without `--watch` to check a job. |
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

`signet migrate-schema` checks the selected workspace through its current owner. With a running daemon it is inspect-only: it reports whether the schema is current or behind, and exits `1` if the schema is behind or inspection fails. It never stops or restarts the daemon. To apply an upgrade, stop the daemon explicitly, back up the workspace, and rerun the command offline. Offline migration holds the workspace lock; a held lock without a reachable owner is unavailable, not permission to open another writer. `-p, --path <path>` selects the workspace.

Local bundle export and setup's workspace snapshots can use the running daemon without stopping it. Export pages read an immutable, scoped snapshot. Workspace snapshots exclude the daemon's temporary `backups/core` allocations, and release the allocated database after copying, including when the copy fails. Abandoned allocations expire after five idle minutes; the CLI renews allocations during an asynchronous copy, and the expiry clock starts only after snapshot creation completes. Renewals cannot extend allocations beyond six hours. If the daemon already reclaimed an allocation, host close reports `SNAPSHOT_EXPIRED` as a warning; a completed copy remains successful. In a claimed organization, physical snapshots are host-only: run the CLI on the instance host using its private Unix socket, not a dashboard session. Restart cleanup removes only daemon-recorded allocations and preserves unrelated files. UUID-named snapshot files from releases that did not write allocation records are not removed automatically; inspect and remove those old files manually.

Snapshot creation has a 30-second native deadline and a 1 GiB database-size limit. These bounds protect the shared maintenance owner from an unbounded copy or verification; they are not a promise that every database below the size limit can finish on slow storage. A deadline or verification failure is an error, removes the partial artifact, and never produces a successful backup receipt. Keep a separate verified backup if this bounded snapshot cannot finish.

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

Both commands need the daemon. Against a signed-in organization they run as tracked jobs, and `--all` and `--model-mismatch` are refused; run those on the host with `--local`. See [Daemon commands](/cli/operations/#daemon-commands) if the daemon is not running.
