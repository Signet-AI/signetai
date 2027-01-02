# Workspace layout and storage

## The persisted layout version decides paths

Readers and writers resolve storage paths from the persisted workspace layout version. A workspace without a layout file is v1; they never infer the layout from which directories exist. Custom database, transcript, runtime, cache, inbox, import, secret, skills, and data paths always win. An unknown or newer version fails closed.

Why: directory existence is ambiguous during upgrades and after partial copies, and guessing can point two layouts at the same data.

Owner: `platform/core/src/workspace-layout.ts`.

## Layout upgrades are journaled by identity

Before the first rename, the daemon records the planned moves and each source item's filesystem identity (device, inode, birth time) in `.workspace-layout-upgrade.json`. The runtime directory moves last. After an interruption, an already-moved item is accepted only when its destination matches the recorded identity, and layout v2 is written only after no v1 storage path remains. If a journal lacks enough identity to verify a completed move, the daemon stays on v1 and refuses to start rather than guess; the journal lists the planned moves for manual recovery.

Owner: `platform/daemon/src/workspace/layout-upgrade.ts`.

## The startup lock keeps the names older daemons use

One daemon or offline host holds a workspace at a time, and the daemon keeps the lock from before the layout move until it exits. The lock covers the runtime directory of both layouts: on Linux and macOS a kernel lock on the directory and on its `daemon.lock`, on Windows mutexes named after the directory path and the file identity. The content of `daemon.lock` decides nothing.

Why: a daemon of another version can still be running, and it excludes only a process that takes the same names. Renaming one lets two versions run on one workspace.

Trap: Windows cannot rename a directory while a file inside it is open. The lock closes `daemon.lock` there and holds only the mutexes. Any other handle that a starting daemon holds or inherits inside `.daemon` stops the upgrade in the same way. A thread can take its own mutex again, so on Windows a second attempt in the same process is not refused.

Owner: `platform/core/crates/signet-core-sqlite/src/startup_lock.rs`, `platform/daemon/src/workspace/startup-lock.ts`.

## Existing secret stores stay valid

Existing `$SIGNET_WORKSPACE/.secrets/secrets.enc` files must keep working without migration, re-encryption, relocation, or user action. The secrets directory is `.secrets` in both layout versions.

Why: a failed secret migration locks users out of credentials that Signet cannot regenerate.

Owner: `platform/core/src/secrets.ts`.

## A move commits by selecting the new path

The CLI moves a workspace offline and holds its startup and database locks until the new path is selected. It builds the copy in `<name>.signet-move-<id>/workspace` beside the destination, renames that directory to the destination, then selects it. The rename of `workspace.json` is the commit. The destination is untouched, or a complete workspace, and nothing in it is ever removed.

Why: the old workspace must stay complete and selected after a stop at any point. A copy built in place leaves Signet to guess later which files at the destination are its own, and a wrong guess deletes memories.

Traps: a rename cannot replace a mount point, so that is refused before the copy. A read-only directory cannot be renamed into another parent, so the source mode is applied after the rename. A later run removes a staging directory only if its `source` file names this workspace, its startup lock is free, and its database has no `.core.lock`; opening the database creates that file, and the copy never contains one. Two workspaces must not share state that Signet writes, so external state directories are copied and their overrides dropped; a missing one is refused, because its disk may not be mounted. The keyring account of the secret key is derived from the path, so the copied store is encrypted for the final path. `storage.snapshot` is capped at 1 GiB; the move uses `VACUUM INTO`.

Owner: `surfaces/cli/src/features/workspace-move.ts`, `carryLocalSecrets` in `platform/core/src/secrets.ts`.

## A brand-new database migrates in batched transactions

Each migration runs under its own savepoint and records its `schema_migrations` row in the same transaction, so a crash never records a migration whose schema is missing. On a database with no applied migrations, `runMigrations` wraps consecutive migrations in one `BEGIN IMMEDIATE` transaction instead of committing each one, which removes one disk sync per migration from first start. A crash mid-batch rolls the whole batch back to the last commit. A migration marked `foreign_keys_off` ends the batch first, because `PRAGMA foreign_keys` cannot change inside a transaction. A database that already has migrations still commits every pending migration on its own, so a long data migration on a real corpus never holds one write transaction for the whole upgrade.

Owner: `platform/core/crates/signet-core/src/migrations/runner.rs`.

## The agent.yaml on disk decides

A publisher writes `agent.yaml`, then calls `reloadRuntimeConfig` in `platform/daemon/src/config/runtime-config-store.ts`, which reads the file again. It never publishes the text it holds, because a slow save can finish after a newer one. The inference router rebuilds when the snapshot object changes, so nobody notifies it.

The file watcher in `daemon.ts` applies auth and telemetry after every accepted change, even with identical bytes, so a later edit retries a failed one. Publishers do not apply them: an auth mode change can close the listener that carries the request.

## Unloading a launchd job ends the daemon that asks for it

A launchd job has `KeepAlive`, so ending the process is not a stop: the job must be unloaded and its login item removed. `launchctl bootout` sends SIGTERM to the job, and `launchctl` may return only after the job has ended. A daemon that stops itself therefore treats its own SIGTERM as the answer and removes the login item then, instead of waiting for `launchctl`. Exit status 36 means that the job is still ending; 3, 113 and 125 mean that no such job is loaded. Every other status is a refusal, and nothing is signaled or removed after it.

Owner: `platform/daemon/src/runtime/service/launchd.ts`, `platform/daemon/src/runtime/shutdown/lifecycle.ts`.
