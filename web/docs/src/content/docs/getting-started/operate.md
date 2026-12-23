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
queue, and the workspace path. `signet daemon status` prints the same report.

A stopped daemon does not make `signet status` exit with an error. In a script, use
`signet doctor`, which exits `0` when healthy, `2` when degraded, and `1` when
unavailable.

## Start, stop, and restart

```bash
signet daemon start
signet daemon stop
signet daemon restart
```

When `start` launches the daemon, it waits for startup to finish, including any
database migration. If startup fails, it prints the reason.

Restart after an update, or after changing a setting that is read only at startup;
see [Configuration changes](/daemon/#configuration-changes). In a terminal,
`restart` then offers to run `signet sync`. Pass `--no-sync` to skip the question.

Whether the daemon comes back by itself depends on the system:

- **Linux**: `start` runs the daemon as a temporary systemd user unit. It does not
  start again after a crash or a reboot. To start it at login, see
  [Run the daemon as a service](/cli/operations/#run-the-daemon-as-a-service).
- **macOS**: `start` installs a launchd job that restarts the daemon if it exits and
  starts it at login. `stop` unloads the job, but leaves it installed, so it can
  start again at your next login
  ([#2382](https://github.com/Signet-AI/signetai/issues/2382)).

If systemd or launchd cannot launch the daemon, `start` runs it as an ordinary
background process, which nothing restarts if it exits.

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

`--follow` needs a running daemon. When the daemon is stopped or does not return its
logs, the command reads only today's log file (by UTC date), and it applies `--level`
and `--category` after taking the last `-n` lines, so older matches can be missing
([#2577](https://github.com/Signet-AI/signetai/issues/2577)). Raise `-n` to see more.

Log files are in `runtime/logs/` in the workspace, or `.daemon/logs/` in a workspace
that still uses the v1 layout. [Logs and local state](/daemon/#logs-and-local-state)
covers file names, rotation, and the startup log.

## Find and fix problems

```bash
signet doctor
```

Doctor checks the workspace, the daemon, and the installation, and suggests a fix
for each problem.

Many commands that need the daemon, such as `signet recall`, print "Daemon is not
running" and exit `5` when it is stopped. Run `signet daemon start`, then try again.
`signet sources imports` exits `1` with "import request failed" instead
([#2576](https://github.com/Signet-AI/signetai/issues/2576)).

If the workspace path is not the one you expect, run `signet workspace status`
before you create a new workspace or delete files.

For a daemon that won't start, isn't ready, or falls behind, follow
[Diagnostics](/diagnostics/).

## Work with a remote daemon

`SIGNET_DAEMON_URL`, or `daemon.url` in `agent.yaml`, points the CLI at another
daemon. `signet status` and `signet dashboard` then use that daemon.

Start and stop a remote daemon on its own host. From another machine,
`signet daemon start` and `signet daemon stop` refuse to act on a remote address.

If you reach the daemon through a loopback address, such as an SSH tunnel, and are
not signed in, the CLI treats it as local. `signet daemon stop` can then report
"Daemon stopped" while that daemon keeps running ([#2578](https://github.com/Signet-AI/signetai/issues/2578)), and
`signet daemon logs` can show logs from your own machine instead of that daemon's
([#2565](https://github.com/Signet-AI/signetai/issues/2565)).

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
