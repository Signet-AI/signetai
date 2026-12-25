---
title: "Knowledge Architecture"
description: "How Signet separates evidence from current knowledge, who writes the ontology, and how the graph shapes recall."
---

Signet's knowledge architecture is the scoped, audited ontology that sits above raw memories, transcripts, and source artifacts. It gives recall and agents an inspectable structure built from user-owned evidence. It does not replace recall search.

This page explains the model. Objects, operations, and settings are in the [Knowledge Graph reference](/knowledge-graph/). Routes are in the [knowledge and ontology API](/api/knowledge-ontology/).

## Evidence and current truth

Signet keeps two layers apart.

Evidence records what was said or seen: memories, session transcripts, artifacts from connected sources, and assertions about who said or believed something.

Current truth is what Signet should act on now. It lives in the ontology as entities, aspects, values, and links.

A transcript can show that someone said a thing. An assertion can record who said it, when, and with what confidence. A claim value is what Signet uses today. Provenance links them, but each has its own lifecycle.

## The ontology hierarchy

```text
entity
  aspect
    group
      claim slot
        values (kind: attribute, claim, or constraint)
```

- An entity is a durable object: a person, project, system, tool, source, policy, event, and so on.
- An aspect is a broad dimension of an entity, such as `build`, `identity`, or `collaboration`.
- A group subdivides an aspect so it does not become one long list.
- A claim slot is one updateable fact inside a group, such as `build/tooling/package_manager`. Replacement happens per slot, so a new package manager does not make every other build fact obsolete.
- A value is the content of a slot. Constraints are values that act as rules. Recall collects them separately so other facts do not crowd them out.

## Links between entities

Links are directed, typed edges between entities, each with a strength and a confidence. A `related_to` link must state a reason, so loose links stay explainable.

Tasks are entities with a status and an expiry, so finished work does not have to be modeled as permanent knowledge.

## Who writes the graph

[Dreaming](/pipeline/extraction-decisions/) is the only automatic writer of semantic entities, aspects, claim values, and links. It reads evidence in passes and applies changes through the same audited operations that explicit edits use.

Remember stores evidence only, including any structured payload sent with it. Source ingestion stores evidence and records how sources, folders, and documents contain each other, but never writes aspects or claims.

Users and agents can also change the ontology on purpose. Each operation supports three modes:

- dry run: preview the result;
- apply: change the graph now;
- propose: save a pending proposal for later review.

Small, explicit edits apply directly. Proposals are for broad refactors, duplicate merges, and other changes someone should review first.

## Epistemic assertions

An assertion records that a speaker claimed, believed, observed, decided, preferred, denied, or questioned something about an entity. It does not change current truth. Assertions are created, linked to a claim value, archived, or superseded through their own endpoints, not through the three modes above.

`speaker` is attribution, not identity: it says who made the statement, not which agent recorded it.

## Attribution and audit

Every applied operation is recorded with its payload, rationale, evidence, actor, and result. Replaced values become `superseded` instead of being deleted, and entities, aspects, and links are archived, so their history stays reviewable.

Signet also records detected conflicts between active values in the same claim slot. The record is an audit aid. It does not pick a winner or change which value is current.

## How the graph shapes recall

The graph is one source of candidates in recall, not the whole system. When traversal is enabled, recall picks the entities most relevant to the project or query. It collects constraints, memories behind the highest-weighted aspects, memories that mention those entities, and the same for closely linked entities. Those candidates are ranked together with keyword and vector results. Pinned entities are included by default.

For recall itself, see [Memory](/memory/). For traversal settings, see the [Knowledge Graph reference](/knowledge-graph/#traversal).

## Agent scope

Each agent has its own graph. There is no implicit global graph. The dashboard graph is the visible exception: it also includes agents whose read policy is `shared`, and an admin can request an all-agents view. Credential rules are in the [Knowledge Graph reference](/knowledge-graph/#agent-scope).
