---
title: "Upgrading"
description: "Update Signet, preserve workspace state, and verify the running daemon."
---

## Before updating

1. Run `signet workspace status` and confirm the selected workspace.
2. Record `signet daemon status --json` and preserve your configuration.
3. Back up private workspace state with a consistent database snapshot and
   your normal encrypted backup process. Do not treat Git sync as a complete
   workspace backup. See [Protection and restore status](/workspace-v2/#protection-and-restore-status).

For a remote deployment, perform installation and lifecycle work on its host.
For Docker, follow [Self-hosting](/self-hosting/) rather than updating a
launcher inside a disposable container.

## Check and install

```bash
signet update status
signet update check --force
signet update install
```

`check --force` bypasses the cached check. `install` checks again and requests
installation of the reported newer version. It can report that an update is
already installed but still needs a restart. Read installation errors before
retrying; do not delete workspace state to force an update through.

When the CLI reports that a restart is required:

```bash
signet daemon restart
```

Native updates validate downloaded binary and component sizes and SHA-256
hashes against the release manifest. Those comparisons check consistency
with the manifest, not an independent signature on it.

## Update channels

- `stable` is the default. Update checks try GitHub's latest stable release,
  then fall back to npm's `latest` tag if no version was obtained.
- `nightly` checks npm's `next` tag.

Show or change the channel:

```bash
signet update channel
signet update channel nightly
signet update channel stable
```

`latest` and `next` are accepted aliases for `stable` and `nightly`. Changing
the channel changes future checks; it does not install a release. Run the
check and install steps afterward. The installer command only proceeds when
the check reports a newer version, so switching to stable is not a downgrade
command.

## Unattended installation

Auto-install is disabled by default. To enable it with a 21600-second check
interval:

```bash
signet update enable --interval 21600
signet update status
```

The accepted interval range is 300–604800 seconds.

Auto-install skips major version upgrades. When an automatic update cycle skips
one, `signet update status` shows `Major version upgrade requires manual install`
as the last error; install that release with the steps in [Check and install](#check-and-install).

To disable auto-install:

```bash
signet update disable
```

Settings are persisted in the workspace's `agent.yaml`:

```yaml
updates:
  auto_install: false
  check_interval: 21600
  channel: stable
```

These are the defaults. Channel, enable, and disable commands warn if the
settings could not be persisted. Do not assume a change will survive a
restart when that warning appears.

## Verify the running daemon

```bash
signet daemon status --json
signet status
```

For a local daemon on the default port, also check:

```bash
curl -fsS http://127.0.0.1:3850/health/live
curl -fsS http://127.0.0.1:3850/health/ready
```

Use the configured address and credentials for other deployments. Then test
a workflow you depend on, such as saving and recalling a memory or reading a
connected source. A successful installation is not proof that those
workflows work.

## Workspace layout upgrade

A v2-aware daemon attempts an in-place upgrade of an eligible v1 workspace
before opening its database. The workspace root stays the same. See
[Workspace v2](/workspace-v2/#upgrade-a-v1-workspace) for moved paths and path
overrides.

A safely blocked upgrade leaves the daemon on v1 and reports the reason in
`signet status` and `GET /api/status` under `workspaceLayout.upgrade`. Fix the
reported cause and restart to retry. An interrupted upgrade that cannot be
verified, or a failed rollback of file moves, prevents startup instead. Do
not delete `.workspace-layout-upgrade.json` to bypass that failure.

## Network binding outside team mode

Signet no longer listens beyond loopback unless `auth.mode` is `team`. Earlier releases bound `0.0.0.0` for `network.mode: tailscale` or a non-loopback `SIGNET_BIND` in `local` and `hybrid` modes.

After updating, such a daemon listens on `127.0.0.1` only, logs a warning, and reports `binding.status: "refused"` with reason `auth_mode_local` or `auth_mode_hybrid` in `/health`. Devices that reached it over the tailnet or LAN stop connecting. To keep using Signet from another device, make it a single-user instance and run `signet remote enable` (see [Use Signet from another device](/getting-started/setup/#use-signet-from-another-device)), or switch the deployment to `auth.mode: team`. The Docker image already writes `auth.mode: team` for a new workspace; a mounted workspace whose `agent.yaml` says `local` is affected.

## Rollback and incident handling

The CLI has no `signet update rollback` command. Switching channels does not
restore workspace data or reverse a layout upgrade.

If an update fails, preserve logs, configuration, and the workspace. Stop the
daemon before restoring private state from a known-good backup. Use your
installation method to select a compatible release; do not run a binary that
predates workspace v2 support against an upgraded workspace. Do not rename
the database or change the layout version by hand to make an older binary
start.

For a configuration error, preserve `agent.yaml` and the exact error before
making a change. Use [Configuration](/configuration/) and
[Inference and routing](/configuration/inference-routing/) for current keys.

Previous: [Operate your installation](/getting-started/operate/). Next: [Workspace v2](/workspace-v2/).
