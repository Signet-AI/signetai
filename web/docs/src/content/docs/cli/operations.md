---
title: "Runtime operations"
description: "Check status, run doctor, open the dashboard, manage the daemon, route inference, repair the queue, update, and bypass hooks."
---

For what these commands return when the daemon is down, see [Exit codes and automation](/cli/environment/).

Against a signed-in organization, `doctor`, `logs`, `restart`, `pause`, `resume`, and `repair queue` act on the organization instead. Organization commands are in [Organization commands](/cli/organization/).

## `signet status`

```bash
signet status
signet status --json
signet status --path /custom/path
```

| Option | Meaning |
|---|---|
| `-p, --path <path>` | Workspace to inspect. |
| `--json` | Print the status as JSON. |

Shows the daemon state, the memory job queue, whether the workspace files and database exist, and memory, session, and ontology counts. Without a daemon it still checks the files and an existing database.

In JSON, outside an organization, `daemon.running` is `true` when the daemon serves requests. While it is `false`, `daemon.probe.status` says why, such as `starting`, `migrating`, or `absent`.

## `signet doctor`

```bash
signet doctor
signet doctor --json
signet doctor hermes
```

| Option | Meaning |
|---|---|
| `[target]` | Optional. `hermes` checks the Hermes Agent integration instead. |
| `-p, --path <path>` | Workspace to check. |
| `--json` | Print the report and findings as JSON. |

Doctor checks the workspace, daemon, and installation, and suggests fixes. In scripts, use its [exit codes](/cli/environment/#exit-codes).

Against a signed-in organization, doctor checks your identity, clock skew, and each connector key on this device, and prints JSON.

## `signet dashboard`

```bash
signet dashboard
signet ui
```

Opens the dashboard in your browser, starting a local daemon first if needed. `signet ui` is an alias. `-p, --path <path>` selects the workspace.

## Daemon commands

`signet daemon <command>` manages the daemon. The top-level `signet start`, `stop`, `restart`, `pause`, `resume`, and `logs` are aliases with the same options.

| Command | What it does |
|---|---|
| `signet daemon start` | Start the daemon if it is not running. |
| `signet daemon stop` | Stop the daemon. |
| `signet daemon restart` | Stop and start the daemon. |
| `signet daemon status` | Same output as `signet status`. |
| `signet daemon pause` | Pause extraction workers. |
| `signet daemon resume` | Resume extraction workers. |
| `signet daemon logs` | Show daemon logs. |

All of them accept `-p, --path <path>` for the workspace. `start`, `stop`, and `restart` act on a workspace and refuse `--socket`.

`pause`, `resume`, `logs`, and `status` talk to the daemon you selected. `--url`, `--socket`, `SIGNET_DAEMON_URL`, and a saved login name a daemon: `pause`, `resume`, and `logs` never edit or read your local workspace for it, and `status` reports only what that daemon answers. The default address, `SIGNET_PORT`, and `--local` mean your local workspace. There, `pause` and `resume` edit `agent.yaml`, and `logs` reads the log files, only while nothing is using the workspace.

These commands and the memory commands pick their daemon in this order: `--url`, `SIGNET_DAEMON_URL`, `SIGNET_HOST` and `SIGNET_PORT`, the saved URL of the workspace (`--path` or the current one), then the default address. Redirects are not followed.

If a daemon runs but does not answer every status request, `status` prints what it knows, and `daemon.running` and `daemon.probe` say what is missing. If a daemon you named refuses a request, `status` exits `3` or `4`.

`pause` and `resume` accept `--json` and print one JSON document.

`signet daemon status` against a team daemon reports `bindHost` and `networkMode` when the daemon gives them to your account, and `network.reason: "not_disclosed"` when it does not. A refused request exits `3` or `4`.

### `signet daemon start`

```bash
signet daemon start
signet daemon start --runtime bun-js
```

| Option | Meaning |
|---|---|
| `--runtime <runtime>` | `compiled` (default) or `bun-js`. A different runtime than the running one stops the daemon first. |
| `--daemon-js-path <path>` | Built `daemon.js` to run. Requires `bun-js`. See [Profile the daemon](/cli/profiling/). |

The daemon listens on `SIGNET_PORT`, or on 3850 when it is not set. Start fails if another workspace's daemon already answers on that port.

Start also fails when the workspace is missing or incomplete. Run `signet setup` first.

### `signet daemon stop`

Stops the daemon of the selected workspace. The command exits with status 0 when the daemon stopped or was not running.

It exits with status 1 and changes nothing when `SIGNET_DAEMON_URL`, `daemon.url`, or `--url` selects a daemon that serves another workspace, runs on another machine, or does not say which workspace it serves. The same applies when no daemon answers there while the daemon of your workspace runs. When neither is found, the command says so, leaves macOS login items alone, and exits with status 0. Stop a daemon that is not yours where it is managed. To stop the daemon of your own workspace instead, add `--local`.

It also exits with status 1 when the daemon could not be stopped, and prints the reason.

On macOS the command also removes the login item of this workspace, including one in the format from before each workspace had its own. The daemon stays stopped until `signet daemon start`. Login items of other workspaces stay. If launchd refuses to unload the job, the daemon keeps running.

### `signet daemon restart`

| Option | Meaning |
|---|---|
| `--runtime <runtime>`, `--daemon-js-path <path>` | Same as `start`. |
| `--no-sync` | Skip the `signet sync` prompt. |
| `--json` | Print the result as JSON. |
| `--wait` | Wait for a supervised organization restart to finish. |

Restart after `signet update install` to run the new version.

Before the running daemon is stopped, the new one checks that it can start with the current `agent.yaml`. If it cannot, the command prints the reason, leaves the running daemon as it is, and exits with status 1. A change of runtime with `start` does the same check. Versions of Signet from before this check are started without it.

Against a signed-in organization, restart runs as a tracked job. If it fails with `supervisor_required`, restart the daemon on the host.

### `signet daemon logs`

```bash
signet daemon logs
signet daemon logs -n 100 --level warn
signet daemon logs --follow --category memory
```

| Option | Default | Meaning |
|---|---|---|
| `-n, --lines <n>` | `50` | Number of lines. |
| `-f, --follow` | off | Keep printing new lines. |
| `-l, --level <level>` | all | Lowest level to show: `debug`, `info`, `warn`, or `error`. |
| `-c, --category <category>` | all | For example `daemon`, `api`, `memory`, `sync`, `git`, or `watcher`. |
| `--json` | off | JSON output. Organization targets only; NDJSON with `--follow`. |

## `signet route`

Inspects and controls inference routing. `signet inference` is an alias. `pin` and `unpin` edit `agent.yaml` and work offline; the rest need the daemon.

| Command | What it does |
|---|---|
| `signet route list [--json]` | Inference config and runtime state. |
| `signet route status [--json]` | Target health and workload bindings. |
| `signet route doctor [--json]` | Broken targets, unavailable bindings, and config warnings. |
| `signet route explain <prompt>` | Dry-run a routing decision. |
| `signet route test <prompt>` | Send a real prompt through the router. |
| `signet route pin <targetRef>` | Pin an agent and task class to a target in `agent.yaml`. |
| `signet route unpin` | Remove that pin. |

`explain` and `test` options:

| Option | Default | Meaning |
|---|---|---|
| `--agent <agent>` | | Agent ID. |
| `--task-class <taskClass>` | | Task class. |
| `--operation <operation>` | `interactive` | Operation kind. |
| `--privacy <privacy>` | | Privacy tier. |
| `--policy <policy>` | | Policy to use. |
| `--target <targetRef>` | | Use this target. |
| `--refresh` | off | Check target health first. |
| `--debug` | off | Print the decision trace. |
| `--json` | off | Print JSON. |
| `--max-tokens <n>` | | `test` only. Max output tokens. |
| `--timeout <ms>` | | `test` only. Up to 600000. |

`pin` and `unpin` options:

| Option | Default | Meaning |
|---|---|---|
| `--agent <agent>` | `default` | Agent ID. |
| `--task-class <taskClass>` | `default` | Task class key. |
| `--rewrite-agent-yaml` | off | Required when `agent.yaml` exists. The rewrite can change comments and formatting. |

```bash
signet route explain "fix this bun test" --agent rose --task-class hard_coding
signet route pin opus/opus46 --agent rose --task-class hard_coding --rewrite-agent-yaml
```

## `signet repair queue`

Repairs the memory job queue. Every subcommand only previews until you pass `--apply`.

| Command | What it does |
|---|---|
| `signet repair queue requeue` | Reset dead jobs, or quarantined transcript captures, to pending. |
| `signet repair queue cancel` | Cancel old dead or completed jobs. Rows stay for audit. |
| `signet repair queue prune` | Delete old cancelled, dead, or completed jobs. Rows are archived first. |

| Option | Applies to | Default | Meaning |
|---|---|---|---|
| `--apply` | all | off | Make the change. Without it, the command previews. |
| `--ids <list>` | all | | Comma-separated job IDs. |
| `--tables <list>` | all | `memory` | `memory`, or `capture` (`requeue` only) for quarantined captures. |
| `--older-than <duration>` | all | none for `requeue`, `30d` for `cancel`, `90d` for `prune` | Age, such as `7d`, `12h`, `30m`, or `60000ms`. |
| `--error-pattern <pattern>` | `requeue`, `cancel` | | Match the error text. |
| `--max-batch <n>` | `requeue`, `prune` | `50` for `requeue`, `1000` for `prune`; `20` against an organization | Most rows to change. |
| `--wait` | all | off | Organization targets: wait for the job. Without it, the command only submits the job. |
| `--json` | all | off | Organization targets: print the job as JSON. |

```bash
signet repair queue requeue --older-than 1d
signet repair queue requeue --older-than 1d --apply
signet repair queue requeue --tables capture --apply
```

See [Workers and maintenance](/pipeline/workers-maintenance/) for when to use each.

## `signet repair queue retry-dead-capture`

After fixing the cause, requeue one capture with status `dead`. Copy its exact
failure reason from the capture status receipt and supply the original scope.
An administrator can run:

```bash
signet repair queue retry-dead-capture JOB_ID --agent AGENT_ID --project /repo --session SESSION_KEY --expected-reason 'stored error text'
```

Omit `--project`, `--session`, or `--compartment` only when the corresponding
field is unset in the capture. The command commits a retry immediately; it is
not a preview. The JSON response reports `pending`, not capture completion.
Use `signet repair queue requeue --tables capture` for quarantined captures.
On a conflict or an unavailable daemon, check the capture's status before
retrying: the stored reason may have changed, or the retry may already have committed.

## `signet repair background-sessions`

Earlier versions could capture Signet's own background agent runs, such as Dreaming through [ACPX](/configuration/inference-routing/#acpx-targets), as if they were your sessions. This command finds those sessions for one agent. With `--apply`, it removes them and the memories derived only from them.

| Option | Default | Meaning |
|---|---|---|
| `--agent <id>` | the daemon's agent | Agent whose sessions to check. |
| `--apply` | off | Purge. Without it, the command previews. |
| `--json` | off | Print the daemon response, including session keys in a preview. |

A session matches when it is stored with this workspace's current or older `acpx-background` directory, or the path either resolves to. If one is a symlink, check that you do not work in its target.

Repeat the command with `--apply` until no sessions remain.

```bash
signet repair background-sessions
signet repair background-sessions --apply
```

## `signet repair migration-verify`

After an upgrade migrates the database, the daemon keeps a rollback backup until a full integrity check passes. A further upgrade does not wait for that check: it adds its own backup, and one passed check by the daemon releases all of them. If the automatic checks give up, `/health` reports `degraded:integrity-unverified`, and the backups and the next migration wait. Run this command to repeat the check. With the daemon stopped, it also runs a check that is still pending, for example when the disk has no room for another backup.

If an update needs a migration while such a backup is waiting, the daemon refuses to start. Leave it stopped, run this command, then run `signet daemon start`.

| Option | Default | Meaning |
|---|---|---|
| `--reason <text>` | `manual migration verification` | Reason recorded in the audit log. |
| `--json` | off | Print the result as JSON. |

- If the check passes, the degraded state clears. A running daemon deletes all rollback backups that lie next to the database. Files with another name stay.
- With the daemon stopped, the command deletes only backups whose upgrade is known to have finished, and names the ones it keeps. A kept backup may be the only way back to the earlier release. This includes backups of releases that did not record it. If you need the space, move the kept backups, with the `.json` files next to them, to another disk.
- If it finds corruption, writes are blocked and the backups are kept. Restore from a verified backup. If the command says that the result could not be saved, do not start the daemon.
- If the check cannot finish, nothing changes. Run the command again later.
- If you interrupt the command while the daemon is running, the daemon may still finish the check and delete the backups. Run the command again to see the result.

Other database work waits while the check runs, up to 15 minutes on a large database. With the daemon stopped, do not start it or run other `signet` commands until the check finishes.

Run this command on the instance host, with `--local` if the CLI there targets a remote instance.

```bash
signet repair migration-verify
```

## `signet update`

| Command | What it does |
|---|---|
| `signet update check [-f, --force]` | Check for a newer version. `--force` skips the cached result. |
| `signet update install` | Install the latest version through the daemon, then sync skills and hooks. |
| `signet update status` | Show auto-update settings, the channel, and any version waiting for a restart. |
| `signet update channel [stable\|nightly]` | Show or set the update channel. `latest` means `stable`, `next` means `nightly`. |
| `signet update enable [-i, --interval <seconds>]` | Install updates in the background. The interval is 300 to 604800 and defaults to 21600 (6 hours). |
| `signet update disable` | Stop background installs. |

If the update check fails, `install` installs nothing, prints the reason, and exits with status 1. If an update is already installed and waiting for a restart, it reports that update and the failed check, and exits with status 0.

After an install, run `signet daemon restart` to use the new version.

## `signet telemetry`

```bash
signet telemetry        # show the current choice
signet telemetry off
signet telemetry on
```

Shows or sets anonymous usage data consent for the workspace. An unanswered choice counts as off. `SIGNET_TELEMETRY_OPTOUT` turns it off regardless. `-p, --path <path>` selects the workspace. See [Telemetry](/analytics/).

## `signet desktop`

| Command | What it does |
|---|---|
| `signet desktop build [--repo <path>]` | Build the Electron desktop app from a source checkout. |
| `signet desktop install [--repo <path>] [--skip-build]` | Build and install it on macOS, Windows, or Linux. `--skip-build` installs the newest existing build. |

Without `--repo` or `SIGNET_SOURCE_DIR`, `build` and `install` clone or update the checkout at `<workspace>/signetai` and build that. Local changes in that checkout are stashed first. To build the checkout you are in, pass `--repo .`. See [Desktop builds](/desktop-builds/).

## `signet bypass`

Turns Signet hooks off for one session. MCP tools keep working.

```bash
signet bypass                     # list active sessions and their bypass state
signet bypass <session-key>       # bypass one session
signet bypass --off <session-key> # turn hooks back on
```

To skip hooks for a whole process, set `SIGNET_BYPASS=1`. See [Environment variables](/configuration/environment/).

## `signet browse`

Connects to Chrome's DevTools port on this machine. It does not use the daemon.

| Command | What it does |
|---|---|
| `signet browse navigate <url>` | Open a URL in the active tab. Requires `--active`. |
| `signet browse extract <query>` | Print structured data from the active tab as a JSON event. |
| `signet browse watch` | Stream page events as JSON lines. |
| `signet browse <task>` | Print the active tab's URL, title, and a text excerpt. |

| Option | Default | Meaning |
|---|---|---|
| `-p, --port <port>` | `9222` | Chrome remote debugging port. |
| `--passive` | on | Observe only. |
| `--active` | off | Allow navigation. |

Start Chrome with `--remote-debugging-port=9222` first.
