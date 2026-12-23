# Workspace layout and storage

## The persisted layout version decides paths

Readers and writers resolve storage paths from the persisted workspace layout version. A workspace without a layout file is v1; they never infer the layout from which directories exist. Custom database, transcript, runtime, cache, inbox, import, secret, skills, and data paths always win. An unknown or newer version fails closed.

Why: directory existence is ambiguous during upgrades and after partial copies, and guessing can point two layouts at the same data.

Owner: `platform/core/src/workspace-layout.ts`.

## Layout upgrades are journaled by identity

Before the first rename, the daemon records the planned moves and each source item's filesystem identity (device, inode, birth time) in `.workspace-layout-upgrade.json`. The runtime directory moves last. After an interruption, an already-moved item is accepted only when its destination matches the recorded identity, and layout v2 is written only after no v1 storage path remains. If a journal lacks enough identity to verify a completed move, the daemon stays on v1 and refuses to start rather than guess; the journal lists the planned moves for manual recovery.

Owner: `platform/daemon/src/workspace/layout-upgrade.ts`.

## Existing secret stores stay valid

Existing `$SIGNET_WORKSPACE/.secrets/secrets.enc` files must keep working without migration, re-encryption, relocation, or user action. The secrets directory is `.secrets` in both layout versions.

Why: a failed secret migration locks users out of credentials that Signet cannot regenerate.

Owner: `platform/core/src/secrets.ts`.

## A brand-new database migrates in batched transactions

Each migration runs under its own savepoint and records its `schema_migrations` row in the same transaction, so a crash never records a migration whose schema is missing. On a database with no applied migrations, `runMigrations` wraps consecutive migrations in one `BEGIN IMMEDIATE` transaction instead of committing each one, which removes one disk sync per migration from first start. A crash mid-batch rolls the whole batch back to the last commit. A migration marked `foreign_keys_off` ends the batch first, because `PRAGMA foreign_keys` cannot change inside a transaction. A database that already has migrations still commits every pending migration on its own, so a long data migration on a real corpus never holds one write transaction for the whole upgrade.

Owner: `platform/core/crates/signet-core/src/migrations/runner.rs`.

## One function publishes a configuration change

`applyRuntimeConfig` in `platform/daemon/src/config/apply.ts` is the only code that swaps the `agent.yaml` snapshot and refreshes the router, auth, and telemetry. The file watcher and every publisher in `config/runtime-file.ts` call it, and unchanged bytes refresh nothing. It returns the refresh as a promise instead of waiting for it, because an auth mode change can tear down remote access, which takes the config file lock and publishes again. A caller that holds that lock, or that runs inside the mode transition, must not await the promise. Conversion switches the mode itself after it writes `auth.mode`, so that one publish skips the auth refresh.
