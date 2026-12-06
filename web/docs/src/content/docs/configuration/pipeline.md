---
title: "Pipeline configuration"
description: "Reference for memory.pipelineV2 and memory.dreaming keys: defaults, ranges, and what each one controls."
---

Background work is configured under `memory.pipelineV2` and `memory.dreaming` in `agent.yaml`. Model selection is not configured here. See [Inference and routing](/configuration/inference-routing/).

How the loader treats these keys:

- When `memory.pipelineV2` is absent, every key uses its default.
- A number outside its range is clamped to the nearest limit. Most values of the wrong type, and most unknown enum values, use the default. The exceptions are `reranker.device`, `reranker.onnxRuntimePath`, and `reranker.cudaLibraryPaths`: an invalid value there rejects the whole file.
- `memory.dreaming` values are clamped too, with a warning in the log.
- Older flat names, such as `autonomousEnabled` or `documentChunkSize`, are still read when the nested key is absent. Use the nested form.
- Retired keys reject the whole file. See [Retired keys](/configuration/#retired-keys).

Most of these settings are read when the daemon starts. [When changes apply](/configuration/#when-changes-apply) lists the ones that apply live. After any other change, run:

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
| `enabled` | `true` | When `false`, the maintenance, document, synthesis, and hints workers do not start, Dreaming does not run, and session checkpoint extraction is skipped. Retention, the embedding tracker, reflections, and skill reconciliation still run. |
| `paused` | `false` | When `true`, all pipeline workers stay stopped, including Dreaming, the embedding tracker, reflections, and skill reconciliation. Retention still runs. Change it with `signet daemon pause` and `signet daemon resume`. |
| `mutationsFrozen` | `false` | Kill switch for most memory writes. Remember, modify, forget, recover, edit, delete, tombstone, and supersede requests return `503`. Dreaming passes do not run, and the hints worker does not start. Checked on each request. The hints worker reads it only when the pipeline starts, so restart the daemon, or run `signet daemon pause` and `signet daemon resume`, for a change to reach that worker. Document ingest still creates document-chunk memories, and deleting a document still removes its chunk memories. |
| `shadowMode` | `false` | Reported as the `shadow` mode in status. With `enabled: false`, it keeps session checkpoint extraction and graph feedback propagation running. |

`signet setup` writes `enabled: false` when you choose no extraction provider and leave Dreaming off.

## Workers and concurrency

| Key | Default | Range | Meaning |
|---|---|---|---|
| `worker.maxLlmConcurrency` | `2` | integer 1–256 | Shared limit on concurrent LLM calls |
| `worker.maxRetries` | `3` | 1–10 | Lease limit for document ingest jobs. Each new job stores its own limit of 3 attempts, so a job is marked dead after 3 failures even when this is higher. Below 3, retries stop after this many attempts, but the failed job stays `pending` instead of `dead` ([#2356](https://github.com/Signet-AI/signetai/issues/2356)). |
| `worker.leaseTimeoutMs` | `300000` | 10000–600000 | Age after which the stale-lease repair returns a leased job to the queue |

`worker.maxLlmConcurrency` also sets the Pi agent worker thread limit: this value plus three for retained chat sessions. Dreaming runs no more concurrent passes than this limit.

`SIGNET_MAX_LLM_CONCURRENCY` overrides `worker.maxLlmConcurrency` when it is a positive integer. When `agent.yaml` has no `memory.pipelineV2` block, the variable is ignored and the limit stays at 2 ([#2354](https://github.com/Signet-AI/signetai/issues/2354)). The variable must be in the daemon's environment. See [Where variables take effect](/configuration/environment/#where-variables-take-effect).

## Maintenance

The maintenance worker runs diagnostics on a timer and repairs what it finds. [Workers and maintenance](/pipeline/workers-maintenance/#maintenance) describes a cycle. [Diagnostics](/diagnostics/) covers running repairs by hand.

### `autonomous`

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | Run the maintenance worker. When `false`, repair requests marked as agent-initiated are also refused. |
| `frozen` | `false` | | Stop the maintenance worker and refuse every repair action, including operator requests to `/api/repair/*` |
| `maintenanceIntervalMs` | `1800000` | 60000–86400000 | Time between maintenance cycles |
| `maintenanceMode` | `execute` | `execute`, `observe` | `observe` logs recommendations without running repairs |

`autonomous.allowUpdateDelete` is accepted but has no effect ([#2365](https://github.com/Signet-AI/signetai/issues/2365)).

### `repair`

| Key | Default | Range | Used by |
|---|---|---|---|
| `reembedCooldownMs` | `300000` | 10000–3600000 | Embedding repair: re-embedding, vector index resync, and stale re-embeds by the embedding tracker. Also spaces full-text consistency repairs. |
| `reembedHourlyBudget` | `10` | 1–1000 | Embedding repair batches per hour |
| `requeueCooldownMs` | `60000` | 5000–3600000 | Requeueing dead jobs, releasing stale leases, retention sweeps, orphaned-embedding cleanup, and job cancel and prune |
| `requeueHourlyBudget` | `50` | 1–1000 | Runs per hour for those actions |
| `dedupCooldownMs` | `600000` | 10000–3600000 | Deduplication |
| `dedupHourlyBudget` | `3` | 1–100 | Deduplication runs per hour |
| `dedupSemanticThreshold` | `0.92` | 0–1 | Similarity at which two memories count as duplicates |
| `dedupBatchSize` | `100` | 10–1000 | Memories examined per deduplication run |

Cooldowns and hourly budgets apply to repair requests sent with `x-signet-actor-type: agent`. Operator requests, which are the default for `/api/repair/*`, and the maintenance worker skip them. Embedding repair is the exception: the maintenance worker and the embedding tracker share a lease that always applies the `reembed` cooldown and budget.

## Documents

| Key | Default | Range | Meaning |
|---|---|---|---|
| `documents.workerIntervalMs` | `10000` | 1000–300000 | Time between document worker polls |
| `documents.chunkSize` | `2000` | 200–50000 | Characters per document chunk |
| `documents.chunkOverlap` | `200` | 0–10000 | Characters shared by consecutive chunks |
| `documents.maxContentBytes` | `10485760` | 1024–104857600 | Largest response body accepted when the worker fetches a URL document |

Keep `chunkOverlap` smaller than `chunkSize`. When it is equal or larger, the worker indexes only the first chunk; the rest of the document is not indexed ([#2333](https://github.com/Signet-AI/signetai/issues/2333)). See [Documents](/documents/) and [Sources](/sources/) for ingest behavior.

## Embedding tracker

| Key | Default | Range | Meaning |
|---|---|---|---|
| `embeddingTracker.enabled` | `true` | | Run the tracker |
| `embeddingTracker.pollMs` | `5000` | 1000–60000 | Delay between tracker cycles. Also the embedding index rebuild's poll interval. |
| `embeddingTracker.batchSize` | `8` | 1–20 | Memories embedded per cycle. Also the index rebuild's batch size. |

The tracker runs when the embedding provider is not `none`, `enabled` is true, and the pipeline is not paused. It does not depend on `memory.pipelineV2.enabled`. [Workers and maintenance](/pipeline/workers-maintenance/#embedding-tracker) describes a cycle.

## Guardrails

| Key | Default | Range | Meaning |
|---|---|---|---|
| `guardrails.maxContentChars` | `800` | 50–100000 | `remember` content longer than this is split into several memories, unless the request has `structured` data. Oversized content cannot be combined with `supersedes`. |
| `guardrails.chunkTargetChars` | `600` | 50–50000 | Target size for that split, which breaks on sentences |
| `guardrails.recallTruncateChars` | `500` | 50–100000 | Recall shortens result content to this many characters and appends `[truncated]` |
| `guardrails.contextBudgetChars` | `4000` | 200–100000 | Prompt-submit injection budget when the config file has a `hooks` block and neither it nor the active context profile sets `userPromptSubmit.maxInjectChars` ([#2368](https://github.com/Signet-AI/signetai/issues/2368)). See [userPromptSubmit](/configuration/hooks/#userpromptsubmit). |

These are read on each request.

## Sub-agent context

At session start for a sub-agent session whose parent session can be resolved, the daemon adds an `Inherited from Parent Session` block. It holds the parent's latest checkpoint digest, the end of the parent's transcript, and up to eight active constraints.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `subagents.inheritContext` | `true` | | Add the block |
| `subagents.tailChars` | `3000` | 0–20000 | Characters taken from the end of the parent transcript. `0` omits the transcript. A negative value uses the default. |

## Graph

| Key | Default | Range | Meaning |
|---|---|---|---|
| `graph.enabled` | `true` | | Use the knowledge graph in recall. Traversal and aspect feedback also need it. |
| `graph.boostWeight` | `0.15` | 0–1 | Weight of the graph boost in recall scores. `0` turns the boost off. Applies only when traversal is not primary (`traversal.primary: false` or traversal off); traversal is primary by default. |
| `graph.boostTimeoutMs` | `500` | 50–5000 | Deadline for the graph boost lookup. Applies only when traversal is not primary. |

Traversal keys are in [Knowledge graph](/knowledge-graph/#configuration). Feedback keys are in [Aspect weights and maintenance](/knowledge-graph/#aspect-weights-and-maintenance).

## Hints

The hints worker asks a model for questions a future query might use to find each memory. Recall searches those hints.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `hints.enabled` | `true` | | Run the worker and search hints in recall |
| `hints.max` | `5` | 1–10 | Hints requested per memory |
| `hints.timeout` | `60000` | 5000–120000 | Model call deadline in ms |
| `hints.poll` | `5000` | 1000–60000 | Delay between worker cycles in ms |
| `hints.maxTokens` | `256` | 64–1024 | No effect. The worker always requests 1024 output tokens ([#2365](https://github.com/Signet-AI/signetai/issues/2365)). |

## Reflections

The reflection worker writes daily brief insights for each agent.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `reflections.enabled` | `true` | | Run the worker |
| `reflections.schedule` | `0 6 * * *` | `minute hour * * *` | Time of day to run. Any other form runs once a day without a fixed time. |
| `reflections.timezone` | the host time zone | IANA time zone | Time zone for `schedule`. An invalid zone uses the default. |
| `reflections.count` | `3` | 1–6 | Insights requested per run |
| `reflections.timeout` | `120000` | 5000–300000 | Model call deadline in ms |
| `reflections.maxTokens` | `4000` | 500–16000 | Output token limit |
| `reflections.model` | `qwen3:4b` | string | Label stored with each insight. Inference routing chooses the model. |

## Dreaming

Dreaming settings live under `memory.dreaming`, not `memory.pipelineV2`. [Dreaming and semantic writes](/pipeline/extraction-decisions/#when-dreaming-runs) explains when passes run.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `false` | | Run scheduled passes. Checked before each pass. `signet setup --enable-dreaming` sets it. |
| `tokenThreshold` | `100000` | 10000–1000000 | Unprocessed evidence, in tokens, that starts a pass |
| `maxInterval` | `21600000` (6 h) | 300000–604800000 | Start a pass when evidence is waiting and this many ms have passed since the last one |
| `backfillOnFirstRun` | `true` | | Run a first pass when evidence exists and no pass has run |
| `timeout` | `1200000` (20 min) | 30000–1800000 | Pass deadline in ms |
| `maxPassTokens` | `200000` | 10000–2000000 | Evidence token budget for one pass |
| `maxInputTokens` | `128000` | 8000–1000000 | Model input size used to page evidence |
| `maxOutputTokens` | unset | 1000–1000000 | Model output limit. Unset leaves it to the provider. |
| `maxConcurrentPasses` | `2` | 1–256 | Concurrent passes, also limited by `worker.maxLlmConcurrency` |
| `codemode` | `false` | | Give passes a code-mode tool that batches read-only lookups in one script |
| `surprisal.enabled` | `false` | | Queue memories with unusual embeddings as Dreaming attention items |
| `surprisal.sampleSize` | `128` | 20–500 | Memories sampled per check |
| `surprisal.maxCandidates` | `5` | 1–20 | Most memories queued per check |
| `surprisal.minObservations` | `20` | 8–500 | Memories needed before scoring |
| `surprisal.neighborCount` | `5` | 1–32 | Neighbors used to score a memory |
| `surprisal.treeLeafSize` | `10` | 2–64 | Leaf size of the projection tree used for scoring |
| `surprisal.minScore` | `0.75` | 0–1 | Score a memory needs to be queued |
| `policies.hygiene`, `policies.content`, `policies.combined` | built-in text | up to 64,000 characters | Instructions for each pass type. Read before each pass. Invalid entries keep the default and log a warning. |

## Keys documented elsewhere

| Keys | Page |
|---|---|
| `reranker.*` | [Speed up recall](/recall-acceleration/#reranker-settings) |
| `traversal.*` | [Knowledge graph](/knowledge-graph/#configuration) |
| `feedback.*` | [Knowledge graph](/knowledge-graph/#aspect-weights-and-maintenance) |
| `continuity.*` | [Continuity and lineage](/pipeline/continuity-lineage/#configuration) |
| `procedural.*` | [Skills](/skills/#how-signet-indexes-skills) |
| `telemetryEnabled`, `telemetry.*` | [Telemetry](/analytics/) |

## Keys with no effect

The loader accepts these keys and clamps their values, but they do not change behavior: some are never read, some are read and then overridden, and some are only stored or reported ([#2365](https://github.com/Signet-AI/signetai/issues/2365)):

- `semanticContradictionEnabled` (reported in telemetry only) and `semanticContradictionTimeoutMs`
- `extraction.strength`, `extraction.timeout`, `extraction.minConfidence`, `extraction.rateLimit`, `extraction.structuredOutput`
- `claudeCode.allowApiKeyEnv`, `claudeCode.maxBudgetUsd`, `claudeCode.cooldownMs`
- `autonomous.allowUpdateDelete`
- `procedural.minImportance`
- `feedback.ftsWeightDelta`, `feedback.decayIntervalSessions`
- `significance.*`
- `modelRegistry.*`
- `reflections.timeWindowHours`, `reflections.maxMemories`, `reflections.maxSummaries`
- `hints.maxTokens`

## Verify

```bash
signet daemon status --json
curl -fsS http://127.0.0.1:3850/api/pipeline/status
```

A successful config write does not show that a worker picked up the change. Use [Diagnostics](/diagnostics/) when a queue, embedding, or maintenance problem persists.
