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

The daemon uses the same order without step 1. `signet daemon start --path <dir>` starts the daemon with `SIGNET_PATH` set to that directory. Empty environment variables are skipped, and a leading `~` is expanded.

When no environment variable is set and `workspace.json` is not valid JSON or has an empty `workspace` value, the CLI exits with an error and the daemon does not start. Signet does not fall back to `~/.agents` in that case.

Check the result before you start or debug a daemon:

```bash
signet workspace status
```

It prints the active path, its state, the source (`env`, `config`, or `default`), the `workspace.json` path, and the stored selection.

The daemon and `signet daemon start` refuse to start when the selected workspace is:

- **missing**: the directory was selected explicitly but does not exist
- **incomplete**: it has a config file but no database, or a database but no config file

Signet does not recreate a missing or incomplete workspace. Restore it, or run `signet setup` for that path. When the workspace was not selected explicitly and has no config and no database yet, `signet daemon start` runs setup in an interactive terminal and fails otherwise.

### Change the saved workspace

```bash
signet workspace set /path/to/workspace
```

This command:

1. copies the current workspace's files into the new directory, skipping symlinks and the runtime PID file and logs
2. stops with a list of conflicts if a file in the destination differs, unless you pass `--force`
3. updates discovered OpenClaw configs to the new path, unless you pass `--no-patch-openclaw`
4. writes `workspace.json`

Without a path, it offers a list of detected workspaces in an interactive terminal. Stop the daemon before you run it: the copy includes the SQLite database files and does not pause the daemon ([#2367](https://github.com/Signet-AI/signetai/issues/2367)). Start the daemon again afterward. `SIGNET_PATH` and `SIGNET_WORKSPACE` still take precedence over the saved selection.

Do not point two daemons at the same workspace.

## Workspace files

`workspace-layout.json` selects the storage layout. New workspaces use v2. [Workspace v2](/workspace-v2/) describes layout versions, path overrides, and the v1 upgrade. The paths below are the v2 defaults.

| Path | Owner | Contents |
|---|---|---|
| `agent.yaml` | You | Configuration. See [Configuration](/configuration/). |
| `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md` | You | Identity and user context. See [Identity files](#identity-files). |
| `HEARTBEAT.md`, `BOOTSTRAP.md` | You | Prompts for heartbeat and bootstrap sessions. `identity.special` can list them, but Signet's hooks do not load them. |
| `MEMORY.md` | Daemon | Working-memory projection written by Dreaming. See [MEMORY.md](/pipeline/#memorymd). |
| `SIGNET-ARCHITECTURE.md` | Daemon | Rewritten by the daemon when it differs from the generated version |
| `.sigignore` | You | Ignore patterns for the workspace file watcher. Changes apply without a restart. |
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

To choose files yourself, list them under `identity.startup.load`. A non-empty list replaces the preset's list of ordinary startup files. Session start adds `AGENTS.md` and, by default, the current `MEMORY.md` separately, whether or not the list names them. Use `hooks.sessionStart.includeIdentity`, `hooks.sessionStart.includeRecentContext`, or a context profile's identity file list to control those two. See [Hooks and context injection](/configuration/hooks/). Example:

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

- `path` must be relative to the workspace and cannot contain `..`. A plain string also works as an entry.
- `budget` is a positive number. `enabled: false` skips an entry.
- `identity.special` entries need `kind: heartbeat` or `kind: bootstrap`. The config accepts these entries, but Signet's hooks do not load them. Any heartbeat or bootstrap loading is up to the harness.
- With no `identity.startup.load` and no known preset, the startup files are `AGENTS.md` (12,000), `SOUL.md` (4,000), `IDENTITY.md` (2,000), `USER.md` (6,000), and `MEMORY.md` (10,000).

The identity mode is read from `capabilities.identity.mode`, then `identity.mode`:

| Mode | Behavior |
|---|---|
| `managed` (default) | Identity files load at session start, and the daemon syncs identity into the configured harnesses' files |
| `passthrough` | Identity files load at session start. The daemon does not sync harness identity files and removes stale ones it generated. |
| `off` | No identity files load. `identity.enabled: false` also selects `off`. |

Signet reads the `identity` block only from `agent.yaml` ([#2363](https://github.com/Signet-AI/signetai/issues/2363)). How identity is combined with memories at session start, and per-harness overrides, are covered in [Hooks and context injection](/configuration/hooks/).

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
| `provider` | `native` | `local` (same as `native`), `native`, `llama-cpp`, `ollama`, `openai`, `none` | Embedding backend. `none` turns embeddings off. |
| `model` | `nomic-embed-text-v1.5` | string | Model name sent to the provider |
| `dimensions` | `768` | positive integer | Vector size. Must match the model. |
| `base_url` | `ollama`: `http://127.0.0.1:11434`; `llama-cpp`: `http://127.0.0.1:8080`; `openai`: `https://api.openai.com/v1` | URL | Provider endpoint. `endpoint` is accepted as an alias. The loader checks only that it is a string, not that it is a valid URL, so supply a full absolute URL. |
| `api_key` | none | literal, `$secret:NAME`, or `op://` reference | Key for an OpenAI-compatible endpoint. Store it with [Secrets](/secrets/) and use `$secret:NAME`. |
| `promptSubmitTimeoutMs` | `1000` | 1000–300000 | How long the prompt-submit hook waits for the query embedding |
| `llamaCppMaxInputTokens` | `1400` | 128–131072 | Input token cap for llama.cpp embeddings |
| `idleTtlMs` | `600000` | integer, clamped to 1000–86400000 | Idle time before the native model is unloaded |
| `warmNative` | `true` | boolean | Use the built-in native model. With `false`, Signet skips it and tries a local llama.cpp or Ollama server instead; with `runtime: onnxruntime`, embedding fails. `SIGNET_EMBEDDING_WARM_NATIVE` overrides it. |
| `preloadNative` | `false` | boolean | Check the native provider at startup. Other providers are always checked at startup. |
| `runtime` | `wasm` | `wasm`, `onnxruntime` | Native embedding runtime. See [Speed up recall](/recall-acceleration/). |
| `onnxRuntimePath` | none | absolute path or `~/` path | `onnxruntime-node` package directory |
| `costRates` | none | map of provider to USD per million input tokens | Embedding cost reporting. `cost_rates` is an alias. See [Telemetry](/analytics/). |

When `provider` is omitted, the daemon uses `native` with its default model and ignores `model`, `dimensions`, `base_url`, and `api_key` ([#2364](https://github.com/Signet-AI/signetai/issues/2364)). Always set `provider`.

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

Values outside these ranges reject the config file. `search.alpha` is retired and ignored. When it is present and `min_score` is not, `min_score` defaults to `0.3`.

These settings apply to the next recall without a restart. Check a few representative queries after you change them.

## Source control and backups

### Git

`signet setup` and `signet sync` write a `.gitignore` when the workspace has none. A fresh `signet setup` run from the CLI is an exception: it copies the template over an existing `.gitignore`, and your own exclusions are lost. Save a copy of the file first and reapply your rules after setup ([#2386](https://github.com/Signet-AI/signetai/issues/2386)). The template ignores everything except:

- Markdown, JSON, JSONL, HTML, and YAML files
- the `skills/`, `tools/`, and `dreaming/` directories

It also excludes database files and `.daemon/`.

At startup, the daemon refreshes Signet's block in `.gitignore` when the workspace root is a Git repository, the file contains that block, and `.gitignore` has no uncommitted changes. The refreshed block also excludes `.secrets/`, `cache/`, `data/`, `files/`, `runtime/`, and `workspace-layout.json`.

Under these rules, `agent.yaml`, the identity files, and `transcripts/**/*.jsonl` are tracked. Transcripts contain full conversation text. Check what a remote can see before you push the workspace. Auto-commit and sync are set under `git`; see [Operations API](/api/operations/).

### Backups

A Git repository of the workspace is not a backup of its state. A full backup needs:

- `data/` (the database and imported originals)
- `transcripts/`
- `.secrets/`, plus the platform keychain entry that holds its key. See [Secrets](/secrets/#storage-and-recovery).
- `runtime/auth-secret`, if you issue tokens. Tokens signed with a lost secret stop working.
- the authored files at the root and `skills/`
- `workspace-layout.json`, and every path it overrides. Overrides can point outside the workspace root.

Stop the daemon before you copy `data/`. A SQLite copy taken during writes can be inconsistent. For a portable export, see [Data portability](/cli/data-portability/). For Docker volumes, see [Self-hosting](/self-hosting/#back-up-and-upgrade). [Workspace v2](/workspace-v2/#protection-and-restore-status) describes the protection status the daemon reports.

Related: [Configuration](/configuration/), [Environment variables](/configuration/environment/), [Daemon](/daemon/), [Diagnostics](/diagnostics/).
