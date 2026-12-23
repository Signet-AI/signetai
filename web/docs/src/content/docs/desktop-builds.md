---
title: "Desktop builds"
description: "Build and install the Signet desktop app from source."
---

Most people should install the desktop app from a release. Build it from source when you are developing Signet or testing an unreleased change.

```bash
signet desktop build
signet desktop install
```

`build` produces the app in `surfaces/desktop/release` of the source checkout. `install` builds it and then installs it. `signet desktop install --skip-build` installs the newest artifact that is already built. The command reference is in [CLI operations](/cli/operations/).

## Requirements

- Bun 1.4.2 or newer.
- A Rust toolchain from [rustup](https://rustup.rs), with `cargo` on `PATH`. The build compiles the Rust core addon with the version pinned in `platform/core/rust-toolchain.toml`.

Before it syncs source or installs dependencies, `build` and `install` check the Bun version:

- In an interactive terminal, an older Bun prompts you to run `bun upgrade --stable`. Declining stops the command. The version is checked again after the upgrade.
- If you installed Bun with a package manager, decline and upgrade with that package manager.
- In a non-interactive terminal, an older Bun stops the command. Upgrade Bun yourself and retry.
- `--skip-build` does not build, so it does not check Bun.

## When a build fails

A failed `build` or `install` exits `1` and ends with `Signet desktop build failed` or `Signet desktop install failed`, followed by the error. If the Rust core addon is the cause, look higher up for a line that starts with `build-core-binding:`, or for a compiler or file error.

| Message | What to do |
|---|---|
| `Could not check Bun (<path> --version failed: ...)` | The message shows which `bun` ran and why it failed, or says `no bun executable found on PATH`. Install or repair Bun 1.4.2 or newer. |
| `Signet desktop requires Bun 1.4.2 or newer; found ...` | Upgrade Bun. |
| `build-core-binding: could not find "cargo" on PATH` | Install the Rust version the message names with `rustup toolchain install <version>`, and put `~/.cargo/bin` on `PATH`. |
| `build-core-binding:` with a `cargo build` command that `exited with status ...` | Read the compiler output above it. The message repeats the Rust install steps, but the cause can be a compile error. |
| `build-core-binding:` with a `tsc` command that `exited with status ...` | Read the TypeScript output above it. If TypeScript or a dependency is missing, run `bun install` at the repository root. |
| `Could not update Signet source checkout before desktop build: ...` | Fix the Git problem it names, or build your own clone with `--repo`. |

If your changes were stashed before the failure, the message also gives the command that restores them.

## Source checkout

By default, `build` and `install` use a managed checkout at `<workspace>/signetai`. If it does not exist, they clone it. If it exists, they fetch and update it before building.

- Generated build output does not block the update.
- Your own uncommitted changes are saved in a named Git stash before the update. They stay stashed after the build, and the command prints the stash name and the command to restore it.
- If the checkout is already current, your changes stay in place.
- The command stops without changing the checkout when it is on a branch other than the default branch, has a detached HEAD, has unresolved merge conflicts, or points `origin` at a different remote.

Setup and `signet workspace set` never clone this checkout. `signet sync` and Signet updates refresh it when it exists but do not create it. After a Signet update, a desktop app installed by `signet desktop install` is rebuilt from the managed checkout. If you deleted the checkout, that rebuild is skipped; run `signet desktop install` again to restore it.

To build your own clone instead, pass `--repo <path>` or set `SIGNET_SOURCE_DIR`. Signet then builds that checkout as it is, with no sync.

`--skip-build` also skips the sync. It neither creates nor updates the managed checkout, so it needs an existing one: `--repo`, `SIGNET_SOURCE_DIR`, the managed path, or a Signet checkout that contains the current directory.

## Install locations

| Platform | Location |
|---|---|
| macOS | `~/Applications/Signet.app` |
| Windows | `%LOCALAPPDATA%\Programs\Signet Desktop` |
| Linux | `~/.local/share/signet/desktop/Signet.AppImage`, launched by `~/.local/bin/signet-desktop` |

On Linux, the install also adds a `signet.desktop` entry and an icon under `~/.local/share`.

On Windows, the install runs the uninstaller for the legacy `%LOCALAPPDATA%\Programs\@signetdesktop` app. It keeps the desktop profile and any unrelated files in that directory, and points the Signet Start Menu shortcut at the new executable.

These locations are separate from the `signet` CLI installation.
