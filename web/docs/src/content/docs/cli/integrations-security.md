---
title: "Integrations and security commands"
description: "Manage sync, secrets, skills, Git, API keys, connectors, and hooks."
---

## `signet sync`

Sync hooks, extensions, built-in template files, and skills to your `$SIGNET_WORKSPACE/` directory,
and re-register hooks for the active harnesses listed in `agent.yaml`. Run this after an
upgrade if built-in skills appear stale or hooks need updating. If OpenClaw is still configured on
the legacy Signet hook path, `signet sync` now migrates it to the plugin
runtime path automatically so full lifecycle capture resumes.
The command may report installed harnesses it detects on disk, but inactive
harnesses are not modified.

```bash
signet sync
```

---

## `signet secret`

Manage encrypted [Secrets](/secrets/). Local secret operations prefer the daemon
and native keyring when available, then use the shared encrypted store directly
when the daemon or keyring is unavailable. This keeps local exec usable in
headless cron and systemd sessions without bypassing locked or corrupt keyrings.
1Password, Bitwarden, and daemon queue-status operations require the daemon.

```bash
signet secret put OPENAI_API_KEY
signet secret put GITHUB_TOKEN ghp_...   # value inline
signet secret list
signet secret delete GITHUB_TOKEN
signet secret has OPENAI_API_KEY

# 1Password integration
signet secret onepassword connect
signet secret onepassword status
signet secret onepassword vaults
signet secret onepassword import --vault Engineering --prefix OP
signet secret onepassword disconnect
```

Subcommands:

| Command | Description |
|---------|-------------|
| `signet secret put <name> [value]` | Store a secret; prompts if value omitted |
| `signet secret list` | List all secret names (never values) |
| `signet secret delete <name>` | Delete a secret (prompts for confirmation) |
| `signet secret has <name>` | Check existence; exits 0 if found, 1 if not |
| `signet secret exec --secret <name> <command>` | Inject selected local secrets and run a command; synchronous without the daemon, queued with the daemon |
| `signet secret exec-status <job-id>` | Check an asynchronous daemon secret exec job; daemon required |
| `signet secret onepassword connect [token]` | Save/validate a 1Password service account token |
| `signet secret onepassword status` | Show 1Password connection and vault access status |
| `signet secret onepassword vaults` | List accessible 1Password vaults |
| `signet secret onepassword import` | Import password-like fields from 1Password into Signet secrets |
| `signet secret onepassword disconnect` | Remove stored 1Password service account token |

A `GITHUB_TOKEN` secret is used by `signet git` to authenticate pushes to
a remote repository.

---

## `signet skill`

Manage agent [Skills](/skills/) from the GitHub-based registry. Skills are installed
to `$SIGNET_WORKSPACE/skills/` and symlinked into [harness](/harnesses/) config directories.

```bash
signet skill list
signet skill install browser-use
signet skill uninstall weather
signet skill search github
signet skill show <name>
```

Subcommands:

| Command | Description |
|---------|-------------|
| `signet skill list` | List installed skills |
| `signet skill install <name>` | Install a skill from the registry |
| `signet skill uninstall <name>` | Remove an installed skill |
| `signet skill search <query>` | Search the GitHub skills registry |
| `signet skill show <name>` | Show skill details |

Registry search queries GitHub for repositories tagged `agent-skill` or
containing a `SKILL.md` file. Unauthenticated searches are limited to
10 requests per minute.

---

## `signet git`

Git sync management for the `$SIGNET_WORKSPACE` directory. A `GITHUB_TOKEN`
secret must be set for push operations.

```bash
signet git status
signet git sync
signet git pull
signet git push
signet git enable
signet git enable --interval 600
signet git disable
```

Subcommands:

| Command | Description |
|---------|-------------|
| `signet git status` | Show git status, sync state, and token presence |
| `signet git sync` | Pull remote changes then push |
| `signet git pull` | Pull changes from remote |
| `signet git push` | Push commits to remote |
| `signet git enable` | Enable daemon auto-sync |
| `signet git disable` | Disable daemon auto-sync |

`signet git enable` options:

| Option | Description |
|--------|-------------|
| `-i, --interval <seconds>` | Sync interval in seconds (default: 300) |

---

## `signet api-key`

The legacy key-management commands are for local-daemon maintenance, not team
harness enrollment. Use `signet login` and `signet connect <harness>` for a team
instance so its daemon issues a user-session-bound connector key. Do not copy a
key into harness settings or an environment assignment.

Revoke exposed legacy keys before reconnecting. Removing a key from a local
configuration file does not revoke it on the server. See
[Remote Harness Connectors](/remote-connectors/) for enrollment and recovery.

---

## Login and session management

```bash
signet login --url https://signet.example.com
signet login --url https://signet.example.com --device-code
signet whoami --json
signet auth devices
signet auth sessions
signet auth devices revoke <id>
signet auth sessions revoke <id>
signet logout
signet logout --all
```

Login opens a browser approval page and prints its user code. `--device-code`
prints the URL without opening a browser. The login store saves the refresh
credential privately; it is never printed. `whoami` reports identity, target URL,
and credential source, not credential contents. Local mode needs no login.

## `signet remote`

```bash
signet remote enable
signet remote enable --public-url https://signet.example.com
signet remote disable
```

Run these on the machine that hosts Signet, after `signet login --url http://127.0.0.1:3850`. `enable` requires a claimed instance; on a personal workspace in local mode it first offers to run `signet org convert` (`--yes` skips the question; without a terminal it also needs `--password-stdin`, and `--org-name` and `--username` pass through), then repeats its own claimed-instance and sign-in checks before enabling. Declined, or non-interactive without `--yes`, it changes nothing, prints `signet org convert`, and exits 2. It then adds a `tailscale serve --bg --https=443 http://127.0.0.1:<port>` handler (never Funnel, and never over another app's handler), sets `auth.trustedProxies` to loopback, verifies the HTTPS URL with a one-time nonce, and prints the `signet setup --join` command for your other device. `--public-url` skips Tailscale and verifies your own HTTPS reverse proxy instead. `enable` is refused while Funnel, or another serve entry on any port, already forwards to Signet, and it changes nothing unless the HTTPS check passes. `disable` removes only Signet's serve handler, clears the public URL, and removes the trusted proxies `enable` set. `status` and `disable` also work on a personal workspace in local mode, where they remove anything left over from an earlier organization. Both commands are safe to repeat, and `--json` prints the result. Exit codes: 2 when the workspace must be converted or claimed first, 3 when this machine is not signed in, 1 for any other failure.

## `signet connect`, `signet disconnect`, and `signet connector`

```bash
signet connect codex --agent alice
signet connector install pi
signet connector list --json
signet connector rotate codex
signet connector doctor --json
signet disconnect codex
signet connect hermes-agent --profile work --agent alice
```

`connector install` is the compatibility spelling of `connect`. A team target
requires your signed-in user session. Connect provisions a harness key, stores
it in a private key file, and installs credential-free integration files.
Disconnect revokes that key before removing local integration and registry
state. An unreachable server leaves local state available for retry. Rotation
revokes the previous key before provisioning a replacement; reconnect if the
replacement could not be installed.

Connect, install, rotate, and disconnect accept `--url`, `--agent`, `--profile`
(for Hermes), and `--json`. `--agent-id` is a compatibility spelling of `--agent`.
Against an organization, `--agent` takes an agent ID or the name of an agent you
can use, such as an agent for everyone; without it the key uses your default
agent. When several usable agents share the name, connect lists their IDs and
changes nothing.
When automation supplies a credential, use `--api-key-stdin` with piped input,
never an argv key. Team provisioning still requires a user session, not a
connector key.

List reports validity, expiry, and available last-used metadata. Doctor checks
inline credentials, private-file permissions, credential validity, outbox
pending/quarantine state, and unassigned legacy keys. Unknown or unavailable
checks stay visible. See [Remote Harness Connectors](/remote-connectors/) for
profile isolation, recovery, and the complete supported-harness list.

---

## `signet hook`

Lifecycle hook commands for harness integration. These are called by
connector packages automatically; you rarely need to invoke them directly.

```bash
signet hook session-start --harness claude-code
signet hook user-prompt-submit --harness claude-code
signet hook stop --harness claude-code
signet hook session-end --harness claude-code
signet hook pre-compaction --harness claude-code
signet hook compaction-complete --harness claude-code --summary "..."
signet hook synthesis

```

Subcommands:

| Command | Description |
|---------|-------------|
| `signet hook session-start` | Initialize session, inject context |
| `signet hook user-prompt-submit` | Inject relevant memories for a prompt |
| `signet hook stop` | Record the assistant reply that ends a turn |
| `signet hook session-end` | Close the session and queue transcript capture for Dreaming |
| `signet hook pre-compaction` | Get summary instructions before compaction |
| `signet hook compaction-complete` | Save session summary after compaction |
| `signet hook synthesis` | Render the deterministic memory projection (does not publish `MEMORY.md`) |

API/migration endpoint:

| Endpoint | Description |
|----------|-------------|
| `POST /api/synthesis/trigger` | Run the retained synthesis renderer; it skips `MEMORY.md` publication and does not request Dreaming ([#2349](https://github.com/Signet-AI/signetai/issues/2349)) |

Most subcommands require `-H, --harness <harness>` identifying the calling
platform (e.g. `claude-code`, `opencode`, `openclaw`). The SDK resolves the
registered target and credential for that harness; hook commands do not carry
inline keys. Authentication failures exit `3` for HTTP 401 and `4` for HTTP 403;
`--json` includes the reason.

When hook payloads are provided over stdin, the CLI now prefers canonical
`session_key` / `sessionKey` fields before legacy `session_id` aliases.
`signet hook user-prompt-submit` forwards preferred `userMessage` when it is
provided, while still carrying legacy `userPrompt` compatibility fields.
`signet hook session-end` forwards both stdin `transcript_path` /
`transcriptPath` and inline `transcript` content for lossless capture.
`signet hook stop` writes no stdout, because Claude Code reads Stop hook output
as a decision. Failures are reported on stderr. It reads `last_assistant_message`
and `cwd` from stdin, skips the daemon call when the payload has no session or
no reply, and stops waiting
for the daemon after 10 seconds. On an HTTP 503 it tries again, up to 3 attempts
one second apart, within that limit. It does not retry timeouts or other errors.
`signet hook compaction-complete` also forwards stdin `cwd` as the fallback
`project` scope when transcript persistence has not landed yet.

When the daemon is unavailable, a zero hook exit code is not proof of server
capture. Session-end evidence remains in the durable outbox until delivery can
be retried; authorization failures never silently retarget it to a local daemon.

---
