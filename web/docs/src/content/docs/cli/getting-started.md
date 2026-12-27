---
title: "Install and configure"
description: "Install Signet, run setup, choose a workspace, and manage GraphIQ code retrieval."
---

For a first local install, use [Quickstart](/quickstart/). For scripted setup, see [Headless setup](/getting-started/setup/#headless-setup).

## Installation

```bash
curl -fsSL https://signetai.sh/install.sh | bash
# or
npm install -g signetai
# or
bun add -g signetai

signet --help
```

On npm 12, use `npm install -g --allow-remote=all --allow-scripts=signetai signetai`; see [npm or Bun](/getting-started/install/#npm-or-bun).

On Windows x64, use the PowerShell installer:

```powershell
iwr -useb https://signetai.sh/install.ps1 | iex
```

Use one installation route per machine. Each route installs the same compiled Signet binary; package-manager routes use the matching native package. See [Install](/getting-started/install/) for platform notes.

### macOS Gatekeeper

The macOS binaries are signed but not notarized, so macOS may block one downloaded through a browser. See [macOS Gatekeeper](/getting-started/install/#macos-gatekeeper) on the install page.

## `signet install`

Copies the running `signet` binary to a directory on `PATH`. Run it from the compiled binary; the installer scripts do this for you.

| Option | Default | Meaning |
|---|---|---|
| `--bin-dir <path>` | `~/.local/bin`, or `%LOCALAPPDATA%\Programs\Signet` on Windows | Where to put the binary. |
| `--force` | off | Replace an existing `signet` binary. |
| `--connector-assets <path>` | | Connector asset tarball (`signet-connectors-*.tar.gz`) to unpack next to the binary. |
| `--daemon-js-assets <path>` | | Bun daemon bundle tarball to unpack next to the binary. |
| `--json` | off | Print the result as JSON. |

If the directory is not on your `PATH`, the command adds it to your Bash or Zsh profile in an interactive terminal, or prints how to add it. If a daemon is running, use `signet daemon restart` afterward.

## `signet setup`

```bash
signet setup
signet setup --path /custom/workspace
signet setup --join https://signet.example.com
signet setup --host --public-url https://signet.example.com
signet setup --schema
signet setup --file ./setup-plan.json --dry-run
```

With no options in a terminal, setup asks whether to set up Signet for yourself, join an organization, or host one. For yourself, it creates the workspace and opens onboarding in Signet Desktop or your browser. It does not reset an existing workspace.

### Organization options

| Option | Meaning |
|---|---|
| `--join <url>` | Sign in to an organization instead of creating a workspace. Runs `signet login --url <url>`. Accepts only `--device-code` and `--non-interactive` next to it; connect harnesses after you sign in. |
| `--host` | Create an organization instance on this machine. |
| `--port <port>` | Port for the organization daemon. Requires `--host`. |
| `--public-url <url>` | Public URL for `--host`. Setup checks it. |
| `--device-code` | Print the sign-in URL instead of opening a browser. |

`--join` and `--host` cannot be combined. `--host` also accepts `--path`, `--dry-run`, and the workspace protection options. See [Set up an organization](/organization/setup/).

### Plan options

| Option | Meaning |
|---|---|
| `--non-interactive` | Run without prompts, using the flags below. |
| `--file <path>` | Apply a setup plan from a JSON file. |
| `--json <plan>` | Apply an inline JSON setup plan. |
| `--schema` | Print the JSON Schema for setup plans and exit. Takes no other setup options. |
| `--dry-run` | Print the resolved plan, or the `--host` settings, as JSON without applying it. Without `--host`, new directories only. |

A plan is for a fresh setup. Reconfigure an existing workspace in the dashboard or with `--non-interactive`.

Setup refuses a flag that is empty, not valid, or not supported for the workspace it finds. It names the flag and changes nothing. See [Existing workspaces](/getting-started/setup/#existing-workspaces).

### Identity, location, and harness options

| Option | Meaning |
|---|---|
| `-p, --path <path>` | Workspace path. |
| `--name <name>`, `--description <description>` | Agent name and description. |
| `--identity-mode <mode>` | `managed` or `off`. |
| `--identity-preset <preset>` | `minimal`, `hermes`, `openclaw`, or `custom`. |
| `--harness <harness>` | Harness to connect. Repeatable or comma-separated. |
| `--agent <name:policy[:group]>` | Add a named agent. Policy is `isolated`, `shared`, or `group`. Repeatable. |
| `--network-mode <mode>` | `localhost` or `tailscale`. |
| `--remote-url <url>` | Use a daemon on another machine instead of starting one. |
| `--deployment-type <type>` | `local`, `vps`, or `server`. Changes inferred defaults only. |
| `--openclaw-runtime-path <mode>` | `plugin` or `legacy`. Requires `--harness openclaw`. |
| `--configure-openclaw-workspace` | Update discovered OpenClaw configs to use this workspace. Requires `--harness openclaw` and a readable OpenClaw config. |

Harness names: `claude-code`, `codex`, `kimi`, `opencode`, `forge`, `openclaw`, `oh-my-pi`, `pi`, `hermes-agent`, `gemini`, `muse-code`.

### Inference and search options

| Option | Meaning |
|---|---|
| `--embedding-provider <provider>` | `native`, `llama-cpp`, `ollama`, `openai`, or `none`. |
| `--embedding-model <model>` | Embedding model. `native` has one model; `openai` accepts `text-embedding-3-small` or `text-embedding-3-large`. |
| `--extraction-provider <provider>` | `acpx`, `claude-code`, `codex`, `llama-cpp`, `ollama`, `opencode`, `openrouter`, `openai-compatible`, or `none`. |
| `--extraction-model <model>` | Extraction model. Requires `--extraction-provider`. |
| `--extraction-endpoint <url>` | Endpoint for `openai-compatible`. |
| `--aggregate-recall-provider`, `--aggregate-recall-model`, `--aggregate-recall-endpoint` | A separate provider for aggregate recall. Requires `--extraction-provider`. |
| `--enable-dreaming` | Turn Dreaming back on for an existing workspace. It is on by default. |

If you choose Ollama and it is not reachable, setup keeps Ollama and reports the problem. Run `signet doctor` after Ollama is ready.

### Other options

| Option | Meaning |
|---|---|
| `--open-dashboard` | Open the dashboard when setup finishes. |
| `--skip-git` | Do not create a Git repository or setup commits. |
| `--disable-signet-secrets` | Install the Signet Secrets plugin but leave it off. |
| `--with-graphiq`, `--disable-graphiq` | Turn the optional GraphIQ plugin on, or leave it off. |
| `--obsidian-source <path[::name]>` | Add an Obsidian vault source. Repeatable. |
| `--create-local-backup` | Take a local snapshot when OpenClaw uses this workspace and it has no Git `origin`. |
| `--allow-unprotected-workspace` | Finish without that protection. |

## `signet configure`

```bash
signet configure
signet config
```

Opens the same dashboard onboarding as `signet setup`. For scripted changes, use `signet setup --non-interactive`.

## `signet workspace`

```bash
signet workspace status
signet workspace set /path/to/workspace
signet workspace set /path/to/workspace --force
```

| Command | What it does |
|---|---|
| `signet workspace status` | Show the active workspace and where the choice came from. |
| `signet workspace set [path]` | Save a new default workspace and copy files to it. Without a path, it asks. |

| `set` option | Meaning |
|---|---|
| `--force` | Overwrite files that already exist at the destination. |
| `--no-patch-openclaw` | Do not update OpenClaw configs that point at the old workspace. |

Stop the daemon before `workspace set` and start it afterward. See [Change the saved workspace](/configuration/workspace-identity/#change-the-saved-workspace).

## `signet index`

```bash
signet index .
signet index . --no-install
```

Indexes a project with GraphIQ and makes it the active code project. The index is stored in `<path>/.graphiq/`, not in Signet memory. On a personal workspace, it offers to install GraphIQ if missing; `--no-install` skips that.

## `signet graphiq`

| Command | What it does |
|---|---|
| `signet graphiq install` | Install and enable the GraphIQ plugin. |
| `signet graphiq status` | Status for the active project. |
| `signet graphiq doctor` | Check the active index. |
| `signet graphiq upgrade-index` | Rebuild stale index files for the active project. |
| `signet graphiq dead-code` | Find unreachable code in the active project. |
| `signet graphiq update` | Update the GraphIQ binary on the daemon host. Needs the daemon. |
| `signet graphiq uninstall [--purge-indexes]` | Disable the plugin. `--purge-indexes` also deletes known `.graphiq` directories. |

On a workspace in organization mode, `index`, `install`, `status`, and `uninstall` need the running daemon, and `--purge-indexes` is not available.
