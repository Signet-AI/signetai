---
title: "Install"
description: "Install the Signet CLI on macOS, Linux, or Windows with the native installer, npm, or Bun."
---

Choose one method and use it for the whole machine. Signet runs on macOS and Linux (x64 and ARM64) and on Windows x64. The Linux binaries need glibc, so they do not run on Alpine and other musl distributions.

## macOS and Linux

```bash
curl -fsSL https://signetai.sh/install.sh | bash
```

The script downloads the binary for your platform, checks its SHA-256 against the release manifest, and installs it as `~/.local/bin/signet`. It also checks and unpacks the runtime files that harness connectors use, into `~/.local/runtime`. If a Signet daemon is already running, it restarts on the new binary.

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

1. From one release on [GitHub Releases](https://github.com/Signet-AI/signetai/releases), download the binary (`signet-darwin-arm64` for Apple silicon, `signet-darwin-x64` for Intel), its `.sha256` file, and `signet-connectors-<version>.tar.gz`.
2. Compare the checksums. The two lines must be identical:

   ```bash
   cd ~/Downloads
   shasum -a 256 signet-darwin-arm64 | awk '{print $1}'
   cat signet-darwin-arm64.sha256
   ```

3. Remove the quarantine attribute and make the file executable:

   ```bash
   xattr -d com.apple.quarantine signet-darwin-arm64
   chmod +x signet-darwin-arm64
   ```

   Instead of `xattr`, you can run the file once, then choose **Open Anyway** in **System Settings > Privacy & Security**.

4. Install it, using the version you downloaded:

   ```bash
   ./signet-darwin-arm64 install --connector-assets signet-connectors-1.0.1.tar.gz
   ```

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

With npm:

```bash
npm install -g signetai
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

If assets are still missing, use npm or a native installer.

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

npm or Bun:

```bash
npm install -g signetai@1.0.1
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

npm:

```bash
npm install -g signetai@next
```

This picks the build to install now. Later updates still follow the stable channel until you change it; see [Update channels](/upgrading/#update-channels).

To run Signet from source, see [Contributing](/contributing/).
