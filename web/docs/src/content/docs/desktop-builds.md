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

- Bun 1.5.0 or newer.
- A Rust toolchain from [rustup](https://rustup.rs), with `cargo` on `PATH`. The build compiles the Rust core addon with the version pinned in `platform/core/rust-toolchain.toml`.

If Bun is too old, an interactive terminal offers to run `bun upgrade --stable`. If you installed Bun with a package manager, decline and upgrade with that instead.

## When a build fails

The command ends with the error. If the Rust core addon is the cause, look higher up for a line that starts with `build-core-binding:`.

| Message | What to do |
|---|---|
| `Could not check Bun (<path> --version failed: ...)` | Install or repair Bun 1.5.0 or newer. |
| `Signet desktop requires Bun 1.5.0 or newer; found ...` | Upgrade Bun. |
| `build-core-binding: could not find "cargo" on PATH` | Install the Rust version the message names with `rustup toolchain install <version>`, and put `~/.cargo/bin` on `PATH`. |
| `build-core-binding:` with a `cargo build` command that `exited with status ...` | Read the compiler output above it. |
| `build-core-binding:` with a `tsc` command that `exited with status ...` | Read the TypeScript output above it. If TypeScript or a dependency is missing, run `bun install` at the repository root. |
| `Could not update Signet source checkout before desktop build: ...` | Fix the Git problem it names, or build your own clone with `--repo`. |

If your changes were stashed before the failure, the message also gives the command that restores them.

## Source checkout

By default, `build` and `install` use a managed checkout at `<workspace>/signetai`. If it does not exist, they clone it. If it exists, they fetch and update it before building.

- Your own uncommitted changes are saved in a named Git stash before the update. They stay stashed after the build, and the command prints the stash name and the command to restore it.
- The command stops without changing the checkout when it is on a branch other than the default branch, has a detached HEAD, has unresolved merge conflicts, or points `origin` at a different remote.

`signet sync` and `signet update install` refresh this checkout when it exists. On Linux, `signet update install` then also tries to rebuild an app that `signet desktop install` set up. If the rebuild fails, it prints the build error; fix it, then run `signet desktop install`.

To build your own clone instead, pass `--repo <path>` or set `SIGNET_SOURCE_DIR`. Signet then builds that checkout as it is, with no sync.

`--skip-build` also skips the sync, so it needs an existing checkout.

## Install locations

| Platform | Location |
|---|---|
| macOS | `~/Applications/Signet.app` |
| Windows | `%LOCALAPPDATA%\Programs\Signet Desktop` |
| Linux | `~/.local/share/signet/desktop/Signet.AppImage`, launched by `~/.local/bin/signet-desktop` |

On Linux, the install also adds a `signet.desktop` entry and an icon under `~/.local/share`.

These locations are separate from the `signet` CLI installation.
