---
title: "Integrations and security commands"
description: "Sign in, enable remote access, connect harnesses, run hooks, and manage secrets, skills, Git sync, API keys, and sources."
---

Organization administration (`signet org`, `signet auth`, `signet agent`) is in [Organization commands](/cli/organization/).

## Login and session management

```bash
signet login --url https://signet.example.com
signet login --url https://signet.example.com --device-code
signet whoami --json
signet logout
signet logout --all
```

| Command | What it does |
|---|---|
| `signet login [--url <url>]` | Sign in to an organization through the browser. |
| `signet logout [--all]` | Sign out. `--all` ends all your sessions. |
| `signet whoami` | Show your identity, the target URL, and where the credential came from. |

All three accept `--url` and `--json`.

`signet login`:

- Prints an approval URL and a code, and opens the URL in your browser. `--device-code` prints them without opening a browser.
- Gives you 10 minutes to approve.
- Remembers the URL as your default target.
- Offers to connect the harnesses it finds on this machine.
- Refuses `--non-interactive`. In scripts, provide a credential through the environment instead. See [Environment variables](/configuration/environment/).

`signet logout` always clears the local sign-in, and tells you if the server did not confirm the sign-out.

A personal workspace needs no login. To manage devices, sessions, and your password, see [`signet auth`](/cli/organization/#signet-auth).

## `signet remote`

Makes this Signet reachable from your other devices over HTTPS. Run it on the machine that hosts Signet. It needs no login.

```bash
signet remote enable
signet remote enable --public-url https://signet.example.com
signet remote status
signet remote disable
```

| Command | What it does |
|---|---|
| `signet remote enable` | Share this Signet with `tailscale serve`, or through your own HTTPS proxy with `--public-url`. Prints the `signet setup --join` command for your other devices. |
| `signet remote status` | Show whether remote access is on. |
| `signet remote disable` | Turn remote access off and undo what `enable` set up. |

`enable` options:

| Option | Meaning |
|---|---|
| `--public-url <url>` | Use your HTTPS reverse proxy instead of `tailscale serve`. |
| `--yes` | On a personal workspace, convert it to an organization first without asking. |
| `--password-stdin` | When converting without a terminal, read the new password from stdin. Required in that case. |
| `--org-name <name>`, `--username <name>` | Passed to the conversion. |
| `--json` | Print the result as JSON. |

What `enable` does:

1. On a personal workspace, it offers to run [`signet org convert`](/cli/organization/#signet-org-convert) first. Without a terminal, pass `--yes --password-stdin`.
2. With Tailscale, it shares the daemon through `tailscale serve` on port 443.
3. It checks the HTTPS URL before it reports success. If the check fails, it undoes its remote-access changes but keeps the conversion from step 1; undo that with `signet org convert --revert`. If it fails with `remote_enable_rollback_failed`, run `signet remote disable`, then check `signet remote status`.

It refuses while Tailscale Funnel forwards to Signet, and it never replaces another app's serve handler.

| Exit code | Meaning |
|---:|---|
| `0` | Done. |
| `1` | Other failure, including a `SIGNET_DAEMON_URL` that is not this machine. |
| `2` | Convert the workspace first, or finish `signet setup --host`; or a password is required. |
| `3` | Not signed in (HTTP 401). |
| `4` | The daemon refused a caller that is not on the host (`host_operation_local_only`). |

See [Remote connectors](/remote-connectors/) for connecting the other devices.

## `signet connect`, `signet disconnect`, and `signet connector`

```bash
signet connect codex
signet connect codex --agent "Support bot"
signet connect hermes-agent --profile work
signet connector list --json
signet connector rotate codex
signet connector doctor --json
signet disconnect codex
```

| Command | What it does |
|---|---|
| `signet connect <harness>` | Install the harness integration and, for an organization, its key. |
| `signet connector install <harness>` | Same as `connect`. |
| `signet connector rotate <harness>` | Replace the harness key, then request revocation of the old key. |
| `signet disconnect <harness>` | Remove the integration and its stored credential, then request revocation of the key. |
| `signet connector list [--json]` | List connected harnesses with key validity, expiry, and last use. |
| `signet connector doctor [--json]` | Check keys, key files, harness config, and pending session uploads. |
| `signet connector mcp <harness>` | Run the MCP server for a harness using its stored key. Harness configs call this. |

Options for `connect`, `install`, `rotate`, and `disconnect`:

| Option | Meaning |
|---|---|
| `--url <url>` | Instance URL. |
| `--agent <id-or-name>` | Agent the harness uses. Default: your own agent. `--agent-id` is an older spelling. |
| `--profile <name>` | Hermes Agent profile. |
| `--path <path>` | Workspace path. |
| `--api-key-stdin` | Read an existing connector key from piped stdin. It must be a connector key for this harness. |
| `--json` | Print JSON. |
| `--purge-outbox` | `disconnect` only. Also delete session evidence still waiting to upload. |

Against an organization, run `signet login` before `connect`. The connector key it issues is bound to one agent. If several agents share the name you pass to `--agent`, the command lists their IDs and changes nothing.

The output of `connect`, `rotate`, and `disconnect` includes a `revocation` field: `revoked`, `pending`, or `none`. If it is `pending`, run `signet connector doctor` to retry. If a rotated key could not be installed, run `signet connect` again. Never put a key on the command line or in harness settings.

See [Remote connectors](/remote-connectors/) for supported harnesses and recovery.

## `signet hook`

Harness integrations call these commands. You rarely run them yourself.

| Command | What it does |
|---|---|
| `signet hook session-start` | Return identity and memories for a new session. |
| `signet hook user-prompt-submit` | Return memories relevant to a prompt. |
| `signet hook notifications` | Return pending messages from other agents. See [Cross-agent notifications](/hooks/#cross-agent-notifications). |
| `signet hook wake` | Wait for a direct message and wake the session. See [Direct message wake](/hooks/#direct-message-wake). |
| `signet hook stop` | Record the reply that ends a turn. |
| `signet hook session-end` | Close the session and queue its transcript for Dreaming. |
| `signet hook pre-compaction` | Return summary instructions before the harness compacts the session. |
| `signet hook compaction-complete` | Save the summary after compaction. |
| `signet hook synthesis` | Print the rendered `MEMORY.md` without writing it. To run Dreaming, use [`signet dream trigger`](/cli/knowledge/#signet-dream). |
| `signet hook remember`, `signet hook recall` | Save or recall memories from a JSON payload on stdin, for older integrations. |

Most subcommands require `-H, --harness <harness>`, for example `claude-code`, `opencode`, or `openclaw`. The CLI uses that harness's stored target and key; hooks never take a key on the command line.

Other options:

| Option | Commands | Meaning |
|---|---|---|
| `--project <project>` | `session-start`, `user-prompt-submit`, `notifications`, `wake`, `pre-compaction`, `compaction-complete` | Project path. |
| `--agent-id <id>` | `session-start`, `notifications`, `wake`, `pre-compaction`, `compaction-complete` | Agent ID. |
| `--context <context>` | `session-start` | Extra context. |
| `--codex-json` | `session-start`, `user-prompt-submit`, `notifications` | Print Codex hook JSON. |
| `--hook <hook>`, `--hook-json` | `notifications` | Native hook name; print native hook JSON. |
| `--max-wait-seconds <n>`, `--no-wait`, `--hook-json` | `wake` | Seconds to wait (default 3300); try once; print Codex Stop hook JSON. |
| `--message-count <count>` | `pre-compaction` | Messages in the session. |
| `-s, --summary <summary>`, `--session-key <key>` | `compaction-complete` | Summary text and session key. |
| `--json` | most | Print JSON. On `signet hook` itself, print failures as JSON. |

Hooks read the harness payload from stdin. When the daemon is down or slow, most hooks exit `0` so the harness keeps working. Session-end evidence stays on this machine until it can be delivered. See [Exit codes](/cli/environment/#exit-codes).

## `signet sync`

```bash
signet sync
```

Reinstalls built-in hooks, extensions, templates, and skills into the workspace, and re-registers hooks for the harnesses listed in `agent.yaml`. Run it after an upgrade if skills or hooks look stale.

## `signet secret`

Manages encrypted [secrets](/secrets/). Values are never printed.

| Command | What it does |
|---|---|
| `signet secret put <name> [value]` | Store a secret. Prompts when the value is omitted. |
| `signet secret list` | List secret names. |
| `signet secret get <name>` | Explain how to use a secret. It does not print the value. |
| `signet secret has <name>` | Exit `0` if it exists, `1` if not. |
| `signet secret delete <name>` | Delete a secret. |
| `signet secret exec -s <name> [-s <name>...] <command...>` | Run a command with secrets as environment variables. |
| `signet secret exec-status <jobId>` | Check a queued `exec` job. Needs the daemon. |

`exec`:

- Put `-s, --secret` options before the command.
- Read secrets from the environment inside the command. `$VAR` in the command line is not expanded.
- `--timeout <seconds>` stops the command after that time. Default 300.
- With the daemon running, the job is queued and the command prints its ID. Without the daemon, it runs directly and exits with the command's exit code.

The other local secret commands also work without the daemon. Against a signed-in organization, `put`, `list`, `delete`, `get`, and `has` act on the organization.

### 1Password

`signet secret op` is an alias for `signet secret onepassword`. These commands need the daemon.

| Command | What it does |
|---|---|
| `signet secret onepassword connect [token]` | Save a service account token. Prompts if omitted. |
| `signet secret onepassword status` | Show the connection and vault access. |
| `signet secret onepassword vaults` | List vaults. |
| `signet secret onepassword import` | Copy password fields into Signet secrets. |
| `signet secret onepassword disconnect` | Remove the stored token. |

`import` options: `-v, --vault <vault>` (ID or exact name, repeatable), `--prefix <prefix>` (default `OP`), `--overwrite`, and `--token <token>` to use a token once without saving it.

### Bitwarden

`signet secret bw` is an alias for `signet secret bitwarden`.

| Command | What it does |
|---|---|
| `signet secret bitwarden connect` | Connect with a `bw unlock --raw` session token. |
| `signet secret bitwarden status` | Show the connection and the active provider. |
| `signet secret bitwarden use <local\|bitwarden>` | Switch the active secret provider. |
| `signet secret bitwarden folders` | List folders. |
| `signet secret bitwarden migrate` | Copy local secrets into Bitwarden. A dry run unless you pass `--write`. |
| `signet secret bitwarden disconnect` | Disconnect and go back to local storage. |

`connect` options: `--activate` (use Bitwarden right away), `--folder <folderId>`, and `--session-stdin` (read the session token from stdin). `migrate` options: `--write`, `--delete-local` (remove local copies after a successful copy), `--overwrite`, and `--folder <folderId>`.

## `signet skill`

Manages agent [skills](/skills/). Skills are installed in `$SIGNET_WORKSPACE/skills/`.

| Command | What it does |
|---|---|
| `signet skill list` | List installed skills. |
| `signet skill install <name>` | Install a skill, for example `browser-use` or `owner/repo`. |
| `signet skill uninstall <name>` | Remove a skill. `remove` is an alias. |
| `signet skill search <query>` | Search for skills. |
| `signet skill show <name>` | Print an installed skill's `SKILL.md`. |

## `signet git`

Syncs the workspace with a Git remote. SSH remotes use your SSH keys, and HTTPS remotes use your Git credential helper. For GitHub, Signet can also use a `GITHUB_TOKEN` secret (`signet secret put GITHUB_TOKEN`) or your `gh auth login` token.

| Command | What it does |
|---|---|
| `signet git status` | Show Git state, sync state, and whether a token is set. |
| `signet git sync` | Pull, then push. |
| `signet git pull` | Pull. |
| `signet git push` | Push. |
| `signet git enable [-i, --interval <seconds>]` | Let the daemon sync on a timer. Default 300 seconds. |
| `signet git disable` | Stop timed sync. |

## `signet api-key`

| Command | What it does |
|---|---|
| `signet api-key create --name <name>` | Create a key. The secret is shown once. |
| `signet api-key list [--all]` | List keys without their secrets. `--all` lists everyone's keys (administrators). |
| `signet api-key revoke <id-or-prefix>` | Revoke a key. |

All three accept `--json`.

`create` on a personal workspace:

| Option | Default | Meaning |
|---|---|---|
| `--role <role>` | `agent` | `admin`, `operator`, `agent`, or `readonly`. |
| `--connector <connector>` | | Harness the key is for, such as `pi` or `codex`. |
| `--agent-id <id>` | | Limit the key to one agent. |
| `--expires-at <iso>` | none | Expiry time. |

`create` against a signed-in organization:

| Option | Default | Meaning |
|---|---|---|
| `--agent <id>` | | Make a key for a shared agent. You must be its team owner or an administrator. |
| `--permission <permissions...>` | your permissions | Limit what the key can do. |
| `--expires-at <iso>` | 30 days from now | Expiry time. |

To connect a harness, use `signet connect` instead. It issues a key bound to the harness and your device. Revoke an exposed key before you reconnect; deleting it from a config file does not revoke it. See [Authentication](/auth/).

## `signet sources`

Adds read-only knowledge sources that recall can search. See [Sources](/sources/).

| Command | What it does |
|---|---|
| `signet sources list [--json]` | List sources. |
| `signet sources add obsidian <path>` | Index an Obsidian vault. |
| `signet sources add github --repo <owner/repo> --resource-type <type>` | Index GitHub issues, pull requests, discussions, and docs. Both options are required. |
| `signet sources add notion --token-ref <secret>` | Index Notion pages shared with an integration. `--token-ref` is required. |
| `signet sources add discord` | Index Discord servers, or the local Discord Desktop cache. |
| `signet sources remove <sourceId>` | Disconnect a source and delete its data. `disconnect` is an alias. Run it while the daemon is up. See [Removing a source](/sources/#removing-a-source). |
| `signet sources snapshot export <sourceId> [--out <path>]` | Export a source's data as JSON. |
| `signet sources snapshot import <sourceId> <file>` | Import a snapshot into an existing source. |
| `signet sources import <files...>` | Import transcript files. See [Data and portability](/cli/data-portability/#import-exported-transcripts). |
| `signet sources imports ...` | Check and control transcript imports. Same page. |

`add github`, `add notion`, and `add discord` need the daemon to index the source. If it is not running, the CLI only saves the settings; start the daemon and run the same command again.

Running `add` again for the same source updates it. For GitHub and Discord, pass your filters again, because options with a default go back to it when you leave them out.

`add obsidian` options: `--name <name>`, and `--exclude <glob>` (repeatable; dot-folders and Obsidian internals are already skipped).

`add github` options:

| Option | Default | Meaning |
|---|---|---|
| `--repo <owner/repo>` | | Required. Repository, or `owner/*`. Repeatable. |
| `--token-ref <secret>` | | Secret that holds a GitHub token. |
| `--resource-type <type>` | | Required. `issues`, `pulls`, `discussions`, or `docs`. Repeatable. |
| `--state <state>` | `all` | `open`, `closed`, or `all`. |
| `--label <label>` | | Only these labels. Repeatable. |
| `--doc-path <path>` | | Markdown paths or globs. Repeatable. |
| `--no-include-comments` | | Skip comments. |
| `--max-items <count>` | | Most items per repository. |
| `--name <name>` | | Display name. |

`add notion` options: `--token-ref <secret>` (required), `--max-pages <count>` (most recently edited first), and `--name <name>`.

`add discord` options:

| Option | Default | Meaning |
|---|---|---|
| `--mode <mode>` | `rest` | `rest`, `gateway-tail`, or `desktop-cache`. |
| `--guild <id>` | | Server ID. Repeatable. Required for `rest` and `gateway-tail`. |
| `--token-ref <secret>` | | Secret that holds the bot token. |
| `--desktop-cache-path <path>` | | Discord Desktop data directory for `desktop-cache`. |
| `--full-cache` | | Scan every cache file in `desktop-cache` mode. |
| `--channel <id-or-name>` | | Only these channels. Repeatable. |
| `--max-messages <count>` | | Most messages per channel per sync. |
| `--since <iso-date>` | | Oldest message to read. |
| `--no-threads`, `--no-archived-threads` | | Skip threads, or only archived ones. |
| `--include-private-archived-threads` | | Also read private archived threads. |
| `--no-members`, `--no-thread-members` | | Skip member lists. |
| `--no-attachments`, `--no-embeds`, `--no-polls` | | Skip that metadata. |
| `--attachment-text`, `--max-attachment-text-bytes <bytes>` | | Read text attachments, up to a size. |
| `--name <name>` | | Display name. |

`snapshot export` and `snapshot import` accept `--include-local-discord` to include local Discord Desktop cache data.
