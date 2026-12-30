---
title: "Dreaming and semantic writes"
description: "How Dreaming reviews evidence, what it files in the knowledge graph, and when it runs."
---

Dreaming is the background process that turns evidence into knowledge. It reads memories, source content, and completed transcripts with a model, then submits audited changes to the knowledge graph: entities, aspects, claims, and links. It does not rewrite the evidence it used.

Saving a memory does not change the graph. Recall can find the memory right away, and Dreaming reads it later.

For the graph model and who else can write to it, see [Knowledge architecture](/knowledge-architecture/).

## Dreaming passes

Dreaming works in passes. Content passes read new evidence. Hygiene passes clean up the graph, for example by merging duplicate entities.

### What the model sees

The model works through a fixed set of tools. It can search evidence, read the agent's graph, check a proposed change, and submit changes. It cannot run SQL or edit memories.

Credentials are redacted before the model sees evidence. In transcripts, tool calls become short markers, and tool output and model reasoning are left out.

Evidence stays queued until a pass marks it as reviewed or cites it in a successful change.

### What gets filed

Dreaming's instructions tell the model to file:

- settled facts such as outcomes, decisions, and shipped changes, not suggestions, hypotheses, or open questions;
- deliverables made for the user's own project, such as a budget or schedule, worded as proposed rather than confirmed;
- what users disclose about themselves when asking for advice, but not the advice itself;
- each person's statements on that person's own entity;
- one fact per claim, with the dates, amounts, and names the source gives.

These are instructions to a model, not guarantees. You can replace them with `memory.dreaming.policies`; see [Pipeline configuration](/configuration/pipeline/#dreaming).

### How changes are applied

The daemon checks every change before writing it, including its agent scope and its citations. Applied changes keep their evidence and version history.

When the evidence is ambiguous, Dreaming can save a change as a pending proposal instead. List proposals with `signet ontology proposals`, then [apply or reject them](/cli/knowledge/#proposals).

A content pass also updates the [`MEMORY.md`](/pipeline/#memorymd) summary. If the pass fails, the previous summary stays current.

### Check a pass

`signet dream status` shows recent passes, and `signet dream attach` follows a running one. See [`signet dream`](/cli/knowledge/#signet-dream).

## When Dreaming runs

Dreaming is on by default. It starts a pass when enough new evidence has built up, when evidence has waited long enough, or when something in the graph needs review. [Pipeline configuration](/configuration/pipeline/#dreaming) lists the thresholds and intervals.

Scheduled passes need Dreaming and the pipeline enabled, the pipeline not paused, `mutationsFrozen` off, and an inference provider. If no provider is connected, Dreaming waits and resumes by itself once one is available. See [Inference and routing](/configuration/inference-routing/).

If `memory.dreaming.enabled` is `false` in an existing workspace, run `signet setup --non-interactive --enable-dreaming`.

To start a pass yourself, run `signet dream trigger`. This works with `memory.dreaming.enabled` off, but the other conditions still apply.
