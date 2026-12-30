---
title: "Continuity and lineage"
description: "How session checkpoints restore context, and how transcripts become the evidence Dreaming reads."
---

Two things keep a session's history available. Checkpoints are short snapshots that restore context after compaction or a restart. Transcripts are the conversation itself, kept as evidence. [`MEMORY.md`](/pipeline/#memorymd) is neither: it is a summary that Dreaming curates.

## Session checkpoints

A checkpoint stores a short digest of the session: its project, the entities in focus, shortened recent prompts, and recent memory queries. Credentials in the digest are redacted before storage. Signet records checkpoints periodically, before compaction, and when a session ends.

At session start, Signet can add a recovery digest from the same session or from a recent session in the same project. The digest is marked as background, not as a new instruction.

### Configuration

Checkpoints are configured under `memory.pipelineV2.continuity`. Values outside the range are clamped.

| Field | Default | Range | Description |
|-------|---------|-------|-------------|
| `enabled` | `true` | — | Record periodic checkpoints and add recovery digests |
| `promptInterval` | `10` | 1–1000 | Prompts between periodic checkpoints |
| `timeIntervalMs` | `900000` (15 min) | 60000–3600000 | Time between periodic checkpoints |
| `maxCheckpointsPerSession` | `50` | 1–500 | Checkpoints kept per session; the oldest are deleted first |
| `retentionDays` | `7` | 1–90 | Days before old checkpoints are deleted |
| `recoveryBudgetChars` | `2000` | 200–10000 | Longest recovery digest, in characters |

## Session transcripts

Session capture stores the conversation as JSONL and indexes it for the agent. When the session ends, the transcript is marked complete, and [Dreaming](/pipeline/extraction-decisions/) reads it in a later pass.

Recall can return short transcript excerpts as separate results. To read a whole conversation, use [`GET /api/sessions/:key/transcript`](/api/sessions-hooks/#get-apisessionskeytranscript).
