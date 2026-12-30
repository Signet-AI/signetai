---
title: "Memory Pipeline"
description: "How Signet turns saved evidence into knowledge: capture, Dreaming, background workers, and recall."
---

The memory pipeline is the daemon's background work. It indexes evidence, runs Dreaming to derive knowledge from it, and keeps storage healthy.

```text
sessions, saved memories, documents, sources
  -> evidence
  -> Dreaming
  -> knowledge graph and MEMORY.md
```

## Evidence first

Memories, documents, connected sources, and [captured or imported transcripts](/getting-started/connect-sources/#import-agent-transcripts) are stored as evidence for one agent. Later stages read that evidence. They do not rewrite it.

[Dreaming](/pipeline/extraction-decisions/) reads evidence with a model and adds what it learns to the [knowledge graph](/knowledge-architecture/). Recall searches both, so it can find new evidence before Dreaming has read it. See [Memory and recall](/memory/).

## MEMORY.md

Dreaming curates a short working-memory summary that Signet can add to an agent's context at session start. `MEMORY.md` is the local copy for you to read, written with credentials redacted.

The daemon does not overwrite a `MEMORY.md` that you wrote or edited. To let Signet generate the file, move yours away.

## Background workers

Other workers ingest documents, keep embeddings current, delete expired data, and repair storage. See [Workers and maintenance](/pipeline/workers-maintenance/).

To turn the pipeline off, pause it, or limit concurrent model calls, see [Pipeline configuration](/configuration/pipeline/). To choose models, see [Inference and routing](/configuration/inference-routing/).

## In this section

- [Dreaming and semantic writes](/pipeline/extraction-decisions/)
- [Workers and maintenance](/pipeline/workers-maintenance/)
- [Continuity and lineage](/pipeline/continuity-lineage/)

For the code and tables behind these stages, see [Pipeline and storage](/architecture/pipeline-storage/).
