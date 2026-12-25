---
title: "North Star Ontology"
description: "A future design direction for an artifact-backed operational ontology."
sidebar:
  badge:
    text: "Vision"
    variant: "note"
---

This is design direction, not a description of the shipped runtime. For the current model, read [Knowledge architecture](/knowledge-architecture/).

The goal is an ontology backed by artifacts: keep source material as evidence, derive observations and claims with lineage, and make the current view inspectable and reviewable.

## Direction

A future model may treat memories, transcripts, documents, and connected sources as artifacts with common provenance and permission boundaries. Interpretations could then produce observations, claim values, proposals, and current views without replacing their artifacts.

```text
evidence artifact -> derived interpretation -> audited current view
```

The proposed concepts are artifacts, observations, claim slots, claim values, reducers, current views, proposals, questions, actions, and policies. These names describe a target for design work, not a promise of shipped features.

## What exists today

Signet already separates evidence from scoped ontology rows. It supports audited operations, proposals, versioned claim values, links, and assertions, and Dreaming applies audited changes from evidence. It does not yet have one universal artifact lifecycle or the reducer and current-view system described here.
