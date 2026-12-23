---
title: "Workspace v2"
description: "Workspace layout, path overrides, the files/ import inbox, the automatic v1 upgrade, and protection status."
---

A workspace holds Signet's configuration, database, transcripts, imports,
skills, secrets, and runtime state. Version 2 of the layout gives each of
these its own directory. New workspaces use v2. The daemon upgrades v1
workspaces when it starts, and the workspace root stays where it is.

## Layout and ownership

The default workspace is `~/.agents`. Run `signet workspace status` to see
which one is selected. These are the default v2 paths; some files exist only
after you use the feature that writes them:

```text
<workspace>/
  workspace-layout.json
  agent.yaml
  AGENTS.md  SOUL.md  IDENTITY.md  USER.md  MEMORY.md
  .sigignore  .gitignore
  skills/
  files/
  data/signet.db
  data/imports/
  transcripts/<harness>/transcript.jsonl
  runtime/
  cache/
  .secrets/
```

- `files/` is an [import inbox](#files-import-inbox), not permanent storage.
- `data/signet.db` is the SQLite database. `data/imports/` keeps the originals
  of imported files.
- `transcripts/` holds session transcripts as JSONL.
- `runtime/` holds process state, logs, and locks. `cache/` holds data Signet
  can rebuild.
- `skills/` can be its own Git repository, separate from the workspace's.
- `.secrets/` is the encrypted secret store.

For who writes each file, see
[Workspace files](/configuration/workspace-identity/#workspace-files).
Connected sources, such as an Obsidian vault, stay where they are.

### Layout file

`workspace-layout.json` records the layout version and any path overrides:

```json
{
  "version": 2,
  "overrides": {}
}
```

Without this file, Signet uses the v1 layout. Invalid JSON or a version other
than 1 or 2 is an error. Do not change the version by hand: that moves no
files.

`overrides` can set `database`, `transcripts`, `runtime`, `cache`, `files`,
`imports`, `secrets`, `skills`, and `data`. Relative paths resolve against the
workspace root. Setting `data` also moves the default database and import
locations, unless they have their own overrides. To select a different
workspace root, see
[Workspace selection](/configuration/workspace-identity/#workspace-selection).

## `files/` import inbox

Drop a file into `files/` and the daemon imports it. A `.jsonl` file is
imported as a transcript. Other files are imported as documents, if the
[format is supported](/getting-started/connect-sources/#import-local-documents).
Signet keeps the original at `data/imports/<key>/original`, then tries to
remove the file from `files/`. Keep your own copy elsewhere.

- The inbox turns on the first time the daemon finds nothing in it to import.
  Files that were there before that are not imported. Move them out, wait a few
  seconds, then move them back.
- If you drop a file that was already imported, with the same name and content,
  it stays in `files/` and is not imported again.
- Each file can be up to 25 MiB.
- Names that start with `.` or end in `.part`, `.tmp`, or `.crdownload` are
  ignored.
- A file that fails to import stays in `files/`, and the daemon tries it again.
- A folder, an empty file, or a file over 25 MiB stops the files listed after
  it from importing ([#2574](https://github.com/Signet-AI/signetai/issues/2574)). Remove it to continue.

Documents you upload in the dashboard do not pass through `files/`. For all
import and source workflows, see
[Connect sources and import documents](/getting-started/connect-sources/).

## Upgrade a v1 workspace

You do not run a command for this. Follow [Upgrading](/upgrading/) to back up
and update, then restart the daemon. It upgrades the workspace before it opens
the database.

Afterward, run `signet status`. If the upgrade was blocked and the daemon is
running on v1, it prints `Workspace layout upgrade blocked; still on layout v1`
with the reason. If the daemon did not start, see
[The daemon refuses to start](#the-daemon-refuses-to-start).
`GET /api/status` reports the current version as `workspaceLayout.version`.

On Windows, moving `.daemon/` can block the upgrade
([#2173](https://github.com/Signet-AI/signetai/issues/2173)). See
[Blocking and interruption](#blocking-and-interruption).

### What moves

With default paths:

| v1 path | v2 path |
| --- | --- |
| `memory/memories.db` and its `-wal`, `-shm`, and `-journal` files | `data/signet.db` and matching files |
| `memory/cache/` | `cache/` |
| `memory/imports/` | `data/imports/` |
| `memory/<harness>/transcripts/transcript.jsonl` and its lock and temporary files | `transcripts/<harness>/` |
| `memory/*--summary.md`, `*--transcript.md`, `*--compaction.md`, `*--manifest.md` | `transcripts/` |
| Database backups (`memories.db.bak*`), `backups/`, transcript backfill markers, and retired Signet templates in `memory/` | `data/legacy-memory/` |
| `.daemon/` | `runtime/` |

Other files in `memory/` stay there. Empty v1 directories are removed. The
upgrade does not touch identity files, `agent.yaml`, `skills/`, `files/`,
`.secrets/`, or Git history.

The upgrade renames files; it does not copy them or make a backup.

### Path overrides

Overrides are kept. A database with its own `database` override does not move.
Two overrides still involve renames inside the directory you chose:

- `transcripts`: `<harness>/transcripts/transcript.jsonl` becomes
  `<harness>/transcript.jsonl`.
- `data`: `memories.db` becomes `signet.db`, unless `database` is also set.

### Blocking and interruption

An upgrade that does not finish has one of two results: the daemon starts on
v1, or it refuses to start.

#### The daemon starts on v1

This happens when the daemon cannot plan the moves, or when a move fails and it
puts everything back. `signet status` shows the reason. Common reasons:

- A destination already exists, or `data/`, `transcripts/`, `cache/`, or
  `runtime/` exists and is not empty.
- A v1 path is on a different filesystem from the workspace.
- A v1 path is a relative symlink, or sits inside a symlinked directory.
- A file cannot be read or renamed.

Fix the cause and restart the daemon to try again.

#### The daemon refuses to start

The daemon stops with `workspace layout upgrade failed` when it cannot tell
which files moved. This can happen after an interrupted upgrade, after a
rollback that could not restore every file, or when `workspace-layout.json` or
the upgrade record is invalid.

The upgrade record is `.workspace-layout-upgrade.json` in the workspace root.
It lists each planned move, so you can check which files are at the old and new
paths. Keep it, the logs, and the workspace as they are until you know where
every file is. Deleting the record does not repair the workspace.

An upgrade that was only interrupted usually finishes on the next start. If a
file in `runtime/` conflicts with a newer one, the older file is kept with a
`.before-<timestamp>` suffix.

## Protection and restore status

`GET /api/protection` and the dashboard report what evidence Signet has that
each part of the workspace can be recovered. This is not a backup, and it does
not test one.

| Component | Reported as |
|---|---|
| `root-authored` | `protected` when `workspace-layout.json`, `agent.yaml`, `.sigignore`, `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and `USER.md` are all committed to the workspace's Git repository with no changes; otherwise `missing` |
| `skills` | `protected` when `skills/` is its own Git repository with no uncommitted changes; otherwise `missing` |
| `managed-originals`, `sqlite`, `transcripts` | `protected` when Signet finds matching backup receipt metadata in one of a few fixed directories in the workspace root, such as `backup/`; otherwise `missing`. `sqlite` and `transcripts` also need the live database or transcripts to exist. Signet does not look in `data/snapshots/` or check the backup's contents. |
| `external-sources` | `external` when `sources.json` exists, even if it lists no sources; otherwise `protected` |
| `runtime` | `protected` with proof that it was recreated; otherwise `unverified` |
| `filesystem-cache` | Always `excluded-rebuildable` |
| `secrets` | `protected` when an external keyring is reported as available; otherwise `unverified`. Signet does not test recovery. |

Overall status is `protected` only when every component is `protected` or
`excluded-rebuildable`, and an unexpired restore receipt covers all the
`protected` ones and matches their current state. A receipt lasts at most 30
days.

Signet does not currently write the backup receipts, the runtime proof, or the
restore receipt, and its own `.gitignore` excludes
`workspace-layout.json`. Expect `missing` or `unverified` for those components
even when you have good backups ([#2575](https://github.com/Signet-AI/signetai/issues/2575)). Here, `missing` means the
evidence is missing, not the data.

To make a backup you can rely on, see
[Backups](/configuration/workspace-identity/#backups), and test it by restoring
it to another directory.

Previous: [Upgrading](/upgrading/). Next: [Dashboard](/dashboard/).
