---
title: "Configuration"
description: "How Signet loads agent.yaml, which changes apply live, and which page owns each top-level key."
---

Signet reads operator configuration from `agent.yaml` in the workspace root. `signet setup` writes the first version. You can edit it by hand or in the dashboard, and some commands, such as `signet accelerate`, edit it for you. [Workspace selection](/configuration/workspace-identity/#workspace-selection) decides which workspace root is used.

## Startup migrations

When the daemon starts, it upgrades an older `agent.yaml` in place: it renames old keys, moves legacy provider and model settings into `inference`, and removes some retired keys. `configVersion` records the result. The current version is `9`. If you write a new file by hand, put `configVersion: 9` at the top.

## Validation

The daemon validates the file at startup and on every change:

- The file must be a single YAML mapping without syntax errors.
- Wrong values in `embedding`, `search`, `network`, and `auth` reject the file. So do invalid `device`, `onnxRuntimePath`, and `cudaLibraryPaths` values under `memory.pipelineV2.reranker`. The error names the file and the bad field.
- [Retired keys](#retired-keys) reject the file.
- Out-of-range numbers under `memory.pipelineV2` and `memory.dreaming` are clamped. Most values of the wrong type use the default.
- Unknown keys are ignored.

An invalid file stops the daemon at startup. A rejected live change is logged as `Rejected runtime config change`. Fix the file right away, or restore a backup.

## When changes apply

These settings apply without a restart:

- `auth`, `inference`, `search`, and `hooks`
- `telemetryEnabled`, `guardrails`, `subagents`, `graph`, `traversal`, `continuity`, and `mutationsFrozen` under `memory.pipelineV2`
- `memory.dreaming.enabled` and `memory.dreaming.policies`, from the next scheduled pass

Restart the daemon after you change anything else:

```bash
signet daemon restart
signet daemon status --json
```

A new embedding provider, model, or dimensions starts an index rebuild after the restart. Recall keeps using the current index until the new one is ready.

Change `memory.pipelineV2.paused` with `signet daemon pause` and `signet daemon resume`, not by editing the file.

## Top-level keys

| Key | What it controls | Owner |
|---|---|---|
| `agent` | Agent name and description | [Workspace and identity](/configuration/workspace-identity/) |
| `identity` | Which identity files load at session start | [Workspace and identity](/configuration/workspace-identity/#identity-files) |
| `embedding` | Embedding provider, model, and endpoint | [Workspace and identity](/configuration/workspace-identity/#embeddings-and-search) |
| `search` | Recall candidate limits and score shaping | [Workspace and identity](/configuration/workspace-identity/#embeddings-and-search) |
| `memory.pipelineV2` | Background workers, maintenance, documents, and limits | [Pipeline configuration](/configuration/pipeline/) |
| `memory.dreaming` | When and how Dreaming passes run | [Pipeline configuration](/configuration/pipeline/#dreaming) |
| `inference` | Model targets, policies, workloads, and routes | [Inference and routing](/configuration/inference-routing/) |
| `hooks` | Context that harness hooks inject | [Hooks and context injection](/configuration/hooks/) |
| `auth` | Authentication mode, tokens, login, and rate limits | [Authentication](/auth/) |
| `network.mode` | `localhost` or `tailscale` bind mode | [Daemon](/daemon/#network-binding) |
| `daemon.url` | The daemon that the CLI talks to. Connectors use `SIGNET_DAEMON_URL` or the installer's `--url` instead | [Remote connectors](/remote-connectors/) |
| `harnesses` | Harnesses whose managed configuration Signet syncs | [Harnesses](/harnesses/) |
| `agents.roster` | Named agents and their memory read policies | [Memory and recall](/memory/#who-can-see-what) |
| `git` | Workspace auto-commit and sync | [Operations API](/api/operations/) |
| `configVersion` | Migration level | [Startup migrations](#startup-migrations) |

Environment variables can override some of these settings for one process. See [Environment variables](/configuration/environment/).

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

Also remove `search.alpha`, which is retired. Dreaming instructions belong in `memory.dreaming.policies`, not in an `identity.special` entry.

## In this section

- [Workspace and identity](/configuration/workspace-identity/): workspace selection, workspace files, identity, embeddings, search, and backups
- [Pipeline configuration](/configuration/pipeline/): `memory.pipelineV2` and `memory.dreaming`
- [Inference and routing](/configuration/inference-routing/): `inference`
- [Hooks and context injection](/configuration/hooks/): `hooks`
- [Environment variables](/configuration/environment/)

## Troubleshooting

### A setting you disabled is on again after the first start

If `agent.yaml` has no `configVersion`, the first daemon start can change `enabled: false` settings to `true`. Set them back to `false` and restart the daemon ([#2168](https://github.com/Signet-AI/signetai/issues/2168)).
