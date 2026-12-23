---
title: "Upgrading"
description: "Update Signet, choose a release channel, turn on automatic updates, and roll back."
---

Run these commands on the machine that runs the daemon. For Docker, follow [Back up and upgrade](/self-hosting/#back-up-and-upgrade) instead.

## Before updating

Back up the workspace. A new version can migrate the database and move workspace files, and neither change is undone by installing an older version.

1. Run `signet workspace status` and note the `Active` path. If it is a symbolic link, use the directory it points to. The commands on this page use `~/.agents`; replace it if your path is different.
2. Stop the daemon and copy the workspace into a new private directory (macOS and Linux):

   ```bash
   signet daemon stop &&
     mkdir -m 700 ~/agents-backup-1 &&
     cp -a ~/.agents/. ~/agents-backup-1/workspace
   ```

   If `~/agents-backup-1` already exists, the command stops; choose another name. Do not update until the copy finishes without an error.

3. If symbolic links or [path overrides](/workspace-v2/#path-overrides) place the database or other files outside the workspace, copy each one into its own new folder inside `~/agents-backup-1`, such as `external-1` and `external-2`, and write down where each came from.
4. Start the daemon again with `signet daemon start`.

The commands on this page are for macOS and Linux. On Windows, follow the same steps in File Explorer or PowerShell: stop the daemon, then copy the workspace folder, and any files outside it, into a new private folder.

The copy contains your memories and secrets, so keep it private. Git sync is not a complete backup; see [Protection and restore status](/workspace-v2/#protection-and-restore-status).

## Check and install

```bash
signet update check --force
signet update install
signet daemon restart
```

Always restart after installing. Until you do, the old version can keep running.

The update commands also work while the daemon is stopped.

Read the result of `signet update check --force` before you install. If every release lookup fails, the check reports the error, but `signet update install` can print `Already running the latest version` and exit `0` ([#2566](https://github.com/Signet-AI/signetai/issues/2566)).

### What an update changes

`signet update install`:

1. Installs the new version the same way Signet was installed. For npm, pnpm, Bun, or Yarn it runs that package manager's global install; for npm 12, see [Update with npm 12](#update-with-npm-12). For a native install it downloads the release and checks each file's size and SHA-256 against the release manifest. If both kinds are present, it updates the native one.
2. Runs the installed binary to confirm its version.
3. Tries to update built-in skills and to re-register hooks for Claude Code, Codex, OpenCode, OpenClaw, Oh My Pi, and Pi when it finds them. This includes harnesses you disconnected, if their config files are still there ([#2482](https://github.com/Signet-AI/signetai/issues/2482)). The update can succeed even if this step fails.
4. Tries to update the source checkout at `<workspace>/signetai`, if you have one. It only fast-forwards the default branch, and skips a checkout that is on another branch or has local commits. If it stashes local changes, it prints how to restore them.

If a native install is active and a package-manager copy is also present, it prints how to remove the copy.

### Update with npm 12

If Signet was installed with npm and you use npm 12, `signet update install` fails with npm's default settings, because npm skips the Signet binary ([#2564](https://github.com/Signet-AI/signetai/issues/2564)). Install the new version yourself with the [npm 12 command](/getting-started/install/#install-a-specific-version), then run `signet daemon restart`.

### If the update fails

If the install fails, the command prints the reason and exits `1`. Your workspace is not changed by a failed download or check, so do not delete workspace files to get past an error. You can install the new version directly with your original [install method](/getting-started/install/), then run `signet daemon restart`. Do this when a package manager needs permissions the daemon does not have.

## Verify the running daemon

```bash
signet --version
signet status
curl -sS http://127.0.0.1:3850/health/ready
```

`signet --version` is the installed version. In the response to the last command, `version` is the version the daemon is running. If they differ, restart the daemon. `status` should be `ready`; if it is `not_ready`, `reasons` says why. Use your own address if the daemon is not on the default port.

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

After you change the channel, run `signet update install`. If automatic installation is on, the running daemon checks the new channel right away and can install a newer build itself.

Updates only move to a newer version. After you switch from nightly to stable, you stay on the nightly build until a newer stable version is released. To go back sooner, [roll back](#roll-back).

## Unattended installation

Automatic installation is off by default. To turn it on or off:

```bash
signet update enable --interval 21600
signet update disable
```

The interval is in seconds, from 300 to 604800. The default is 21600 (6 hours). The daemon also checks as soon as you enable it and each time it starts.

After an automatic install, the daemon tries to restart:

- **macOS**: launchd normally starts the new version.
- **Linux**: when systemd runs the daemon, which is the default for `signet daemon start`, systemd can stop the replacement too and leave Signet stopped ([#2567](https://github.com/Signet-AI/signetai/issues/2567)). Check `signet status` and run `signet daemon start` if needed, or leave automatic installation off.

Automatic installs do not update built-in skills or harness hooks. Run `signet sync` afterward.

They also skip major versions. `signet update status` then shows `Major version upgrade requires manual install` as the last error. [Install it yourself](#check-and-install).

If `signet update status` tells you to set `GITHUB_TOKEN` after a rate limit, that has no effect; wait and try again ([#2568](https://github.com/Signet-AI/signetai/issues/2568)).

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

If `agent.yaml` uses Windows (CRLF) line endings and already has an `updates` block, the commands report success but add a second block, which makes the file invalid ([#2569](https://github.com/Signet-AI/signetai/issues/2569)). Edit the settings by hand in that case.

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

This works for release builds on macOS and Windows, and for the AppImage on Linux. For the `.deb` package, download the new version from [GitHub Releases](https://github.com/Signet-AI/signetai/releases). For an app you built from source, run `signet desktop install` again. On Linux, `signet update install` also tries to rebuild an app that `signet desktop install` set up, once the source checkout at `<workspace>/signetai` is up to date.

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

There is no rollback command. On Windows, follow the same order with File Explorer or PowerShell. Restore the backup you made in [Before updating](#before-updating), then install the older version. Memories saved after the backup are not in the restored workspace. If a step fails, fix it before you go on.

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

Do not start an older version on the upgraded workspace. Do not rename the database or edit the layout version to make it start.

Previous: [Operate your installation](/getting-started/operate/). Next: [Workspace v2](/workspace-v2/).
