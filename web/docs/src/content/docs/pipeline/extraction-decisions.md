---
title: "Dreaming and semantic writes"
description: "How Signet keeps evidence separate from derived knowledge, and how Dreaming reviews evidence and writes to the knowledge graph."
---

## Overview

Signet separates source evidence from the knowledge derived from it. A memory, transcript, document, or other source is stored as evidence first. It stays available for recall, provenance, and later processing.

Dreaming is the background process that turns evidence into knowledge. It reads evidence with a model and submits audited changes: entities, aspects, claims, and links. It does not rewrite the evidence it used. The daemon, not the model, validates and applies every change.

For the graph model, see [Knowledge architecture](/knowledge-architecture/).

## What remember writes

[`POST /api/memory/remember`](/api/memory/write-lifecycle/#post-apimemoryremember) saves evidence. It does not change the graph.

- A saved memory is available to keyword search right away. If embedding it fails, the memory is still saved.
- Entity and aspect suggestions in a `structured` payload are kept with the memory for Dreaming to read later. They are not applied to the graph.
- Content that duplicates an existing memory returns that memory with `deduped: true` instead of saving a new one.

## Dreaming passes

A pass covers one or more agents. If nothing is waiting, a scheduled pass skips the model call. A pass you trigger with a request runs against evidence already recorded.

### 1. Select evidence

Dreaming reads explicit memories, source artifacts, and completed transcripts that it has not finished reviewing. New evidence goes first, but older sources that have been waiting get a share of every pass. Credentials are redacted before the model sees the evidence.

### 2. Reason with bounded capabilities

The model works through a fixed set of tools. It can search evidence, read the agent's graph, check a proposed change, acknowledge what it reviewed, and submit changes. It cannot run SQL or edit memories. The same tools are available over MCP, HTTP, and the CLI.

Evidence counts as reviewed only when the pass acknowledges it or cites it in a successful change. Anything else stays queued for a later pass.

### 3. Model instructions

Dreaming's instructions tell the model what to file:

- settled facts such as outcomes, decisions, and shipped changes, not suggestions, hypotheses, or open questions;
- deliverables made for the user's own project, such as a budget or schedule, worded as proposed rather than confirmed;
- what users disclose about themselves when asking for advice, but not the advice itself;
- each person's statements on that person's own entity;
- one fact per claim, with the dates, amounts, and names the source gives.

These are instructions to a model, not guarantees. You can replace them with `memory.dreaming.policies`; see [Pipeline configuration](/configuration/pipeline/#dreaming).

### 4. Validate and apply ontology operations

The daemon checks every change before writing it, including its scope, its citations, duplicate entities, and write caps. Each change applies on its own, so one failure does not undo or stop the others. Applied changes keep their evidence and version history.

To submit operations yourself, see [`POST /api/dream/operations`](/api/knowledge-ontology/#post-apidreamoperations).

### 5. Record pass state

Each pass records its status, tool calls, applied and failed changes, and a summary. [`GET /api/dream/status`](/api/knowledge-ontology/#get-apidreamstatus) returns recent passes.

A content pass also publishes a new `MEMORY.md`. If the pass fails, the previous one stays current.

## When Dreaming runs

Scheduled passes run while Dreaming and Pipeline V2 are enabled, the pipeline is not paused, `mutationsFrozen` is off, and an inference provider is available. [Triggering a pass yourself](/api/knowledge-ontology/#post-apidreamtrigger) works with `dreaming.enabled` off, but still needs the rest.

Fresh installs enable Dreaming by default. For an existing workspace, run `signet setup --enable-dreaming`.

If no inference provider is connected, the scheduler reports `blocked` with `reason: "inference_unavailable"` and resumes by itself once one is available. See [Inference and routing](/configuration/inference-routing/) for model selection and [Pipeline configuration](/configuration/pipeline/#dreaming) for thresholds and intervals.

## Explicit ontology extraction

[`POST /api/ontology/extract`](/api/knowledge-ontology/#post-apiontologyextract) proposes graph changes from evidence you select. It is separate from scheduled Dreaming and is a dry run by default. With `write_proposals`, it saves pending proposals for a person to apply; it never applies them itself.

## Content normalization and deduplication

Before storing content, Signet normalizes line endings and trims leading and trailing whitespace. Internal whitespace and casing are kept.

To find duplicates, Signet compares a second form that is lowercased, has whitespace collapsed, and has trailing punctuation removed. Two inputs that differ only in those ways count as the same content.

## Source truth and semantic truth

Evidence is kept for provenance and recovery. Claims and links are the current view derived from it, and Dreaming may revise them as new evidence arrives. A revision does not rewrite the evidence behind the earlier state.

This separation makes the graph repairable. When a source is removed or new evidence contradicts a claim, Signet can review the derived knowledge without pretending the original source never existed.
