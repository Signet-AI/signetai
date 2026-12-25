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
| `--include-embeddings` | off | Include stored vectors. Import restores them only when the target uses the same embedding model and dimensions. |

- You do not need to stop the daemon.
- The output path must not exist yet, or must be an empty directory. Export never overwrites a file.
- If export fails with `EXPORT_PUBLISH_UNSUPPORTED`, write to a filesystem that supports hard links.
- Unreadable skill files are skipped with warnings.

In a claimed organization, an export through the running daemon contains only what the signed-in owner can read, and its manifest has `audienceScoped: true`. Run it on the instance host as `signet export --local`, after the owner runs `signet login` there. It is not a full backup; for one, stop the daemon and then export.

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

- Stop the daemon first with `signet daemon stop`, and start it again after the import.
- A database that belongs to a claimed organization refuses offline import with `org_policy`.
- If the import fails while restoring records, none are imported. If writing identity or skill files fails afterward, the command reports a partial import and the database records stay.
- Existing memories are never changed. A memory whose ID already exists is skipped.
- Vectors that do not match the target's embedding model are skipped, but their memories are still imported. Run [`signet embed backfill`](#audit-embedding-coverage) afterward to create the missing ones.

### `signet import` against an organization

Uploads source evidence. It never restores memories, entities, or relations as authority; Dreaming rebuilds them.

| Option | Meaning |
|---|---|
| `--agent <id>` | Required. Agent that receives the evidence. |
| `--classification <id>` | Classification to apply. |
| `--unclassified` | Import without a classification. |
| `--as-evidence` | Required for `.json`, `.jsonl`, and `.ndjson` files. Stores them as evidence. |
| `--json` | Print a JSON acknowledgment. |

- Pass `--classification` or `--unclassified`. With neither, the command asks in a terminal and fails with `classification_required` in scripts.
- The input must be one file of at most 16 MiB, not a directory.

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
| `--agent <name>` | your default agent | The agent to export. One export covers one agent. |
| `--since <iso>`, `--until <iso>` | | Only transcripts created in this range. |
| `--limit <n>` | all | Most conversations. |
| `--offset <n>` | `0` | Skip this many, to resume an export. |
| `--messages-only` | off | Leave out system and tool messages. |
| `--json` | off | Write a JSON array instead of JSONL. |

Transcripts can contain credentials and personal data. Check who can read an export before you share it.

## Import exported transcripts

```bash
signet sources import ./conversations.jsonl --kind transcripts --schema signet --agent <id>
signet sources imports status <job-id> --agent <id> --watch
```

`signet sources import` uploads files from `signet export transcripts` as a durable import job. `--agent` is the target agent; an `agent_id` inside the file does not change it.

| Command | What it does |
|---|---|
| `signet sources imports list` | List import jobs. |
| `signet sources imports status <jobId>` | Show one job. `--watch` follows it for about a minute, or until it finishes. |
| `signet sources imports pause <jobId>` | Pause it. |
| `signet sources imports resume <jobId>` | Resume it. |
| `signet sources imports retry <jobId>` | Retry it. |
| `signet sources imports cancel <jobId>` | Cancel it. |
| `signet sources imports upload <jobId> <fileId> <file>` | Resume an interrupted upload. |

All of them accept `--agent <id>`. `list`, `status`, and the control commands also accept `--json`.

- A conversation already imported with the same content is counted as `duplicate`. The same conversation with different content is rejected as `conversation_identity_conflict`.
- Job states: `staging`, `inventorying`, `queued`, `running`, `paused`, `completed`, `completed_with_rejections`, `cancelled`, `failed`.
- Removing the source deletes the imported files.

Size limits and disk-space rules are in the [import API](/api/documents-sources/#durable-transcript-imports).

## Schema and vector migrations

```bash
signet migrate-schema
signet migrate-schema --path /custom/path

signet migrate-vectors --dry-run
signet migrate-vectors --yes
signet migrate-vectors --yes --remove-zvec
```

Back up the workspace and check which workspace is selected before you migrate.

While the daemon runs, `signet migrate-schema` only checks the schema, and exits `1` if it is behind or cannot be read. To upgrade it, stop the daemon and run the command again. `-p, --path <path>` selects the workspace.

`signet migrate-vectors` rebuilds vector storage offline.

| Option | Meaning |
|---|---|
| `--dry-run` | Inspect vector storage without changing it. |
| `--yes` | Run without the confirmation prompt. |
| `--remove-zvec` | Delete the old `vectors.zvec` file after the rebuild is verified. |
| `--keep-blobs` | Accepted for compatibility. Vector data is always kept. |
| `--rollback` | Fails: rollback is not supported. Restore a backup instead. |

Stop the daemon first. If the command stops partway, run it again to continue. It does not run against a remote target.

## Setup workspace snapshots

`signet setup --create-local-backup` copies the workspace into a new directory under `~/.signet/backups`, or `~/.signet-backups` if the workspace contains that directory. See [Headless setup](/getting-started/setup/#headless-setup). If the snapshot fails, it leaves no partial copy; make a separate verified backup instead.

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

Both commands need the daemon and exit `5` when it is [not running](/cli/environment/#daemon-not-running). Against a signed-in organization they run as tracked jobs and refuse `--all` and `--model-mismatch`; run those on the host with `--local`.
