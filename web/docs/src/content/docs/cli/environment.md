---
title: "Exit codes and automation"
description: "CLI exit codes and notes for running signet in scripts and CI."
---

How `signet` reports success and failure to scripts. For variables, see [Environment variables](/configuration/environment/).

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | The command completed. |
| `1` | A command, validation, request, or daemon error. Also used for unknown commands and invalid options. |
| `2` | Command-specific: see the table below. |
| `3` | Authentication required or expired (`401`); `--json` includes the reason. |
| `4` | Permission denied (`403`); `--json` includes the reason. |
| `5` | The daemon is not running or cannot be reached. Only [some commands](#daemon-not-running) use it; `--json` includes the reason `daemon_unavailable`. |

Commands with their own exit codes:

| Command | Exit codes |
|---|---|
| `signet doctor` | `0` healthy, `2` degraded, `1` unavailable (daemon not running or unhealthy, or workspace files or database missing). Against an organization: `2` when it finds problems |
| `signet route doctor` | `1` when a target is broken or the daemon is unreachable |
| `signet remote` | `2` when the workspace must be converted or set up first, or a password is required; `3` not signed in; `4` refused because the caller is not on the host; `1` other failures |
| `signet secret has <name>` | `0` if the secret exists, `1` if not |
| `signet secret exec` | The exit code of the command it ran. `0` if the job was only queued. `1` if the request failed |
| `signet secret exec-status <id>` | The job's exit code once it has a result, otherwise `0`. `1` if the request failed |
| `signet hook <name>` (except `wake`, `remember`, `recall`) | `0` when the daemon is offline, times out, or returns an HTTP error, so the harness keeps running; the reason goes to stderr. `1` when the daemon reports an error or the hook options are invalid |
| `signet hook wake` | `2` with the message on stderr when a message arrives. `0` otherwise, and always `0` with `--hook-json` |
| `signet hook remember`, `signet hook recall` | `1` when the payload is missing or the daemon request fails |

### Daemon not running

These commands print "Daemon is not running" to stderr and exit `5`, so a script can start the daemon and retry:

- `signet remember`, `signet recall`, and `signet search`
- `signet memory list` and `signet memory show`
- `signet embed audit` and `signet embed backfill`
- `signet knowledge`, every subcommand
- `signet ontology`, every subcommand except `config`
- `signet api-key create`, `list`, and `revoke`

`signet repair migration-verify` also exits `5` when it cannot reach the daemon.

Other commands that need the daemon exit `1` when it is down, including `signet session`, `signet dream`, `signet route` (except `pin` and `unpin`, which work offline), `signet repair queue`, `signet bypass`, and `signet export transcripts`.

Against a signed-in organization, `signet api-key` and `signet embed` exit `1` when the instance cannot be reached.

## Automation notes

- Use `--json` where a command supports it, and check both the exit code and the JSON. A zero exit does not prove that a remote daemon accepted an authenticated request.
- Set `SIGNET_DAEMON_URL` and `SIGNET_API_KEY` to point the CLI at a remote daemon. See [Remote harness connectors](/remote-connectors/).
- Set `SIGNET_PATH` to give a script its own workspace without touching your persisted selection. Commands that go through a running daemon, such as `signet remember`, still use the workspace that daemon serves.
- Set `SIGNET_TELEMETRY_OPTOUT=1` in CI. See [Telemetry](/analytics/).

## Troubleshooting

### "Daemon is not running" for a remote organization

After `signet login`, `signet remember`, `recall`, `search`, and `memory` can exit `5` on a computer with no local daemon. Set `SIGNET_DAEMON_URL` to the organization's address ([#2560](https://github.com/Signet-AI/signetai/issues/2560)).
