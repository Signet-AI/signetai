---
title: "Install"
description: "Install the Signet CLI on macOS, Linux, or Windows with the native installer, npm, or Bun."
---

Choose one method and use it for the whole machine. Signet runs on macOS and Linux (x64 and ARM64) and on Windows x64. The Linux binaries need glibc, so they do not run on Alpine and other musl distributions.

## macOS and Linux

```bash
curl -fsSL https://signetai.sh/install.sh | bash
```

The script downloads the binary for your platform, checks its SHA-256 against the release manifest, and installs it as `~/.local/bin/signet`. It also checks and unpacks the runtime files that harness connectors use, into `~/.local/runtime`. If a Signet daemon was already running, run `signet daemon restart` afterward and [check the running version](/upgrading/#verify-the-running-daemon).

If the installer says `~/.local/bin` is not on your `PATH`, run the commands it prints. A piped install never edits your shell profile. For the current Bash or Zsh session:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Add the same line to your shell profile to keep it.

To install somewhere else, pass `--bin-dir`. The runtime files go in a `runtime` folder next to that directory:

```bash
curl -fsSL https://signetai.sh/install.sh | bash -s -- --bin-dir "$HOME/tools/bin"
```

### macOS Gatekeeper

The macOS CLI binaries are signed with a Developer ID but are not notarized. macOS may block one that you download with a browser. The install script, npm, and Bun do not normally trigger this check.

To use a browser download:

1. From one release on [GitHub Releases](https://github.com/Signet-AI/signetai/releases), download these files to the same folder:

   - The binary: `signet-darwin-arm64` for Apple silicon, or `signet-darwin-x64` for Intel
   - The binary's `.sha256` file
   - `signet-connectors-<version>.tar.gz`
   - `native-manifest.json`, which step 4 uses to check the archive

   On Intel, replace `signet-darwin-arm64` with `signet-darwin-x64` in every command below.

2. Compare the checksums. The two lines must be identical:

   ```bash
   cd ~/Downloads
   shasum -a 256 signet-darwin-arm64 | awk '{print $1}'
   cat signet-darwin-arm64.sha256
   ```

3. Make the file executable and remove the quarantine attribute:

   ```bash
   chmod +x signet-darwin-arm64
   xattr -d com.apple.quarantine signet-darwin-arm64
   ```

   Instead of `xattr`, you can run the file once after `chmod`, then choose **Open Anyway** in **System Settings > Privacy & Security**.

4. Install it, using the version you downloaded:

   ```bash
   ./signet-darwin-arm64 install --connector-assets signet-connectors-1.0.1.tar.gz
   ```

   If `~/.local/bin/signet` already exists, this keeps the old binary. To replace it, [back up your workspace](/upgrading/#before-updating), then add `--force`.

If you use the [`bun-js` daemon runtime](/daemon/), also download `signet-daemon-js-<version>.tar.gz` and pass it with `--daemon-js-assets`.

## Windows

Run in PowerShell:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

The script checks the size and SHA-256 of each download, installs `signet.exe` to `%LOCALAPPDATA%\Programs\Signet`, and adds that directory to your user `PATH`. Open a new PowerShell window afterward. If it could not update `PATH`, add the directory it prints yourself.

Two environment variables change this. Set them before you run the script:

- `SIGNET_BIN_DIR` installs to another directory.
- `SIGNET_PERSIST_PATH=0` leaves `PATH` alone.

## npm or Bun

Check your npm version with `npm --version`. With npm 11 or earlier:

```bash
npm install -g signetai
```

With npm 12, the default settings skip the Signet binary and its install script, so allow both ([#2564](https://github.com/Signet-AI/signetai/issues/2564)):

```bash
npm install -g --allow-remote=all --allow-scripts=signetai signetai
```

With Bun:

```bash
bun add -g signetai
```

Every method installs the same compiled Signet binary. npm and Bun get it from the matching native package. They also add the `signet-mcp` command, which the native installers do not.

A postinstall script checks the binary and downloads the connector files. Bun may block that script. If `signet` reports that install assets are incomplete, reinstall and trust the script:

```bash
bun add -g --trust signetai
```

If assets are still missing, use npm or a native installer. If `signet` prints `Signet native binary is missing` after an npm 12 install, run the npm 12 command above.

The postinstall script also sends one anonymous install count: version, platform, deployment role, and install channel. Set `SIGNET_TELEMETRY_OPTOUT=1` before installing to skip it. All other usage data is opt-in; see [Telemetry](/analytics/).

## Other packages

The CLI is not published to Homebrew, winget, or the AUR. The `signet` packages in Homebrew and the AUR are unrelated projects.

For Docker, see [Self-hosting](/self-hosting/). The desktop app for macOS, Windows x64, and Linux x64 is attached to each [GitHub release](https://github.com/Signet-AI/signetai/releases); to build it yourself, see [Desktop builds](/desktop-builds/).

## Check the install

```bash
signet --version
```

Then run `signet setup`. Installing does not create a workspace. See [Set up Signet](/getting-started/setup/), or [Headless setup](/getting-started/setup/#headless-setup) for servers and scripts.

## Install a specific version

Give the version without a leading `v`.

macOS or Linux:

```bash
curl -fsSL https://signetai.sh/install.sh | SIGNET_VERSION=1.0.1 bash
```

Windows:

```powershell
$env:SIGNET_VERSION = "1.0.1"
iwr -useb https://signetai.sh/install.ps1 | iex
Remove-Item Env:SIGNET_VERSION
```

npm 11 or earlier:

```bash
npm install -g signetai@1.0.1
```

npm 12:

```bash
npm install -g --allow-remote=all --allow-scripts=signetai signetai@1.0.1
```

Bun:

```bash
bun add -g signetai@1.0.1
```

To replace a newer version with an older one, read [Roll back](/upgrading/#roll-back) first.

## Nightly channel

Nightly builds may be unstable. To install the current one:

macOS or Linux:

```bash
curl -fsSL https://signetai.sh/install.sh | SIGNET_CHANNEL=nightly bash
```

Windows:

```powershell
$env:SIGNET_CHANNEL = "nightly"
iwr -useb https://signetai.sh/install.ps1 | iex
Remove-Item Env:SIGNET_CHANNEL
```

npm 11 or earlier:

```bash
npm install -g signetai@next
```

npm 12:

```bash
npm install -g --allow-remote=all --allow-scripts=signetai signetai@next
```

This selects only the build installed now. Later updates use the channel saved in your workspace, which is stable by default; see [Update channels](/upgrading/#update-channels).

To run Signet from source, see [Contributing](/contributing/).
