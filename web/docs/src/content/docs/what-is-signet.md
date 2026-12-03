---
title: "What Is Signet"
description: "A local-first memory and context layer for AI agents."
---

Signet is a local-first memory and context layer for AI agents. Its daemon stores memory and serves context to connected tools across sessions.

The CLI and dashboard use the same daemon. A **harness** is a tool such as Claude Code, Codex, or Hermes Agent. A **connector** installs Signet's integration into that harness. An **agent** is the Signet identity that owns memory, not the harness running it.

## Evidence, search, and knowledge

A workspace holds configuration, transcripts, files, and a SQLite database. Its default location is `~/.agents`.

Signet separates the records it retains from what it derives:

- **Evidence** includes memories you save, transcripts, and source artifacts.
- **Search indexes** include full-text indexes and embeddings. Keyword search works without an embedding provider.
- **Dreaming** uses a configured model to read evidence and maintain structured knowledge, including entities, claims, and relationships.

Saving a memory does not mean a model has already turned it into structured knowledge. Dreaming runs in the background and requires an available inference route and enabled memory controls. It is the automatic semantic-write path, not a separate extraction pass on every new memory.

## Local storage, optional providers

Local storage does not mean every operation stays on your machine. You choose the inference and embedding providers. Hosted providers receive the text sent to them for processing; local providers run that work on your own machine or server.

You can save and search memories without connecting an inference provider. Connecting one enables model-backed work such as Dreaming; an embedding provider adds semantic search.

## Continue

- [Quickstart](/quickstart/): install Signet and save your first memory.
- [Memory and recall](/memory/): storage and retrieval behavior.
- [Knowledge architecture](/knowledge-architecture/): evidence and structured knowledge.
- [Memory pipeline](/pipeline/): background processing and its controls.
