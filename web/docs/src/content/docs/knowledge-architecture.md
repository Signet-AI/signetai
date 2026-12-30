---
title: "Knowledge Architecture"
description: "How Signet separates evidence from current knowledge, who writes the ontology, and how the graph shapes recall."
---

Signet keeps what was said apart from what it currently holds to be true. Memories, transcripts, and source documents are evidence. The ontology is the structured knowledge built from that evidence: a graph of entities, facts about them, and links between them.

This page explains the model. For types, operations, and settings, see the [Knowledge Graph reference](/knowledge-graph/).

## Evidence and current truth

Evidence records what was said or seen. A transcript can show that someone said a thing, even if it was wrong or has since changed.

Current truth is what Signet should act on now. It lives in the ontology, and it can change without changing the evidence. Values that Dreaming writes cite the evidence they came from.

## The ontology hierarchy

```text
entity
  aspect
    group
      claim slot
        values
```

- An entity is a durable thing: a person, project, system, tool, or event.
- An aspect is a broad dimension of an entity, such as `build` or `collaboration`.
- A group subdivides an aspect so it does not become one long list.
- A claim slot is one fact that can be updated, such as `build/tooling/package_manager`. Replacement happens per slot, so a new package manager does not make every other build fact obsolete.
- A value is the content of a slot. A constraint is a value that acts as a rule, such as "never deploy on Fridays".

Links connect entities. Each has a direction and a type, such as `depends_on` or `owned_by`.

## Who writes the graph

[Dreaming](/pipeline/extraction-decisions/) is the only automatic writer of facts. It reads evidence in the background and submits audited changes. Saving a memory adds evidence; it does not change the graph.

Signet also adds entities for installed [skills](/skills/#how-signet-indexes-skills) and for the files in connected [sources](/sources/), but no facts about them.

You and your agents can change the ontology directly. Apply small edits right away. For large refactors or merges, preview with a dry run, or save a proposal for someone to review.

## Assertions

An assertion records that a speaker claimed, believed, observed, decided, preferred, denied, or questioned something about an entity. Use one when who said it matters. It does not change current truth.

## History

Applied changes are recorded with their actor and any reason and evidence given. A replaced value is kept as `superseded`, and you can restore it.

When two current values in a slot contradict each other, Signet can flag the conflict. It does not pick a winner.

## How the graph shapes recall

The graph is one source of recall candidates, next to keyword and vector search. Recall finds the entities your query names, then follows their facts and links to related memories that may not share any words with the query.

At session start, Signet does the same for the current project and for pinned entities, and adds their constraints to the agent's context.

See [Memory and recall](/memory/) for recall as a whole and [Traversal](/knowledge-graph/#traversal) for the settings.

## Agent scope

Each agent has its own graph. See [Agent scope](/knowledge-graph/#agent-scope).
