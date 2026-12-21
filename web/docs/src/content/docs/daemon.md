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

- `start` does nothing if a daemon is already running for the workspace, unless the requested runtime (from `--runtime` or `SIGNET_DAEMON_RUNTIME`) differs from the running one, or you pass `--daemon-js-path`; then it stops the running daemon first. It looks for a `bun-js` bundle only after that stop, so if automatic discovery finds none, `start` fails and leaves the daemon stopped ([#2517](https://github.com/Signet-AI/signetai/issues/2517)). When it launches a daemon, it reports success only after the daemon answers `/health/live` and then `/health/ready` reports `ready`. It fails if the daemon process exits or reports no startup progress for too long, and prints the last lines of the startup log. When no runtime is requested, if a daemon process exists but has not yet answered `/health/live`, `start` reports success without checking readiness, so automation should check `/health/ready` itself ([#2498](https://github.com/Signet-AI/signetai/issues/2498)).
- `start` refuses a workspace whose status is `missing` or `incomplete`; see [Workspace state](#workspace-state).
- `stop` stops every daemon process it can attribute to the workspace and removes the PID file. On macOS it also unloads the launchd job so that launchd does not start the daemon again.
- `pause` and `resume` set the saved pipeline pause setting. With the daemon running, they apply it through the API without stopping the daemon. If that request fails or returns `401`, `403`, or `404`, they save the setting and restart the daemon instead.

## Health and readiness

| Endpoint | Status codes | Meaning |
| --- | --- | --- |
| `GET /health/live` | `200` | The process is up and answering. `status` is `healthy` or `shutting_down`. |
| `GET /health/ready` | `200` or `503` | `status` is `ready` (`200`) or `not_ready` (`503`). `reasons` lists what is not ready: a missing or incomplete workspace, the database or migrations, database integrity, queue backlog, embedding or inference checks, or shutdown. |
| `GET /health` | `200` | Full health report. `status` is `healthy`, `degraded`, `migrating`, or `shutting_down`; a degraded daemon still returns `200`. It also reports `version`, `runtime`, `port`, `agentsDir`, `binding`, and `workspace`. |

While the database is starting, before the full API is mounted, these probes answer with `status` set to `starting`, `migrating`, `failed`, or `shutting_down`. `/health/live` and `/api/status` return `200`; `/health` and `/health/ready` return `503`. Other routes are not served until startup finishes.

A daemon that answers `/health/live` can still be not ready. After a restart, check readiness:

```bash
curl -sS http://127.0.0.1:3850/health/ready
```

Response fields are in [Health and status API](/api/health-status/).

## Network binding

The daemon listens on port `3850`. A daemon you run directly reads `SIGNET_PORT`, but `signet daemon start` always starts it on `3850` ([#2370](https://github.com/Signet-AI/signetai/issues/2370)). `SIGNET_BIND` sets the listen address. `SIGNET_HOST` is the host the daemon and CLI use for local calls. `SIGNET_PATH` selects the workspace. Defaults and precedence for these variables are in [Network and client connection](/configuration/environment/#network-and-client-connection).

`network.mode` in `agent.yaml` is `localhost` (the default) or `tailscale`. Any other value rejects the file. `localhost` listens on `127.0.0.1` only.

A non-loopback bind, from `network.mode: tailscale` or from `SIGNET_BIND`, takes effect only with `auth.mode: team`. In `local` and `hybrid` modes the daemon refuses it, listens on `127.0.0.1`, and logs a warning. When `auth.mode` changes while the daemon runs, the daemon closes the listeners the new mode does not allow.

```yaml
network:
  mode: tailscale
auth:
  mode: team
```

`network.mode` is read at startup. Restart after changing it, then check the `binding` field of `GET /health`. `binding.addresses` lists the addresses actually bound, `binding.unbound` lists any that could not be bound, and `binding.status` is `loopback`, `tailnet`, `open`, `unavailable`, or `refused`.

```bash
signet daemon restart
curl -fsS http://127.0.0.1:3850/health
```

A listen address is not an authentication setting. Use `auth.mode: team` for any daemon reachable from other machines; `hybrid` is not a boundary for a public reverse proxy. See [Tailscale serve and network binding](/auth/#tailscale-serve-and-network-binding), [Authentication](/auth/), and [Self-Hosting](/self-hosting/).

## Daemon runtime selection

The daemon runs as a compiled executable (`compiled`, the default) or as the production JavaScript bundle under Bun (`bun-js`). Select it with `--runtime` or `SIGNET_DAEMON_RUNTIME`:

```bash
signet daemon restart --runtime bun-js
SIGNET_DAEMON_RUNTIME=compiled signet daemon restart
```

- Only `compiled` and `bun-js` are accepted. The CLI rejects any other value before it launches a daemon, and a daemon started directly with an invalid value exits with an error. `restart` checks `SIGNET_DAEMON_RUNTIME` only after it stops the running daemon, so an invalid value leaves the daemon stopped until you fix the value and start it again ([#2517](https://github.com/Signet-AI/signetai/issues/2517)).
- `bun-js` needs a complete bundle: `daemon.js`, its worker bundles, the dashboard, the skills directory, its external dependencies, and the tokenizer WASM asset. If automatic discovery finds no complete bundle, start fails. A bundle selected with `SIGNET_DAEMON_JS_PATH` or `SIGNET_DIR` is not checked for completeness before launch. It does not fall back to TypeScript source or to the compiled executable.
- After startup finishes, the running runtime is reported as `runtime` by `/health`, `/health/live`, `/health/ready`, and `/api/status`.

Profiling with a custom bundle is in [Profile the daemon](/cli/profiling/).

## Configuration changes

The daemon watches `agent.yaml`. When the file changes it validates it, and rejects an invalid change with an error in the log. While the invalid file stays on disk, `/health/ready` reports `not_ready`. A valid change to `auth` applies without a restart, as do inference configuration and the telemetry switch. The daemon can refuse an `auth` mode change it cannot apply; it then keeps its current mode and logs the refusal.

Other settings are read at startup. Restart after changing `network.mode`, the `SIGNET_*` environment, or pipeline worker settings. Do not assume a key is live because the file is watched; confirm the effect with `/api/status`, `/api/pipeline/status`, or `/health/ready`.

## Workspace state

The daemon will not treat a configured workspace that has disappeared as a first run. When the selected workspace is `missing` (the configured directory does not exist) or `incomplete` (the workspace configuration file or the database is missing, or the workspace path could not be resolved), the daemon prints the reason and exits with status `1` before it creates its runtime directory or opens the database. Run `signet workspace status` to see which workspace is selected and why, then restore the path or run setup explicitly.

## Operator endpoints

| Endpoint | Purpose | Reference |
| --- | --- | --- |
| `/health`, `/health/live`, `/health/ready` | Liveness and readiness probes. | [Health and status](/api/health-status/) |
| `/api/status` | Daemon, workspace, binding, runtime, and update state. | [Health and status](/api/health-status/) |
| `/api/pipeline/status` | Pipeline queues and configuration summary. | [Pipeline](/api/operations/#pipeline) |
| `/api/diagnostics` | Health report. Requires the `diagnostics` permission. | [Diagnostics](/api/operations/#diagnostics) |
| `/api/repair/*` | Explicit repair actions. Require the `admin` permission. | [Repair](/api/operations/#repair) |
| `/api/analytics/*`, `/api/telemetry/*`, `/api/logs` | Metrics, telemetry, and logs. | [Telemetry and logs API](/api/telemetry-logs/) |

Automate against these endpoints, not the dashboard.

## Logs and local state

Runtime state lives in the workspace runtime directory: `runtime/` in the workspace, or `.daemon/` in a workspace that still uses the v1 layout. It holds the PID file (`pid`), the lifecycle record (`lifecycle.json`), and the `logs/` directory.

- Daemon logs are JSON lines in `logs/signet-YYYY-MM-DD.log`. A file is renamed with a timestamp suffix when it passes 10 MB; after each rotation only the five newest log files are kept.
- `SIGNET_LOG_FILE` writes to one file instead, without rotation. `SIGNET_LOG_DIR` changes the log directory. When `signet daemon start` launches the daemon through systemd on Linux or launchd on macOS, it does not pass these variables to the daemon ([#2371](https://github.com/Signet-AI/signetai/issues/2371)); the detached-process fallback inherits them. See [Environment variables](/configuration/environment/#runtime-and-daemon-process).
- Startup output goes to `logs/startup.log` on Linux and other platforms, and to `~/Library/Logs/Signet/<label>.startup.log` on macOS. Check it when the daemon exits before it can log.

```bash
signet daemon logs
signet daemon logs -n 200 --level error
```

With the daemon running, `signet daemon logs` reads from `/api/logs`. With it stopped, it reads today's log file from the workspace runtime directory.

If the daemon will not start, keep the exact error and preserve the workspace before changing data. Do not delete the database, the auth secret, or the PID file as a routine fix. See [The daemon does not start](/diagnostics/#the-daemon-does-not-start).

## Persistent deployment

`signet daemon start` hands the daemon to a transient `systemd --user` unit on Linux and to a per-workspace launchd job on macOS. If `systemd-run` fails, and on other platforms, it starts a detached process. [Run the daemon without Docker](/self-hosting/#run-the-daemon-without-docker) describes what each one does at login, boot, and stop. The first-party container deployment is in [Self-Hosting](/self-hosting/). Do not point two daemons at one workspace.

Related: [Diagnostics](/diagnostics/), [Telemetry](/analytics/), [Authentication](/auth/), [Upgrading](/upgrading/).
