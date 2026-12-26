---
title: "Continuity and lineage"
description: "How session checkpoints support recovery, and how transcripts and MEMORY.md relate to the evidence Dreaming reads."
---

Two things keep a session's history available. Checkpoints are short snapshots used to restore context after compaction or a restart. Transcripts are the retained conversation evidence that Dreaming reads. `MEMORY.md` is neither: it is a summary that Dreaming curates.

## Session checkpoints

A checkpoint stores a digest of the session's current focus, its prompt count, and its recent memory queries and saves. Credentials in the digest and saves are redacted before storage. Signet records checkpoints periodically, before compaction, and when a session ends.

Session start can add a recovery digest from an earlier checkpoint. The digest is historical background.

### Configuration

Checkpoints are configured under `memory.pipelineV2.continuity`. Values outside the range are clamped.

| Field | Default | Range | Description |
|-------|---------|-------|-------------|
| `enabled` | `true` | — | Master switch |
| `promptInterval` | `10` | 1–1000 | Prompts between periodic checkpoints |
| `timeIntervalMs` | `900000` | 60000–3600000 | Time between periodic checkpoints (15 min) |
| `maxCheckpointsPerSession` | `50` | 1–500 | Checkpoints kept per session; the oldest are deleted first |
| `retentionDays` | `7` | 1–90 | Days before old checkpoints are deleted |
| `recoveryBudgetChars` | `2000` | 200–10000 | Character budget for the recovery digest |

## Session transcripts

Session capture stores the conversation as JSONL and indexes it for the agent. When the session ends, the transcript is marked complete and becomes Dreaming's input for that session. Dreaming reads a sanitized view: tool calls become markers, tool outputs are omitted, and credentials are redacted.

Recall can return short transcript excerpts as separate results. To read a whole conversation, use [`GET /api/sessions/:key/transcript`](/api/sessions-hooks/#get-apisessionskeytranscript).

## Damaged transcripts

Earlier versions could split a transcript record across lines or join two records on one line. Signet reads these correctly and never rewrites the file. It skips lines it cannot read and logs `Canonical transcript lines unreadable; skipped` once per file.

Deleting a session removes exactly the bytes that belong to it. Bytes that name no owner, such as half-written records, are kept and reported in the [deletion result](/api/sessions-hooks/#delete-apisessionskeytranscript).

Older `*--transcript.md` files are copied into the JSONL once per workspace. If a line cannot be read, Signet logs `Canonical transcript unreadable; backfill blocked` with the file and line number, and tries again after you fix or remove that line.
