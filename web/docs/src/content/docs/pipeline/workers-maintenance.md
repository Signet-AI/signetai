---
title: "Workers and maintenance"
description: "What the daemon's background workers do: document ingest, retention, maintenance, embeddings, and queue repair."
---

The daemon runs a small set of background workers. They ingest documents, purge expired data, check and repair storage health, and keep embeddings current. They do not write knowledge; [Dreaming](/pipeline/extraction-decisions/) does that.

## Worker model

Most workers run when `memory.pipelineV2` is enabled and not paused. Retention runs even when the pipeline is disabled or paused. The embedding tracker needs an embedding provider and an unpaused pipeline.

`GET /api/pipeline/status` reports which workers are running. [Pipeline configuration](/configuration/pipeline/) lists their settings.

## Document ingest

The document worker fetches or reads each queued document, splits it into overlapping chunks, embeds them, and saves each chunk as a memory linked to the document. Identical chunks in the same agent and project scope are reused instead of duplicated. If processing fails, the document's status is `failed` with the error text, even while another attempt is queued.

See [Documents](/documents/) for submitting documents, statuses, and chunk settings.

## Retention

The retention worker purges expired data every six hours, in batches. These windows cannot be configured:

| Data | Kept for |
|---|---|
| Soft-deleted memories | 30 days |
| Memory history | 180 days |
| Completed jobs | 14 days |
| Dead jobs | 30 days |

When a soft-deleted memory expires, its embeddings and entity mentions are deleted, and the memory moves to a cold archive. Entities and claims in the knowledge graph are kept.

## Maintenance

The maintenance worker checks the job queue, full-text index, embeddings, storage, duplicates, and graph on a timer (every 30 minutes by default). It combines the results into a health score from 0 to 1 and repairs what it finds. It can:

- re-embed memories with missing or outdated embeddings;
- requeue dead jobs and release stale leases;
- check the full-text index;
- run a retention sweep;
- merge duplicate memories.

Set `autonomous.maintenanceMode: observe` to log recommendations without running them. The worker stops repeating a repair that does not improve the score. Settings are under [Maintenance](/configuration/pipeline/#maintenance), and [Diagnostics](/diagnostics/) covers running repairs by hand.

When [aspect decay](/knowledge-graph/#aspect-weights-and-maintenance) is enabled, the worker also lowers the weight of stale aspects.

## Embedding tracker

The embedding tracker finds memories that have no embedding, whose content changed, or that were embedded with a different model, and embeds them in small batches. Memories that have never been embedded go first. A memory that fails is retried later.

If you change to a model with different dimensions, the daemon recreates the vector index at startup. Settings are under [Embedding tracker](/configuration/pipeline/#embedding-tracker).

## Queue health and repair

`signet status` shows the memory job queue. [`GET /api/diagnostics/queue`](/api/health-status/#get-apidiagnosticsqueue) (admin) returns its counts and the oldest dead job.

| Command | Use it to |
|-----|----------|
| `signet repair queue requeue` | Retry dead jobs after you fix the cause. Add `--tables capture` for quarantined transcript captures. |
| `signet repair queue cancel` | Retire old dead or completed jobs but keep their rows. |
| `signet repair queue prune` | Archive and delete old dead, cancelled, or completed jobs. |

All three are dry runs unless you pass `--apply`. Options and defaults are in the [CLI reference](/cli/operations/#signet-repair-queue).
