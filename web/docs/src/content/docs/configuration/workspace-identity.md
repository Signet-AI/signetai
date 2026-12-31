---
title: "Workspace and identity"
description: "How Signet picks a workspace, what the workspace contains, identity files, embedding and search settings, and backups."
---

A workspace is the directory that holds one Signet installation's configuration, identity files, database, transcripts, and runtime state.

## Workspace selection

The CLI picks the workspace from the first source that is set:

1. `--path <dir>`, on commands that accept it, such as `signet setup`, `signet daemon start`, and `signet status`.
2. `SIGNET_PATH`.
3. `SIGNET_WORKSPACE`.
4. The saved selection in `$XDG_CONFIG_HOME/signet/workspace.json`. When `XDG_CONFIG_HOME` is unset, the file is `~/.config/signet/workspace.json`.
5. `~/.agents`.

The daemon uses the same order without step 1.

Check the result before you start or debug a daemon:

```bash
signet workspace status
```

It prints the active path, its state, and where the selection came from (`env`, `config`, or `default`).

The daemon and `signet daemon start` refuse to start when the selected workspace is:

- **missing**: the directory was selected explicitly but does not exist
- **incomplete**: it has a config file but no database, or a database but no config file

Signet does not recreate a missing or incomplete workspace. Restore it, or run `signet setup` for that path.

### Change the saved workspace

`signet workspace set` moves your workspace to another directory: it copies everything, then selects the copy. The old workspace stays as it is.

```bash
signet daemon stop
signet workspace set /path/to/workspace
signet daemon start
signet sync
```

`signet sync` gives connected harnesses the new path. Check your memories and secrets, then delete the old directory. Logs are not copied, so save the ones you need first.

Before you start:

- Stop the daemon. The command refuses while a Signet process uses the workspace.
- Choose a missing or empty directory. The command refuses one that has files. It also refuses a mount point; choose a directory inside it.
- Mount every disk that the workspace uses. The command refuses if a `database`, `data`, `transcripts`, `runtime`, or `imports` path outside the workspace is missing, or is a link that leads nowhere.
- Unlock your system keychain if you use [secrets](/secrets/). If their key can't be carried over, the old workspace stays selected.

The command makes the copy in a directory named `<name>.signet-move-<id>` beside the new path, and renames it when it is complete. If the command fails or is interrupted, the old workspace stays selected. Run the same command again: it removes the unfinished copy and starts over. An unfinished copy that you used as a workspace is left alone.

If the copy was completed but not selected, the new path already has files. The error message says whether to select it with `--use-existing` or to delete it and start over.

The command also:

- brings a database, transcripts, or other Signet state stored outside the workspace into the new directory. `files` and `skills` directories outside the workspace stay where they are.
- updates discovered OpenClaw configs to the new path, unless you pass `--no-patch-openclaw`.
- names settings that still point to the old path. If `SIGNET_PATH` or `SIGNET_WORKSPACE` is set, change it yourself.

To select a workspace that already exists, for example to go back to the old one, add `--use-existing`. It copies nothing, so memories saved since the move stay in the other workspace.

Without a path, the command offers a list of detected workspaces in an interactive terminal.

Do not point two daemons at the same workspace.

## Workspace files

`workspace-layout.json` selects the storage layout. New workspaces use v2. [Workspace v2](/workspace-v2/) describes layout versions, path overrides, and the v1 upgrade. The paths below are the v2 defaults.

| Path | Owner | Contents |
|---|---|---|
| `agent.yaml` | You | Configuration. See [Configuration](/configuration/). |
| `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md` | You | Identity and user context. See [Identity files](#identity-files). |
| `HEARTBEAT.md`, `BOOTSTRAP.md` | You | Prompts for heartbeat and bootstrap sessions |
| `MEMORY.md` | Daemon | Working-memory projection written by Dreaming. See [MEMORY.md](/pipeline/#memorymd). |
| `SIGNET-ARCHITECTURE.md` | Daemon | Generated file. The daemon overwrites your edits. |
| `.sigignore` | You | Ignore patterns for the workspace file watcher |
| `workspace-layout.json` | Daemon | Layout version and path overrides |
| `skills/` | You and `signet skill` | Installed skills |
| `files/` | You | Import inbox |
| `data/signet.db` | Daemon | SQLite database. Do not edit it while the daemon runs. |
| `data/imports/` | Daemon | Retained originals of imported files |
| `transcripts/` | Daemon | Session transcripts as JSONL |
| `runtime/` | Daemon | PID file, logs, locks, the token signing secret `auth-secret`, and downloaded accelerator runtimes |
| `cache/` | Daemon | Rebuildable cache |
| `.secrets/` | Daemon | Encrypted secret store. See [Secrets](/secrets/#storage-and-recovery). |

## Identity files

The `identity` block decides which files load at session start:

```yaml
identity:
  preset: openclaw
```

| Preset | Startup files | Special files |
|---|---|---|
| `minimal` | `AGENTS.md` | none |
| `hermes` | `SOUL.md`, `AGENTS.md` | none |
| `openclaw` | `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md` | `HEARTBEAT.md` (heartbeat), `BOOTSTRAP.md` (bootstrap) |
| `custom` | `AGENTS.md` | none |

To choose files yourself, list them under `identity.startup.load`:

```yaml
identity:
  preset: custom
  startup:
    load:
      - path: AGENTS.md
        budget: 12000
      - path: SOUL.md
        role: persona
        budget: 4000
  special:
    - path: HEARTBEAT.md
      kind: heartbeat
      budget: 4000
```

- The list replaces the preset's startup files. Session start still adds `AGENTS.md` and `MEMORY.md`. To leave them out, use `includeIdentity`, `includeRecentContext`, or a context profile in [Hooks and context injection](/configuration/hooks/).
- `path` must be relative to the workspace and cannot contain `..`. A plain string also works as an entry.
- `budget` is a positive number of characters. `enabled: false` skips an entry.
- `identity.special` entries need `kind: heartbeat` or `kind: bootstrap`. Loading them is up to the harness.
- With no `identity.startup.load` and no preset, the startup files and budgets are `AGENTS.md` (12,000), `SOUL.md` (4,000), `IDENTITY.md` (2,000), `USER.md` (6,000), and `MEMORY.md` (10,000).

`identity.mode` sets how Signet uses the files:

| Mode | Behavior |
|---|---|
| `managed` (default) | Identity files load at session start, and the daemon syncs identity into the connected harnesses' files |
| `passthrough` | Identity files load at session start. The daemon does not sync harness identity files and removes stale ones it generated. |
| `off` | No identity files load |

## Embeddings and search

### `embedding`

```yaml
embedding:
  provider: ollama
  model: nomic-embed-text
  dimensions: 768
```

| Key | Default | Accepted values | Meaning |
|---|---|---|---|
| `provider` | `native` | `native`, `llama-cpp`, `ollama`, `openai`, `none` | Embedding backend. `none` turns embeddings off. |
| `model` | `nomic-embed-text-v1.5` | string | Model name sent to the provider |
| `dimensions` | `768` | positive integer | Vector size. Must match the model. |
| `base_url` | `ollama`: `http://127.0.0.1:11434`; `llama-cpp`: `http://127.0.0.1:8080`; `openai`: `https://api.openai.com/v1` | full URL | Provider endpoint |
| `api_key` | none | literal, `$secret:NAME`, or `op://` reference | Key for an OpenAI-compatible endpoint. Store it with [Secrets](/secrets/) and use `$secret:NAME`. |
| `promptSubmitTimeoutMs` | `1000` | 1000–300000 | How long the prompt-submit hook waits for the query embedding |
| `llamaCppMaxInputTokens` | `1400` | 128–131072 | Input token cap for llama.cpp embeddings |
| `idleTtlMs` | `600000` | integer, 1000–86400000 | Idle time before the native model is unloaded |
| `warmNative` | `true` | boolean | Use the built-in native model. With `false`, Signet uses a local llama.cpp or Ollama server instead. Keep it `true` with `runtime: onnxruntime`. |
| `preloadNative` | `false` | boolean | Check the native provider at startup |
| `runtime` | `wasm` | `wasm`, `onnxruntime` | Native embedding runtime. See [Speed up recall](/recall-acceleration/). |
| `onnxRuntimePath` | none | absolute path or `~/` path | `onnxruntime-node` package directory |
| `costRates` | none | map of provider to USD per million input tokens | Embedding cost reporting. See [Telemetry](/analytics/). |

Changing the provider, model, or dimensions starts a staged index rebuild the next time the daemon starts. Recall keeps using the current index until the new one is ready. `GET /api/status` reports progress in `embedding.migration`.

### `search`

| Key | Default | Accepted values | Meaning |
|---|---|---|---|
| `top_k` | `20` | positive integer | Candidates collected per retrieval channel |
| `min_score` | `0.1` | 0–1 | Minimum keyword or vector score a hit needs before rank fusion |
| `rehearsal_enabled` | `true` | boolean | Boost memories that were recalled often and recently |
| `rehearsal_weight` | `0.1` | 0–1 | Strength of that boost |
| `rehearsal_half_life_days` | `30` | ≥ 1 | How fast the boost fades after the last access |
| `temporal_prior_enabled` | `true` | boolean | Boost newer memories when a query asks for recent information and sets no date range |
| `temporal_prior_weight` | `0.15` | 0–1 | Strength of that boost |
| `temporal_prior_half_life_days` | `14` | 1–365 | How fast the boost fades with memory age |
| `transcript_evidence_limit` | `2` | integer 0–5 | Most session transcript excerpts recall returns. `0` turns them off. |

Values outside these ranges reject the config file. Changes apply to the next recall without a restart.

## Source control and backups

### Git

Setup writes Signet's `.gitignore` template only when the workspace has no `.gitignore`. The template tracks Markdown, JSON, JSONL, HTML, and YAML files and the `skills/`, `tools/`, and `dreaming/` directories, and ignores everything else. When the workspace root is a Git repository, the daemon also adds `.secrets/`, `cache/`, `data/`, `files/`, and `runtime/` to Signet's block in the file at startup.

`agent.yaml`, the identity files, and `transcripts/**/*.jsonl` are tracked. Transcripts contain full conversation text. Check what a remote can see before you push the workspace. Auto-commit and sync are set under `git`; see [Operations API](/api/operations/).

### Backups

A Git repository of the workspace is not a backup of its state. A full backup needs:

- `data/` (the database and imported originals)
- `transcripts/`
- `.secrets/`, plus the platform keychain entry that holds its key. See [Secrets](/secrets/#storage-and-recovery).
- `runtime/auth-secret`, if you issue tokens. Tokens signed with a lost secret stop working.
- the authored files at the root and `skills/`
- `workspace-layout.json`, and every path it overrides. Overrides can point outside the workspace root.

Stop the daemon before you copy `data/`. A SQLite copy taken during writes can be inconsistent. For a portable export, see [Data portability](/cli/data-portability/). For Docker volumes, see [Self-hosting](/self-hosting/#back-up-and-upgrade).
