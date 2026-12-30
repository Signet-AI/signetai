---
title: "Upgrading"
description: "Update Signet, choose a release channel, turn on automatic updates, and roll back."
---

Run these commands on the machine that runs the daemon. For Docker, follow [Back up and upgrade](/self-hosting/#back-up-and-upgrade) instead.

## Before updating

Back up the workspace. A new version can migrate the database and move workspace files, and installing an older version does not undo that.

1. Run `signet workspace status` and note the `Active` path. If it is a symbolic link, use the directory it points to. The commands on this page use `~/.agents`; replace it if your path is different.
2. Stop the daemon and copy the workspace into a new private directory (macOS and Linux):

   ```bash
   signet daemon stop &&
     mkdir -m 700 ~/agents-backup-1 &&
     cp -a ~/.agents/. ~/agents-backup-1/workspace
   ```

   If `~/agents-backup-1` already exists, the command stops; choose another name. Do not update until the copy finishes without an error.

3. If symbolic links or [path overrides](/workspace-v2/#path-overrides) place the database or other files outside the workspace, copy each one into its own new folder inside `~/agents-backup-1`, and write down where each came from.
4. Start the daemon again with `signet daemon start`.

On Windows, follow the same steps in File Explorer or PowerShell.

The copy contains your memories and secrets, so keep it private. Git sync is not a complete backup; see [Backups](/configuration/workspace-identity/#backups).

## Check and install

```bash
signet update check --force
signet update install
signet daemon restart
```

If the check reports an error, fix that before you install. Always restart after installing. Until you do, the old version can keep running.

`signet update install` also refreshes built-in skills and the hooks of every connected harness.

## Verify the running daemon

```bash
signet --version
signet status
curl -sS http://127.0.0.1:3850/health/ready
```

`signet --version` is the installed version. In the response to the last command, `version` is the version the daemon is running. If they differ, restart the daemon. `status` should be `ready`; if it is `not_ready`, `reasons` says why.

Then save and recall a memory to confirm that it works end to end.

## Update channels

| Channel | What you get |
|---|---|
| `stable` (default) | Tested releases. |
| `nightly` | Prerelease builds such as `1.0.2-next.2670`, which may be unstable. |

```bash
signet update channel
signet update channel nightly
signet update channel stable
```

After you change the channel, run `signet update install`.

Updates only move to a newer version. After you switch from nightly to stable, you stay on the nightly build until a newer stable version is released. To go back sooner, [roll back](#roll-back).

## Unattended installation

Automatic installation is off by default. To turn it on or off:

```bash
signet update enable --interval 21600
signet update disable
```

The interval is in seconds, from 300 to 604800. The default is 21600 (6 hours).

After an automatic install, the daemon restarts to run the new version. If the new version cannot start with the current `agent.yaml`, the running daemon stays up and `signet update status` shows the reason. The daemon tries again at the next update check, without installing a second time. A version you install yourself with `signet update install` waits until you restart.

On Linux, versions before 1.0.2 can stay stopped after an automatic install, including the one that brings a newer version. Run `signet daemon start` once if that happens.

Automatic installs do not update built-in skills or harness hooks. Run `signet sync` afterward. They also skip major versions, which you [install yourself](#check-and-install).

## Update settings

The commands save these settings in the workspace's `agent.yaml`. The defaults are:

```yaml
updates:
  auto_install: false
  check_interval: 21600
  channel: stable
```

Restart the daemon after editing the file by hand. The update commands are in [`signet update`](/cli/operations/#signet-update).

## Desktop app

The desktop app updates separately from the CLI. It checks for a release shortly after it opens and asks before it downloads or installs one. To check yourself, choose **Check for Updates…** in the tray menu.

This works for release builds on macOS and Windows, and for the AppImage on Linux. For the `.deb` package, download the new version from [GitHub Releases](https://github.com/Signet-AI/signetai/releases). For an app you built from source, run `signet desktop install` again.

## Workspace layout upgrade

After 1.0.1, the daemon moves a v1 workspace to the v2 layout when it first starts. The workspace root stays the same. If the upgrade is blocked, the daemon keeps running on v1 and `signet status` shows the reason. If the daemon does not start, do not delete `.workspace-layout-upgrade.json`; recovery needs it. See [Upgrade a v1 workspace](/workspace-v2/#upgrade-a-v1-workspace).

## Configuration file name

After 1.0.1, Signet reads only `agent.yaml`. If your workspace has an `AGENT.yaml` or `config.yaml` instead, rename it to `agent.yaml` before you restart the daemon. Otherwise the daemon refuses to start.

## Retired inference settings

On first start, the daemon also moves older model settings in `agent.yaml` to `inference`. It removes settings it cannot convert and keeps the original file as a `.bak` copy. In `signet route list`, check that `extraction` has a target. `signet route doctor` finds targets that no longer work; see [Retired executors](/configuration/inference-routing/#retired-executors).

## Network binding outside team mode

After 1.0.1, Signet listens beyond this machine only when `auth.mode` is `team`. If other devices reached it in another mode through `network.mode: tailscale` or `SIGNET_BIND`, they can no longer connect. To restore access, do one of these:

- For your own devices, run `signet remote enable`. See [Use Signet from another device](/getting-started/setup/#use-signet-from-another-device).
- For a shared deployment, set `auth.mode: team`. See [Authentication](/auth/).

A workspace mounted in Docker is affected too if its `agent.yaml` says `local`.

## Roll back

Restore the backup you made in [Before updating](#before-updating), then install the older version. Memories saved after the backup are not in the restored workspace. If a step fails, fix it before you go on. On Windows, follow the same order with File Explorer or PowerShell.

1. Stop the daemon, move the upgraded workspace into the backup directory, and copy the backup into its place:

   ```bash
   signet daemon stop &&
     mv ~/.agents ~/agents-backup-1/after-update &&
     cp -a ~/agents-backup-1/workspace/. ~/.agents
   ```

2. If you backed up files outside the workspace, move the current ones aside, then copy the backups to the original paths.
3. If automatic installation was on, open the restored `agent.yaml` and set `auto_install` (or `autoInstall`, if the file uses that name) to `false` under `updates`. Otherwise the newer version can come back.
4. [Install the older version](/getting-started/install/#install-a-specific-version) with the method you used before.
5. Run `signet daemon start`, then [verify it](#verify-the-running-daemon).

Do not start an older version on the upgraded workspace.

## Troubleshooting

### `signet update install` fails with npm 12

npm 12 skips the Signet binary by default ([#2564](https://github.com/Signet-AI/signetai/issues/2564)). Install the new version with the [npm 12 command](/getting-started/install/#npm-or-bun), then run `signet daemon restart`.

### The update fails for another reason

The command prints the reason. Do not delete workspace files to get past an error. Install the new version directly with your original [install method](/getting-started/install/), then run `signet daemon restart`.

Previous: [Operate your installation](/getting-started/operate/). Next: [Workspace v2](/workspace-v2/).
