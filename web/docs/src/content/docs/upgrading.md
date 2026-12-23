---
title: "Upgrading"
description: "Update Signet, choose a release channel, turn on automatic updates, and roll back."
---

Run these commands on the machine that runs the daemon. For Docker, follow [Back up and upgrade](/self-hosting/#back-up-and-upgrade) instead.

## Before updating

Back up the workspace. A new version can migrate the database and move workspace files, and neither change is undone by installing an older version.

```bash
signet workspace status
signet daemon stop
cp -a ~/.agents ~/agents-backup
signet daemon start
```

Replace `~/.agents` with the path that `signet workspace status` prints. The copy contains your memories and secrets, so keep it private. It does not include files that symbolic links or [path overrides](/workspace-v2/#path-overrides) place outside the workspace. Git sync is not a complete backup; see [Protection and restore status](/workspace-v2/#protection-and-restore-status).

## Check and install

```bash
signet update check --force
signet update install
signet daemon restart
```

`signet update install` does not restart the daemon. The old version keeps running until you do.

The update commands also work while the daemon is stopped.

`signet update install` prints `Already running the latest version` and exits `0` even when it could not reach GitHub or npm (BUGREF-D-1). Run `signet update check --force` first; it reports the error.

### What an update changes

`signet update install`:

1. Installs the new version the same way Signet was installed. For npm, pnpm, Bun, or Yarn it runs that package manager's global install. For a native install it downloads the release and checks each file's size and SHA-256 against the release manifest. If both kinds are present, it updates the native one.
2. Runs the installed binary to confirm its version.
3. Updates built-in skills and re-registers hooks for the harnesses it finds. This includes harnesses you disconnected, if their config files are still there ([#2482](https://github.com/Signet-AI/signetai/issues/2482)).
4. Updates the source checkout at `<workspace>/signetai`, if you have one. Local changes on its default branch are stashed, and the command prints how to restore them.

If a native install is active and a package-manager copy is also present, it prints how to remove the copy.

### If the update fails

The command prints the reason and exits `1`. Your workspace is not changed by a failed download or check, so do not delete workspace files to get past an error. You can install the new version directly with your original [install method](/getting-started/install/), then run `signet daemon restart`. Do this when a package manager needs permissions the daemon does not have.

## Verify the running daemon

```bash
signet --version
signet status
curl -sS http://127.0.0.1:3850/health/ready
```

`signet --version` is the installed version. The `version` field of `GET /health` is the version the daemon is running. If they differ, restart the daemon. Use your own address if the daemon is not on the default port.

Then save and recall a memory to confirm that it works end to end.

## Update channels

| Channel | Alias | Where checks look |
|---|---|---|
| `stable` (default) | `latest` | The latest GitHub release, then npm's `latest` tag if GitHub gives no version. |
| `nightly` | `next` | npm's `next` tag. Builds are prereleases such as `1.0.2-next.2670`. |

```bash
signet update channel
signet update channel nightly
signet update channel stable
```

Changing the channel installs nothing. Run `signet update install` afterward.

Updates only move to a newer version. After you switch from nightly to stable, you stay on the nightly build until a newer stable version is released. To go back sooner, [roll back](#roll-back).

## Unattended installation

Automatic installation is off by default. To turn it on or off:

```bash
signet update enable --interval 21600
signet update disable
```

The interval is in seconds, from 300 to 604800. The default is 21600 (6 hours). The daemon also checks as soon as you enable it and each time it starts.

After an automatic install, the daemon restarts itself:

- **macOS**: launchd starts the new version.
- **Linux**: when systemd runs the daemon, which is the default for `signet daemon start`, systemd stops the replacement along with the old daemon, and Signet stays stopped (BUGREF-D-2). Run `signet daemon start`, or leave automatic installation off.

Automatic installs do not update built-in skills or harness hooks. Run `signet sync` afterward.

They also skip major versions. `signet update status` then shows `Major version upgrade requires manual install` as the last error. [Install it yourself](#check-and-install).

If `signet update status` tells you to set `GITHUB_TOKEN` after a rate limit, that has no effect; wait and try again (BUGREF-D-3).

## Update settings

The commands save these settings in the workspace's `agent.yaml`. The defaults are:

```yaml
updates:
  auto_install: false
  check_interval: 21600
  channel: stable
```

The daemon reads them when it starts, so restart it after editing the file by hand.

If a command prints `Could not persist updates block to agent.yaml`, the change is lost at the next restart. This happens when the workspace has no `agent.yaml` or the file cannot be written.

If `agent.yaml` uses Windows (CRLF) line endings and already has an `updates` block, the commands report success but add a second block, which makes the file invalid (BUGREF-D-4). Edit the settings by hand in that case.

## Command reference

| Command | What it does |
|---|---|
| `signet update` | Checks for an update now. |
| `signet update check [-f, --force]` | Checks for an update. Without `--force`, a running daemon can answer from a check up to an hour old. Exits `0` even if the check fails. |
| `signet update install` | Installs the newest version on your channel. |
| `signet update status` | Shows automatic-install settings, a version waiting for a restart, and the last automatic install or error. |
| `signet update channel [channel]` | Shows or sets the channel. |
| `signet update enable [-i, --interval <seconds>]` | Turns on automatic installation. |
| `signet update disable` | Turns it off. |

## Desktop app

The desktop app updates separately from the CLI. It checks for a release shortly after it opens and asks before it downloads or installs one. To check yourself, choose **Check for Updates…** in the tray menu.

This works for release builds on macOS and Windows, and for the AppImage on Linux. For the `.deb` package, download the new version from [GitHub Releases](https://github.com/Signet-AI/signetai/releases). For an app you built from source, run `signet desktop install` again. On Linux, `signet update install` also rebuilds a source-built app when its checkout is at `<workspace>/signetai`.

## Workspace layout upgrade

When a new version first starts, it moves an eligible v1 workspace to the v2 layout before it opens the database. The workspace root stays the same. Releases up to 1.0.1 do not do this. See [Workspace v2](/workspace-v2/#upgrade-a-v1-workspace) for the paths that move.

- If the upgrade is blocked, the daemon keeps running on v1. `signet status` shows the reason, as does `workspaceLayout.upgrade` in `GET /api/status`. Fix the cause and restart.
- If an interrupted upgrade cannot be verified, or its file moves cannot be undone, the daemon does not start. Do not delete `.workspace-layout-upgrade.json`; recovery needs it. See [Blocking and interruption](/workspace-v2/#blocking-and-interruption).

## Retired inference settings

On first start, the daemon also updates older settings in `agent.yaml`. It moves `memory.pipelineV2` provider, model, and endpoint fields to `inference`, and changes the `claude-code`, `codex`, `opencode`, and `kimi` executors to `acpx`.

Two things need a manual change:

- **The `command` executor**, or another provider that Signet no longer supports. Configure a new target under `inference.targets`.
- **A retired executor added after the migration ran.** Restarting does not convert it. See [Retired executors](/configuration/inference-routing/#retired-executors).

Run `signet route doctor` to find targets that no longer work.

## Network binding outside team mode

After 1.0.1, Signet listens beyond loopback only when `auth.mode` is `team`. Releases up to 1.0.1 also listened on other interfaces in `local` and `hybrid` modes when you set `network.mode: tailscale` or a non-loopback `SIGNET_BIND`.

If you relied on that, other devices can no longer connect after the update. The daemon listens on `127.0.0.1`, logs a warning, and reports `binding.status: "refused"` in `GET /health`. To restore access, do one of these:

- For your own devices, run `signet remote enable`. See [Use Signet from another device](/getting-started/setup/#use-signet-from-another-device).
- For a shared deployment, set `auth.mode: team`. See [Authentication](/auth/).

The Docker image sets `auth.mode: team` for a new workspace. A mounted workspace whose `agent.yaml` says `local` is affected.

## Roll back

There is no rollback command. Install the older version, and restore the backup you made before the update. Memories saved since that backup are lost.

1. Turn off automatic installation and stop the daemon:

   ```bash
   signet update disable
   signet daemon stop
   ```

2. Move the current workspace aside and restore the backup:

   ```bash
   mv ~/.agents ~/agents-after-update
   cp -a ~/agents-backup ~/.agents
   ```

3. [Install the older version](/getting-started/install/#install-a-specific-version) with the method you used before.
4. Start the daemon and [verify it](#verify-the-running-daemon):

   ```bash
   signet daemon start
   ```

5. The restored `agent.yaml` has your old update settings. If automatic installation was on, run `signet update disable` again so the newer version does not come back.

Do not start an older version on the upgraded workspace. Do not rename the database or edit the layout version to make it start.

Previous: [Operate your installation](/getting-started/operate/). Next: [Workspace v2](/workspace-v2/).
