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

- Counts that cannot be read show as unavailable, or `null` in JSON, not as zero.
- If the database cannot be inspected, status exits `1` and `db.inspectionError` says why.
- In JSON, `protectionStatus` is `available`, `unavailable` with a reason, or `not-applicable`.
- In JSON, `daemon.running` tells you whether the daemon is up.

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

Doctor checks the workspace, daemon, and installation, and suggests fixes. The `database_inspection_unavailable` finding means the database could not be read, not that it is empty.

| Exit code | Status |
|---:|---|
| `0` | Healthy. |
| `2` | Degraded: the daemon runs but is not ready for all automatic work. |
| `1` | Unavailable: daemon not running or unhealthy, or workspace files or database missing. |

Against a signed-in organization, doctor checks your identity, clock skew, and each connector key on this device. It prints JSON and exits `2` when it finds problems.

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

Start fails when the workspace is missing or incomplete. Run `signet setup` first.

### `signet daemon restart`

| Option | Meaning |
|---|---|
| `--runtime <runtime>`, `--daemon-js-path <path>` | Same as `start`. |
| `--no-sync` | Skip the `signet sync` prompt. `--no-openclaw` is an old spelling. |
| `--json` | Print the result as JSON. |
| `--wait` | Wait for a supervised organization restart to finish. |

Restart after `signet update install` to run the new version.

Against a signed-in organization, restart runs as a tracked job. If it fails with `supervisor_required`, restart the daemon on the host.

### `signet daemon pause` and `resume`

`pause` stops extraction workers and unloads the Ollama models configured for Signet. `resume` starts the workers again. With the daemon stopped, the commands save the setting in `agent.yaml`.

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

Against a signed-in organization, `--lines` must be 1 to 500.

### Run the daemon as a service

The daemon package has scripts that register it as a systemd or launchd service that starts at login. They are not `signet` commands. Run them from a source checkout:

```bash
cd platform/daemon
bun run install:service
bun run uninstall:service
```

## `signet route`

Inspects and controls inference routing. `signet inference` is an alias. `pin` and `unpin` edit `agent.yaml` and work offline; the rest need the daemon.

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
| `--tables <list>` | all | `memory` | `memory`, or `capture` (`requeue` only) for quarantined captures. |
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

Against an organization, exit `0` without `--wait` means only that the job was submitted. See [Exit codes](/cli/environment/#exit-codes).

See [Workers and maintenance](/pipeline/workers-maintenance/) for when to use each.

## `signet repair background-sessions`

Earlier versions could capture Signet's own background agent runs (Dreaming, daily briefs, and other [ACPX](/configuration/inference-routing/#acpx-targets) work) as if they were your sessions. Signet now skips a session file that names its own run directory in the first 100 lines and the first 256 KB; a file that names it only later is still captured. This command finds the ones already stored for one agent and removes them with the memories derived only from them. A session matches only when it is stored with the exact `acpx-background` directory this workspace uses for its own runs, now or in the older `.daemon` layout. If one of those is a symlink, the directory it points to matches too, so check that you do not work there yourself. Earlier versions stored many Claude Code runs without a directory; the command cannot tell those from your own sessions and leaves them alone.

| Option | Default | Meaning |
|---|---|---|
| `--agent <id>` | the daemon's agent | Agent whose captured sessions to check. |
| `--apply` | off | Purge. Without it the command only counts what it would remove. |
| `--json` | off | Print the daemon response as JSON, including the session keys in a preview. |

Each run purges up to 50 sessions for up to a minute and says how many remain; repeat it until none do. With `--apply` it exits `1` while sessions remain, including one whose purge has started but not finished. A preview exits `0` even when it finds sessions. Both exit `1` when the repair is refused or fails.

Only the stored directory decides. Background runs in any other directory are left alone, such as those of another or moved workspace. A target with its own `cwd`, or with `hooks` set to `inherit` or `enabled`, normally runs elsewhere and is left alone too, but its sessions match if it ran in one of the directories above. Before this version, a target with no `hooks` setting also ran outside that directory. Delete sessions the command leaves alone with [`DELETE /api/sessions/:key/transcript`](/api/sessions-hooks/#delete-apisessionskeytranscript).

```bash
signet repair background-sessions
signet repair background-sessions --apply
```

## `signet repair migration-verify`

After an upgrade migrates the database, the daemon keeps a rollback backup until a full integrity check passes. If the automatic checks cannot finish, `/health` reports `degraded:integrity-unverified`, and the backup and the next migration wait. Run this command to repeat the check.

If an update needs a migration while such a backup is waiting, the daemon refuses to start. The database is not changed. Leave the daemon stopped, run this command, then run `signet daemon start`. With the daemon stopped, the command checks the local database directly.

| Option | Default | Meaning |
|---|---|---|
| `--reason <text>` | `manual migration verification` | Reason recorded in the audit log. |
| `--json` | off | Print the result as JSON. |

- If the check passes, the daemon deletes the backup and clears this degraded state.
- If it finds corruption, writes are blocked and the backup is kept. Restore from a verified backup.
- If it cannot finish, run the command again later.

While the daemon runs the check, other database work waits, up to 15 minutes on a large database. With the daemon stopped, other local commands that need the database fail with `Workspace startup lock is owned or unavailable`. Run them again after the check finishes. Run this command on the instance host, with `--local` if the CLI there targets a remote instance.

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

After an install, run `signet daemon restart` to use the new version.

If you have both a native install and an npm, Bun, pnpm, or Yarn one, the updater updates the native binary, and `signet doctor` reports the duplicate. Do not uninstall the whole package, because it may also provide `signet-mcp`.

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

`--list` is the same as no argument.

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
