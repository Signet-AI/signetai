---
title: "Pipeline configuration"
description: "Reference for memory.pipelineV2 and memory.dreaming keys: defaults, ranges, and what each one controls."
---

Background work is configured under `memory.pipelineV2` and `memory.dreaming` in `agent.yaml`. Model selection is not configured here. See [Inference and routing](/configuration/inference-routing/).

Missing keys use their defaults, and out-of-range numbers are usually clamped to the nearest limit. [Retired keys](/configuration/#retired-keys) reject the whole file.

Most of these settings need a restart. [When changes apply](/configuration/#when-changes-apply) lists the ones that apply live. After any other change, run:

```bash
signet daemon restart
```

## Example

```yaml
memory:
  pipelineV2:
    worker:
      maxLlmConcurrency: 4
    autonomous:
      enabled: true
      maintenanceIntervalMs: 1800000
      maintenanceMode: observe
    documents:
      chunkSize: 2000
      chunkOverlap: 200
```

## Pipeline state

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | When `false`, Dreaming and the maintenance, document, synthesis, and hints workers do not run. Retention, the embedding tracker, reflections, and skill reconciliation still run. |
| `paused` | `false` | When `true`, all pipeline workers except retention stay stopped. Change it with `signet daemon pause` and `signet daemon resume`. |
| `mutationsFrozen` | `false` | Kill switch for most memory writes. Requests that save, change, or delete memories return `503`, and Dreaming passes do not run. Adding and deleting documents still changes their chunk memories. |
| `shadowMode` | `false` | With `enabled: false`, keeps session checkpoint extraction and graph feedback running. Status reports the mode as `shadow`. |

`signet setup` writes `enabled: false` when you choose no extraction provider and leave Dreaming off.

## Workers and concurrency

| Key | Default | Range | Meaning |
|---|---|---|---|
| `worker.maxLlmConcurrency` | `2` | integer 1–256 | Shared limit on concurrent LLM calls. Also caps concurrent Dreaming passes. |
| `worker.maxRetries` | `3` | 1–10 | Limit on attempts for a document ingest job |
| `worker.leaseTimeoutMs` | `300000` | 10000–600000 | Age in ms after which the stale-lease repair returns a job to the queue |

## Maintenance

The maintenance worker runs diagnostics on a timer and repairs what it finds. [Workers and maintenance](/pipeline/workers-maintenance/#maintenance) describes a cycle. [Diagnostics](/diagnostics/) covers running repairs by hand.

### `autonomous`

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | Run the maintenance worker. When `false`, repairs requested by agents are also refused. |
| `frozen` | `false` | | Stop the maintenance worker and refuse [gated repairs](/diagnostics/#repair-gate-and-audit), including operator requests |
| `maintenanceIntervalMs` | `1800000` | 60000–86400000 | Time between maintenance cycles |
| `maintenanceMode` | `execute` | `execute`, `observe` | `observe` logs recommendations without running repairs |

### `repair`

| Key | Default | Range | Used by |
|---|---|---|---|
| `reembedCooldownMs` | `300000` | 10000–3600000 | Embedding, vector index, and full-text index repairs |
| `reembedHourlyBudget` | `10` | 1–1000 | Embedding repair batches per hour |
| `requeueCooldownMs` | `60000` | 5000–3600000 | Requeueing dead jobs, releasing stale leases, orphaned-embedding cleanup, and job cancel and prune |
| `requeueHourlyBudget` | `50` | 1–1000 | Runs per hour for those actions |
| `dedupCooldownMs` | `600000` | 10000–3600000 | Deduplication |
| `dedupHourlyBudget` | `3` | 1–100 | Deduplication runs per hour |
| `dedupSemanticThreshold` | `0.92` | 0–1 | Similarity at which two memories count as duplicates |
| `dedupBatchSize` | `100` | 10–1000 | Memories examined per deduplication run |

Cooldowns and hourly budgets limit repairs requested by agents. Operator requests and the maintenance worker skip them, except that the `reembed` limits always apply to re-embedding.

## Documents

| Key | Default | Range | Meaning |
|---|---|---|---|
| `documents.workerIntervalMs` | `10000` | 1000–300000 | Time between document worker polls |
| `documents.chunkSize` | `2000` | 200–50000 | Characters per document chunk |
| `documents.chunkOverlap` | `200` | 0–10000 | Characters shared by consecutive chunks. Must be smaller than `chunkSize`. |
| `documents.maxContentBytes` | `10485760` | 1024–104857600 | Largest response body accepted when the worker fetches a URL document |

See [Documents](/documents/) and [Sources](/sources/) for ingest behavior.

## Embedding tracker

The tracker keeps memory embeddings current. It does not run when `embedding.provider` is `none`. [Workers and maintenance](/pipeline/workers-maintenance/#embedding-tracker) describes a cycle.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `embeddingTracker.enabled` | `true` | | Run the tracker |
| `embeddingTracker.pollMs` | `5000` | 1000–60000 | Delay between tracker cycles, and between index rebuild batches |
| `embeddingTracker.batchSize` | `8` | 1–20 | Memories embedded per cycle, and per index rebuild batch |

## Guardrails

| Key | Default | Range | Meaning |
|---|---|---|---|
| `guardrails.maxContentChars` | `800` | 50–100000 | `remember` content longer than this is split into several memories, unless the request has `structured` data. Oversized content cannot be combined with `supersedes`. |
| `guardrails.chunkTargetChars` | `600` | 50–50000 | Target size for that split, which breaks on sentences |
| `guardrails.recallTruncateChars` | `500` | 50–100000 | Recall shortens result content to this many characters and appends `[truncated]` |
| `guardrails.contextBudgetChars` | `4000` | 200–100000 | Fallback budget for prompt-submit injection. Set [`hooks.userPromptSubmit.maxInjectChars`](/configuration/hooks/#userpromptsubmit) instead. |

## Sub-agent context

When a sub-agent session starts, the daemon can add context from its parent session: the latest checkpoint digest, the end of the transcript, and active constraints.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `subagents.inheritContext` | `true` | | Add the parent context |
| `subagents.tailChars` | `3000` | 0–20000 | Characters taken from the end of the parent transcript. `0` omits the transcript. |

## Graph

| Key | Default | Range | Meaning |
|---|---|---|---|
| `graph.enabled` | `true` | | Use the knowledge graph in recall. Traversal and aspect feedback also need it. |
| `graph.boostWeight` | `0.15` | 0–1 | Weight of the graph boost in recall scores. `0` turns it off. Used only when `traversal.primary` is `false` or traversal is off. |
| `graph.boostTimeoutMs` | `500` | 50–5000 | Deadline for the graph boost lookup, in ms |

## Hints

The hints worker asks a model for questions a future query might use to find each memory. Recall searches those hints.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `hints.enabled` | `true` | | Run the worker and search hints in recall |
| `hints.max` | `5` | 1–10 | Hints requested per memory |
| `hints.timeout` | `60000` | 5000–120000 | Model call deadline in ms |
| `hints.poll` | `5000` | 1000–60000 | Delay between worker cycles in ms |

## Reflections

The reflection worker writes daily brief insights for each agent.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `reflections.enabled` | `true` | | Run the worker |
| `reflections.schedule` | `0 6 * * *` | `minute hour * * *` | Time of day to run |
| `reflections.timezone` | the host time zone | IANA time zone | Time zone for `schedule` |
| `reflections.count` | `3` | 1–6 | Insights requested per run |
| `reflections.timeout` | `120000` | 5000–300000 | Model call deadline in ms |
| `reflections.maxTokens` | `4000` | 500–16000 | Output token limit |
| `reflections.model` | `qwen3:4b` | string | Label stored with each insight. Inference routing chooses the model. |

## Dreaming

Dreaming settings live under `memory.dreaming`, not `memory.pipelineV2`. [Dreaming and semantic writes](/pipeline/extraction-decisions/#when-dreaming-runs) explains when passes run.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `false` | | Run scheduled passes. `signet setup --non-interactive --enable-dreaming` sets it on an existing workspace. |
| `tokenThreshold` | `100000` | 10000–1000000 | Unprocessed evidence, in tokens, that starts a pass |
| `maxInterval` | `21600000` (6 h) | 300000–604800000 | Start a pass when evidence is waiting and this many ms have passed since the last one |
| `backfillOnFirstRun` | `true` | | Run a first pass when evidence exists and no pass has run |
| `timeout` | `1200000` (20 min) | 30000–1800000 | Pass deadline in ms |
| `maxPassTokens` | `200000` | 10000–2000000 | Evidence token budget for one pass |
| `maxInputTokens` | `128000` | 8000–1000000 | Model input size used to page evidence |
| `maxOutputTokens` | unset | 1000–1000000 | Model output limit. Unset leaves it to the provider. |
| `maxConcurrentPasses` | `2` | 1–256 | Concurrent passes, also limited by `worker.maxLlmConcurrency` |
| `maxPassesPerScope` | `1` | 1–16 | Concurrent passes that can work on the same memory scope |
| `codemode` | `false` | | Give passes a code-mode tool that batches read-only lookups in one script |
| `surprisal.enabled` | `false` | | Queue memories with unusual embeddings as Dreaming attention items |
| `surprisal.sampleSize` | `128` | 20–500 | Memories sampled per check |
| `surprisal.maxCandidates` | `5` | 1–20 | Most memories queued per check |
| `surprisal.minObservations` | `20` | 8–500 | Memories needed before scoring |
| `surprisal.neighborCount` | `5` | 1–32 | Neighbors used to score a memory |
| `surprisal.treeLeafSize` | `10` | 2–64 | Leaf size of the projection tree used for scoring |
| `surprisal.minScore` | `0.75` | 0–1 | Score a memory needs to be queued |
| `policies.hygiene`, `policies.content`, `policies.combined` | built-in text | up to 64,000 characters | Instructions for each pass type |

## Keys documented elsewhere

| Keys | Page |
|---|---|
| `reranker.*` | [Speed up recall](/recall-acceleration/#reranker-settings) |
| `traversal.*` | [Knowledge graph](/knowledge-graph/#configuration) |
| `feedback.*` | [Knowledge graph](/knowledge-graph/#aspect-weights-and-maintenance) |
| `continuity.*` | [Continuity and lineage](/pipeline/continuity-lineage/#configuration) |
| `procedural.*` | [Skills](/skills/#how-signet-indexes-skills) |
| `telemetryEnabled`, `telemetry.*` | [Telemetry](/analytics/) |

## Verify

```bash
signet daemon status --json
curl -fsS http://127.0.0.1:3850/api/pipeline/status
```

Use [Diagnostics](/diagnostics/) when a queue, embedding, or maintenance problem persists.
