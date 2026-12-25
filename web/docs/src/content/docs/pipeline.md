---
title: "Memory Pipeline"
description: "How Signet turns saved evidence into knowledge: capture, Dreaming, background workers, and recall."
---

The memory pipeline is the daemon's background work. It saves and indexes evidence, runs Dreaming to derive knowledge from that evidence, and keeps storage healthy.

## Evidence first

Every memory, transcript, document, and imported source is stored as evidence for one agent before anything else happens. Later stages read that evidence. They do not rewrite it.

Dreaming is the only automatic writer of semantic knowledge. It selects evidence, reasons over it with a model, and submits audited changes to the [knowledge graph](/knowledge-architecture/). See [Dreaming and semantic writes](/pipeline/extraction-decisions/).

## Background workers

Other workers maintain indexes and stored data. None of them writes knowledge:

- Document ingest splits documents into indexed chunks.
- The embedding tracker keeps memory vectors current.
- Retention removes expired data.
- Maintenance checks storage health and runs repairs.
- Prospective hints, when enabled, generate alternate query phrases for existing memories.

See [Workers and maintenance](/pipeline/workers-maintenance/).

Background model calls share one concurrency limit, `memory.pipelineV2.worker.maxLlmConcurrency` (default 2). See [Pipeline configuration](/configuration/pipeline/).

## MEMORY.md

`MEMORY.md` is the short working-memory summary an agent sees at session start. Dreaming curates it, and the daemon writes the file with credentials redacted. The daemon does not overwrite a `MEMORY.md` that it did not generate.

## Transcript imports

You can import transcripts exported from Signet. They become evidence for the agent you select, whatever agent IDs the export contains, and keep their roles, projects, and original timestamps. An interrupted import resumes where it stopped. Importing the same export again reports duplicates instead of creating new evidence. After a file finishes, Dreaming reviews it like any other evidence.

Removing an imported source removes its transcripts, except conversations that another imported source also contains. Dreaming then reviews the knowledge derived from it.

See the [import API](/api/documents-sources/#durable-transcript-imports) for the format and limits.

## Retrieval

Recall reads both the evidence and the knowledge Dreaming derived from it. It combines full-text search, embeddings when available, hints, and the knowledge graph.

- Every candidate is checked against the caller's agent, visibility, project, and scope before its content is loaded.
- The graph adds candidates. It does not replace evidence or ordinary search.
- Hints help find memories whose words differ from the query. They never create facts.

See [Memory and recall](/memory/) for user-facing behavior and [How recall ranks candidates](/architecture/pipeline-storage/#how-recall-ranks-candidates) for ranking details.

## In this section

- [Dreaming and semantic writes](/pipeline/extraction-decisions/)
- [Workers and maintenance](/pipeline/workers-maintenance/)
- [Continuity and lineage](/pipeline/continuity-lineage/)

For settings, see [Pipeline configuration](/configuration/pipeline/) and [Inference and routing](/configuration/inference-routing/).
