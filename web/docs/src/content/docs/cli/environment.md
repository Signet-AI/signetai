---
title: "Exit codes and automation"
description: "CLI exit codes and notes for running signet in scripts and CI."
---

For variables, see [Environment variables](/configuration/environment/).

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | The command completed. |
| `1` | A command, validation, request, or daemon error. Also used for unknown commands and invalid options. |
| `2` | Command-specific: see the table below. |
| `3` | Authentication required or expired (`401`); `--json` includes the reason. |
| `4` | Permission denied (`403`); `--json` includes the reason. |
| `5` | The daemon is not running or cannot be reached. Only [some commands](#daemon-not-running) use it; `--json` includes the reason `daemon_unavailable`. |
| `130` | A prompt was closed with Ctrl-C. `--json` includes the reason `canceled`. The telemetry question is the exception: Ctrl-C there means not now. So is the dashboard question at the end of setup: setup is complete, the dashboard is not opened, and the exit code is `0`. |

Commands with their own exit codes:

| Command | Exit codes |
|---|---|
| `signet doctor` | `0` healthy, `2` degraded, `1` unavailable (daemon not running or unhealthy, or workspace files or database missing). Against an organization: `2` when it finds problems |
| `signet route doctor` | `1` when a target is broken or the daemon is unreachable |
| `signet remote` | `2` when the workspace must be converted or set up first, or a password is required; `3` not signed in; `4` refused because the caller is not on the host; `1` other failures |
| `signet secret has <name>` | `0` if the secret exists, `1` if not |
| `signet secret exec` | The exit code of the command it ran. `0` if the job was only queued. `1` if the request failed |
| `signet secret exec-status <id>` | The job's exit code once it has a result, otherwise `0`. `1` if the request failed |
| `signet hook <name>` | `0` when the local daemon cannot be reached, so the harness keeps running; the reason goes to stderr. Nonzero when authorization fails, a remote delivery fails, or the hook options are invalid. `wake`, `remember`, and `recall` differ |

### Daemon not running

These commands exit `5` when the daemon they target cannot be reached, so a script can start it and retry:

- `signet remember`, `signet recall`, and `signet search`
- `signet memory list` and `signet memory show`
- `signet embed audit` and `signet embed backfill`
- `signet knowledge`, every subcommand
- `signet ontology`, every subcommand except `config`
- `signet api-key create`, `list`, and `revoke`
- `signet sources list --json`, `import`, `imports`, `snapshot`, and `remove`

`signet pause`, `resume`, `logs`, and `status` also exit `5` when a daemon you named cannot be reached. For a stopped local workspace they work on its files and exit `0`. A request that a named daemon refuses exits `3` (401) or `4` (403). Other commands that need the daemon exit `1` when it is down.

Against a signed-in organization, `signet api-key` and `signet embed` exit `1` when the instance cannot be reached.

## Automation notes

- Use `--json` where a command supports it, and check both the exit code and the JSON.
- Set `SIGNET_DAEMON_URL` and `SIGNET_API_KEY` to point the CLI at a remote daemon. See [Remote harness connectors](/remote-connectors/).
- Set `SIGNET_PATH` to give a script its own workspace. Commands that go through a running daemon, such as `signet remember`, still use the workspace that daemon serves. `signet pause` and `resume` first check which workspace the daemon serves, and send nothing if it is another one. To use that daemon, name it with `--url` or `SIGNET_DAEMON_URL`.
- `--non-interactive` never opens the keychain. It does not change which daemon a command uses.
- Set `SIGNET_TELEMETRY_OPTOUT=1` in CI. See [Telemetry](/analytics/).
