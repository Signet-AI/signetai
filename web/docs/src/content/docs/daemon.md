---
title: "Daemon"
description: "Operate the Signet daemon: lifecycle, network binding, health, logs, and runtime boundaries."
---

The Signet daemon owns the HTTP API, dashboard, workspace database, background workers, diagnostics, telemetry, and harness-facing services. Its default local address is `http://127.0.0.1:3850`.

## Lifecycle

```bash
signet daemon start
signet daemon stop
signet daemon restart
signet daemon status --json
signet daemon logs
```

Top-level `signet start`, `signet stop`, `signet restart`, and `signet logs` remain aliases. Prefer the `signet daemon` form in automation and operator runbooks.

A successful process start is not readiness. Verify both process state and readiness after a restart:

```bash
signet daemon status --json
curl -fsS http://127.0.0.1:3850/health/live
curl -fsS http://127.0.0.1:3850/health/ready
```

`/health/live` is a cheap process liveness probe. `/health/ready` includes readiness gates and can return a non-success response while the daemon is still starting or a required subsystem is unavailable.

## Network binding

The daemon listens on port `3850`. A daemon you run directly reads `SIGNET_PORT`, but `signet daemon start` always starts it on `3850` ([#2370](https://github.com/Signet-AI/signetai/issues/2370)). `SIGNET_BIND` controls the listening interface. `SIGNET_HOST` is the daemon's local-call host. `SIGNET_PATH` selects the workspace for the process.

The default network mode is loopback-only. For a trusted tailnet or private LAN, configure the workspace and restart:

```yaml
network:
  mode: tailscale
```

```bash
signet daemon restart
signet daemon status --json
```

A deployment manager running `auth.mode: team` can override the bind address explicitly. In `local` and `hybrid` modes a non-loopback bind is refused and the daemon stays on `127.0.0.1`:

```bash
SIGNET_BIND=0.0.0.0 signet daemon start
```

An exposed interface is not an authentication setting. Use `auth.mode: team` for an untrusted or Internet-facing deployment. `hybrid` is convenient for a trusted workstation, but is not a public reverse-proxy security boundary. See [Authentication](/auth/) and [Self-Hosting](/self-hosting/).

## Daemon runtime selection

The compiled daemon is the default. Select the production Bun JavaScript bundle
for profiling with the CLI or environment:

```bash
signet daemon restart --runtime bun-js
SIGNET_DAEMON_RUNTIME=compiled signet daemon restart
```

The only supported runtime values are `compiled` and `bun-js`. An invalid value
fails before the daemon acquires its workspace lock. `bun-js` requires the
staged production bundle, all worker bundles, dashboard and skills assets, and
its external runtime dependencies; it never falls back to TypeScript source or
the compiled executable. The selected runtime is returned by `/health`,
`/api/status`, and `/api/pipeline/status`, and is recorded in lifecycle state.

The daemon loads `agent.yaml` from the selected workspace. Some files and service settings can be observed after startup, but long-running pipeline workers begin from a configuration snapshot. Restart after changing pipeline, embedding, inference, auth, or network configuration.

A configured workspace is not treated as first-run state after it disappears. The daemon exits before creating its runtime directory, opening SQLite, or writing plugin and telemetry state when the selected workspace is `missing` or `incomplete`. Use `signet workspace status` to inspect the state, then restore the configured path or run an explicit setup or replacement action.

```bash
signet daemon restart
signet daemon status --json
```

Do not assume a file watcher makes every configuration key live. Use `/api/status`, `/api/pipeline/status`, readiness, and representative operator checks to confirm the intended effect.

## Operator endpoints

| Endpoint                                                  | Purpose                                                   |
| --------------------------------------------------------- | --------------------------------------------------------- |
| `/health`, `/health/live`, `/health/ready`                | Liveness and readiness probes.                            |
| `/api/status`                                             | Daemon, binding, workspace, runtime, and update state.    |
| `/api/pipeline/status`                                    | Pipeline state and runtime configuration summary.         |
| `/api/diagnostics`                                        | Health report for authenticated operators where required. |
| `/api/repair/*`                                           | Explicit repair actions with admin protection.            |
| `/api/analytics/*`, `/api/telemetry/*`, `/api/logs`       | Operational metrics, telemetry state, and logs.           |

The full request and response surface is in [HTTP API](/api/). Do not automate against a dashboard rendering when an API endpoint exists.

## Logs and local state

Runtime state lives under `$SIGNET_WORKSPACE/runtime/` (`.daemon/` on a legacy v1 workspace until the daemon upgrades it). By default, daemon logs are written there; `SIGNET_LOG_FILE` can select an explicit log file and `SIGNET_LOG_DIR` can select a log directory. Use the CLI first:

```bash
signet daemon logs
```

If the daemon will not start, capture the exact validation error and preserve the workspace before changing data. Do not delete the SQLite database, auth secret, or PID file as a routine recovery step.

## Persistent deployment

`signet daemon start` hands the daemon to launchd on macOS and to a transient systemd user unit on Linux, and starts a detached process elsewhere. [Run the daemon without Docker](/self-hosting/#run-the-daemon-without-docker) describes what each one does at login, boot, and stop. The first-party container deployment is in [Self-Hosting](/self-hosting/). Do not point two daemons at one workspace.

Related: [Diagnostics](/diagnostics/), [Telemetry](/analytics/), [Authentication](/auth/), [Upgrading](/upgrading/).
