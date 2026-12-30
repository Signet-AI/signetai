---
title: "Workers and maintenance"
description: "What the daemon's background workers do: retention, maintenance, embeddings, documents, and queue repair."
---

The daemon runs background workers next to [Dreaming](/pipeline/extraction-decisions/). They delete expired data, check and repair storage, and keep indexes current.

[Pipeline configuration](/configuration/pipeline/) lists their settings and which workers stop when the pipeline is disabled or paused.

## Retention

The retention worker deletes expired data. It runs even when the pipeline is disabled or paused. These windows cannot be configured:

| Data | Kept for |
|---|---|
| Soft-deleted memories | 30 days |
| Memory history | 180 days |
| Completed jobs | 14 days |
| Dead jobs | 30 days |

When a soft-deleted memory expires, its embeddings and entity mentions are deleted, and the memory moves to a cold archive in the database. Retention does not empty the archive. Entities and claims in the knowledge graph are kept.

Session checkpoints and telemetry have their own settings: [`continuity.retentionDays`](/pipeline/continuity-lineage/#configuration) and [`telemetry.retentionDays`](/analytics/).

## Maintenance

The maintenance worker checks storage health on a timer and, by default, repairs what it finds. It can:

- re-embed memories with missing or outdated embeddings;
- requeue dead jobs and release stale leases;
- rebuild the full-text index;
- run a retention sweep;
- merge memories with the same content.

Set `autonomous.maintenanceMode: observe` to log recommendations without running them. Settings are under [Maintenance](/configuration/pipeline/#maintenance), and [Diagnostics](/diagnostics/) covers running repairs by hand.

## Embedding tracker

The embedding tracker finds memories that have no embedding, whose content changed, or that were embedded with a different model, and embeds them. It needs an embedding provider.

After you change the embedding model and restart, the daemon builds a new index in the background. Recall uses the old index until the new one is ready. Settings are under [Embedding tracker](/configuration/pipeline/#embedding-tracker).

## Other workers

- **Documents** splits each submitted document into chunks that recall can find. See [Documents](/documents/).
- **Reflections** writes the [daily brief](/dashboard/#home) for each agent. See [Reflections](/configuration/pipeline/#reflections).
- **Skills** indexes installed skills. See [Skills](/skills/#how-signet-indexes-skills).

## Queue health and repair

`signet status` shows the memory job queue.

| Command | Use it to |
|-----|----------|
| `signet repair queue requeue` | Retry dead jobs after you fix the cause. Add `--tables capture` for quarantined transcript captures. |
| `signet repair queue cancel` | Retire old dead or completed jobs but keep their rows. |
| `signet repair queue prune` | Archive and delete old dead, cancelled, or completed jobs. |

All three are dry runs unless you pass `--apply`. Options and defaults are in the [CLI reference](/cli/operations/#signet-repair-queue).
