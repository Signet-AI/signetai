---
title: "Daemon"
description: "Operate the Signet daemon: lifecycle, network binding, health, logs, and runtime selection."
---

The Signet daemon serves the HTTP API, the dashboard, and MCP, owns the workspace database, and runs the background workers. One daemon serves one workspace. Its default local address is `http://127.0.0.1:3850`.

## Lifecycle

```bash
signet daemon start
signet daemon stop
signet daemon restart
signet daemon status
signet daemon pause
signet daemon resume
signet daemon logs
```

`signet start`, `stop`, `restart`, `pause`, `resume`, and `logs` are top-level aliases that take the same options. Options for each command are in [Daemon commands](/cli/operations/#daemon-commands).

- `start` launches the daemon and waits until it is ready. If startup fails, it prints the last lines of the startup log. If a daemon is already running for the workspace, `start` keeps it unless you request a different [runtime](#daemon-runtime-selection).
- `stop` stops the workspace's daemon. On macOS it also unloads the launchd job so that launchd does not start the daemon again.
- `pause` and `resume` turn the background pipeline off and on. The setting is saved, and the daemon keeps serving requests while paused.

## Health and readiness

| Endpoint | Status codes | Meaning |
| --- | --- | --- |
| `GET /health/live` | `200` | The process is up and answering. |
| `GET /health/ready` | `200` or `503` | `status` is `ready` (`200`) or `not_ready` (`503`). `reasons` lists what is not ready. |
| `GET /health` | `200` | Full health report. `status` is `healthy`, `degraded`, `migrating`, or `shutting_down`; a degraded daemon still returns `200`. |

While the database is starting, `/health` and `/health/ready` return `503`, and only the health and status endpoints answer.

A daemon that answers `/health/live` can still be not ready. After a restart, check readiness:

```bash
curl -sS http://127.0.0.1:3850/health/ready
```

Response fields are in [Health and status API](/api/health-status/).

## Network binding

The daemon listens on port `3850` by default. `SIGNET_BIND` sets the listen address, `SIGNET_HOST` is the host the daemon and CLI use for local calls, and `SIGNET_PATH` selects the workspace. See [Network and client connection](/configuration/environment/#network-and-client-connection).

`network.mode` in `agent.yaml` is `localhost` (the default) or `tailscale`. `localhost` listens on `127.0.0.1` only.

A non-loopback bind, from `network.mode: tailscale` or from `SIGNET_BIND`, takes effect only with `auth.mode: team`. In `local` and `hybrid` modes the daemon refuses it, listens on `127.0.0.1`, and logs a warning.

```yaml
network:
  mode: tailscale
auth:
  mode: team
```

Restart after changing `network.mode`, then check the `binding` field of `GET /health`. `binding.addresses` lists the addresses actually bound, `binding.unbound` lists any that could not be bound, and `binding.status` is `loopback`, `tailnet`, `open`, `unavailable`, or `refused`.

```bash
signet daemon restart
curl -fsS http://127.0.0.1:3850/health
```

A listen address is not an authentication setting. Use `auth.mode: team` for any daemon reachable from other machines; `hybrid` is not a boundary for a public reverse proxy. See [Tailscale serve and network binding](/auth/#tailscale-serve-and-network-binding), [Authentication](/auth/), and [Self-Hosting](/self-hosting/).

## Daemon runtime selection

The daemon runs as a compiled executable (`compiled`, the default) or as a JavaScript bundle under Bun (`bun-js`). Select it with `--runtime` or `SIGNET_DAEMON_RUNTIME`:

```bash
signet daemon restart --runtime bun-js
SIGNET_DAEMON_RUNTIME=compiled signet daemon restart
```

`bun-js` needs a complete daemon bundle and does not fall back to the compiled executable. The `runtime` field of `GET /health` reports which one is running.

Profiling with a custom bundle is in [Profile the daemon](/cli/profiling/).

## Configuration changes

The daemon watches `agent.yaml`. Valid changes to `auth`, inference configuration, and the telemetry switch apply without a restart. An invalid file is rejected with an error in the log, and `/health/ready` reports `not_ready` until you fix it.

Restart after changing anything else, such as `network.mode` or pipeline worker settings.

## Workspace state

The daemon does not treat a configured workspace that has disappeared as a first run. If the workspace directory, its configuration file, or its database is missing, the daemon prints the reason and exits. Run `signet workspace status` to see which workspace is selected and why, then restore the path or run setup explicitly.

## Operator endpoints

Automate against these endpoints, not the dashboard.

| Endpoint | Purpose | Reference |
| --- | --- | --- |
| `/health`, `/health/live`, `/health/ready` | Liveness and readiness probes. | [Health and status](/api/health-status/) |
| `/api/status` | Daemon, workspace, binding, runtime, and update state. | [Health and status](/api/health-status/) |
| `/api/pipeline/status` | Pipeline queues and configuration summary. | [Pipeline](/api/operations/#pipeline) |
| `/api/diagnostics` | Health report. Requires the `diagnostics` permission. | [Diagnostics](/api/operations/#diagnostics) |
| `/api/repair/*` | Explicit repair actions. Require the `admin` permission. | [Repair](/api/operations/#repair) |
| `/api/analytics/*`, `/api/telemetry/*`, `/api/logs` | Metrics, telemetry, and logs. | [Telemetry and logs API](/api/telemetry-logs/) |

## Logs and local state

```bash
signet daemon logs
signet daemon logs -n 200 --level error
```

The command also works when the daemon is stopped; it then reads today's log file.

Logs are JSON lines in `logs/signet-YYYY-MM-DD.log` under the workspace runtime directory: `runtime/` in the workspace, or `.daemon/` in a workspace that still uses the v1 layout. Older files are rotated out automatically.

If the daemon exits before it can log, check the startup output: `logs/startup.log` in the same directory, or `~/Library/Logs/Signet/<label>.startup.log` on macOS.

If the daemon will not start, keep the exact error and preserve the workspace before changing data. Do not delete the database, the auth secret, or the PID file as a routine fix. See [The daemon does not start](/diagnostics/#the-daemon-does-not-start).

## Persistent deployment

`signet daemon start` uses a `systemd --user` unit on Linux and a launchd job on macOS, and a detached process elsewhere. [Run the daemon without Docker](/self-hosting/#run-the-daemon-without-docker) describes what each one does at login, boot, and stop. For containers, see [Self-Hosting](/self-hosting/). Do not point two daemons at one workspace.

Related: [Diagnostics](/diagnostics/), [Telemetry](/analytics/), [Authentication](/auth/), [Upgrading](/upgrading/).
