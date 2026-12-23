---
title: "What Is Signet"
description: "A local-first memory and context layer for AI agents."
---

Signet is a local-first memory and context layer for AI agents. It keeps memory in a workspace you control and shares it with the agent tools you connect, so a new session can use what earlier sessions recorded.

## The parts

- The **daemon** is a background process that stores memory and answers searches. The CLI, the dashboard, and connected tools all use it.
- A **workspace** is the directory that holds your configuration, transcripts, and SQLite database. The default is `~/.agents`.
- A **harness** is a tool that runs agents, such as Claude Code, Codex, or Hermes Agent.
- A **connector** installs Signet's integration into a harness. What it captures and adds depends on the harness.
- An **agent** is the Signet identity that owns memory, not the harness running it.

## Evidence, search, and knowledge

Signet keeps what was recorded separate from what it derives:

- **Evidence** is the memories you save, session transcripts, and content from connected sources.
- **Search indexes** make evidence and knowledge findable. Keyword search works without any provider. Search by meaning needs an embedding provider.
- **Knowledge** is the entities, claims, and relationships that **Dreaming** derives from evidence. Dreaming is background work that uses a model you configure.

Saving a memory makes it searchable. It does not turn the memory into knowledge right away. Dreaming reads new evidence in later passes, and only when it is enabled and has a working model connection.

## How agents get memory

Signet can add a limited amount of context by itself, for example when a session starts. The agent can also search when it needs more. Which of these a harness supports depends on its connector.

## Local storage, optional providers

In a personal setup, the daemon and database run on your machine. You choose the model and embedding providers. A hosted provider receives the text sent to it for processing. A provider that runs on your machine keeps that text there.

Your harness is separate: context that Signet adds to a session goes to the model that harness uses.

## Continue

- [Quickstart](/quickstart/): install Signet and save your first memory.
- [Memory and recall](/memory/): storage and retrieval behavior.
- [Knowledge architecture](/knowledge-architecture/): evidence and structured knowledge.
- [Memory pipeline](/pipeline/): background processing and its controls.
