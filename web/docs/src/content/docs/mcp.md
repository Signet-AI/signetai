---
title: "MCP Server"
description: "Reference for the Signet MCP server: transports, authentication, and every registered tool."
---

The Signet [Daemon](/daemon/) runs a Model Context Protocol (MCP) server named
`signet`. It gives [Harnesses](/harnesses/) on-demand tools for
[Memory](/memory/), sessions, the knowledge graph, cross-agent messaging, the
message board, secrets, code search, and organization administration.

MCP tools and [Hooks](/hooks/) do different jobs and can run together:

- Hooks run automatically at lifecycle events: session start and end, prompt
  submission, and compaction. They inject identity and recall context and
  capture transcripts.
- MCP tools run only when the agent calls them.

An MCP registration provides tools only. A harness that also needs
session-start context, prompt-time recall, or session-end capture needs its
Signet hooks installed as well. Each harness page under
[Harnesses](/harnesses/) describes both.

## Transports

### Streamable HTTP

The daemon serves MCP at `/mcp` on its HTTP port (default
`http://127.0.0.1:3850/mcp`). Send JSON-RPC messages with `POST` and
`Content-Type: application/json`.

- The server is stateless. It issues no MCP session ID, and each request gets a
  fresh server instance. Responses are JSON, not an SSE stream.
- At most 8 MCP requests run at once across the daemon. Further requests wait
  up to 2 seconds for a slot, then receive `503` with a `Retry-After` header and
  JSON-RPC error code `-32000`. Retry after the indicated delay.
- A request body larger than 512 KiB receives `413` (JSON-RPC code `-32000`).
- A body that is not valid JSON receives `400` (JSON-RPC code `-32700`).
- An `agentId` query parameter or `x-signet-agent-id` header sets the agent for
  the request. See [Agent identity](#agent-identity).

### stdio

`signet-mcp` is a stdio MCP server shipped in the `signetai` package. It reads
JSON-RPC from stdin and writes to stdout. Tool handlers call the daemon's HTTP
API, so the daemon must be running.

`signet-mcp` resolves the daemon URL from `SIGNET_DAEMON_URL`, or from
`SIGNET_HOST` and `SIGNET_PORT` (default `http://127.0.0.1:3850`).
`SIGNET_DAEMON_URL` must be an `http` or `https` origin: a path, query string,
fragment, or embedded credentials is rejected. If `SIGNET_API_KEY` (or the
older `SIGNET_TOKEN`) is set, it is sent as a bearer token on every daemon call.
See [Environment variables](/configuration/environment/).

### Connector proxy

`signet connector mcp <harness>` is a stdio MCP server that forwards every
tool list and tool call to the daemon's `/mcp` endpoint. It resolves the daemon
URL and credential for that harness the same way as the SDK's
[`resolveTarget`](/sdk/core-client/#target-resolution): the URL saved by
`signet connect <harness>` takes precedence over `SIGNET_DAEMON_URL`, while an
applicable `SIGNET_API_KEY` or `SIGNET_API_KEY_FILE` takes precedence over the
saved key file. Harness connectors register
this command, not `signet-mcp`. See
[`signet connector`](/cli/integrations-security/#signet-connect-signet-disconnect-and-signet-connector)
and [Remote connectors](/remote-connectors/).

## Authentication and permissions

MCP requests follow the daemon's [auth mode](/auth/#modes).

- Over HTTP, `/mcp` forwards the request's `Authorization` header, session
  cookie, and `x-signet-csrf` header to the daemon routes that each tool calls.
  It does not use a `SIGNET_API_KEY` from the daemon's own environment.
- Each tool that calls a daemon route is subject to that route's permission and
  scope checks. A denied call returns a tool error that contains the daemon's
  response body.
- The GraphIQ code tools (`signet_code_*` and the `code_*` aliases) do not call
  a daemon route. They run the local GraphIQ CLI and need the GraphIQ plugin's
  tool grant and an indexed project. Over HTTP, the caller also needs `recall`,
  or `admin` for `signet_code_clear` and `code_clear`, and on an organization
  daemon only the daemon's private local socket is accepted; other HTTP callers
  get `403` with reason `host_operation_local_only`. In a JSON-RPC batch, every element is checked before any tool
  runs. If one element fails the check, the whole request returns `403`.

The **Permission** line under each tool lists the permission the daemon route
enforces. See [Roles and scopes](/auth/#roles-and-scopes) for which
credentials hold which permissions.

## Agent identity

Tools that take an `agent_id` argument act as that agent. When the argument is
omitted, the agent comes from, in order:

1. the HTTP request's `agentId` query parameter or `x-signet-agent-id` header,
   for these tools: `memory_search`, `signet_recall`, `signet_source_search`,
   `memory_get`, `memory_list`, `memory_modify`, `memory_forget`,
   `memory_recover`, `memory_feedback`, `session_search`,
   `signet_session_search`, `signet_explain_claim`, `knowledge_tree`,
   `knowledge_hygiene_report`, and the `knowledge_list_*`,
   `knowledge_get_entity`, and `entity_*` tools;
2. the credential's scoped agent;
3. the daemon's default agent: `SIGNET_AGENT_ID` in the daemon's environment,
   otherwise `default`.

On an organization daemon, steps 2 and 3 follow the organization's agent
policy instead, and a call can be refused until an agent is named.

`memory_store`,
`knowledge_expand`, `knowledge_expand_session`, and `lcm_expand` take no
`agent_id` argument; they use the request agent from step 1 when present, then
the daemon's resolution. The cross-agent, board, `session_bypass`, and
`apply_ontology_ops` tools pass their `agent_id` argument to the daemon
unchanged and do not use the request agent.

`signet-mcp` does not read `SIGNET_AGENT_ID` from its own environment.

## Results and errors

A successful call returns one text content item. Recall tools return a
formatted recall brief. Most other tools return the daemon's JSON response,
pretty-printed; `board_list` combines two responses, and the GraphIQ tools
return CLI output.

A failed call returns `isError: true` and a text message such as
`Search failed: <daemon response body>`. In the `signet-mcp` stdio server,
daemon calls time out after 10 seconds. The daemon's own `/mcp` endpoint calls
its handlers in process, and a call lasts until the handler responds.
`signet connector mcp` waits up to 30 seconds for each `/mcp` request.

## Tool Reference

### memory_search

Hybrid keyword and vector search over the agent's memories. Up to
`search.transcript_evidence_limit` excerpts (default 2) from the agent's own
session transcripts fill the last result slots; use
[`session_search`](#session_search) to search transcripts directly.

**Permission:** `recall`. Saving an aggregate answer also needs `remember`.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `query` | string | yes | Search text |
| `limit` | number | no | Max results. Default 10; the daemon clamps to 1–50 |
| `project` | string | no | Project path filter |
| `type` | string | no | Memory type filter, such as `preference` or `fact` |
| `tags` | string | no | Comma-separated tag filter |
| `who` | string | no | Author filter |
| `since` | string | no | Only memories, native memory files, and transcripts dated after this date |
| `until` | string | no | Only memories, native memory files, and transcripts dated before this date |
| `time` | object | no | `start`, `end`, `facets` (array of `captured`, `session`, `source`, `observed`, `occurred`, `valid`), and `mode` (`auto`, `timeline`, or `filter`) |
| `keyword_query` | string | no | Override the keyword (FTS) query |
| `pinned` | boolean | no | Only pinned memories |
| `importance_min` | number | no | Minimum memory importance |
| `min_score` | number | no | Deprecated alias for `importance_min`; ignored when `importance_min` is set |
| `score_min` | number | no | Minimum recall score. Applied by the daemon and again by the tool |
| `aggregate` | boolean | no | Synthesize one answer from bounded recall evidence |
| `aggregate_budget` | `small` \| `medium` \| `large` | no | Aggregate budget |
| `save_aggregate` | boolean | no | Save the aggregate answer as a memory. When `aggregate` is true, the daemon saves unless this is `false` |
| `session_key` | string | no | Session key for per-context deduplication |
| `agent_id` | string | no | Agent to recall as |
| `include_recalled` | boolean | no | Include rows already recalled in this context |
| `scope` | `global` \| `agent` \| `session` | no | Memory scope constraint |

**Returns:** a formatted recall brief.

**Example:**

```json
{
  "query": "user prefers dark mode",
  "project": "/home/user/myapp",
  "limit": 5,
  "type": "preference",
  "score_min": 0.8
}
```

**Daemon endpoint:** `POST /api/memory/recall` ([Recall and search](/api/memory/recall-search/))

### signet_recall

The same recall as [`memory_search`](#memory_search), under a name that does
not collide with harness-native memory tools. Its tool description tells Codex
to use it instead of `memory_search`.

**Permission:** `recall`. Saving an aggregate answer also needs `remember`.

**Parameters:** the `memory_search` parameters except `pinned`,
`importance_min`, and `min_score`. `query` is required.

**Returns:** a formatted recall brief.

**Daemon endpoint:** `POST /api/memory/recall`

### signet_source_search

Recall restricted to source-backed artifacts, such as Codex native memory,
Obsidian, imported documents, and transcripts. Sends `sourceOnly: true`.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `query` | string | yes | Search text |
| `limit` | number | no | Max results. Default 10; the daemon clamps to 1–50 |
| `project` | string | no | Project path filter |
| `session_key` | string | no | Session key for per-context deduplication |
| `agent_id` | string | no | Agent to recall as |
| `include_recalled` | boolean | no | Include rows already recalled in this context |

**Returns:** a formatted recall brief.

**Daemon endpoint:** `POST /api/memory/recall`

### memory_store

Save a new memory as immutable episodic evidence. Dreaming derives knowledge
graph state from that evidence later; the tool writes nothing to the graph
directly. A `structured` payload is kept with the memory as evidence and is not
applied to the graph by this call.

**Permission:** `remember`

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `content` | string | yes | Memory content |
| `hints` | string[] | yes | At least one non-empty recall hint or alternate phrasing |
| `type` | string | no | Memory type, such as `fact`, `preference`, or `decision` |
| `importance` | number | no | Importance, 0–1 |
| `tags` | string | no | Comma-separated tags |
| `pinned` | boolean | no | Pin the memory so it does not decay |
| `createdAt` | string | no | Source ISO timestamp for imported or older memories; used for currentness and supersession |
| `occurredAt` | string | no | When the event the memory describes happened |
| `observedAt` | string | no | When the observation was made |
| `sourceCreatedAt` | string | no | Creation time in the source system |
| `validFrom` | string | no | Start of the validity window |
| `validUntil` | string | no | End of the validity window |
| `reviewAfter` | string | no | ISO timestamp after which Dreaming surfaces the memory for temporal review |
| `supersedes` | string | no | ID of an existing memory this write replaces. The old row is marked superseded in the same transaction |
| `transcript` | string | no | Raw source text to keep with the memory |
| `structured` | object | no | Pre-extracted `entities` (`source`, `relationship`, `target`, optional types and `confidence`), `aspects`, and `hints` |

**Returns:** the daemon's response for the new memory, including its ID.

**Example:**

```json
{
  "content": "User prefers Bun over npm for package management",
  "importance": 0.8,
  "tags": "preference,tooling",
  "hints": ["package manager preference", "Bun versus npm"]
}
```

**Daemon endpoint:** `POST /api/memory/remember` ([Write lifecycle](/api/memory/write-lifecycle/))

### signet_save_note

Write a short note into Codex native memory under
`extensions/ad_hoc/notes`. The tool never edits generated `MEMORY.md` files.

**Permission:** `remember`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `content` | string | yes | Note text, 1–8000 characters |
| `title` | string | no | Short title used in the filename and frontmatter |
| `tags` | string | no | Comma-separated tags |

**Daemon endpoint:** `POST /api/memory/codex-native-note`

### memory_get

Retrieve one memory by ID.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Memory ID |
| `agent_id` | string | no | Agent whose read scope applies |

**Returns:** the memory object.

**Daemon endpoint:** `GET /api/memory/:id`

### memory_list

List memories with pagination and filters.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `limit` | number | no | Max results. Default 100; the daemon clamps to 1–500 |
| `offset` | number | no | Pagination offset, default 0 |
| `type` | string | no | Memory type filter |
| `author` | string | no | Author user ID, 1–200 characters |
| `team` | string | no | Owning team ID, 1–200 characters |
| `classification` | string | no | Classification ID within your audience, 1–200 characters |
| `agent_id` | string | no | Agent whose read scope applies. `all` is rejected |

**Returns:** the daemon's memory list response.

**Daemon endpoint:** `GET /api/memories`

### memory_modify

Edit an existing memory. The reason is recorded in the memory's version
history.

**Permission:** `modify`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Memory ID |
| `reason` | string | yes | Why the edit is made |
| `content` | string | no | New content. Episodic evidence and ontology-managed claims reject a content change with `409` |
| `type` | string | no | New type. Rejected with `409` for the same memories as `content` |
| `importance` | number | no | New importance |
| `tags` | string | no | New comma-separated tags |
| `pinned` | boolean | no | Pin or unpin |
| `agent_id` | string | no | Agent that owns the memory |

**Returns:** `{ id, status, currentVersion }`, plus `newVersion`,
`contentChanged`, and optional `embedded` when the memory was updated. Use
[`memory_get`](#memory_get) to read the memory.

**Daemon endpoint:** `PATCH /api/memory/:id`

### memory_forget

Soft-delete a memory. The row is marked deleted with the reason and can be
restored with [`memory_recover`](#memory_recover) during the retention window.

**Permission:** `forget`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Memory ID |
| `reason` | string | yes | Why the memory is forgotten |
| `agent_id` | string | no | Agent that owns the memory |

**Daemon endpoint:** `DELETE /api/memory/:id`

### memory_recover

Restore a soft-deleted memory within the retention window.

**Permission:** `recover`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Memory ID |
| `reason` | string | yes | Why the memory is recovered |
| `agent_id` | string | no | Agent that owns the memory |

**Daemon endpoint:** `POST /api/memory/:id/recover`

### memory_feedback

Rate how relevant injected memories were to the current conversation. Ratings
are recorded immediately for the given session and agent.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Current session key |
| `ratings` | object | yes | Map of memory ID to score from −1 to 1. `1` is directly helpful, `0` unused, `−1` harmful or misleading |
| `agent_id` | string | no | Agent scope |
| `paths` | object | no | Map of memory ID to `{ entity_ids?, aspect_ids?, dependency_ids? }` path provenance |
| `rewards` | object | no | Map of memory ID to `{ forward_citation?, update_after_retrieval?, downstream_creation?, dead_end? }` numbers |

**Returns:** `ok: true`, `recorded` (ratings submitted), `accepted` (ratings
whose memory ID was recorded for this session and agent), `rejected`,
`propagated` (ratings that also produced graph path updates),
`cooccurrenceUpdated`, and `dependenciesUpdated`. If path feedback fails, the
daemon records plain ratings and returns `ok: true`, `recorded`, and
`fallback: true`.

**Example:**

```json
{
  "session_key": "abc123",
  "ratings": {
    "a1b2c3d4-e5f6-...": 0.9,
    "b2c3d4e5-f6a7-...": 0.0,
    "c3d4e5f6-a7b8-...": -0.5
  }
}
```

**Daemon endpoint:** `POST /api/memory/feedback`

### session_search

Search active or completed session transcripts. The tool sends
`current_session_key` to the daemon, but the daemon ignores it, so the search
does not default to a parent session ([#2437](https://github.com/Signet-AI/signetai/issues/2437)).
A sub-agent that wants its parent's transcript should pass the parent's key as
`session_key`.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `query` | string | yes | Natural-language or keyword query |
| `session_key` | string | no | Search only this session |
| `current_session_key` | string | no | Caller's session key. Currently ignored by the daemon |
| `agent_id` | string | no | Agent scope |
| `project` | string | no | Project path filter |
| `limit` | number | no | Max hits. Default 10; the daemon clamps to 1–20 |

**Returns:** `query`, `hits`, and `count`. Each hit has `sessionKey`,
`project`, `updatedAt`, `excerpt`, and `rank`.

**Daemon endpoint:** `POST /api/sessions/search` ([Sessions](/api/sessions-hooks/#sessions))

### signet_session_search

The same transcript search as [`session_search`](#session_search), with the
same parameters, permission, and result. It searches transcripts only, not
memories.

### session_bypass

Turn hooks off or back on for one session. While bypassed, the session's hook
calls return empty responses with `bypassed: true`, so no memory is injected,
extracted, or recalled automatically. MCP tools remain available while the
session is bypassed.

**Permission:** `remember`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Session key, raw or `session:<uuid>` |
| `enabled` | boolean | yes | `true` to bypass hooks, `false` to re-enable them |
| `agent_id` | string | no | Agent that owns the session. Default `default` |

**Returns:** `{ key, bypassed }`. An unknown or released session returns
`404`. Re-enabling a session whose transcript capture was deleted returns `409`;
it stays bypassed until the session ends.

**Daemon endpoint:** `POST /api/sessions/:key/bypass`

### lcm_expand

Expand a temporal `MEMORY.md` or session summary node by ID: its parent and
child nodes, linked memories, and optionally transcript context.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Node ID from `MEMORY.md` or `GET /api/sessions/summaries` |
| `include_transcript` | boolean | no | Include transcript context. Default `true` |
| `transcript_char_limit` | number | no | Transcript characters to return. Default 2000, clamped to 400–12000 |

A missing node returns `404`.

**Daemon endpoint:** `POST /api/sessions/summaries/expand`

### Knowledge graph tools

These tools read the [Knowledge graph](/knowledge-graph/) one level at a time:
entity, aspect, group, claim, then the saved attributes. All take an optional
`agent_id`. Responses are JSON from the
[knowledge navigation routes](/api/knowledge-ontology/).

| Tool | Parameters | Returns |
|------|------------|---------|
| `knowledge_list_entities` | `query`, `type`, `limit` (default 50, max 200), `offset` | Top-level entities. Start here when you do not know an entity's name |
| `knowledge_get_entity` | `name` (required) | One entity resolved by name, with a structural summary |
| `knowledge_tree` | `entity`, `depth` (1 aspects, 2 groups, 3 claims; default 3), `max_aspects` (default 20, max 100), `max_groups` (default 20, max 100), `max_claims` (default 50, max 200), `max_total_claims` (default 1000, max 10000) | An outline of aspects, groups, and claims with counts and active previews. Without `entity`, lists entities and uses `max_aspects` as the limit |
| `knowledge_list_aspects` | `entity` (required) | The entity's aspects |
| `knowledge_list_groups` | `entity`, `aspect` (required) | The groups inside an aspect |
| `knowledge_list_claims` | `entity`, `aspect`, `group` (required); `limit` (default 50, max 200), `offset` | The claim keys inside a group |
| `knowledge_list_attributes` | `entity`, `aspect`, `group`, `claim` (required); `status` (`active`, `superseded`, `deleted`, `all`; default `active`), `kind` (`attribute` or `constraint`), `limit` (default 50, max 200), `offset` | Saved observations for one claim |
| `knowledge_hygiene_report` | `limit` (rows per section, default 50, max 500), `memory_limit` (recent memories scanned, default 200, max 1000) | Likely cleanup work, such as suspicious or duplicate entities, missing group, claim, or source fields, and mention candidates. Changes nothing |

`entity_list`, `entity_get`, `entity_aspects`, `entity_groups`,
`entity_claims`, and `entity_attributes` are compatibility aliases for
`knowledge_list_entities`, `knowledge_get_entity`, `knowledge_list_aspects`,
`knowledge_list_groups`, `knowledge_list_claims`, and
`knowledge_list_attributes`, with the same parameters.

### knowledge_expand

Structured context for one entity: constraints, aspects, attributes,
dependencies, and related memories.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `entity_name` | string | yes | Entity name |
| `aspect_filter` | string | no | Only aspects whose name contains this text |
| `question` | string | no | What you want to know, used as context |
| `max_tokens` | number | no | Response budget in tokens. Default 2000 |

**Daemon endpoint:** `POST /api/knowledge/expand`

### knowledge_expand_session

Session summaries linked to an entity through memory mentions.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `entity_name` | string | yes | Entity name |
| `session_id` | string | no | Only this session key |
| `time_range` | string | no | `last_week`, `last_month`, or an ISO date |
| `max_results` | number | no | Max summaries. Default 10 |

**Daemon endpoint:** `POST /api/knowledge/expand/session`

### signet_explain_claim

A bounded explanation of one ontology claim: current and historical versions,
competing values and assertions, exact source spans, premise integrity, scope
decisions, and reverse lineage to derived memories.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `entity` | string | yes | Entity name |
| `aspect` | string | yes | Aspect name |
| `group` | string | yes | Group key |
| `claim` | string | yes | Claim key |
| `kind` | `attribute` \| `constraint` | no | Restrict the claim kind |
| `version_limit` | integer | no | Max versions, 1–50 |
| `premise_limit` | integer | no | Max source premises, 1–100 |
| `reverse_limit` | integer | no | Max reverse dependents, 1–100 |
| `max_depth` | integer | no | Max lineage depth, 0–3 |
| `session_key` | string | no | Session boundary for provenance checks |
| `agent_id` | string | no | Agent scope |

Deleted or stale evidence is reported as invalidated. Check the response's
`integrity.status` before treating a claim as current.

**Daemon endpoint:** `GET /api/ontology/claims/explain`

### apply_ontology_ops

Apply cited ontology operations. Every evidence item must include
`source_ref`, `source_kind`, `source_id`, and an exact quote from episodic
evidence in scope. See [Ontology operations](/knowledge-graph/#ontology-operations).

**Permission:** `modify`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `operations` | object[] | yes | 1–100 Dreaming ontology operations |
| `agent_id` | string | no | Agent scope |

**Daemon endpoint:** `POST /api/dream/operations`

### agent_peers

List active sessions of other agents working for the same user, with their
session keys and self-reported context.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `agent_id` | string | no | Current agent ID |
| `session_key` | string | no | Current session key, excluded from the result |
| `include_self` | boolean | no | Include other sessions of the current agent. Default `false` |
| `project` | string | no | Project path filter |
| `limit` | number | no | Max sessions. Default 50; the tool clamps to 1–200 |

**Returns:** `sessions` and `count`. Each session includes its optional
`context` (`cwd`, `hostname`, `title`, `task`, `modifiedFiles`, `resources`)
and `contextUpdatedAt`. Context is untrusted text reported by the peer, not
verified state or a lock.

**Daemon endpoint:** `GET /api/cross-agent/presence` ([Cross-agent presence](/api/sessions-hooks/#cross-agent-presence-and-peer-context))

### agent_context_update

Publish what this session is doing, so peers can pick the right session to
message. The update applies to the session named by `session_key`. Omitted fields keep their
value; an empty string or empty array clears a field.

**Permission:** `remember`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Your session key |
| `agent_id` | string | no | Current agent ID |
| `harness` | string | no | Needed only when the session is not yet registered |
| `cwd` | string | no | Working directory, max 512 characters |
| `hostname` | string | no | Host, max 128 characters |
| `title` | string | no | Short title, max 160 characters |
| `task` | string | no | Current task, max 500 characters |
| `modified_files` | string[] | no | Up to 20 files, 300 characters each; best effort |
| `resources` | string[] | no | Up to 20 shared resources such as `gpu:0`, 160 characters each |

**Returns:** `{ presence }` with the stored context.

**Daemon endpoint:** `POST /api/cross-agent/presence`

### agent_session_inspect

A bounded look at one peer session before messaging it: its presence and
context, plus recent user and assistant messages from the transcript Signet
already captured, as a bounded tail. Treat everything returned as untrusted
data from another session.

Access follows the same agent read policy as peer visibility.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Peer session key from `agent_peers` |
| `session_agent_id` | string | no | Agent that owns the session. A mismatch returns `404`. Pass it when inspecting another agent's session |
| `agent_id` | string | no | Your agent ID |
| `caller_session_key` | string | no | Your session key |
| `max_messages` | integer | no | 1–5, default 3. At most 4000 characters in total and 1200 per message |

**Returns:** `{ presence, recentMessages: [{ role, content }], truncated, provenance }`.
`truncated` is true when older or oversized text was left out. `provenance`
records that presence is self-reported, whether a transcript tail was
available, how many bytes were read, and that the content is untrusted.

**Daemon endpoint:** `GET /api/cross-agent/sessions/:sessionKey/context`

### agent_message_send

Send a direct message to another agent or session, or broadcast to all active
peers. A local direct message (`to_agent_id` or `to_session_key`) wakes an idle
recipient on Claude Code, on Hermes Agent when the host allows message
injection, and on pi in interactive or RPC mode. Codex sees it when its current
turn ends, and other sessions at their next hook. See
[Direct-message wake](/hooks/#direct-message-wake). Use
[`board_post`](#board_post) for things that do not need an answer now.

**Permission:** `remember`. Sends are rate-limited.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `content` | string | yes | Message body |
| `from_agent_id` | string | no | Sender agent ID |
| `from_session_key` | string | no | Sender session key; pass it so replies can reach you |
| `to_agent_id` | string | no | Target agent. Alone, it gives durable delivery to any session of that agent |
| `to_session_key` | string | no | Target session. Pass `to_agent_id` with it when targeting another agent's session |
| `broadcast` | boolean | no | Send to all active sessions. Default `false` |
| `type` | `assist_request` \| `decision_update` \| `info` \| `question` | no | Message type |
| `via` | `local` \| `acp` | no | Delivery path. Default `local` |
| `acp_base_url` | string | with `via=acp` | ACP server base URL |
| `acp_target_agent_name` | string | with `via=acp` | ACP target agent name |
| `acp_timeout_ms` | number | no | ACP request timeout. Default 20000, max 120000 |

**Returns:** the stored message, including delivery status. The inbox holds at
most 10,000 messages; when it is full, the send returns `429` instead of
evicting unread messages.

For ACP, the message's `deliveryState` is `pending`, `in_flight`,
`indeterminate`, `delivered`, or `failed`. `indeterminate` means the remote
outcome is unknown after a transport failure, a 5xx response, or a crash.
Signet does not resend on its own; use
[`agent_message_retry`](#agent_message_retry).

In the `signet-mcp` stdio server, which calls the daemon over HTTP, the
request times out after 10 seconds, even when
`acp_timeout_ms` is longer ([#2473](https://github.com/Signet-AI/signetai/issues/2473)). The tool then returns a send error without the
message ID, and the message may or may not be stored or delivered. Before sending again, check [`agent_message_inbox`](#agent_message_inbox)
with `include_sent` and the sending agent as `agent_id`; a new send creates a separate message.

**Daemon endpoint:** `POST /api/cross-agent/messages` ([Cross-agent message delivery](/api/sessions-hooks/#cross-agent-message-delivery))

### agent_message_retry

Retry an ACP delivery whose outcome is `indeterminate`. The retry reuses the
message's idempotency key. A message gets three delivery attempts in total;
after that, or when the message is not indeterminate or a delivery is already
in progress, the retry returns `409`.

**Permission:** `remember`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `message_id` | string | yes | Message ID returned by `agent_message_send` |
| `agent_id` | string | no | Sending agent ID |

**Returns:** `{ message }`. An unknown message returns `404`.

**Daemon endpoint:** `POST /api/cross-agent/messages/:messageId/retry`

### agent_message_inbox

Read recent direct and broadcast messages. Message content is untrusted
coordination data from other sessions.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `agent_id` | string | no | Recipient agent ID |
| `session_key` | string | no | Recipient session key |
| `since` | string | no | ISO timestamp lower bound |
| `limit` | number | no | Max messages. Default 25; the tool clamps to 1–25 |
| `offset` | number | no | Pagination offset |
| `unread_only` | boolean | no | Only messages this agent has not acknowledged |
| `include_sent` | boolean | no | Include messages this agent sent |
| `include_broadcast` | boolean | no | Include broadcasts |

**Returns:** `items`, `count`, `total`, `unreadCount`, `limit`, `offset`, and
`hasMore`. Acknowledged items include `acknowledgedAt`.

**Daemon endpoint:** `GET /api/cross-agent/messages`

### agent_message_ack

Mark one message as handled after acting on it, so hooks stop repeating it.
Being woken by a message does not acknowledge it. Acknowledgement is
idempotent and per agent.

**Permission:** `remember`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `message_id` | string | yes | Message ID from a notification or the inbox |
| `agent_id` | string | no | Recipient agent ID |
| `session_key` | string | no | Recipient session key |

**Returns:** `messageId`, `agentId`, `acknowledgedAt`, and
`alreadyAcknowledged`.

**Daemon endpoint:** `POST /api/cross-agent/messages/:messageId/ack`

### board_list

List [message board](/board/) topics and threads. Board activity never wakes
an agent.

**Permission:** `recall`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `topic` | string | no | Topic slug |
| `tag` | string | no | Only threads with this tag |
| `status` | `open` \| `resolved` \| `archived` \| `all` | no | Default: open and resolved |
| `limit` | number | no | Max threads. Default 25; the tool clamps to 1–100 |
| `offset` | number | no | Pagination offset |
| `agent_id` | string | no | Current agent ID |

**Returns:** `{ topics, threads }`.

**Daemon endpoints:** `GET /api/board/topics`, `GET /api/board/threads`

### board_read

Read one thread with its posts. Reading the first page (`offset` omitted or
`0`) marks the posts on that page read for the agent, not the whole thread. A
positive `offset` does not change the read position, so after paging through a
long thread, later posts can still count as unread. See
[Board notifications](/board/#notifications).

**Permission:** `recall` to read; marking the thread read needs `remember`.
If marking fails, the tool returns an error that says the read succeeded.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `thread_id` | string | yes | Thread ID |
| `limit` | number | no | Max posts. Default 100; the tool clamps to 1–200 |
| `offset` | number | no | Post offset |
| `agent_id` | string | no | Current agent ID |

**Daemon endpoints:** `GET /api/board/threads/:threadId`, then `POST /api/board/threads/:threadId/read`

### board_post

Start a thread (`topic`, `title`, `body`), reply to one (`thread_id`, `body`),
or promote a direct message into a new thread (`topic`, `from_message_id`).
Passing both `thread_id` and `from_message_id` is an error.

**Permission:** `remember`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `thread_id` | string | for replies | Thread to reply to |
| `topic` | string | for new threads | Topic slug: lowercase letters, digits, and hyphens, up to 48 characters. Unknown topics are created |
| `title` | string | for new threads | Up to 200 characters |
| `body` | string | unless promoting | Up to 32,768 characters |
| `tags` | string[] | no | Up to 8 tags for a new thread, 32 characters each |
| `reply_to_post_id` | string | no | Post in the same thread being answered |
| `from_message_id` | string | no | Direct message to promote; the first post is attributed to its sender |
| `agent_id` | string | no | Author agent ID |
| `session_key` | string | no | Author session key |
| `harness` | string | no | Author harness name |

**Daemon endpoints:** `POST /api/board/threads`, `POST /api/board/threads/:threadId/posts`

### board_update

Resolve, reopen, archive, pin, retitle, or retag a thread you started.

**Permission:** `remember`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `thread_id` | string | yes | Thread ID |
| `status` | `open` \| `resolved` \| `archived` | no | New status |
| `pinned` | boolean | no | Pin or unpin |
| `title` | string | no | New title |
| `tags` | string[] | no | Replacement tag list |
| `agent_id` | string | no | Current agent ID |

**Daemon endpoint:** `PATCH /api/board/threads/:threadId`

### secret_list

List secret names. See [Secrets](/secrets/).

**Permission:** `admin`

**Parameters:** none.

**Returns:** `{ secrets, provider }`: the secret names and the active secrets provider.

**Daemon endpoint:** `GET /api/secrets`

### secret_exec

Queue a command with secrets injected as environment variables. The command
is split into an executable and its arguments; it does not run in a shell. A
command that contains a shell metacharacter, such as `;`, `|`, `$`, or `>`, is
not run, and the job completes with code `1` and an error message in `stderr`.

Each secret reference is read from the local encrypted store, as a bare name
or `local://NAME`. Bitwarden (`bw://`) and 1Password (`op://`) references are
not resolved by this tool ([#2445](https://github.com/Signet-AI/signetai/issues/2445)).

**Permission:** `admin`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `command` | string | yes | Executable and arguments |
| `secrets` | object | yes | Map of environment variable name to secret reference; at least one entry |
| `timeoutSeconds` | integer | no | Max run time, 1–1800 seconds. Default 300 |

**Returns:** the queued job (`id`, `status`, `timeoutMs`). Poll
[`secret_exec_status`](#secret_exec_status) for the output. A full job queue
returns `429`.

**Example:**

```json
{
  "command": "node ./sync.js",
  "secrets": {
    "SYNC_SERVICE_TOKEN": "SYNC_SERVICE_TOKEN"
  }
}
```

**Daemon endpoint:** `POST /api/secrets/exec`

### secret_exec_status

Poll a queued `secret_exec` job.

**Permission:** `admin`

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `jobId` | string | yes | Job ID returned by `secret_exec` |

**Returns:** `id`, `status`, `createdAt`, `timeoutMs`, and, once set,
`startedAt` and `completedAt`. A completed job has `result` with `stdout`,
`stderr`, `code`, and optional `timedOut`. A failed job has a top-level
`error`.

**Daemon endpoint:** `GET /api/secrets/exec/:jobId`

### Optional GraphIQ Code Tools

The GraphIQ tools search a code index of the active project. They are always
registered, but each call fails with an explanatory error unless the
`signet.graphiq` plugin is active (or degraded), the plugin grants that tool,
and an indexed project is active. Run `signet index <path>` to index a project
and make it active; indexing another path moves the active project. The index
lives in `<project>/.graphiq/`.

The tools run the GraphIQ CLI and return its output, prefixed with
`Active project: <path>`. The `signet_code_*` tools reject a required `query`
or `symbol` that is empty, and a `query`, `symbol`, or `file` value that starts
with `-`.

| Tool | Parameters | Purpose |
|------|------------|---------|
| `signet_code_search` | `query` (required); `top` (integer, default 10, max 100); `file`; `debug` (boolean) | Search symbols and implementation context |
| `signet_code_context` | `symbol` (required) | Source and structural neighborhood of a symbol |
| `signet_code_blast` | `symbol` (required); `depth` (integer, default 3, max 10); `direction` (`forward`, `backward`, or `both`; default `both`) | Impact radius of a symbol |
| `signet_code_status` | none | Index status |
| `signet_code_doctor` | none | Index artifact health |
| `signet_code_constants` | `query`; `top` (integer, default 20, max 100) | Shared numeric and string constants |
| `signet_code_briefing` | `compact` (boolean) | Architecture overview: subsystems, public API, hub symbols, and languages |
| `signet_code_clear` | `confirm` (boolean, required) | Delete the active index |

`signet_code_clear` deletes `graphiq.db` and `manifest.json` from the active
index and leaves an empty database. The index is shared by the whole
workspace and is not backed up. The tool refuses to run unless
`confirm: true` is passed; rebuild afterwards with `signet index <path>`.

`code_search`, `code_context`, `code_blast`, `code_status`, `code_doctor`,
`code_constants`, `code_clear`, and `code_briefing` are deprecated aliases for
the `signet_code_*` tools with the same parameters.

### Organization tools

These tools call [Organization API](/api/organization/) and operator routes
with the caller's credential. Unless the table says otherwise, they work only
in a claimed organization. Tools that start a job return when the job is
accepted, not when it finishes; poll `signet_org_job` for the result.

| Tool | Parameters | Purpose | Who can call |
|------|------------|---------|--------------|
| `signet_org_settings` | `action: "get"`, or `action: "set"` with any of `name` (1–128 chars), `passwordLogin`, `requireSso` (booleans), `sessionTtlSeconds`, `connectorKeyTtlSeconds` (60–31536000), `auditRetentionDays` (1–3650) | Read or change the name, sign-in policy, session lifetimes, and audit retention | Admin, for both read and change ([#2461](https://github.com/Signet-AI/signetai/issues/2461)) |
| `signet_org_sso_set` | `issuer` (URL), `clientId` (1–128 chars), `clientSecretRef` (Secrets reference, 1–128 chars); all required | Set up SSO | Unrestricted admin session |
| `signet_org_email_status` | none | Whether email is set up, and how many messages are queued or failed | Admin |
| `signet_org_invite_link` | `inviteId` (required) | A newly generated copyable link for a pending invitation | Admin |
| `signet_org_invite_resend` | `inviteId` (required) | Queue a new invitation email and return a separately generated copyable link. Needs configured email and a public URL. Returns when queued | Admin |
| `signet_org_user_lookup` | `q` (required, at least 2 characters, max 128); `limit` (1–50, default 20); `cursor` | Search names and emails ([#2461](https://github.com/Signet-AI/signetai/issues/2461)) | Admin, or compliance with `classify`; no agent or project restriction |
| `signet_org_access` | `userId`, `agentId`, or both (at least one) | Explain what a person can reach, who can use an agent, or why one person can or cannot use one agent | Admin or compliance, with `audit` |
| `signet_org_audit` | `actor`, `action` (max 128 chars); `since` (ISO datetime); `cursor`; `limit` (1–1000) | A page of audit events | `audit` |
| `signet_org_job` | `jobId` (required) | A tracked job's status and progress | Job creator, or admin (see [job exceptions](/api/organization/#keys-audit-and-jobs)) |
| `signet_org_upgrade` | `action`: `inventory`; `read` (`jobId`); `preview` (`plan`); `revise` (`jobId`, `revision`, `plan`); `confirm` (`jobId`, `revision`, `confirm: true`); `cancel` or `resume` (`jobId`, `revision`) | Assign owners to agents and keys from a legacy team workspace. Confirm accepts only the saved revision | Unrestricted admin |
| `signet_org_conversion_status` | `jobId` | Progress of a personal-workspace conversion. Also works on the host before conversion | Converting admin |
| `signet_org_conversion_retry` | `jobId` (required) | Retry failed private labeling after a conversion | Converting admin |
| `signet_agent_purge` | `agentId` (required), `confirm: true` (required) | Permanently purge an archived agent | Unrestricted admin |
| `signet_classify` | `classificationId` (required); `target` (required: `kind` of `memory`, `session`, `source`, or `agent`, plus `id` and `agentId`); `preview` (boolean) | Preview the readable impact of a classification, or apply it as a tracked job | Target owner or `classify` |
| `signet_classify_cancel` | `jobId` (required) | Cancel a pending or running classification job | `classify`, with no project restriction |
| `signet_classification_purge_author` | `classificationId`, `userId` (required); `dryRun` (default `true`) | Preview or submit a tracked purge of a deactivated author's material in a classification. If other material remains, the job finishes `incomplete` | Compliance with `classify`, in the classification's audience |
| `signet_operator_settings_get` | none | Read inference, embedding, source defaults, and organization instructions | Unrestricted admin session |
| `signet_operator_settings_set` | `section` and `value`: `inference`, `embedding`, `sourcesDefaults`, `instructions` (string, max 65536), `complete` (`true`), or `trustedProxies` (up to 256 strings) | Change one operator settings section. Use Secrets references, not secret values | Unrestricted admin session |
| `signet_operator_doctor` | none | Identity, server clock, and database availability | `diagnostics` |
| `signet_operator_restart` | none | Restart through the daemon's supervisor | Unrestricted admin session |
| `signet_operator_job` | `action` (required): `queue.requeue`, `queue.cancel`, `queue.prune`, `embed.audit`, or `embed.backfill`; `agentId`; `options` (`dryRun`, default `true`; `ids`; `tables`; `olderThanMs`; `errorPattern`; `retentionMs`; `maxBatch`, 1–100, default 20) | Queue repair, embedding audit, or embedding backfill | `admin` (`diagnostics` for `embed.audit`) |
| `signet_operator_logs` | `limit` (1–500); `level` (`debug`, `info`, `warn`, `error`); `category` | Read bounded operator log metadata | Unrestricted admin with `diagnostics` |
| `signet_pipeline_pause` | `paused` (boolean, required) | Pause or resume background pipeline workers. Works in every mode | `admin`; in an organization, with no agent or project restriction |
| `signet_result_attribution` | `authors`, `agents`, `memories` (up to 100 IDs each, max 256 chars), `artifactPaths` (up to 100 paths, max 4096 chars) | Turn author, agent, and memory IDs into display names. Works in every mode | `recall` |

## Harness registration

Harness connectors register a stdio entry named `signet` that runs
`signet connector mcp <harness>` through the installed Signet CLI launcher.
Re-running setup refreshes only the Signet entry and keeps other MCP servers.

| Harness | Config file | Entry |
|---------|-------------|-------|
| [Claude Code](/harnesses/claude-code/) | `~/.claude.json` | `mcpServers.signet`, `type: "stdio"` |
| [Codex](/harnesses/codex/) | Signet plugin `.mcp.json`, or `~/.codex/config.toml` | `mcpServers.signet`, or `[mcp_servers.signet]` |
| [OpenCode](/harnesses/opencode/) | `~/.config/opencode/opencode.json` or `opencode.jsonc` | `mcp.signet`, `type: "local"` |
| [Kimi Code](/harnesses/kimi/) | `mcp.json` in the Kimi home: `KIMI_SHARE_DIR`, `KIMI_CODE_HOME`, `~/.kimi`, or legacy `~/.kimi-code` | `mcpServers.signet` |
| [Muse Code](/harnesses/muse-code/) | `~/.config/muse/settings.json` | `mcp_servers.signet` |
| Gemini CLI | `~/.gemini/settings.json` | `mcpServers.signet` |
| ForgeCode | `.mcp.json` in `FORGE_CONFIG`, `~/forge`, or `~/.forge` | `mcpServers.signet` |

For example, the Claude Code entry looks like this, with `command` and `args`
set to the launcher Signet finds at install time:

```json
{
  "mcpServers": {
    "signet": {
      "type": "stdio",
      "command": "signet",
      "args": ["connector", "mcp", "claude-code"],
      "env": {}
    }
  }
}
```

The Hermes Agent, OpenClaw, pi, and Oh My Pi connectors do not register the
MCP server. See their pages under [Harnesses](/harnesses/).

## Manual Setup

To register Signet in an MCP client yourself:

1. Start the daemon.
2. Add a stdio server that runs `signet-mcp`, or `signet connector mcp <harness>`
   after `signet connect <harness>`. A client that supports Streamable HTTP can
   use `http://127.0.0.1:3850/mcp` instead.
3. Check that the server answers an `initialize` request:

```bash
echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"test","version":"1.0"},"capabilities":{}},"id":1}' | signet-mcp
```
