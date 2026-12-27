---
title: "Configuration"
description: "How Signet loads agent.yaml, which changes apply live, and which page owns each top-level key."
---

Signet reads operator configuration from `agent.yaml` in the workspace root. `signet setup` writes the first version. You can edit it by hand or in the dashboard. [Workspace selection](/configuration/workspace-identity/#workspace-selection) decides which workspace root is used. The file must be named `agent.yaml`. If the workspace has only an `AGENT.yaml` or `config.yaml`, the daemon refuses to start and asks you to rename it.

## Startup migrations

When the daemon starts, it upgrades an older `agent.yaml` in place: it renames old keys, moves legacy provider and model settings into `inference`, and removes some retired keys. It keeps the original as `agent.yaml.v<old version>.bak`. If you write a new file by hand, put `configVersion: 11` at the top.

The upgrade never changes routing you set up yourself. It turns old memory extraction settings into a target and a `memoryExtraction` workload only if they name a supported provider with a model, and only if `inference` has no policy, task class, or `memoryExtraction` workload yet. In every other case it removes the old settings, logs a warning, and leaves your routing alone. The old settings stay in the `.bak` file. To use them, add a target with a model and bind it under [`inference.workloads`](/configuration/inference-routing/#inferenceworkloads).

If the file has no `configVersion`, the upgrade can turn features you disabled back on. Check your `enabled: false` settings after the first start.

## Validation

The daemon validates the file at startup and on every change:

- The file must be a single YAML mapping without syntax errors or duplicate keys. The error names the kind of problem with its line and column. It never repeats the file's content.
- Wrong values in `embedding`, `search`, `network`, and `auth` reject the file.
- [Retired keys](#retired-keys) reject the file.
- Out-of-range numbers under `memory.pipelineV2` and `memory.dreaming` are clamped. Most values of the wrong type use the default.
- Unknown keys are ignored.

An invalid file stops the daemon at startup. An invalid `inference` section alone does not: the daemon starts, but model calls fail.

If you save an invalid change or delete the file while the daemon runs, it keeps using the last valid configuration. [`GET /health`](/api/health-status/#get-health) reports `degraded` with the error in `config` until the file is valid again.

## When changes apply

These settings apply without a restart:

- `auth`, `inference`, `search`, and `hooks`
- `telemetryEnabled`, `guardrails`, `subagents`, `graph`, `continuity`, and `mutationsFrozen` under `memory.pipelineV2`
- `memory.dreaming.enabled` and `memory.dreaming.policies`, from the next scheduled pass

To make sure any other change applies, restart the daemon:

```bash
signet daemon restart
signet daemon status --json
```

A new embedding provider, model, or dimensions starts an index rebuild after the restart.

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
| `daemon.url` | The daemon that the CLI talks to | [Remote connectors](/remote-connectors/) |
| `harnesses` | Harnesses selected during setup | [Harnesses](/harnesses/) |
| `agents.roster` | Named agents and their memory read policies | [Memory and recall](/memory/#who-can-see-what) |
| `git` | Workspace auto-commit and sync | [Operations API](/api/operations/) |
| `updates` | Automatic installation and release channel | [Upgrading](/upgrading/#update-settings) |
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

Also remove `search.alpha`, which is retired.
