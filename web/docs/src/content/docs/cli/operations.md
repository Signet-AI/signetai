---
title: "Runtime operations"
description: "Check status, run doctor, open the dashboard, manage the daemon, route inference, repair the queue, update, and bypass hooks."
---

These commands inspect and control a running Signet. When the daemon is down, `route`, `repair queue`, and `bypass` exit `1`, and `repair migration-verify` exits `5`. `route pin` and `route unpin` edit `agent.yaml` and work offline. See [Exit codes and automation](/cli/environment/).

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

Shows:

- Daemon state: PID, uptime, runtime, dashboard URL, and Dreaming state.
- The memory job queue: waiting, in progress, completed, failed, and dead-lettered jobs.
- Whether `AGENTS.md`, `agent.yaml`, and the database exist.
- Memory, captured session, and ontology counts.

When the daemon cannot count the queue, counts show as unavailable instead of zero, and are `null` in JSON. A truncated count is a lower bound. Without a daemon, `status` still checks the workspace files and inspects an existing database under the workspace lock. Neither status nor CLI telemetry initializes or migrates the database. If the database cannot be inspected, the memory count stays unavailable (`null` in JSON), `db.inspectionError` describes the failure, and status exits `1`. JSON output contains the diagnostic without a separate stderr warning.

Local workspace status and doctor also report protection as `available`, `unavailable` with a reason, or `not-applicable` when no daemon owns the workspace or an older daemon cannot identify its workspace. Authentication failures report `unavailable (auth)`. JSON adds `protectionStatus` alongside the existing `protection` data, which is present only when the probe succeeds. Both ownership and protection use the same selected daemon, including `--path` configuration and socket transport. Text shows the protection line only for a running daemon confirmed to own this workspace; JSON always includes `protectionStatus`.

A failed or timed-out `/api/status` request does not mean a healthy daemon stopped: status keeps the running state and reports the missing metadata in `daemon.probe`. Protection remains unavailable until workspace ownership can be verified. Unexpected inspection errors appear separately in `daemon.error`, not as protection failures. If the selected daemon still answers `/health`, `daemon.running` remains `true` alongside that error; the error is not a stopped-daemon signal.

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
| `--json` | Print `ok`, `status`, `exitCode`, the report, detected installations, and findings as JSON. |

Doctor checks the workspace, daemon, and installation, and prints a fix for each problem it finds. The `database_inspection_unavailable` finding means the database could not be read through its owner or a locked offline inspection. A missing `memories` table is unavailable, not an empty memory store. The finding makes doctor unavailable (exit `1`); it does not trigger a repair or migration. It also reports a second Signet installation that shadows the native one on `PATH`.

| Exit code | Status |
|---:|---|
| `0` | Healthy. |
| `2` | Degraded: the daemon runs but is not ready for all automatic work. |
| `1` | Unavailable: daemon not running or unhealthy, or workspace files or database missing. Also an unknown target. |

Against a signed-in organization, doctor checks your identity, clock skew, and each connector key on this device. It prints JSON and exits `2` when it finds problems.

## `signet dashboard`

```bash
signet dashboard
signet ui
```

Opens the dashboard in your browser. `signet ui` is an alias. On a local workspace it starts the daemon first if needed. `-p, --path <path>` selects the workspace. With `--non-interactive` the command refuses to open a browser.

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

All of them accept `-p, --path <path>` for the workspace.

### `signet daemon start`

```bash
signet daemon start
signet daemon start --runtime bun-js
```

| Option | Meaning |
|---|---|
| `--runtime <runtime>` | `compiled` (default) or `bun-js`. A different runtime than the running one stops the daemon first. `SIGNET_DAEMON_RUNTIME` sets the same value. |
| `--daemon-js-path <path>` | Built `daemon.js` to run. Requires `bun-js`. See [Profile the daemon](/cli/profiling/). |

- The daemon always starts on port 3850, even when `SIGNET_PORT` is set ([#2370](https://github.com/Signet-AI/signetai/issues/2370)).
- On Linux the CLI starts the daemon with `systemd-run --user`; on macOS it writes a launchd job. Only a fixed set of environment variables reaches the daemon ([#2371](https://github.com/Signet-AI/signetai/issues/2371)). The list is in [Environment variables](/configuration/environment/).
- Start fails when the workspace is missing or incomplete. Run `signet setup` first.

### `signet daemon restart`

| Option | Meaning |
|---|---|
| `--runtime <runtime>`, `--daemon-js-path <path>` | Same as `start`. |
| `--no-sync` | Skip the `signet sync` prompt. `--no-openclaw` is an old spelling. |
| `--json` | Print the result as JSON. |
| `--wait` | Wait for a supervised organization restart to finish. |

Restart after `signet update install` to run the new version.

Against a signed-in organization, restart asks the instance's supervisor to restart the daemon as a tracked job. If the instance has no verified supervisor, it fails with `supervisor_required`; restart it on the host.

### `signet daemon pause` and `resume`

`pause` stops extraction workers and frees local pipeline resources. `resume` starts them again.

- With the daemon running, the change applies live. Pause also unloads the Ollama models configured for Signet.
- With the daemon stopped, the command writes the pause setting to `agent.yaml`.
- If the running daemon cannot apply it live, the command writes the setting and restarts the daemon.
- If the pipeline is disabled in config, there is nothing to pause or resume.

`--json` prints the result as JSON for organization targets.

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
| `-l, --level <level>` | all | `debug`, `info`, `warn`, or `error`. |
| `-c, --category <category>` | all | For example `daemon`, `api`, `memory`, `sync`, `git`, or `watcher`. |
| `--json` | off | JSON output. Organization targets only; NDJSON with `--follow`. |

Against a signed-in organization, `--lines` must be 1 to 500. Locally, `--json` fails with "JSON log output requires an organization target".

### Run the daemon as a service

The daemon package has scripts that register it as a systemd or launchd service that starts at login. They are not `signet` commands. Run them from a source checkout:

```bash
cd platform/daemon
bun run install:service
bun run uninstall:service
```

## `signet route`

Inspects and controls inference routing. `signet inference` is an alias. Every subcommand except `pin` and `unpin` needs the daemon.

| Command | What it does |
|---|---|
| `signet route list` | Inference config and runtime state. |
| `signet route status` | Target health and workload bindings. |
| `signet route doctor` | Broken targets, unavailable bindings, and config warnings. |
| `signet route explain <prompt>` | Dry-run a routing decision. |
| `signet route test <prompt>` | Send a real prompt through the router. |
| `signet route pin <targetRef>` | Pin an agent and task class to a target in `agent.yaml`. |
| `signet route unpin` | Remove that pin. |

`list`, `status`, and `doctor` accept `--json`.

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

Pins are stored under `inference.agents.<agent>.pinnedTargets` in the workspace `agent.yaml`.

`route doctor` exits `1` when a target is unavailable or it cannot reach the daemon, with or without `--json`. Warnings alone exit `0`.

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
| `--ids <list>` | all | | Comma-separated job IDs. At most 500 locally, 100 against an organization. |
| `--tables <list>` | all | `memory` | `memory`, or `capture` (`requeue` only) for quarantined captures. `summary` is retired and refused. The help for `cancel` and `prune` says the default is both tables, but it is `memory` ([#2561](https://github.com/Signet-AI/signetai/issues/2561)). |
| `--older-than <duration>` | all | none for `requeue`, `30d` for `cancel`, `90d` for `prune` | Age, such as `7d`, `12h`, `30m`, or `60000ms`. |
| `--error-pattern <pattern>` | `requeue`, `cancel` | | Match the error text. |
| `--max-batch <n>` | `requeue`, `prune` | `50` for `requeue`, `1000` for `prune`; `20` against an organization | Most rows to change. Maximum 1000 locally, 100 against an organization. |
| `--wait` | all | off | Organization targets: wait for the job. |
| `--json` | all | off | Organization targets: print the job as JSON. |

```bash
signet repair queue requeue --older-than 1d
signet repair queue requeue --older-than 1d --apply
signet repair queue requeue --tables capture --apply
```

The command exits `1` when the repair fails or is refused, or when it cannot reach the daemon. Against an organization, exit `0` without `--wait` means only that the job was submitted; pass `--wait` to exit `1` when the job fails. Authentication and permission errors use the [standard exit codes](/cli/environment/#exit-codes).

See [Workers and maintenance](/pipeline/workers-maintenance/) for when to use each.

## `signet repair migration-verify`

After an upgrade migrates the database, the daemon keeps a rollback backup (`signet.db.bak-v<version>-<stamp>`) until a full integrity check of the migrated database passes. If eight automatic attempts cannot finish, verification is parked: `/health` reports `degraded:integrity-unverified`, the backup stays on disk, and FTS startup recovery and the next migration wait for it. This command re-runs the full check once for a parked backup.

| Option | Default | Meaning |
|---|---|---|
| `--reason <text>` | `manual migration verification` | Reason recorded in the audit log. At most 2000 bytes. |
| `--json` | off | Print the daemon response as JSON. |

- When the check passes, the daemon records the parked-to-complete change in the audit log, deletes the backup with its cursor and verdict files, and clears the migration-verification degradation. Other checks can still keep health degraded. FTS startup recovery remains blocked if another migration backup is pending; otherwise it can run on the next daemon start.
- When the check finds corruption, the database is marked failed, writes are blocked, and the backup is kept. Restore from a verified backup.
- When the check cannot finish within its deadline, verification stays parked. Run the command again later.
- The command refuses a pending verification (the daemon handles it), a failed one, or no backup at all. Only one manual verification runs at a time. If an earlier run recorded the pass but was interrupted before the backup was released, the command finishes the release.

The check takes the database owner for its whole run, up to 15 minutes on a large database, so other database work waits. The command exits `0` when verification passes, `1` for a failed, incomplete, or refused verification, and `5` when the CLI cannot reach the daemon. Authentication and permission errors use the [standard exit codes](/cli/environment/#exit-codes). The command manages a local daemon. Run it on the instance host. If the CLI there targets a remote instance, it refuses; add `--local`.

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
| `signet update enable [-i, --interval <seconds>]` | Install updates in the background. The interval defaults to 21600 and must be 300 to 604800. |
| `signet update disable` | Stop background installs. |

After an install, run `signet daemon restart` to use the new version. The CLI prints this when a restart is needed.

When a native install and an npm, Bun, pnpm, or Yarn wrapper are both present, the updater updates the native binary. If the native binary is on `PATH` as `signet`, the CLI prints a command that removes only the duplicate launcher; `signet doctor` reports the same conflict. Signet never removes it for you. Do not uninstall the whole package, because it may also provide `signet-mcp`.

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

Without `--repo` or `SIGNET_SOURCE_DIR`, `build` and `install` clone or update the checkout at `<workspace>/signetai` and build that. Local changes in that checkout are stashed first. To build the checkout you are in, pass `--repo .`. With `--skip-build`, `install` looks for an existing checkout: `--repo`, `SIGNET_SOURCE_DIR`, `<workspace>/signetai`, then the current directory. See [Desktop builds](/desktop-builds/).

## `signet bypass`

Turns Signet hooks off for one session. Hooks for that session return empty responses. MCP tools keep working.

```bash
signet bypass                     # list active sessions and their bypass state
signet bypass <session-key>       # bypass one session
signet bypass --off <session-key> # turn hooks back on
```

`--list` is the same as no argument. `--off` requires a session key. Both list and toggle exit `1` when the daemon is not running.

To skip hooks for a whole process, set `SIGNET_BYPASS=1`. See [Environment variables](/configuration/environment/).

## `signet browse`

Connects to Chrome's DevTools port on this machine. It does not use the daemon.

| Command | What it does |
|---|---|
| `signet browse navigate <url>` | Open a URL in the active tab. Requires `--active`. |
| `signet browse extract <query>` | Print structured data from the active tab as a JSON event. |
| `signet browse watch` | Stream page events as JSON lines. |
| `signet browse <task>` | Print the active tab's URL, title, and a text excerpt, and emit it as a JSON event. It does not carry out the task ([#2406](https://github.com/Signet-AI/signetai/issues/2406)). |

| Option | Default | Meaning |
|---|---|---|
| `-p, --port <port>` | `9222` | Chrome remote debugging port. |
| `--passive` | on | Observe only. |
| `--active` | off | Allow navigation. |

Start Chrome with `--remote-debugging-port=9222` first.
