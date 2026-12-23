---
title: "Organization commands"
description: "Reference for signet org, audit, classification, classify, agent, and auth commands."
---

These commands manage a Signet organization: people, teams, agents, classifications, email, settings, keys, and the audit log. This page lists commands and flags. For step-by-step tasks, see [Set up an organization](/organization/setup/), [People and access](/organization/people/), and [Administration](/organization/administration/).

## Choose a target

Every `signet` command accepts these global options. Put them before or after the command name.

| Option | Meaning |
|---|---|
| `--org` | Use the organization you signed in to with `signet login`. Fails if no organization is configured. |
| `--local` | Use the daemon on this machine. Cannot be combined with `--org` or `--url`. |
| `--url <url>` | Use this instance URL for one command. |
| `--agent <id>` | Agent for this request. |
| `--socket <path>` | Use this private daemon socket. Local targets only. |
| `--no-socket` | Use TCP instead of the private socket. |
| `--non-interactive` | Never open a browser or prompt. With no URL or API key configured, it selects the local daemon. |
| `--json` | Print JSON where the command supports it, and print errors as JSON. |

Commands that only make sense on the host, such as `signet daemon start`, stop with "This manages a local daemon" when your target is remote. Pass `--local`, or run them on the host.

### Commands that work against a remote organization

From another device, after `signet login`, these organization commands work: `org users list|invite|role|reactivate|deactivate`, `org teams ...`, `org access <user>`, `org jobs`, `org agents list`, `org remote-features list`, `audit`, `classification ...`, `classify`, `agent ...`, `auth sso set`, `auth devices`, and `auth sessions`.

The other organization and account commands on this page currently run only on the instance host: `org users invites|uninvite`, `org access explain|grant|revoke`, `org settings`, `org invites`, `org keys`, `org upgrade`, `org agents show|create`, `org email`, and `auth approve|profile|password`. Against a remote target they stop with "This manages a local daemon" ([#2405](https://github.com/Signet-AI/signetai/issues/2405)). `org remote-features allow|deny` reach a remote daemon, but it refuses them with `host_operation_local_only`; run them on the host.

## Private host socket

On Linux and macOS the daemon listens on a private Unix socket for its own workspace. For a local target the CLI uses that socket when it exists. It does not need a login or API key: a request without a credential acts as the host operator. A request that carries a credential acts as that user instead, and a bad credential is refused rather than falling back to the operator. The CLI sends one over the socket only for `signet export --local`, where an organization owner's session authorizes the [audience-scoped export](/cli/data-portability/). A remote target never uses the socket.

- The socket lives in `$XDG_RUNTIME_DIR/signet/`, or in `$TMPDIR/signet-<uid>/` when `XDG_RUNTIME_DIR` is unset or the path would be too long for a Unix socket. Its file name is derived from the workspace path.
- The CLI uses the socket only if you own it, its mode is `0600`, and its directory is a real directory with mode `0700`. Otherwise the command fails with `local_socket_unsafe`.
- `--socket <path>` selects a socket. If that socket is missing or unsafe, the command fails. It does not fall back to TCP.
- `--no-socket` forces TCP.
- `org convert` and `org password reset` ignore `--socket` and `--no-socket`. They use the default workspace's socket when it exists, and TCP otherwise. ([#2417](https://github.com/Signet-AI/signetai/issues/2417))
- Windows has no socket. `--socket` fails there with `local_socket_unavailable`.

```bash
signet --local daemon status --json
signet --local org remote-features list
signet --local --no-socket daemon status --json
```

`org password reset` and changing remote features need the socket. Over TCP the daemon refuses them with `host_operation_local_only`.

## Output and exit codes

Most organization commands print the daemon's JSON response, indented. With `--json` the JSON is on one line.

| Exit code | Meaning |
|---:|---|
| `0` | The request succeeded. |
| `1` | Validation, network, or server error, including an instance that cannot be reached. |
| `3` | Not signed in, or the session expired (HTTP 401). Run `signet login`. |
| `4` | Permission denied (HTTP 403). |

Errors go to stderr. With `--json`, an error is an object with `error`, `reason`, `status`, and, for a missing permission, `required`.

Commands with `--wait` poll the tracked job for up to 5 minutes. A failed, cancelled, or incomplete job exits `1`. On timeout the job may still be running; check it with `signet org jobs <id>`.

## `signet org convert`

Turns the personal workspace on this machine into an organization, or back. It runs over the private socket. On Windows it uses loopback TCP with the workspace's one-time setup token. See [Set up an organization](/organization/setup/) for what changes.

```bash
signet org convert
printf '%s' "$PW" | signet org convert --password-stdin --non-interactive --org-name "Acme"
signet org convert --status
signet org convert --revert
```

| Option | Default | Meaning |
|---|---|---|
| `--org-name <name>` | prompt, or `<display name>'s Signet` | Organization name. |
| `--username <name>` | prompt, suggested from your OS account | Sign-in name: lowercase letters, numbers, dots, or dashes. |
| `--display-name <name>` | prompt, or the username | How your name appears to others. |
| `--email <email>` | none | Your email. |
| `--password-stdin` | off | Read the new password from stdin. Required with `--non-interactive`. |
| `--harness <specs...>` | harnesses listed in `agent.yaml` | Harnesses to keep connected, as `name` or `name=agent`. |
| `--legacy-keys <action>` | `assign` | `assign` or `revoke` existing API keys. |
| `--host-feature <features...>` | none | Host features to keep available in the dashboard. |
| `--backup-root <path>` | daemon default | Where the daemon writes the snapshot taken before conversion. |
| `--path <path>` | active workspace | Where the CLI keeps conversion state. It does not choose the daemon: the command always talks to the [default workspace's](/configuration/workspace-identity/#workspace-selection) daemon. ([#2418](https://github.com/Signet-AI/signetai/issues/2418)) |
| `--status` | | Show conversion and labeling progress, then exit. |
| `--revert` | | Return to personal mode while you are the only user. |
| `--no-wait` | | Return when the mode switches, without waiting for private labeling. |
| `--json` | | Print the conversion status as JSON. |

What you see:

- The command saves a snapshot and prints its path.
- It stores your login and one connector key per harness, then switches the daemon to organization mode. No restart is needed.
- It waits while your existing memory is labeled private and prints progress per agent.
- If it is interrupted, run it again to continue. If labeling failed, running it again retries the failed agents.
- `--json` output includes `labeling.pending`, `labeling.failed`, `labeling.complete`, and `labeling.errors`.

Harness names for `--harness`: `claude-code` (or `claude`), `codex`, `opencode`, `pi`, `oh-my-pi`, `hermes` (or `hermes-agent`), `openclaw`, `kimi`, `muse-code`, `forge`, `gemini`.

When a harness is bound to one agent, its key is stored under the harness name, so the harness uses it without `signet connect`. When one harness is bound to several agents, only the `default` agent's key uses the plain name. The others are stored as `<harness>.<agent>`, and harnesses do not read those yet.

## `signet org password reset`

Resets your password on the host when you are the organization's only user.

```bash
signet org password reset
printf '%s' "$PW" | signet org password reset --password-stdin --non-interactive
```

| Option | Meaning |
|---|---|
| `--password-stdin` | Read the new password from stdin. Required with `--non-interactive`. |
| `--json` | Print the result as JSON. |

- It works only over the private socket, as your OS user. Over TCP it fails with `host_operation_local_only`.
- It fails with `password_reset_requires_single_user` once a second account exists. Ask another administrator to reset it.
- It signs out all of your sessions: browsers, CLI, and desktop. API and connector keys keep working. Revoke them with `signet api-key revoke` if they may be exposed.
- The audit log records `user.password_reset`.

## `signet org users`

| Command | What it does |
|---|---|
| `signet org users list` | List people. |
| `signet org users invite [--email <email>] [--role <role>] [--team <ids...>]` | Create an invitation. `--role` is `admin`, `operator`, `member` (default), or `readonly`. The invitation expires after 7 days. |
| `signet org users invites` | List invitations. |
| `signet org users uninvite <invite>` | Revoke an invitation. |
| `signet org users role <user> <role>` | Change a person's role. |
| `signet org users deactivate <user>` | Plan or run offboarding. See below. |
| `signet org users reactivate <user>` | Reactivate a deactivated person. |

`deactivate` options:

| Option | Default | Meaning |
|---|---|---|
| `--mode <mode>` | `keep` | `keep`, `transfer`, or `purge` the person's agents. |
| `--transfer-to <user>` | | New owner when `--mode transfer`. |
| `--confirm` | off | Run the plan. Without it, the command only shows the plan. |
| `--wait` | off | Wait for the tracked job. |

```bash
signet org users deactivate usr_bob --mode transfer --transfer-to usr_alice
signet org users deactivate usr_bob --mode transfer --transfer-to usr_alice --confirm --wait
```

## `signet org teams`

| Command | What it does |
|---|---|
| `signet org teams list` | List teams. |
| `signet org teams create <name> [--description <text>]` | Create a team. |
| `signet org teams show <team>` | Show one team. |
| `signet org teams rename <team> <name>` | Rename a team. |
| `signet org teams delete <team>` | Delete a team. |
| `signet org teams add <team> <user> [--role <role>]` | Add a person. `--role` defaults to `member`. |
| `signet org teams remove <team> <user>` | Remove a person. |

## `signet org agents`

| Command | What it does |
|---|---|
| `signet org agents list` | List the agents you can see. |
| `signet org agents show <agent>` | Show who can use an agent, and why. |
| `signet org agents create <name>` | Create an agent. Pass exactly one of the options below. |

| `create` option | Creates |
|---|---|
| `--everyone` | An agent every active person uses. |
| `--team <id>` | A team agent for an existing team. |
| `--new-team <name>` | A new team and its team agent. |
| `--personal` | A personal agent for you. |

```bash
signet org agents create "Support bot" --everyone
signet org agents create "Payments bot" --team grp_platform
signet org agents create "Research assistant" --new-team Research
```

## `signet org access`

| Command | What it does |
|---|---|
| `signet org access <user>` | Everything a person can reach, and why. |
| `signet org access explain <user> <agent>` | Why a person can or cannot use one agent. |
| `signet org access grant <user> <agent>` | Add the person to the agent's team. |
| `signet org access revoke <user> <agent>` | Remove the person from the agent's team. |

`grant` and `revoke` work only on team agents, because a team agent's access comes from its team. The reply names the team and the other agents the change affects. The organization agent and agents for everyone already reach every active person; `grant` returns `409 everyone_has_access`.

## `signet org invites`

| Command | What it does |
|---|---|
| `signet org invites list` | List pending invitations. |
| `signet org invites revoke <id>` | Revoke an invitation. |
| `signet org invites resend <id>` | Email a new link and print one to copy. Earlier links stop working. Needs email set up (`email_not_configured`) and a public URL (`public_url_required`). |
| `signet org invites link <id>` | Print a new link to copy without sending email. The previous copied link stops working. |

## `signet org email`

Sends invitations and password reset links through SMTP.

| Command | What it does |
|---|---|
| `signet org email show` | Show the email settings. The password is never shown. |
| `signet org email set` | Save SMTP settings from a provider preset. |
| `signet org email test` | Send a test email to your own address. On failure it prints the server's answer. |
| `signet org email disable` | Stop sending email, cancel queued messages, and remove the stored password. |

`set` options:

| Option | Meaning |
|---|---|
| `--preset <id>` | `resend`, `postmark`, `ses`, `mailgun`, `google`, `fastmail`, or `other`. Required the first time. |
| `--from <address>` | Sender address. Required the first time. |
| `--from-name <name>` | Sender name. Default `Signet`. |
| `--reply-to <address>` | Reply-to address. |
| `--host <host>`, `--port <port>`, `--security <mode>` | Override the preset. `--security` is `tls`, `starttls`, or `none`; `none` is allowed only to a server on this machine. |
| `--username <name>` / `--no-username` | SMTP username, or send without signing in. |
| `--password-stdin` | Read the password or API key from stdin. |
| `--change-password` | Prompt for a new password or API key. |
| `--password-reset <on\|off>` | Let people reset a forgotten password by email. |
| `--non-interactive` | Never prompt. A password must then come from `--password-stdin`. |

The command asks for the password when none is stored, when you change the host, port, security, or username, or with `--change-password`. Otherwise it keeps the stored password. The password is kept in Signet Secrets.

```bash
signet org email set --preset resend --from signet@example.com
signet org email test
```

## `signet org settings`

```bash
signet org settings show
signet org settings set --session-ttl 86400 --password-login on
```

| `set` option | Meaning |
|---|---|
| `--name <name>` | Organization name. |
| `--audit-retention-days <days>` | Days to keep audit events. |
| `--session-ttl <seconds>` | Browser session lifetime. |
| `--connector-key-ttl <seconds>` | Connector key lifetime. |
| `--password-login <on\|off>` | Allow username and password sign-in. |
| `--require-sso <on\|off>` | Require single sign-on. |

Pass at least one option. Numbers must be whole numbers.

## `signet org keys`

Every API and connector key in the organization.

| Command | What it does |
|---|---|
| `signet org keys list [--user <id>] [--kind <kind>]` | List keys, optionally for one owner or kind. |
| `signet org keys revoke <ids...> [--wait]` | Revoke keys as a tracked job. |
| `signet org keys assign <id> <user>` | Give a key to a person. |

## `signet org jobs`

```bash
signet org jobs          # list tracked jobs
signet org jobs <id>     # one job
```

Long operations such as offboarding, key revocation, classification, and purges run as tracked jobs.

## `signet org upgrade`

Reviews and runs the upgrade of a legacy team workspace into an organization. See [Set up an organization](/organization/setup/).

| Command | What it does |
|---|---|
| `signet org upgrade status [job]` | Show the current upgrade, or one job. |
| `signet org upgrade preview --plan <file>` | Preview an upgrade plan (JSON file). |
| `signet org upgrade revise <job> --revision <r> --plan <file>` | Replace the plan. |
| `signet org upgrade confirm <job> --revision <r>` | Run the plan you reviewed. |
| `signet org upgrade cancel <job> --revision <r>` | Cancel it. |
| `signet org upgrade resume <job> --revision <r>` | Resume it. |

`--revision` is the revision you reviewed. It prevents running a plan that changed after you looked at it.

## `signet org remote-features`

Some host features can be used from the dashboard on another device only if the host allows them.

```bash
signet org remote-features list
signet --local org remote-features allow git.sync
signet --local org remote-features deny git.sync
```

- `list` works for administrators, remotely or on the host.
- `allow` and `deny` work only over the private socket on the host. Over TCP they fail with `host_operation_local_only`.
- The change is recorded in the audit log with your OS user, and it survives restarts.
- Features: `sources.github`, `sources.filesystem`, `sources.discord`, `git.sync`, `plugins.manage`, `secrets.providers`, `inference.local`, `harness.repair`, `config.apply`, `skills.manage`, `graphiq.manage`, `daemon.update`.

See [Administration](/organization/administration/) for what each feature allows.

## `signet audit`

```bash
signet audit
signet audit --actor usr_bob --since 2026-12-01T00:00:00Z
signet audit --export > audit.ndjson
```

| Option | Meaning |
|---|---|
| `--actor <id>` | Only events by this person. |
| `--action <action>` | Only this action, for example `user.password_reset`. |
| `--since <iso>` | Only events at or after this UTC time. |
| `--export` | Print every matching event as newline-delimited JSON. |

Without `--export` or `--json`, each event prints as its time, action, and who it is attributed to.

## `signet classification`

Classifications limit content to an audience. See [Classifications](/classifications/).

| Command | What it does |
|---|---|
| `signet classification list` | List classifications. |
| `signet classification create <name> [--audience <principals...>]` | Create one. |
| `signet classification audience <id> --audience <principals...>` | Replace its audience. |

An audience entry is `user:<id>` or `group:<id>`.

## `signet classify`

Applies a classification to one item.

```bash
signet classify memory:mem_123 --agent agent-123 --as "Legal"
signet classify session:abc --as cls_legal --agent agent-123 --wait
```

| Option | Meaning |
|---|---|
| `<target>` | `memory:<id>`, `session:<key>`, `source:<id>`, or `agent:<id>`. |
| `--as <classification>` | Classification name or ID. Required. |
| `--agent <id>` | Agent that owns the target. The server refuses the request without it, including for `agent:<id>` targets. |
| `--wait` | Wait for the job to finish. |

The command prints the impact preview, then submits the classification right away. It does not ask for confirmation.

## `signet agent`

Manages agents. On a personal workspace it edits the local roster in `agent.yaml` and the daemon. Against a signed-in organization it calls the organization's agent routes.

| Command | Personal workspace | Organization |
|---|---|---|
| `signet agent list` | Roster table. Reads `agent.yaml` if the daemon is offline. | JSON list of agents you can see. |
| `signet agent add <name>` | Creates `agents/<name>/` and a roster entry. | Creates a personal agent, or a team agent with `--team <id>`. |
| `signet agent info <name>` | Read policy, memory count, and identity files. | Agent details. |
| `signet agent show <name>` | Read policy and effective scope from the daemon. | Agent details. |
| `signet agent set <name>` | Change the read policy (`--memory`, `--group`). | Rename with `--name`. Read policies do not apply; use classifications. |
| `signet agent remove <name>` | Archives memories, keeps files, removes the roster entry. | Archives the agent. |
| `signet agent purge <name>` | Deletes the agent, its memories, and its directory after a `[y/N]` prompt. | Purges an archived agent's evidence. Requires `--confirm` or `--force`. |
| `signet agent use <name>` | Not available. | Makes it your default agent for reads. |
| `signet agent transfer <name> --user <id>\|--team <id>` | Not available. | Gives the agent to a person or a team. |

Options:

| Option | Command | Meaning |
|---|---|---|
| `--memory <policy>` | `add`, `set` | `isolated` (default for `add`), `shared`, or `group`. |
| `--group <group>` | `add`, `set` | Policy group. Required with `--memory group`. |
| `--team <id>` | `add` | Organization team that owns the agent. |
| `--name <name>` | `set` | New name for an organization agent. |
| `--force` | `purge` | Skip the prompt. |
| `--confirm` | `purge` | Confirm the purge. Required with `--non-interactive` (or use `--force`). |
| `--wait` | `purge` | Wait for an organization purge to finish. |

Local agent names use lowercase letters, numbers, and hyphens. `default` is reserved and cannot be removed or purged.

## `signet auth`

Account commands for organization members. To sign in and out, see [`signet login`](/cli/integrations-security/#login-and-session-management).

| Command | What it does |
|---|---|
| `signet auth devices` | List your devices. |
| `signet auth devices rename <id> <name>` | Rename a device. |
| `signet auth devices revoke <id>` | Revoke a device. |
| `signet auth sessions` | List your sessions. |
| `signet auth sessions revoke <id>` | Revoke a session. |
| `signet auth approve <code> [--deny]` | Approve or deny a sign-in code shown on another device. |
| `signet auth profile [--display-name <name>]` | Show your profile, or change your display name. |
| `signet auth password` | Change your password. |
| `signet auth sso set` | Configure single sign-on (administrators). |

All of them accept `--url` and `--json`.

### `signet auth password`

Prompts for your current password and a new one of 12 or more characters. In scripts, pass `--password-stdin` with the current password on the first line and the new one on the second. Without a terminal, `--password-stdin` is required.

It signs out your other sessions on every device and keeps the one that made the change. API keys keep working; manage them with `signet api-key list` and `signet api-key revoke`.

### `signet auth sso set`

```bash
signet auth sso set --issuer https://id.example.com --client-id signet
printf '%s' "$SECRET" | signet auth sso set --issuer https://id.example.com --client-id signet --client-secret-stdin
```

| Option | Meaning |
|---|---|
| `--issuer <url>` | OIDC issuer. Required. |
| `--client-id <id>` | OIDC client ID. Required. |
| `--client-secret-ref <name>` | Name of the secret in Signet Secrets that holds the client secret. Default `SIGNET_OIDC_CLIENT_SECRET`. |
| `--client-secret-stdin` | Read the client secret from stdin instead. Cannot be combined with `--client-secret-ref`. |

The client secret never goes on the command line. `--client-secret-ref` and `--client-secret-stdin` are mutually exclusive.

The command has no option for allowed email domains and saves none. Until you add domains in **Settings → Security** in the dashboard, every SSO sign-in is refused ([#2401](https://github.com/Signet-AI/signetai/issues/2401)). See [People and access](/organization/people/) for the full SSO setup.

## Organization behavior of other commands

Some commands change behavior against a remote organization. Each is documented on its own page.

| Command | Organization behavior | Page |
|---|---|---|
| `signet doctor` | Runs organization checks. Exits `2` when it finds problems. | [Runtime operations](/cli/operations/#signet-doctor) |
| `signet logs`, `signet daemon logs` | Reads organization logs. `--json` prints one JSON snapshot; with `--follow`, it prints NDJSON. | [Runtime operations](/cli/operations/#signet-daemon-logs) |
| `signet restart`, `signet daemon restart` | Asks a supervised daemon to restart. `--wait` waits for it. | [Runtime operations](/cli/operations/#signet-daemon-restart) |
| `signet pause`, `signet resume` | Pauses or resumes the instance's extraction workers. | [Runtime operations](/cli/operations/#signet-daemon-pause-and-resume) |
| `signet repair queue ...` | Runs as a tracked job. `--wait` waits for it. | [Runtime operations](/cli/operations/#signet-repair-queue) |
| `signet embed audit`, `signet embed backfill` | Run as tracked jobs. `--wait` waits for them. | [Data and portability](/cli/data-portability/#audit-embedding-coverage) |
| `signet export bundle` | Exports organization evidence. | [Data and portability](/cli/data-portability/#export-and-import-a-portable-bundle) |
| `signet import` | Imports source evidence. Requires `--agent`. | [Data and portability](/cli/data-portability/#export-and-import-a-portable-bundle) |
