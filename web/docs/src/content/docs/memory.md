---
title: "Memory and recall"
description: "How Signet stores memory, finds it again, and lets you correct or remove it."
---

Signet keeps three kinds of data, and treats them differently:

- **Evidence** is what you and your agents actually said or wrote: memories you save, captured session transcripts, and files from connected [sources](/sources/). Signet never rewrites stored evidence.
- **Derived knowledge** is what [Dreaming](/pipeline/) concludes from evidence: entities, aspects, claims, and links in the [knowledge graph](/knowledge-graph/). Every claim points back to the evidence it came from.
- **Indexes** make both searchable. They can be rebuilt.

Everything lives in the workspace database, `data/signet.db` in a default workspace. The [daemon](/daemon/) owns every write; don't edit the database by hand.

## How memory gets in

Most memory arrives on its own. Harness connectors send each session's transcript to the daemon, and the daemon stores it as evidence. See [Hooks](/hooks/) for when each harness reports what.

You can also save a memory on purpose:

```bash
signet remember "Deploys run on Fridays" --tags devops
```

Agents do the same through the MCP tool `memory_store`, and programs through `POST /api/memory/remember`. See [`signet remember`](/cli/memory-search/#signet-remember), [MCP](/mcp/#memory_store), and the [write API](/api/memory/write-lifecycle/#post-apimemoryremember) for every option.

When you save a memory:

- Keyword search can find it right away. Search by meaning also needs an embedding provider. If none is available, the save still succeeds; run `signet embed backfill` later to fill the gap.
- Long text is split into linked chunks. Set the sizes with `maxContentChars` (default 800) and `chunkTargetChars` (default 600) under `memory.pipelineV2.guardrails`.
- If the same text was already saved for the same agent, project, scope, and visibility, Signet returns the existing memory instead of a copy.
- If you give no `type`, Signet picks one from keywords in the text (see [Memory types](#memory-types)).
- Importance is a number from 0 to 1. The API defaults to 0.8 and `signet remember` to 0.7; pass `--importance` to choose.
- To pin a memory at full importance, use `--critical --importance 1`. Through the API, start the text with `critical:`. A `[tag1,tag2]:` prefix sets tags.

A saved memory is evidence, so its content and type can't be changed later. [Dreaming](/pipeline/) reads new evidence in later passes and decides what claims to write.

## How recall works

Recall finds the memory that is relevant right now and hands it to the agent. It happens in two ways.

**Automatically.** At session start and on each prompt, connectors ask the daemon for context and add it to what the agent sees. Prompt-time recall is quicker and more selective than a search you ask for, so not every memory you can find is injected. `embedding.promptSubmitTimeoutMs` (1000 ms by default) sets how long it waits. See [Hooks](/hooks/).

**On request.** `signet recall`, the MCP tool `memory_search`, and `POST /api/memory/recall` all run the same search:

```bash
signet recall "deploy process" --limit 5 --type decision
```

### What recall searches

Recall gathers candidates from several channels at once:

- **Keywords**, through the full-text index.
- **Hints**, alternate phrasings saved with a memory, which find it when your words differ from its words.
- **Meaning**, by comparing embeddings.
- **The knowledge graph**, by matching entities named in the query and following their links.

It merges these, keeps only what the caller may see, reranks the top candidates with a small local model, and returns the best results. To make reranking faster, see [Speed up recall](/recall-acceleration/). For how ranking works, see [Pipeline and storage](/architecture/pipeline-storage/#knowledge-graph-and-retrieval).

### Who can see what

Each agent's read policy decides whose memories it can recall: `isolated` (its own), `shared`, or a named group. A recall request can't widen it. `project` limits results to one project. Memories saved with a `scope` appear only when recall asks for that scope. API keys add their own agent and project limits. See [Teams](/teams/) and [Auth](/auth/).

Within that view you can filter by `type`, `tags` (every listed tag must match), `who`, `pinned`, `importance_min`, and `since`/`until` (creation time).

### What comes back

- Up to `limit` results: 10 by default, 50 at most.
- Long memories are shortened to 500 characters by default (`recallTruncateChars` under `memory.pipelineV2.guardrails`), and `truncated` tells you when. Fetch the whole memory with `GET /api/memory/:id`.
- Some results are not saved memories: source content, a harness's own memory file, a claim from the knowledge graph, or an excerpt from one of the agent's own transcripts. They carry `supplementary: true`. `search.transcript_evidence_limit` sets how many transcript excerpts can appear (default 2, maximum 5, `0` turns them off).
- Within one session, recall skips memories it already gave that session. Pass `includeRecalled: true` to get them again.

If embeddings, graph search, or the default reranker are unavailable, you still get results from the channels that work. The response fields that report this are in the [recall API](/api/memory/recall-search/).

For full transcript search, use `signet session search` or the MCP tool `session_search`.

## Correct, forget, and recover

To correct a memory, save what is true now and pass `supersedes` with the old memory's ID. The old one drops out of recall and stays readable through `GET /api/memory/:id/lineage`.

You can still change a memory's `tags`, `importance`, and `pinned` with `PATCH /api/memory/:id`, `POST /api/memory/modify`, or the MCP tool `memory_modify`.

To delete, use the MCP tool `memory_forget`, `POST /api/memory/forget`, or `DELETE /api/memory/:id`. Batch forget works in two steps: `preview` lists what would be removed, and `execute` removes it. Deleting more than 25 memories needs the confirmation token from the preview. Pinned memories need `force: true`.

Recover a deleted memory within 30 days:

```bash
MEMORY_ID="the-deleted-memory-id"   # returned by the forget or delete request
curl -X POST "http://127.0.0.1:3850/api/memory/$MEMORY_ID/recover" \
  -H 'Content-Type: application/json' \
  -d '{"reason": "deleted by mistake"}'
```

`GET /api/memory/:id/history` lists a memory's updates, deletions, recoveries, and supersessions. Request and response details are in the [write API](/api/memory/write-lifecycle/).

## Retention

A deleted memory leaves recall at once and can be recovered for 30 days. After that, Signet removes it and keeps an archive copy in the database, so deletion is not secure erasure. Memory history is kept for 180 days. These periods can't be configured. See [Retention](/pipeline/workers-maintenance/#retention) for the rest.

## Memory types

`type` is a free-form label of up to 64 characters. These are the ones Signet uses:

| Type | Meaning | Example |
|---|---|---|
| `fact` | Information that is true or false | "Signet stores data in SQLite" |
| `preference` | What someone likes or wants | "User prefers dark mode" |
| `decision` | A choice that was made | "Decided to use PostgreSQL" |
| `rule` | A standing instruction | "Never expose tokens" |
| `learning` | Something newly found out | "Discovered a faster workflow" |
| `issue` | A known problem | "The auth flow is broken" |
| `procedural` | How to do something | "Run bun install before building" |
| `semantic` | A concept or definition | "BM25 is a term-frequency ranking function" |

When you don't give a type, Signet guesses `preference`, `decision`, `learning`, `issue`, or `rule` from words such as "prefer", "decided", "learned", "bug", or "never", and otherwise uses `fact`. Pass `type` when it matters.
