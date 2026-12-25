---
title: Profile the daemon
description: Compare the compiled and Bun JavaScript daemon runtimes with CPU and heap profiles.
---

Capture a CPU profile when the daemon is alive but blocked or using too much CPU. These steps are for Linux.

## Start the daemon with profiling on

```bash
profile_dir=$(mktemp -d)
BUN_OPTIONS="--cpu-prof --cpu-prof-dir=$profile_dir" \
  SIGNET_INSPECTOR_PUBLIC=127.0.0.1:9229/json \
  signet daemon restart --no-sync --runtime=bun-js
```

This replaces any running daemon. Keep the `/json` suffix. To profile the compiled daemon instead, use `--runtime=compiled`.

### Use a build with source maps

From a source checkout, build the daemon bundle:

```bash
cd platform/daemon
bun run build:profile
cd ../..
bun run build:daemon-js-assets
```

Then add its path to the profiling command above:

```bash
signet daemon restart --no-sync --runtime bun-js \
  --daemon-js-path ./dist/signetai/runtime/daemon-js/daemon.js
```

The path is not saved, so pass it on every launch. `SIGNET_DAEMON_JS_PATH` sets the same value.

## Verify the launch

Wait until both of these succeed:

```bash
curl -fsS http://127.0.0.1:3850/health/live
curl -fsS http://127.0.0.1:9229/json
```

To attach a debugger, use the `webSocketDebuggerUrl` from the second response. The inspector cannot record CPU profiles itself; the launch options above do that.

## Capture a CPU profile

Run the workload, then stop the daemon so that it writes the profile. The daemon's profile is the largest file:

```bash
signet daemon stop
ls -S "$profile_dir"/*.cpuprofile | head -1
```

If the CLI cannot stop the daemon, send `SIGTERM` to the PID in `runtime/pid`. `SIGKILL` loses the profile.

Open the file in the Performance panel of a Chromium-based browser's DevTools.

## Compare the two runtimes

Use the same commit, workspace, configuration, model, workload, Bun version, and warm-up period for both runs.

| Metric | Measure |
| --- | --- |
| Startup time | Time from a cold launch to the first successful `/health/live` response. |
| Memory (RSS) | Resident set size of the daemon process after warm-up, without the CLI and inspector proxy. |
| Event-loop latency | Response time of `/health/live` while the workload runs. |
| Route latency | p50, p95, and p99 for the same API route, payload, and concurrency. |
| CPU profile | The hottest stacks in each `.cpuprofile`, by symbol. |
| Heap profile | Retained objects in Bun heap snapshots taken at the same point. |
