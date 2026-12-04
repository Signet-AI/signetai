---
title: "Runtime operations"
description: "Inspect status, open the dashboard, route inference, manage the daemon, update, and bypass hooks."
---

## Private host socket

For a local workspace, the CLI automatically uses the running daemon's owned Unix socket when it exists. It does not need an organization bearer token. A remote target never selects that socket. Use `--local` to select the host workspace when your default target is remote, `--socket <path>` to override its path, and `--no-socket` to force TCP. An unsafe or explicitly selected unavailable socket fails without trying a different transport.

```bash
signet --local daemon status --json
signet --local --socket /run/user/1000/signet/<workspace-hash>.sock git status
signet --local org remote-features list
signet --local org remote-features allow git.sync
signet --local org remote-features deny git.sync
```

Organization host status reports `transport: "socket"` and the daemon's health projection, without opening the database for counts. Host feature changes require the socket, are audited with the OS uid and username, and survive restarts. Network administrators can inspect the policy but cannot change it. Allowing a feature does not grant missing credential permissions. See [Server tasks](/organization/#server-tasks) for feature groups and operations that can never be enabled remotely.

Agent-targeted host requests need `--agent <id>`; the local identity never selects `default` implicitly and does not bypass classification. The socket is unavailable on Windows, so host tasks there require stopping the daemon. There is no privileged TCP fallback.

`signet graphiq update` invokes the daemon's managed updater. On a running organization host, GraphIQ status, installation, removal, and indexing also use the daemon rather than editing its plugin configuration in the CLI. Index purging with `--purge-indexes` is not supported through the running organization daemon and fails explicitly. Existing personal-mode and offline GraphIQ workflows remain available.

## `signet org convert`

Turns the personal workspace on this machine into an organization in place, and back again while you are still its only user. It runs over the private socket (on Windows, over loopback with the one-time setup token and a per-conversion control token). **Settings → Organization** in a dashboard opened on this machine runs the same daemon operation.

```bash
signet org convert [--org-name <name>] [--username <name>] [--display-name <name>] [--email <email>]
                   [--password-stdin] [--harness <name[=agent]>...] [--legacy-keys assign|revoke]
                   [--host-feature <feature>...] [--backup-root <path>] [--no-wait] [--json]
signet org convert --status [--json]
signet org convert --revert [--json]
```

The daemon snapshots the workspace, the command commits the conversion and stores your login and one connector key per harness, then the daemon switches itself to team mode without a restart. Interactive runs ask for the organization name, a **Username** (what you type to sign in: lowercase letters, numbers, dots or dashes; your account name on this machine is suggested), a **Display name** and a password. The command then waits for private labeling and prints each agent's progress; `--no-wait` returns once the mode has switched, and `--status` only reports. Rerun it to continue an interrupted conversion. `--non-interactive` requires `--password-stdin`; there is no password argument. See [Convert a personal workspace](/organization/#convert-a-personal-workspace) for what changes and when revert is allowed.

While private labeling is still running, rerunning `signet org convert` prints how many of your agents are labeled. If labeling failed, it shows the failure and retries the failed agents without restarting the daemon. `--json` returns the conversion status, including `labeling.pending`, `labeling.failed`, `labeling.complete`, and `labeling.errors`.

`--harness name=agent` binds that harness's connector key to the agent. When a harness is bound to only one agent, its key is stored under the harness's own name, so the harness picks it up without `signet connect`. When one harness is bound to several agents, only the `default` agent's key uses the plain name; the others are stored as `name.agent`, and harnesses do not read those yet.

## `signet remote`

```bash
signet remote enable [--public-url <https-origin>] [--yes] [--password-stdin] [--json]
signet remote status [--json]
signet remote disable [--json]
```

Run on the machine that hosts Signet. Each command asks the daemon over the private socket to change remote access, the same operation as **Settings → Devices → Remote access**. `enable` shares this Signet over your tailnet with `tailscale serve`, or uses the public URL of your own HTTPS proxy, and prints the `signet setup --join` command for your other devices. It refuses while Tailscale Funnel is on and never replaces another app's serve handler. On a personal workspace it offers to convert first (`--yes` converts without asking). Exit codes: 2 for a personal workspace or missing password input, 4 when the daemon refuses a caller that isn't the host, 1 for other failures.

## `signet auth password`, `profile`, `approve`

`signet auth password` changes your password (prompts, or `--password-stdin` with the current and new password on two lines) and signs out your other sessions on every device (browsers, CLI and desktop), keeping only the one that made the change. API keys keep working; use `signet api-key list` and `signet api-key revoke` to manage them. `signet auth profile [--display-name <name>]` shows or changes your display name. `signet auth approve <code> [--deny]` approves or denies a device sign-in code shown on another device.

## `signet org settings`, `invites`, `keys`, `upgrade`

```bash
signet org settings show
signet org settings set [--name <name>] [--audit-retention-days <n>] [--session-ttl <seconds>]
                        [--connector-key-ttl <seconds>] [--password-login on|off] [--require-sso on|off]
signet org invites list | revoke <id> | resend <id> | link <id>
signet org keys list [--user <id>] [--kind <kind>] | revoke <id...> [--wait] | assign <id> <user>
signet org upgrade status [job] | preview --plan <file> | revise <job> --revision <r> --plan <file>
                   | confirm|cancel|resume <job> --revision <r>
signet audit --export [--actor <id>] [--action <action>] [--since <iso>]
```

These call the same daemon routes as the dashboard's settings, invitations, key, upgrade and audit views. `audit --export` streams newline-delimited JSON to stdout.

## `signet org email`

```bash
signet org email show
signet org email set --preset resend|postmark|ses|mailgun|google|fastmail|other --from <address>
                     [--from-name <name>] [--reply-to <address>] [--host <host>] [--port <n>]
                     [--security tls|starttls|none] [--username <name> | --no-username]
                     [--password-stdin | --change-password] [--password-reset on|off]
signet org email test
signet org email disable
signet org invites resend <id>
```

`set` fills the host, port, security and username from the preset; any flag overrides it. It prompts for the password or API key with hidden input when none is stored yet, or reads it from `--password-stdin`; `--non-interactive` refuses to prompt. Later changes keep the stored password unless you pass `--change-password` or `--password-stdin`. The password is stored in Signet Secrets and never printed. `test` sends a test email to your own profile address and fails with the server's answer. `disable` cancels queued email and removes the stored password. `invites resend` emails a new link for a pending invitation and prints another to copy; earlier links stop working. It needs a public URL. `invites link` prints a new link to copy without emailing; the previous copied link stops working. See [Email](/organization/#email).

## `signet org password reset`

Resets your organization password from the machine Signet runs on, for when you are the organization's only user and have lost the password.

```bash
signet org password reset                   # prompts twice, input hidden
printf '%s' "$PW" | signet org password reset --password-stdin --non-interactive
```

The request goes over the private local socket and is accepted only from your OS user. It is refused over TCP (`host_operation_local_only`) and once any second account exists (`password_reset_requires_single_user`); in that case another administrator resets it. A reset signs out every session of that user, browser, CLI and desktop alike, including refresh tokens. API and connector keys keep working; revoke them with `signet api-key revoke` if they may be compromised. The reset is recorded in the audit log as `user.password_reset`.

## People, teams and agent access

Against an organization, an administrator manages the same things as Settings → People, Teams, Agents and Access:

```bash
signet org teams create Platform --description "Core services"
signet org agents create "Payments bot" --team grp_platform        # team agent for an existing team
signet org agents create "Research assistant" --new-team Research  # creates the team too
signet org agents create "My notes" --personal
signet org agents create "Support bot" --everyone                  # every active person uses it
signet org agents show agent-123            # who can use it, how, and why
signet org access usr_bob                   # everything Bob can reach
signet org access explain usr_bob agent-123 # why Bob can or cannot use one agent
signet org access grant usr_bob agent-123   # adds Bob to the agent's team
signet org access revoke usr_bob agent-123  # removes Bob from the agent's team
```

`grant` and `revoke` work only on team agents, because a team agent's access comes from its team; the reply names the team and the other team agents the change affects. The organization agent and agents for everyone are already shared with every active person (`409 everyone_has_access`), and a personal agent belongs to one person. All commands accept `--json` and `--url`. See [Who can use an agent](/organization/#who-can-use-an-agent).

## `signet status`

Show daemon liveness and readiness, Dreaming and extraction state, the memory-job
queue, database schema state, and workspace memory/session and ontology counts.
Queue counts appear as unavailable rather than zero when the daemon cannot verify
them. Truncated queue counts are shown as lower bounds. With `--json`, queue
counts with `completeness: "unknown"` are `null`; truncated counts retain their
lower-bound values and completeness. Captured sessions are unavailable when the
transcript table cannot be read. Workspace counts and schema diagnostics come
from the daemon's DB owner.

```bash
signet status
signet status --path /custom/path
```

Options:

| Option | Description |
|--------|-------------|
| `-p, --path <path>` | Custom base path |
| `--json` | Emit status as JSON |

Output:

```
  ◈ signet v0.1.0
  own your agent. bring it anywhere.

  Status

  ● Daemon running
    PID: 12345
    Uptime: 2h 15m
    Runtime: compiled
    Dashboard: http://localhost:3850
    Dreaming: enabled (worker running)

  Memory job queue
    Memory processing: 0 waiting · 0 in progress · 42 completed
      0 failed · 0 dead-lettered (retries exhausted)
      Oldest waiting: — · oldest dead-lettered: —

  ✓ AGENTS.md
  ✓ agent.yaml
  ✓ database

  Memories: 42
  Captured sessions: 7
  Ontology: 14 entities · 22 aspects · 31 attributes · 8 claims · 5 constraints · 12 links
  82.5% graph-linked coverage · 7 graph-linked memories unassigned

  Path: /home/user/.agents
```

---

## `signet dashboard`

Open the Signet web dashboard in your default browser.

```bash
signet dashboard
signet ui          # Alias
```

Options:

| Option | Description |
|--------|-------------|
| `-p, --path <path>` | Custom base path |

If the daemon is not running, it will be started automatically.

---

## `signet route`

Inspect and control the shared inference router. Requires the daemon to be
running for `list`, `status`, `doctor`, `explain`, and `test`.

```bash
signet route list
signet route status
signet route doctor
signet route explain "fix this bun test" --agent rose --task-class hard_coding
signet route test "summarize this transcript" --agent dot --task-class casual_chat --timeout 60000
signet route pin opus/opus46 --agent rose --task-class hard_coding
signet route unpin --agent rose --task-class hard_coding
```

Subcommands:

| Command | Description |
|---------|-------------|
| `signet route list` | List router config plus runtime health |
| `signet route status` | Show configured targets, policies, and workload bindings |
| `signet route doctor` | Report broken or unavailable route targets |
| `signet route explain <prompt>` | Dry-run a route decision and print the trace |
| `signet route test <prompt>` | Execute a real prompt through the router |
| `signet route pin <targetRef>` | Write a hard pin into `agent.yaml` |
| `signet route unpin` | Remove a hard pin from `agent.yaml` |

Common options:

| Option | Description |
|--------|-------------|
| `--agent <agent>` | Agent id override |
| `--task-class <taskClass>` | Task-class override |
| `--operation <operation>` | Routing operation kind |
| `--privacy <privacy>` | Privacy tier override |
| `--policy <policy>` | Explicit policy override |
| `--target <targetRef>` | Explicit target pin for the current request |
| `--timeout <ms>` | Request timeout for `route test`, up to 600000 ms |
| `--refresh` | Re-check target health before routing |
| `--debug` | Print the full routing decision trace |
| `--json` | Emit raw JSON |

Pins are stored under `routing.agents.<agent>.pinnedTargets` in
`$SIGNET_WORKSPACE/agent.yaml`.

---

## Daemon Commands

Daemon operations live under the `signet daemon` subcommand group. The
top-level shortcuts still exist as backwards-compatible aliases, but the
grouped form is the preferred surface.

```bash
signet daemon start
signet daemon start --runtime bun-js
signet daemon start --runtime compiled
signet daemon stop
signet daemon restart
signet daemon status
signet daemon logs

# Backwards-compatible aliases
signet start
signet stop
signet restart
signet logs
```

### `signet daemon start`

Start the Signet daemon if not already running. The compiled runtime is the
default. Use `--runtime bun-js` to launch the production Bun JavaScript bundle
for profiling; changing the requested runtime stops a running daemon before
starting the selected mode. `SIGNET_DAEMON_RUNTIME` provides the same selection
for service-manager launches.

```
  ◈ signet v0.1.0
  own your agent. bring it anywhere.

✔ Daemon started
  Dashboard: http://localhost:3850
```

Top-level alias: `signet start`

### `signet daemon stop`

Stop the running Signet daemon.

Top-level alias: `signet stop`

### `signet daemon restart`

Stop and start the daemon. Useful after installing an update or changing
`--runtime` between `compiled` and `bun-js`.

Top-level alias: `signet restart`

Use `--daemon-js-path <path>` with `bun-js` to select a local build. Available on
start/restart and their aliases; see [Profile the daemon](/cli/profiling/) for
build instructions and an example.

### `signet daemon logs`

View daemon logs.

```bash
signet daemon logs
signet daemon logs -n 100
signet daemon logs --follow
signet daemon logs --level warn
signet daemon logs --category memory
```

Top-level alias: `signet logs`

Options:

| Option | Description |
|--------|-------------|
| `-n, --lines <n>` | Number of lines to show (default: 50) |
| `-f, --follow` | Follow log output in real-time |
| `-l, --level <level>` | Filter by level: `debug`, `info`, `warn`, `error` |
| `-c, --category <category>` | Filter by category: `daemon`, `api`, `memory`, `sync`, `git`, `watcher` |

### Service Installation

The daemon can be installed as a system service (systemd on Linux,
launchd on macOS) using the daemon package's bun scripts:

```bash
cd platform/daemon
bun run install:service    # Install as systemd/launchd service
bun run uninstall:service  # Remove the service
```

These are package-level scripts, not top-level `signet` CLI commands.
They register a unit that starts the daemon automatically at login.

---

## `signet update`

Check for updates, install them manually, or configure unattended
auto-installs. Use an explicit subcommand such as `signet update check`.

```bash
signet update check         # check for updates
signet update check --force
signet update install
signet update status
signet update enable
signet update enable --interval 3600
signet update disable
```

Subcommands:

| Command | Description |
|---------|-------------|
| `signet update check` | Check if a newer version is available |
| `signet update install` | Download and install the latest version |
| `signet update status` | Show auto-update settings and last result |
| `signet update enable` | Enable unattended background installs |
| `signet update disable` | Disable unattended background installs |

`signet update check` options:

| Option | Description |
|--------|-------------|
| `-f, --force` | Force a fresh check, ignoring cached result |

`signet update enable` options:

| Option | Description |
|--------|-------------|
| `-i, --interval <seconds>` | Check interval in seconds (default: 21600; range: 300-604800) |

After `signet update install` completes, a daemon restart is required to
run the new version: `signet daemon restart`. When a direct native install
coexists with an npm/Bun/pnpm/Yarn wrapper, the updater uses the native binary
instead of selecting a package manager from PATH. When the native executable is
itself resolvable as `signet` on the current PATH, the CLI prints an exact
command that removes only the duplicate launcher after the update; `signet
doctor` reports the same conflict. If the native executable is not resolvable on
PATH, the CLI tells you to expose it first and does not recommend removing the
duplicate launcher. Do not uninstall the whole package, because it may also
provide `signet-mcp`. Signet never removes the duplicate automatically.

---

## `signet bypass`

Toggle per-session hook bypass. When bypass is enabled for a session, all
Signet hooks return empty no-op responses — the daemon is still running,
but it stays silent for that session. MCP tools (memory_search, memory_store,
etc.) continue to work normally.

```bash
signet bypass                   # List active sessions with bypass status
signet bypass --list            # Same as above
signet bypass <session-key>     # Enable bypass for a session
signet bypass --off <session-key>  # Disable bypass for a session
```

Subcommands:

| Command | Description |
|---------|-------------|
| `signet bypass` | List active sessions and their bypass status |
| `signet bypass --list` | Same as `signet bypass` with no arguments |
| `signet bypass <session-key>` | Enable bypass for the given session |
| `signet bypass --off <session-key>` | Disable bypass for the given session |

You can also bypass hooks entirely at the process level using the
`SIGNET_BYPASS` environment variable (see below).

---
