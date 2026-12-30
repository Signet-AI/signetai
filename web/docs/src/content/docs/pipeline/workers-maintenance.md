---
title: "Workers and maintenance"
description: "What the daemon's background workers do: document ingest, retention, maintenance, embeddings, and queue repair."
---

The daemon runs a small set of background workers. They ingest documents, purge expired data, check and repair storage health, and keep embeddings current. [Dreaming](/pipeline/extraction-decisions/) derives new knowledge.

## Worker model

Most workers run when `memory.pipelineV2` is enabled and not paused. Retention runs even when the pipeline is disabled or paused. The embedding tracker needs an embedding provider and an unpaused pipeline.

`GET /api/pipeline/status` reports which workers are running. [Pipeline configuration](/configuration/pipeline/) lists their settings.

## Document ingest

The document worker fetches or reads each queued document, splits it into overlapping chunks, and saves the text chunks as memories linked to the document. If processing fails, the document's status is `failed` with the error text.

See [Documents](/documents/) for submitting documents, statuses, and chunk settings.

## Retention

The retention worker purges expired data. These windows cannot be configured:

| Data | Kept for |
|---|---|
| Soft-deleted memories | 30 days |
| Memory history | 180 days |
| Completed jobs | 14 days |
| Dead jobs | 30 days |

When a soft-deleted memory expires, its embeddings and entity mentions are deleted, and the memory moves to a cold archive. Entities and claims in the knowledge graph are kept.

## Maintenance

The maintenance worker checks the job queue, full-text index, embeddings, storage, duplicates, and graph on a timer and, by default, runs recommended repairs. It can:

- re-embed memories with missing or outdated embeddings;
- requeue dead jobs and release stale leases;
- check and rebuild the full-text index;
- run a retention sweep;
- merge memories with the same content.

Set `autonomous.maintenanceMode: observe` to log recommendations without running them. Settings are under [Maintenance](/configuration/pipeline/#maintenance), and [Diagnostics](/diagnostics/) covers running repairs by hand.

## Embedding tracker

The embedding tracker finds memories that have no embedding, whose content changed, or that were embedded with a different model, and embeds them.

After you change the embedding model and restart, the daemon builds a new index in the background. Recall uses the old index until the new one is ready. Settings are under [Embedding tracker](/configuration/pipeline/#embedding-tracker).

If migration shows `blocked-ownerless`, some stored vectors have no agent identity. Signet keeps the old index active and does not assign these vectors to another agent. To finish the migration without them, set `skipOwnerlessMigrationRows: true` under `embedding` in `agent.yaml`. The new index omits these vectors; the old generation is retained until another rebuild replaces it. Memories and source files are not deleted. Remove the setting after promotion if you want future migrations to stop for operator review again.

## Queue health and repair

`signet status` shows the memory job queue. [`GET /api/diagnostics/queue`](/api/health-status/#get-apidiagnosticsqueue) (admin) returns its counts and the oldest dead job.

| Command | Use it to |
|-----|----------|
| `signet repair queue requeue` | Retry dead jobs after you fix the cause. Add `--tables capture` for quarantined transcript captures. |
| `signet repair queue cancel` | Retire old dead or completed jobs but keep their rows. |
| `signet repair queue prune` | Archive and delete old dead, cancelled, or completed jobs. |

All three are dry runs unless you pass `--apply`. Options and defaults are in the [CLI reference](/cli/operations/#signet-repair-queue).
