---
title: "Operate your installation"
description: "Run, update, move, secure, and troubleshoot a Signet installation."
---

## Control the local daemon

```bash
signet daemon start
signet daemon status
signet daemon logs -n 100
```

Restart after changing settings that require a new process:

```bash
signet daemon restart
```

To shut down:

```bash
signet daemon stop
```

`signet dashboard` also starts a configured local daemon when needed. The
top-level `start`, `stop`, `restart`, and `logs` commands are aliases for the
corresponding `signet daemon` commands.

For a remote installation, check `SIGNET_DAEMON_URL` and `daemon.url` before
using local lifecycle commands. Start and stop the remote daemon on its host.

## Update Signet

Follow [Upgrading](/upgrading/) for update checks, channels, unattended
installation, verification, and rollback precautions.

## Select a workspace

Inspect the current selection first:

```bash
signet workspace status
```

The default is `~/.agents`. `SIGNET_PATH`, then `SIGNET_WORKSPACE`, override the
persisted workspace selection. Check for those overrides before changing it.
See [Workspace selection](/configuration/workspace-identity/#workspace-selection).

To select another local directory, stop the daemon before copying workspace
state:

```bash
signet daemon stop
signet workspace set /absolute/path/to/workspace
signet workspace status
signet daemon start
```

`workspace set` copies eligible files from the previous workspace, refuses
conflicting destination files unless `--force` is supplied, and persists the
new selection. It also patches discovered OpenClaw-family configurations
unless you pass `--no-patch-openclaw`. It does not switch a running daemon to
the new directory. It skips symbolic links, so a symlinked directory such as
`skills/` is not copied even when the command succeeds. Recreate or copy linked
content yourself, and keep the old workspace until you have verified the new
one.

Changing the workspace root is different from the automatic
[Workspace v2 layout upgrade](/workspace-v2/), which keeps the root unchanged.

## Configure network access

Configure authentication before sharing the daemon. Do not expose a
local-auth installation on a shared network. Follow [Authentication](/auth/)
and [Self-hosting](/self-hosting/) for remote deployments.

## Troubleshoot

```bash
signet doctor
signet status
signet daemon logs --level warn
```

For a local daemon on the default port:

```bash
curl -fsS http://127.0.0.1:3850/health
```

Use your daemon's address and credentials for a different port or a protected
remote installation. If the local daemon is stopped, use `signet daemon start`.
If the workspace path is unexpected, inspect `signet workspace status` before
creating a replacement or deleting files.

See [Diagnostics](/diagnostics/) and [CLI runtime operations](/cli/operations/)
for further checks.

Previous: [Your first session](/getting-started/first-session/). Next: [Upgrading](/upgrading/).
