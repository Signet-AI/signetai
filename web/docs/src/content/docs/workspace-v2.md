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

Do not change the version by hand: that moves no files.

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
Each file can be up to 25 MiB. Signet keeps the original under `data/imports/`,
then tries to remove the file from `files/`. Keep your own copy elsewhere.

- Files that were in `files/` before the inbox first turned on are not
  imported. Move them out, wait a few seconds, then move them back.
- A file that was already imported, with the same name and content, stays in
  `files/`.
- A file that fails to import stays in `files/`, and the daemon tries it again.

For other ways to import, see
[Connect sources and import documents](/getting-started/connect-sources/).

## Upgrade a v1 workspace

You do not run a command for this. Follow [Upgrading](/upgrading/) to back up
and update, then restart the daemon. It upgrades the workspace before it opens
the database.

Afterward, run `signet status`. If the upgrade was blocked, it prints
`Workspace layout upgrade blocked; still on layout v1` with the reason.

### What moves

With default paths:

| v1 path | v2 path |
| --- | --- |
| `memory/memories.db` | `data/signet.db` |
| `memory/cache/` | `cache/` |
| `memory/imports/` | `data/imports/` |
| `memory/<harness>/transcripts/transcript.jsonl` | `transcripts/<harness>/transcript.jsonl` |
| Generated Markdown summaries and transcripts in `memory/` | `transcripts/` |
| Database backups and other retired Signet files in `memory/` | `data/legacy-memory/` |
| `.daemon/` | `runtime/` |

Other files in `memory/` stay there. The upgrade does not touch identity files,
`agent.yaml`, `skills/`, `files/`, `.secrets/`, or Git history.

The upgrade renames files; it does not copy them or make a backup.

### Path overrides

Overrides are kept. A database with its own `database` override does not move.
Two overrides still involve renames inside the directory you chose:

- `transcripts`: `<harness>/transcripts/transcript.jsonl` becomes
  `<harness>/transcript.jsonl`.
- `data`: `memories.db` becomes `signet.db`, unless `database` is also set.

### Blocking and interruption

#### The daemon starts on v1

The upgrade could not run, or a move failed and the daemon put everything back.
`signet status` shows the reason. Common reasons:

- A destination already exists, or `data/`, `transcripts/`, `cache/`, or
  `runtime/` exists and is not empty.
- A v1 path is on a different filesystem from the workspace.
- A v1 path is a relative symlink, or sits inside a symlinked directory.
- A file cannot be read or renamed.

Fix the cause and restart the daemon to try again.

#### The daemon refuses to start

The daemon stops with `workspace layout upgrade failed` when it cannot tell
which files moved, for example after an interrupted upgrade. Restart it once: an
upgrade that was only interrupted usually finishes on the next start.

If it still fails, open `.workspace-layout-upgrade.json` in the workspace root.
It lists each planned move, so you can check which files are at the old and new
paths. Keep it, the logs, and the workspace as they are until you know where
every file is. Deleting it does not repair the workspace.

## Protection and restore status

`GET /api/protection` and the dashboard report whether Signet has evidence that
each part of the workspace can be recovered. This is not a backup, and it does
not test one. `missing` or `unverified` means that Signet has no such evidence,
not that your data is gone.

To make a backup you can rely on, see
[Backups](/configuration/workspace-identity/#backups), and test it by restoring
it to another directory.

## Troubleshooting

### Files in `files/` are not imported

A folder, an empty file, or a file over 25 MiB in `files/` can stop other files
from importing ([#2574](https://github.com/Signet-AI/signetai/issues/2574)).
Move it out of `files/`.

### The layout upgrade is blocked on Windows

The upgrade can fail at every start with `EPERM` or `EBUSY`
([#2173](https://github.com/Signet-AI/signetai/issues/2173)). Signet keeps
working on v1, so leave the workspace as it is and do not move the folders by
hand.

Previous: [Upgrading](/upgrading/). Next: [Dashboard](/dashboard/).
