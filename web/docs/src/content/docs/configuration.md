---
title: "Configuration"
description: "How Signet loads agent.yaml, which changes apply live, and which page owns each top-level key."
---

Signet reads operator configuration from `agent.yaml` in the workspace root. `signet setup` writes the first version. You can edit it by hand or in the dashboard, and some commands, such as `signet accelerate`, edit it for you. [Workspace selection](/configuration/workspace-identity/#workspace-selection) decides which workspace root is used.

## Config file

The daemon's main loader uses the first file that exists in this order: `agent.yaml`, `AGENT.yaml`, `config.yaml`. That loader covers `embedding`, `search`, `memory`, `auth`, `network`, and `hooks`. Other readers use shorter lists ([#2363](https://github.com/Signet-AI/signetai/issues/2363)):

- Inference routing, `git`, the agent roster, and startup migrations read `agent.yaml` or `AGENT.yaml` only.
- Identity file selection and the CLI's `daemon.url` read `agent.yaml` only.
- The startup check accepts `agent.yaml` or `config.yaml` as the workspace's configuration. On a case-sensitive file system, a workspace whose only config file is `AGENT.yaml` is reported as incomplete, and the daemon does not start.

Name the file `agent.yaml`.

## Startup migrations

Each time the daemon starts, it upgrades `agent.yaml` (or `AGENT.yaml`) in place before loading it. Each migration runs only when the file's top-level `configVersion` is below that migration's version. The current version is `9`. `config.yaml` is never migrated. A migration that fails is logged, and startup continues.

A file that already has `configVersion: 0` or `configVersion: 1` is an exception. The first migration adds `configVersion: 2` above the old line instead of replacing it. Later migrations skip the file, the config loader rejects the duplicate key, and the daemon does not start. Back up the file, delete the old `configVersion` line, and start the daemon again ([#2387](https://github.com/Signet-AI/signetai/issues/2387)).

The migrations:

- move `embedding.baseUrl` to `embedding.base_url`
- move legacy provider and model settings into `inference` targets and workloads
- remove retired synthesis, extraction-routing, and write-gate keys

The first migration also rewrites some `false` values to `true`: `rehearsal_enabled`, `semanticContradictionEnabled`, `graphEnabled`, `rerankerEnabled`, `autonomousEnabled`, `allowUpdateDelete`, `agentFeedback`, and `enabled: false` after a `graph:`, `reranker:`, `autonomous:`, or `predictor:` key. That pattern can reach into the next block and turn its `enabled: false` into `true` ([#2168](https://github.com/Signet-AI/signetai/issues/2168)). `signet setup` does not write `configVersion`. If you disable any of these settings in a file without a `configVersion`, add `configVersion: 9` at the top of the file before the first start.

## Validation

The daemon validates the file at startup and on every change:

- The file must be a single YAML mapping. A syntax error or parser warning rejects it.
- Wrong values in `embedding`, `search`, `network`, and `auth` reject the file, as do invalid `memory.pipelineV2.reranker.device`, `reranker.onnxRuntimePath`, and `reranker.cudaLibraryPaths` values. For `embedding`, the check covers types and listed values; endpoint URL syntax is not validated. The error names the file and the first bad field. The accepted values are listed in [Embeddings and search](/configuration/workspace-identity/#embeddings-and-search), [Network binding](/daemon/#network-binding), and [Authentication](/auth/#auth-config-keys).
- Retired keys reject the file. See [Retired keys](#retired-keys).
- Out-of-range numbers under `memory.pipelineV2` and `memory.dreaming` are clamped. Most values of the wrong type use the default. See [Pipeline configuration](/configuration/pipeline/).
- Unknown keys are ignored.

At startup, an invalid file stops the daemon with the error. A live change that fails validation is logged as `Rejected runtime config change`, and none of the reloads described below run. Endpoints that read the file on each request, including recall, remember, and the hooks, return errors until the file is valid again ([#2366](https://github.com/Signet-AI/signetai/issues/2366)). Fix the file promptly, or restore a backup.

## When changes apply

The daemon watches `agent.yaml`, `AGENT.yaml`, and `config.yaml`. When the file changes and passes validation, it:

- reloads `auth`
- starts or stops telemetry to match `memory.pipelineV2.telemetryEnabled`
- reloads the `inference` configuration (from `agent.yaml` or `AGENT.yaml` only)
- re-syncs managed harness configuration

Some settings are read again on each request or check, so they also apply without a restart:

- `search`
- `hooks`
- `memory.pipelineV2.guardrails`, `subagents`, `graph`, `traversal`, `continuity`, and `mutationsFrozen`
- `memory.dreaming.enabled` and `memory.dreaming.policies`, which are checked before each scheduled pass

Everything else is read when the daemon or its pipeline starts. Restart after you change it:

- `embedding`. A profile change starts a staged index rebuild when the pipeline starts. Recall keeps using the current index until the new one is ready.
- `network`, `git`, and `agents.roster`
- `memory.pipelineV2` worker settings: `enabled`, `worker`, `autonomous`, `repair` limits used by the maintenance worker, `documents`, `embeddingTracker`, `hints`, `reflections`, and `procedural`
- the other `memory.dreaming` settings

```bash
signet daemon restart
signet daemon status --json
```

Change `memory.pipelineV2.paused` with `signet daemon pause` and `signet daemon resume`, not by editing the file. They restart the pipeline workers with the current file. `POST /api/config`, which the dashboard's file editor uses, rejects a save that changes `paused` with `409`.

## Top-level keys

| Key | What it controls | Owner |
|---|---|---|
| `agent` | Agent name and description. `agent.created` is reported by `/api/status`. | [Workspace and identity](/configuration/workspace-identity/) |
| `identity` | Which identity files load at session start | [Workspace and identity](/configuration/workspace-identity/#identity-files) |
| `embedding` | Embedding provider, model, and endpoint | [Workspace and identity](/configuration/workspace-identity/#embeddings-and-search) |
| `search` | Recall candidate limits and score shaping | [Workspace and identity](/configuration/workspace-identity/#embeddings-and-search) |
| `memory.pipelineV2` | Background workers, maintenance, documents, and limits | [Pipeline configuration](/configuration/pipeline/) |
| `memory.dreaming` | When and how Dreaming passes run | [Pipeline configuration](/configuration/pipeline/#dreaming) |
| `inference` | Model targets, policies, workloads, and routes | [Inference and routing](/configuration/inference-routing/) |
| `hooks` | Context that harness hooks inject | [Hooks and context injection](/configuration/hooks/) |
| `auth` | Authentication mode, tokens, login, and rate limits | [Authentication](/auth/) |
| `network.mode` | `localhost` or `tailscale` bind mode | [Daemon](/daemon/#network-binding) |
| `daemon.url` | The daemon that the CLI talks to. Connectors do not read it; they use `SIGNET_DAEMON_URL` or the installer's `--url` | [Remote connectors](/remote-connectors/) |
| `harnesses` | Harnesses whose managed configuration Signet syncs | [Harnesses](/harnesses/) |
| `agents.roster` | Named agents and their memory read policies | [Memory and recall](/memory/#who-can-see-what) |
| `git` | Workspace auto-commit and sync | [Operations API](/api/operations/) |
| `configVersion` | Migration level, written by the daemon | [Startup migrations](#startup-migrations) |

Environment variables can override some of these settings for one process. See [Environment variables](/configuration/environment/).

`signet setup` also writes `version`, `schema`, `install`, `capabilities.memory`, `memory.database`, `memory.session_budget`, and `memory.decay_rate`. The daemon does not read these keys.

## Retired keys

These keys reject the file. Remove them, then configure the replacement:

| Key | Replacement |
|---|---|
| `embeddings`, `memory.embeddings` | `embedding` |
| `memory.synthesis`, `memory.pipelineV2.synthesis` | The `inference` workload for MEMORY.md synthesis |
| `memory.pipelineV2.extractionProvider`, `extractionModel`, `extractionEndpoint`, `extractionBaseUrl`, `extractionFallbackProvider`, `allowRemoteProviders`, `extractionCommand` | `inference` targets and workloads |
| `memory.pipelineV2.extraction.provider`, `model`, `endpoint`, `base_url`, `baseUrl`, `fallbackProvider`, `allowRemoteProviders`, `command` | `inference` targets and workloads |
| `memory.pipelineV2.writeGate`, `durability`, `writeGateEnabled`, `writeGateThreshold`, `writeGateContinuityDiscount` | None. Dreaming is the only semantic writer. |
| `memory.pipelineV2.procedural.enrichOnInstall`, `enrichMinDescription` | None. Skill frontmatter is used as written. |

The startup migrations remove many of these keys from a file whose `configVersion` is low enough. A key added after migration, or a key in `config.yaml`, is rejected.

`search.alpha` is ignored, and the daemon logs one warning. Its presence changes the `search.min_score` default. See [Embeddings and search](/configuration/workspace-identity/#embeddings-and-search).

An `identity.special` entry with `kind: dreaming` is ignored, and the daemon logs a warning at startup. Dreaming instructions now come from `memory.dreaming.policies`.

## In this section

- [Workspace and identity](/configuration/workspace-identity/): workspace selection, workspace files, identity, embeddings, search, and backups
- [Pipeline configuration](/configuration/pipeline/): `memory.pipelineV2` and `memory.dreaming`
- [Inference and routing](/configuration/inference-routing/): `inference`
- [Hooks and context injection](/configuration/hooks/): `hooks`
- [Environment variables](/configuration/environment/)
