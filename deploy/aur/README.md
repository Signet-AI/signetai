# Arch package metadata

`generate-pkgbuild.sh` writes the metadata for the `signet-desktop-bin` AUR
package, which installs the x86_64 desktop AppImage from a GitHub release:

```bash
bash deploy/aur/generate-pkgbuild.sh <version> <appimage_url> <sha256>
```

It writes `deploy/aur/PKGBUILD` and `deploy/aur/.SRCINFO`. Both are ignored by
Git.

When the Release workflow builds desktop assets for a release, the Desktop
Build workflow runs this script for the Linux AppImage, uploads the two files
as the `aur-metadata` artifact, and checks in an Arch Linux container that
`.SRCINFO` matches `makepkg --printsrcinfo`. CI does not publish to the AUR.
To publish, copy both files into the `signet-desktop-bin` AUR repository.
