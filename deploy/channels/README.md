# Desktop channel publishing

`generate-manifests.sh` writes package-manager manifests for the desktop app
into this directory. The output is ignored by Git:

- `homebrew/signet.rb`: a Homebrew cask for macOS arm64 and x64
- `winget/SignetAI.Signet.yaml`, `winget/SignetAI.Signet.locale.en-US.yaml`,
  and `winget/SignetAI.Signet.installer.yaml`: winget manifests for Windows x64

```bash
bash deploy/channels/generate-manifests.sh \
  <version> \
  <mac_arm_url> <mac_arm_sha256> \
  <mac_x64_url> <mac_x64_sha256> \
  <win_url> <win_sha256>
```

The generated winget installer manifest declares `InstallerType: wix`, but the
Windows desktop asset on each release is an NSIS `.exe` installer ([#2511](https://github.com/Signet-AI/signetai/issues/2511)).

## Publish flow

1. Run the Release workflow (`.github/workflows/release.yml`) with the `next`
   or `stable` channel. It calls the reusable Desktop Build workflow and
   attaches the desktop assets to the GitHub release. The `check` channel and
   tags do not publish desktop assets.
2. Run `generate-manifests.sh` with the desktop asset URLs and SHA-256
   checksums from that release.
3. Submit the updates:
   - Homebrew tap: replace `Casks/signet.rb`.
   - winget-pkgs: add the manifests under
     `manifests/s/SignetAI/Signet/<version>/`.
4. Merge the channel pull requests after their installer links and checksums
   validate.

Arch Linux metadata is generated separately; see `deploy/aur/README.md`.
