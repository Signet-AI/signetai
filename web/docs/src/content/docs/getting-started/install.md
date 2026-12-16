---
title: "Install"
description: "Install the Signet CLI and choose an interactive or headless setup route."
---

Choose one installation method. Native releases support macOS and Linux on x64 and ARM64, and Windows on x64.

## macOS and Linux

```bash
curl -fsSL https://signetai.sh/install.sh | bash
```

The script downloads the platform binary, checks its SHA-256 against the release manifest, and runs the binary's installer. It also downloads and verifies companion runtime assets when the manifest includes them. The default binary location is `~/.local/bin/signet`.

If your shell cannot find `signet`, follow the installer's PATH instructions. For the current Bash or zsh session:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Add the same export to your shell's startup file to keep it in future sessions. A piped install does not automatically edit that file.

### macOS Gatekeeper

The macOS CLI binaries (`signet-darwin-x64` and `signet-darwin-arm64`) are signed with a Developer ID but are not notarized. macOS may block a binary downloaded through a browser. Verify it first:

1. Download the binary and its `.sha256` file from the same release on [GitHub Releases](https://github.com/Signet-AI/signetai/releases), for example `signet-darwin-arm64` and `signet-darwin-arm64.sha256`.
2. Compare the checksums. The two lines must be identical:

```bash
cd ~/Downloads
shasum -a 256 signet-darwin-arm64 | awk '{print $1}'
cat signet-darwin-arm64.sha256
```

Then do one of these:

- Right-click the binary in Finder and choose **Open**.
- Choose **Open Anyway** in **System Settings > Privacy & Security**.
- Remove the quarantine attribute. Use the path where you saved the binary:

```bash
xattr -d com.apple.quarantine ~/Downloads/signet-darwin-arm64
```

## Windows

Run in PowerShell:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

The script supports Windows x64 only. It verifies the binary's size and SHA-256, verifies companion runtime assets when present, and installs to `%LOCALAPPDATA%\Programs\Signet` by default. It attempts to add the directory to your user PATH. Open a new PowerShell window afterward; if updating PATH failed, add the printed directory manually.

## npm or Bun

With Node.js and npm installed:

```bash
npm install -g signetai
```

Or with Bun:

```bash
bun add -g signetai
```

Every method installs the same compiled Signet binary; npm and Bun fetch it through the matching native package. The `signetai` package exposes `signet` and `signet-mcp`. Its `signet` launcher runs the platform's native binary. Installation uses a postinstall script to prepare the binary and runtime assets.

If Bun blocks that script, inspect the blocked scripts with `bun pm -g untrusted`, trust Signet's postinstall, and reinstall. If assets are still missing, use npm or a native installer.

The npm postinstall attempts to send an anonymous install count with version and platform. Set `SIGNET_TELEMETRY_OPTOUT=1` before installation to skip it. Runtime usage-data collection is a separate opt-in choice during setup.

## Verify and continue

```bash
signet --version
signet setup
```

Use [Set up Signet](/getting-started/setup/) for dashboard onboarding, or [Headless setup](/getting-started/setup/#headless-setup) for servers and scripts. Installation alone does not configure a workspace.

## Nightly channel

Nightly uses the npm `next` tag and may be unstable. To install that channel instead of stable:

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

These select the downloaded release, not the daemon's saved update channel. After setup, with the daemon running, select the channel for future Signet updates:

```bash
signet update channel nightly
```

To select stable updates again:

```bash
signet update channel stable
```

Changing the channel does not itself install another version. See [Upgrade](/upgrading/) for update operations.

For development from source, see [Contributing](/contributing/).
