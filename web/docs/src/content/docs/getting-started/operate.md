---
title: "Operate your installation"
description: "Check, start, stop, and restart Signet, read its logs, and find problems."
---

These steps manage a daemon on the machine you run them on. For a daemon on
another machine, see [Work with a remote daemon](#work-with-a-remote-daemon).

## Check that Signet is running

```bash
signet status
```

The output shows whether the daemon is running, its address and uptime, the memory
queue, and the workspace path.

In a script, use `signet doctor`, which exits `0` when healthy, `2` when degraded,
and `1` when unavailable.

## Start, stop, and restart

```bash
signet daemon start
signet daemon stop
signet daemon restart
```

`start` waits for startup to finish, including any database migration. If startup
fails, it prints the reason.

Restart after an update, or after changing a setting that is read only at startup;
see [Configuration changes](/daemon/#configuration-changes). In a terminal,
`restart` then offers to run `signet sync`. Pass `--no-sync` to skip the question.

Whether the daemon comes back by itself depends on the system:

- **Linux**: it does not start again after a crash or a reboot. To start it at
  login, see
  [Run the daemon as a service](/cli/operations/#run-the-daemon-as-a-service).
- **macOS**: launchd restarts the daemon if it exits and starts it at login. After
  `stop`, it can start again at your next login.

To stop background memory extraction but keep the daemon running, use
`signet daemon pause`, then `signet daemon resume`.

## Open the dashboard

```bash
signet dashboard
```

This starts the local daemon if needed and opens the dashboard in your browser.

## Read the logs

```bash
signet daemon logs -n 100
signet daemon logs --follow
signet daemon logs --level warn
```

`--follow` needs a running daemon.

Log files are in `runtime/logs/` in the workspace, or `.daemon/logs/` in a workspace
that still uses the v1 layout. See
[Logs and local state](/daemon/#logs-and-local-state).

## Find and fix problems

```bash
signet doctor
```

Doctor checks the workspace, the daemon, and the installation, and suggests a fix
for each problem.

If a command prints "Daemon is not running", run `signet daemon start`, then try
again.

If the workspace path is not the one you expect, run `signet workspace status`
before you create a new workspace or delete files.

For a daemon that won't start, isn't ready, or falls behind, follow
[Diagnostics](/diagnostics/).

## Work with a remote daemon

`SIGNET_DAEMON_URL`, or `daemon.url` in `agent.yaml`, points the CLI at another
daemon. `signet status` and `signet dashboard` then use that daemon.

Start, stop, and read the logs of a remote daemon on its own host.

For a signed-in organization, `restart` and `logs` act on the organization instead.
See [Organization administration](/organization/administration/).

## Change the installation

- [Upgrading](/upgrading/): update, switch channels, and handle a failed update.
- [Change the saved workspace](/configuration/workspace-identity/#change-the-saved-workspace):
  move to another workspace directory.
- [Authentication](/auth/) and [Self-hosting](/self-hosting/): set up sign-in before
  you share the daemon on a network.
- [Runtime operations](/cli/operations/): every option for the commands on this page.

Previous: [Your first session](/getting-started/first-session/). Next: [Upgrading](/upgrading/).
