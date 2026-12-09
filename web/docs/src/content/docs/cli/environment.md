---
title: "Exit codes and automation"
description: "CLI exit codes and notes for running signet in scripts and CI."
---

This page covers how `signet` reports success and failure to scripts. Environment variables are listed in [Environment variables](/configuration/environment/). How the CLI picks a workspace is described in [Workspace selection](/configuration/workspace-identity/#workspace-selection).

## Exit codes

| Code | Meaning |
|---:|---|
| `0` | The command completed. See the exceptions below. |
| `1` | A command, validation, request, or daemon error. Also used for unknown commands and invalid options. |
| `2` | Command-specific: see the table below. |
| `3` | Authentication required or expired (`401`); `--json` includes the reason. |
| `4` | Permission denied (`403`); `--json` includes the reason. |

Commands with their own exit codes:

| Command | Exit codes |
|---|---|
| `signet doctor` | `0` healthy, `2` degraded, `1` unavailable (daemon not running or unhealthy, or workspace files or database missing). Against an organization: `2` when it finds problems |
| `signet route doctor` | `1` when a target is broken or the daemon is unreachable. With `--json`, `0` even when a target is broken ([#2384](https://github.com/Signet-AI/signetai/issues/2384)) |
| `signet remote` | `2` when the workspace must be converted or set up first, or a password is required; `3` not signed in; `4` refused because the caller is not on the host; `1` other failures |
| `signet secret has <name>` | `0` if the secret exists, `1` if not |
| `signet secret exec` | The exit code of the command it ran. `0` if the job was only queued. `1` if the request failed |
| `signet secret exec-status <id>` | The job's exit code once it has a result, otherwise `0`. `1` if the request failed |
| `signet hook <name>` (except `wake`, `remember`, `recall`) | `0` when the daemon is offline, times out, or returns an HTTP error; the hook is skipped and a reason goes to stderr. `0` when `SIGNET_BYPASS=1` or `SIGNET_NO_HOOKS=1`. `1` when the daemon answers with an `error` field or the hook options are invalid |
| `signet hook wake` | `2` with the message on stderr when a wake message arrives, with or without `--no-wait`. `0` otherwise, and always `0` with `--hook-json`. With a session key on stdin, it does not skip when the daemon is offline: it retries every 15 seconds until `--max-wait-seconds` (default `3300`) runs out. That limit is checked between requests, so the command can run up to about 35 seconds past it. With `--no-wait` it tries once |
| `signet hook remember`, `signet hook recall` | `1` when the payload is missing or the daemon request fails |

`signet hook` exits 0 on daemon failures so a harness keeps running without Signet. `signet hook session-start` prints the identity files from disk when the daemon is offline or times out.

Commands that need the daemon, such as `signet remember`, `signet recall`, and the `knowledge` and `ontology` commands, print "Daemon is not running" and exit `0` when the daemon is down ([#2372](https://github.com/Signet-AI/signetai/issues/2372)). Check `signet status --json` before you rely on them in a script.

## Automation notes

- Use `--json` where a command supports it, and check both the exit code and the JSON. A zero exit does not prove that a remote daemon accepted an authenticated request.
- Set `SIGNET_DAEMON_URL` and `SIGNET_API_KEY` to point the CLI at a remote daemon. See [Remote harness connectors](/remote-connectors/).
- Set `SIGNET_PATH` to give a script its own workspace without touching your persisted selection. It does not switch a daemon that is already running. Commands that go through the daemon, such as `signet remember`, use whatever workspace that daemon serves. Check that it is the one you expect before a script writes to it.
- Set `SIGNET_TELEMETRY_OPTOUT=1` in CI. See [Telemetry](/analytics/).
