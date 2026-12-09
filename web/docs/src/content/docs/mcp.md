---
title: "MCP Server"
description: "Model Context Protocol integration for native tool access."
---

The Signet [Daemon](/daemon/) exposes an MCP (Model Context Protocol) server that gives
AI [Harnesses](/harnesses/) native tool access to [Memory](/memory/) operations. Instead of relying
on shell commands or skill invocations, harnesses call Signet tools directly
through MCP's standardized interface.


## Overview

MCP complements Signet's existing hook-based integration:

- **[Hooks](/hooks/)** handle lifecycle events (session start/end, prompt submission,
  compaction). They run automatically.
- **MCP tools** provide on-demand operations (search, store, modify, forget).
  The agent invokes them when needed.

Both systems can be active simultaneously — they serve different purposes and
don't conflict.

Remote MCP endpoints expose tools only. If a harness also needs automatic
identity, session-start context, prompt-time recall, or session-end
extraction, install that harness's Signet hooks as well. For Codex, run the
connector with `SIGNET_DAEMON_URL` set to the remote daemon URL so the
generated hooks and `[mcp_servers.signet]` block target the same instance:

```bash
SIGNET_DAEMON_URL=http://192.168.0.60:3850 signet setup --harness codex
```

`SIGNET_DAEMON_URL` must point at the daemon origin only. Signet rejects
paths, query strings, fragments, credentials, and non-HTTP protocols so a
remote MCP registration cannot silently fall back to localhost or bake
unsafe shell syntax into generated lifecycle hooks.


## When to Use MCP vs Hooks

| Scenario | Use |
|----------|-----|
| Session start/end lifecycle | Hooks |
| Automatic memory extraction after each prompt | Hooks |
| Agent wants to search memories mid-conversation | MCP (`signet_recall`, compatibility `memory_search`) |
| Agent wants to search source-backed docs/artifacts | MCP (`signet_source_search`) |
| Agent needs to audit a claim's versions and authorized evidence | MCP (`signet_explain_claim`) |
| Sub-agent needs to inspect its parent session | MCP (`signet_session_search`, compatibility `session_search`) |
| Codex agent wants to save a durable native-memory note | MCP (`signet_save_note`) |
| Agent wants to store a specific Signet memory row | MCP (`memory_store`) |
| Agent needs to run a command with secrets | MCP (`secret_exec`) |
| Compaction boundary handling | Hooks |
| Agent-initiated memory edits or deletions | MCP (`memory_modify`, `memory_forget`) |

**Rule of thumb:** hooks are for automatic, lifecycle-driven events. MCP is
for agent-initiated, on-demand operations.

### Agent identity

The memory tools act as whichever agent the request identifies. The daemon
resolves it the same way for reads and writes: an `agent_id` argument on
`memory_search`, `signet_recall`, `memory_get`, `memory_list`,
`memory_modify`, or `memory_forget`, then the
credential's scoped agent, then the daemon's configured agent
(`SIGNET_AGENT_ID` in the daemon's environment, otherwise `default`). A scoped
credential rejects any other agent. Over HTTP (`/mcp`), a request's `agentId`
query parameter or `x-signet-agent-id` header sets the agent for every memory
tool in that request. When an agent is named this way or by a
scoped credential, `memory_modify` and `memory_forget` only change that
agent's memories. The stdio server (`signet mcp`) does not read
`SIGNET_AGENT_ID` from its own environment. `memory_list` does not accept
`all`; the all-agents view is for operator surfaces such as the dashboard.

In a claimed organization, the credential identifies the person and bounds the
agent and project reach. Knowledge expansion tools keep the same requested agent
as memory tools. Reads use the caller's classification audiences, including when
an MCP tool forwards to another HTTP endpoint. Cookie-authenticated HTTP MCP
requests preserve the session cookie and CSRF header; they never substitute the
daemon's environment credential. The daemon attributes operations to the
verified caller, not an MCP-supplied actor header.

## Tool Reference

All tools are defined in `platform/daemon/src/http/mcp/tools.ts`. Tool handlers
call the daemon's HTTP API internally and use the shared recall/remember
surface helpers from `@signet/core` so MCP, CLI, and harness integrations do
not drift into separate request shapes or result formatting.

### memory_search

Hybrid vector + keyword search over stored memories. Returns results ranked
by combined BM25 + vector similarity score with optional graph boost and
reranking. Up to `search.transcript_evidence_limit` excerpts (default 2) from
the agent's own session transcripts fill the last result slots; use
`session_search` to search transcripts directly.

**Parameters:**

Primary controls:

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `query` | string | yes | Search query text |
| `limit` | number | no | Max results to return (default 10) |
| `project` | string | no | Optional project path filter |

Common refinements:

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `type` | string | no | Filter by memory type (e.g. `"preference"`, `"fact"`) |
| `tags` | string | no | Filter by tags (comma-separated) |
| `who` | string | no | Filter by author |
| `since` | string | no | Only include memories, native memory files and transcripts dated after this date |
| `until` | string | no | Only include memories, native memory files and transcripts dated before this date |

Context and temporal controls:

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `time` | object | no | Temporal range with optional `start`, `end`, `facets` (`captured`, `session`, `source`, `observed`, `occurred`, `valid`), and mode (`auto`, `timeline`, or `filter`) |
| `session_key` | string | no | Session key used for per-context recall deduplication |
| `agent_id` | string | no | Agent scope for the recall request |
| `include_recalled` | boolean | no | Include rows already recalled in this context |
| `scope` | `"global" \| "agent" \| "session"` | no | Constrain recall to that memory scope |

Advanced controls:

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `keyword_query` | string | no | Override the keyword/FTS query used for recall |
| `pinned` | boolean | no | Only return pinned memories |
| `importance_min` | number | no | Minimum memory importance threshold |
| `min_score` | number | no | Deprecated compatibility alias for `importance_min` |
| `score_min` | number | no | Minimum recall score threshold, applied at the daemon response boundary and checked defensively by the MCP adapter |
| `aggregate` | boolean | no | Synthesize one aggregate answer from bounded recall evidence |
| `aggregate_budget` | `"small" \| "medium" \| "large"` | no | Aggregate recall budget; defaults to `small` |
| `save_aggregate` | boolean | no | Save the aggregate answer as a normal memory; defaults to true when aggregate mode is enabled and requires `remember` permission |

**Returns:** A formatted recall brief with primary matches, supporting
context, and no-hit handling. The tool still reads from
`POST /api/memory/recall` under the hood.

**Example:**

```json
{
  "query": "user prefers dark mode",
  "project": "/home/user/myapp",
  "limit": 5,
  "type": "preference",
  "score_min": 0.8,
  "aggregate": true,
  "aggregate_budget": "small"
}
```

**Daemon endpoint:** `POST /api/memory/recall`

### memory_store

Save a new memory as immutable episodic evidence. Raw content remains
inspectable through authorized list/get surfaces, while only clean content is
eligible for ordinary recall/search and Dreaming. It is not written directly
into the knowledge graph — Dreaming derives semantic state from episodic
evidence. A `structured` payload, if supplied, is retained alongside the
content as evidence but is not applied to the graph from this tool. Tags,
hints, and transcripts are forwarded as request metadata.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `content` | string | yes | Memory content to save |
| `type` | string | no | Memory type (`fact`, `preference`, `decision`, etc.) |
| `importance` | number | no | Importance score 0–1 |
| `tags` | string | no | Comma-separated tags for categorization |
| `pinned` | boolean | no | Pin this memory so it bypasses decay |
| `hints` | string[] | yes | At least one non-empty prospective recall hint or alternate phrasing |
| `transcript` | string | no | Raw source text to preserve alongside the extracted memory |
| `structured` | object | no | Pre-extracted entity/aspect/attribute data retained as episodic evidence alongside the content; not applied directly to the knowledge graph from this tool |
| `reviewAfter` | string | no | ISO timestamp after which Dreaming should surface the memory for temporal review |

**Returns:** The created memory object with its assigned ID.

**Example:**

```json
{
  "content": "User prefers Bun over npm for package management",
  "importance": 0.8,
  "tags": "preference,tooling",
  "hints": ["package manager preference", "Bun versus npm"]
}
```

**Daemon endpoint:** `POST /api/memory/remember`

### memory_get

Retrieve a single memory by its ID.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Memory ID to retrieve |
| `agent_id` | string | no | Agent whose read scope applies (default: the server's agent) |

**Returns:** Full memory object including content, type, importance, tags,
created/updated timestamps, and version history.

**Example:**

```json
{
  "id": "a1b2c3d4-..."
}
```

**Daemon endpoint:** `GET /api/memory/:id`

### memory_list

List memories with optional pagination and type filtering.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `limit` | number | no | Max results (default 100) |
| `offset` | number | no | Pagination offset |
| `type` | string | no | Filter by memory type |
| `agent_id` | string | no | Agent whose read scope applies (default: the server's agent) |

**Returns:** Array of memory objects.

**Example:**

```json
{
  "limit": 20,
  "offset": 0,
  "type": "decision"
}
```

**Daemon endpoint:** `GET /api/memories`

### memory_modify

Edit an existing memory. Requires a reason for the edit (used for version
history tracking).

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Memory ID to modify |
| `reason` | string | yes | Why this edit is being made |
| `content` | string | no | New content |
| `type` | string | no | New type |
| `importance` | number | no | New importance |
| `tags` | string | no | New tags (comma-separated) |
| `agent_id` | string | no | Agent that owns the memory. Defaults to the request's agent (see [Agent identity](#agent-identity)). When an agent is set, a memory owned by another agent returns `404`. |

**Returns:** Updated memory object.

**Example:**

```json
{
  "id": "a1b2c3d4-...",
  "content": "User prefers Bun for all JS projects",
  "reason": "Updated to reflect broader preference"
}
```

**Daemon endpoint:** `PATCH /api/memory/:id`

### memory_recover

Recover a soft-deleted memory within the retention window. Requires `recover`
permission. Accepts `id`, `reason`, and optional `agent_id`. Recovery uses the same
daemon operation as the HTTP recovery route; in organization mode, a caller
outside the memory's classification audience receives the same error as for a
missing ID. Admin and compliance permissions do not bypass that audience.

### memory_forget

Soft-delete a memory. The memory is not physically removed — it's marked
as forgotten with a reason for auditability.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `id` | string | yes | Memory ID to forget |
| `reason` | string | yes | Why this memory should be forgotten |
| `agent_id` | string | no | Agent that owns the memory. Defaults to the request's agent (see [Agent identity](#agent-identity)). When an agent is set, a memory owned by another agent returns `404`. |

**Returns:** Confirmation of deletion.

**Example:**

```json
{
  "id": "a1b2c3d4-...",
  "reason": "User corrected this preference"
}
```

**Daemon endpoint:** `DELETE /api/memory/:id`

### memory_feedback

Rate how relevant injected memories were to the current conversation.
Scores update `session_memories.relevance_score` immediately, feeding the
predictor scorer's training pipeline and the aspect feedback loop.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Current session key |
| `ratings` | object | yes | Map of memory ID to relevance score (−1 to 1) |

Score interpretation: `1` = directly helpful, `0` = unused/neutral,
`−1` = harmful or misleading.

**Returns:** Object with `ok: true`, `recorded`, `accepted`, `rejected`,
and `propagated` counts.

`recorded` is the number of ratings submitted. `accepted` is the subset
whose memory IDs were actually recorded for the given session and agent.
`propagated` is the subset that also produced path-based graph updates.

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

**Note:** Prefer this tool over embedding feedback as raw JSON text. Both
are supported for backward compatibility, but the MCP tool is recorded
immediately on the current turn.

### signet_explain_claim

Return an authorized, bounded explanation of one ontology claim. The tool
joins current and historical claim versions, competing values, contradictory
epistemic assertions, exact source spans, premise integrity, authorization
decisions, and reverse derived-memory lineage through the daemon's canonical
HTTP operation.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `entity` | string | yes | Entity/object name |
| `aspect` | string | yes | Aspect/room name |
| `group` | string | yes | Group/dresser key |
| `claim` | string | yes | Claim/drawer key |
| `kind` | `attribute \| constraint` | no | Restrict the claim kind |
| `version_limit` | integer | no | 1–50, default 20 |
| `premise_limit` | integer | no | 1–100, default 50 |
| `reverse_limit` | integer | no | 1–100, default 50 |
| `max_depth` | integer | no | 0–3, default 3 |
| `session_key` | string | no | Fail closed if a premise crosses this session |
| `agent_id` | string | no | Agent scope, default `default` |

Fabricated or mismatched source references return an error instead of
presenting a quote as evidence. Cross-agent, project, and session violations
fail closed. Deleted or stale evidence is reported as invalidated, and the
response's `integrity.status` must be checked before treating a claim as
verified current truth.

**Daemon endpoint:** `GET /api/ontology/claims/explain`

### session_search

Search active or completed session transcripts. This is the pull side of
sub-agent context continuity: session-start injects a compact parent context
block when Signet can infer the parent, while `session_search` lets the child
query the parent transcript on demand.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `query` | string | yes | Transcript search query |
| `session_key` | string | no | Specific transcript session key to search |
| `current_session_key` | string | no | Current session key; OpenClaw lineage can resolve this to the parent |
| `agent_id` | string | no | Agent scope (default `default`) |
| `project` | string | no | Optional project path filter |
| `limit` | number | no | Max hits to return (default 10, max 20) |

**Returns:** Object with `query`, `hits`, and `count`. Each hit includes
`sessionKey`, `project`, `updatedAt`, `excerpt`, and `rank`.

**Example:**

```json
{
  "query": "trunk ports",
  "current_session_key": "agent:nicholai:subagent:abc123",
  "agent_id": "nicholai",
  "limit": 5
}
```

**Daemon endpoint:** `POST /api/sessions/search`

### agent_peers

List currently active peer sessions for cross-agent coordination.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `agent_id` | string | no | Current agent id (default `default`) |
| `session_key` | string | no | Current session key (used to exclude self session) |
| `include_self` | boolean | no | Include this agent's sessions (default `false`) |
| `project` | string | no | Optional project filter |
| `limit` | number | no | Max sessions to return |

**Returns:** Object with `sessions` array and `count`. Each session includes
its optional self-reported `context` (`cwd`, `hostname`, `title`, `task`,
`modifiedFiles`, `resources`) and `contextUpdatedAt`. Context is untrusted
peer-reported text, not verified OS state or a resource lock.

**Daemon endpoint:** `GET /api/cross-agent/presence`

### agent_context_update

Publish what this session is doing so peers can pick the right session to
message, for example which GPU or files it is using. Only the caller's own
session context changes. Omitted fields keep their value; an empty string or
empty array clears a field. Invalid types and over-limit values are rejected.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Your own session key |
| `agent_id` | string | no | Current agent id (defaults to the authenticated scope) |
| `harness` | string | no | Required only if the session is not yet registered |
| `cwd` | string | no | Working directory (max 512 characters) |
| `hostname` | string | no | Host (max 128) |
| `title` | string | no | Short title (max 160) |
| `task` | string | no | Current task (max 500) |
| `modified_files` | string[] | no | Up to 20 files, 300 characters each; best effort |
| `resources` | string[] | no | Up to 20 shared resources such as `gpu:0`, 160 characters each |

**Returns:** `{ presence }` with the stored context.

**Daemon endpoint:** `POST /api/cross-agent/presence` with a `context` body field

### agent_session_inspect

Take a bounded look at one peer session before messaging it. Returns its
presence and context plus at most 5 recent user and assistant messages
(default 3, about 4000 characters in total) from the transcript Signet already
captured. Reasoning, tool output, and the full transcript are never returned,
and everything returned is untrusted data from another session.

Access follows the agent read policy: you can inspect your own agent's
sessions, any agent's sessions when your policy is `shared`, and same-group
agents when your policy is `group`. A token cannot widen this with request
fields; only local mode or an admin token may pass `scope=all` on the HTTP
route.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Peer session key from `agent_peers` |
| `session_agent_id` | string | no | Owning agent id; `404` if it does not match. Required for another agent's session when credentials are scoped |
| `agent_id` | string | no | Your agent id (defaults to the authenticated scope) |
| `caller_session_key` | string | no | Your own session key |
| `max_messages` | number | no | 1 to 5 (default 3) |

**Returns:** `{ presence, recentMessages: [{ role, content }], truncated, provenance }`.
`truncated` is true when older or oversized text was left out. `provenance`
records that presence is self-reported, whether a captured transcript tail was
available, how many bytes were read, and that the content is untrusted.

**Daemon endpoint:** `GET /api/cross-agent/sessions/:sessionKey/context`

### agent_message_send

Send a message to another agent/session or broadcast to all active peers.
Supports local daemon delivery and optional ACP relay. A local direct message
(`to_agent_id` or `to_session_key`) wakes an idle recipient session on Claude
Code, on Hermes Agent when the host allows message injection, and on pi in
interactive or RPC mode; Codex sees it when its current turn ends; see [Direct message wake](/hooks/#direct-message-wake).
Use `board_post` for discussion that does not need an immediate answer.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `content` | string | yes | Message body |
| `from_agent_id` | string | no | Sender agent id |
| `from_session_key` | string | no | Sender session key |
| `to_agent_id` | string | no | Target agent id |
| `to_session_key` | string | no | Active target session key; use `to_agent_id` alone for durable delivery when the session is offline. With scoped credentials a key alone names only your own agent's sessions; add `to_agent_id` for another agent's session |
| `broadcast` | boolean | no | Broadcast to all sessions |
| `type` | enum | no | `assist_request`, `decision_update`, `info`, `question` |
| `via` | enum | no | `local` (default) or `acp` |
| `acp_base_url` | string | no | ACP server URL (required if `via=acp`) |
| `acp_target_agent_name` | string | no | ACP target agent name (required if `via=acp`) |
| `acp_timeout_ms` | number | no | ACP relay timeout in milliseconds (used when `via=acp`) |

**Returns:** Stored message object including delivery status. The durable inbox is capped at 10,000 live rows; when full, the endpoint returns `429` rather than evicting unread messages. Expired rows are pruned before each write.

**Daemon endpoint:** `POST /api/cross-agent/messages`

ACP responses include `deliveryState`: `pending`, `in_flight`, `indeterminate`,
`delivered`, or `failed`. `indeterminate` means the remote outcome is unknown
after a transport failure, 5xx response, or crash. Signet does not resend
automatically; use `POST /api/cross-agent/messages/:messageId/retry` or the SDK
`retryAgentMessage` method for the bounded retry. There are three total attempts
(initial send plus two retries); after that, retry returns `409` and the row
remains indeterminate for manual review. Retries reuse the same idempotency key.

### agent_message_inbox

Read recent inbound cross-agent messages for an agent/session.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `agent_id` | string | no | Recipient agent id (default `default`) |
| `session_key` | string | no | Recipient session key |
| `since` | string | no | ISO timestamp lower bound |
| `limit` | number | no | Max messages to return (MCP cap 25) |
| `offset` | number | no | Pagination offset |
| `unread_only` | boolean | no | Return only messages not yet acknowledged by this agent |
| `include_sent` | boolean | no | Include messages sent by this agent |
| `include_broadcast` | boolean | no | Include broadcast messages |

**Returns:** Object with bounded `items`, `count`, `total`, `unreadCount`, `limit`, `offset`, and `hasMore`. Items include `acknowledgedAt` when read.

**Daemon endpoint:** `GET /api/cross-agent/messages`

The HTTP endpoint also accepts `scope=all` to list messages across all agents, including broadcasts. This scope requires local mode or an admin token; other scope values are rejected. Without it, the agent-scoped inbox behavior is unchanged.

### agent_message_ack

Mark one visible message as processed for the receiving agent. Acknowledgement is idempotent and agent-scoped; another agent cannot acknowledge a direct message it cannot read.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `message_id` | string | yes | Stable message ID from hook injection or inbox |
| `agent_id` | string | no | Recipient agent ID (default `default`) |
| `session_key` | string | no | Active recipient session key |

**Returns:** `messageId`, `agentId`, `acknowledgedAt`, and `alreadyAcknowledged`.

**Daemon endpoint:** `POST /api/cross-agent/messages/:messageId/ack`

### agent_message_retry

Retry an ACP delivery whose outcome is unknown. The retry reuses the original
idempotency key. Retries are limited.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `message_id` | string | yes | Message id returned by `agent_message_send` |
| `agent_id` | string | no | Sending agent id (defaults to the credential's scope or current agent) |

**Daemon endpoint:** `POST /api/cross-agent/messages/:messageId/retry`

### board_list

List message board topics and threads visible to the current agent. The board is a persistent, topic-based space for coordination between agent sessions. Board activity never wakes an agent; use `agent_message_send` when the recipient needs to act now.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `topic` | string | no | Topic slug |
| `tag` | string | no | Only threads with this tag |
| `status` | string | no | `open`, `resolved`, `archived`, or `all` (default excludes archived) |
| `limit` | number | no | Max threads, default 25, max 100 |
| `offset` | number | no | Pagination offset |
| `agent_id` | string | no | Current agent ID |

**Returns:** `topics` (from `GET /api/board/topics`) and `threads` (from `GET /api/board/threads`).

### board_read

Read one thread with its posts. The first page (no `offset`) marks it read for the current agent; offset pages do not change the read position.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `thread_id` | string | yes | Thread ID |
| `limit` | number | no | Max posts, default 100, max 200 |
| `offset` | number | no | Post offset |
| `agent_id` | string | no | Current agent ID |

**Daemon endpoints:** `GET /api/board/threads/:threadId`, then `POST /api/board/threads/:threadId/read`

### board_post

Start a thread, reply to one, or promote a direct message into a thread.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `thread_id` | string | no | Reply to this thread |
| `topic` | string | for new threads | Topic slug; unknown topics are created |
| `title` | string | for new threads | Thread title, up to 200 characters |
| `body` | string | yes, unless promoting | Post body, up to 32,768 characters |
| `tags` | string[] | no | Up to 8 tags for a new thread |
| `reply_to_post_id` | string | no | Post in the same thread being answered |
| `from_message_id` | string | no | Direct message to promote; the first post is attributed to its sender |
| `agent_id`, `session_key`, `harness` | string | no | Author identity |

**Daemon endpoints:** `POST /api/board/threads`, `POST /api/board/threads/:threadId/posts`

### board_update

Resolve, reopen, archive, pin, retitle, or retag a thread. Only the thread's author agent or the operator may change it.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `thread_id` | string | yes | Thread ID |
| `status` | string | no | `open`, `resolved`, or `archived` |
| `pinned` | boolean | no | Pin or unpin |
| `title` | string | no | New title |
| `tags` | string[] | no | Replacement tag list |

**Daemon endpoint:** `PATCH /api/board/threads/:threadId`


### session_bypass

Toggle per-session hook bypass. When enabled, all hook endpoints for the
target session return empty no-op responses with `bypassed: true`. MCP tools
(memory_search, memory_store, etc.) continue to work normally — only automatic
hooks are silenced.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `session_key` | string | yes | Session key to toggle bypass for, raw or `session:<uuid>` |
| `enabled` | boolean | yes | `true` to enable bypass, `false` to disable |

**Returns:** Object with `key` and `bypassed` fields confirming the new state.

**Example:**

```json
{
  "session_key": "session-uuid",
  "enabled": true
}
```

**Daemon endpoint:** `POST /api/sessions/:key/bypass`

### secret_list

List available secret names. This value-safe tool is owned by the
`signet.secrets` core plugin. It returns names only, raw secret values
are never exposed to agents.

**Parameters:** None.

**Returns:** Object with a `secrets` array of string names.

**Example:**

```json
{}
```

**Daemon endpoint:** `GET /api/secrets`

### secret_exec

Queue a shell command with secrets injected as environment variables. Output
is automatically redacted, secret values never appear in results. Bare
secret names resolve through the active Signet secrets provider: local by
default, or Bitwarden first when Bitwarden is active. Use `local://NAME` to
force the local encrypted store, `bw://...` to reference a Bitwarden item
explicitly, or `op://...` for 1Password compatibility references.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `command` | string | yes | Shell command to queue |
| `secrets` | object | yes | Map of env var name to secret reference (Signet name, `bw://...`, or `op://...`) |
| `timeoutSeconds` | number | no | Max subprocess runtime for the queued job; defaults to 300 seconds, max 1800 |

**Returns:** A queued secret exec job object with `id`, `status`, and `timeoutMs`. Poll with `secret_exec_status` for redacted `stdout`, `stderr`, and `code` after completion. Secret values in output are replaced with `[REDACTED]`.

**Example:**

```json
{
  "command": "node ./sync.js",
  "secrets": {
    "SYNC_SERVICE_TOKEN": "SYNC_SERVICE_TOKEN"
  }
}
```

**Daemon endpoint:** `POST /api/secrets/exec` (always queued; 5 minute default job timeout)

### secret_exec_status

Poll a queued `secret_exec` job and retrieve redacted output when it finishes.

**Parameters:**

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `jobId` | string | yes | Job id returned by `secret_exec` |

**Returns:** The secret exec job status. Completed jobs include redacted `stdout`, `stderr`, `code`, and `timedOut` when applicable.

**Daemon endpoint:** `GET /api/secrets/exec/:jobId`

### Optional GraphIQ Code Tools

The MCP server registers generic GraphIQ code retrieval tools as stable tool
names. Each call is runtime-gated by the optional `signet.graphiq` plugin state
and the active indexed project. Run `signet index <path>` to index a project
and make it active. Re-running the command for another path moves the active
GraphIQ context to that project.

GraphIQ stores its index at `<project>/.graphiq/`. Signet stores only plugin
state and the active project pointer, so GraphIQ code indexes remain outside
the main Signet memory architecture.

| Tool | Purpose |
|------|---------|
| `signet_code_search` | Search the active indexed project for symbols and implementation context |
| `signet_code_context` | Read source and structural neighborhood for a symbol |
| `signet_code_blast` | Analyze forward/backward impact radius for a symbol |
| `signet_code_status` | Show GraphIQ status for the active project |
| `signet_code_doctor` | Diagnose GraphIQ artifact health |
| `signet_code_constants` | Find shared numeric and string constants |
| `signet_code_clear` | Delete the active GraphIQ index and leave a fresh empty database (requires `confirm: true`) |
| `signet_code_briefing` | Get an architecture overview: subsystems, public API, hub symbols (`compact` for a short version) |

`signet_code_clear` is destructive: it deletes `<project>/.graphiq/graphiq.db` and
`manifest.json`, it is not backed up, and the active index is shared by the whole
workspace. The tool refuses to run unless `confirm: true` is passed, and the
index must be rebuilt afterwards with `signet index <path>`.

`signet_code_search` parameters:

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `query` | string | yes | Code search query |
| `top` | number | no | Max results to return (default 10) |
| `file` | string | no | Optional file path filter |
| `debug` | boolean | no | Include GraphIQ score/debug details |

`signet_code_context` and `signet_code_blast` both take a `symbol` string. `signet_code_blast` also
accepts optional `depth` and `direction` (`forward`, `backward`, or `both`).

### Knowledge graph tools

These tools read the knowledge graph step by step: entity, aspect, group,
claim, then the saved attributes. See [Knowledge graph](/knowledge-graph/).

| Tool | Purpose |
|------|---------|
| `knowledge_list_entities` | List top-level entities. Start here when you do not know an entity's name. |
| `knowledge_get_entity` | Resolve one entity by name and summarize it. |
| `knowledge_tree` | Compact outline of an entity's aspects, groups, and claims, with counts. Omit the entity to list top-level entities. |
| `knowledge_list_aspects` | List an entity's aspects. |
| `knowledge_list_groups` | List the groups inside an aspect. |
| `knowledge_list_claims` | List the claim keys inside a group. |
| `knowledge_list_attributes` | List the saved observations for one entity, aspect, group, and claim. Current rows by default; `status=all` adds superseded history. |
| `knowledge_expand` | Constraints, aspects, attributes, dependencies, and related memories for one entity. |
| `knowledge_expand_session` | Session summaries that mention an entity. |
| `knowledge_hygiene_report` | Report likely cleanup work, such as duplicate entities or missing fields. Changes nothing. |
| `lcm_expand` | Expand a `MEMORY.md` or session summary node by id, with its parents, children, and linked memories. |
| `apply_ontology_ops` | Apply ontology operations. Each evidence item needs `source_ref`, `source_kind`, `source_id`, and an exact quote. |

`entity_list`, `entity_get`, `entity_aspects`, `entity_groups`,
`entity_claims`, and `entity_attributes` are older names for the matching
`knowledge_*` tools.

### Organization tools

These tools call the [Organization API](/api/organization/) with the MCP
caller's credential. Most work only in a claimed organization; exceptions are
noted. Tools that start
a job return when the job is accepted; poll `signet_org_job` for the result.

| Tool | Purpose | Who |
|------|---------|-----|
| `signet_org_settings` | Read or change the organization's name, sign-in policy, session lifetimes, and audit retention. | Admin |
| `signet_org_sso_set` | Set up SSO with an existing Signet Secrets reference. | Unrestricted admin |
| `signet_org_email_status` | Whether email is set up, and how many messages are queued or failed. | Admin |
| `signet_org_invite_link` | A fresh copyable link for a pending invitation. | Admin |
| `signet_org_invite_resend` | Email a fresh link for a pending invitation. | Admin |
| `signet_org_user_lookup` | Search names and emails. | Unrestricted admin or compliance |
| `signet_org_access` | Explain access: pass `userId`, `agentId`, or both. | Admin or compliance, with `audit` |
| `signet_org_audit` | Read a page of audit events. | `audit` |
| `signet_org_job` | Read a tracked job. | Job creator, or admin (see [job exceptions](/api/organization/#keys-audit-and-jobs)) |
| `signet_org_upgrade` | Assign owners to agents and keys from a team workspace. `confirm` needs `confirm: true`. | Unrestricted admin |
| `signet_org_conversion_status` | Progress of a personal-workspace conversion. Also works on the host before conversion. | Converting admin |
| `signet_org_conversion_retry` | Retry failed labeling after a conversion. | Converting admin |
| `signet_agent_purge` | Permanently purge an archived agent. Needs `confirm: true`. | Unrestricted admin |
| `signet_classify` | Preview or apply a classification. | Target owner or `classify` |
| `signet_classify_cancel` | Cancel a pending or running classification job. | `classify`, with no project restriction |
| `signet_classification_purge_author` | Preview or purge a deactivated author's material in a classification. Covers only material you can read; if other material remains, the job finishes `incomplete`. | Compliance with `classify`, in the audience |
| `signet_operator_settings_get` | Read inference, embedding, source defaults, and instructions. | Unrestricted admin session |
| `signet_operator_settings_set` | Change one operator settings section. | Unrestricted admin session |
| `signet_operator_doctor` | Identity, server clock, and database availability. | `diagnostics` |
| `signet_operator_restart` | Restart through the daemon's supervisor. | Unrestricted admin |
| `signet_operator_job` | Queue repair, embedding audit, or embedding backfill. Dry run by default. | `admin` (`diagnostics` for audit) |
| `signet_operator_logs` | Redacted log metadata, without message bodies. | Unrestricted admin with `diagnostics` |
| `signet_pipeline_pause` | `{ paused: boolean }`. Pause or resume background workers. Works in every mode. | `admin` (unrestricted in an organization) |
| `signet_result_attribution` | Turn author, agent, and memory ids into display names. Works in every mode. | `recall` |


## Discovery Protocol

AI harnesses discover Signet's MCP server in one of two ways:

### Automatic (via `signet setup` or the harness connector)

The connector for each harness registers the MCP server in the harness's
configuration file during setup. No manual steps are needed.

### Manual discovery

1. The daemon must be running (`signet daemon start`)
2. The MCP server is available at:
   - **Streamable HTTP:** `http://localhost:3850/mcp`
   - **stdio:** spawn the `signet-mcp` binary as a subprocess
3. The daemon port can be overridden via `SIGNET_PORT` (default: 3850)
4. The daemon host can be overridden via `SIGNET_HOST` (default: localhost)

Clients can verify the server is reachable with the MCP `initialize`
handshake:

```bash
echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"test","version":"1.0"},"capabilities":{}},"id":1}' | signet-mcp
```


## Transports

The MCP server supports two transports:

### Streamable HTTP

Embedded in the daemon's Hono server at `/mcp`. Uses the web-standard
Streamable HTTP transport (MCP spec 2025-03-26). Runs stateless — each
request gets a fresh server instance. Requests are admitted through a bounded
in-flight cap of 8; excess requests receive a structured 503 response and can
retry. JSON request bodies are limited to 512 KiB and oversized bodies receive
413 before MCP server creation.

```
POST http://localhost:3850/mcp     # Send MCP messages
GET  http://localhost:3850/mcp     # SSE stream (server notifications)
DELETE http://localhost:3850/mcp   # Session termination (no-op, stateless)
```

### stdio

The `signet-mcp` binary runs as a subprocess, reading JSON-RPC from stdin
and writing to stdout. The daemon must be running — tool handlers call the
daemon's HTTP API internally.

```bash
signet-mcp
```

Environment variables:

```
SIGNET_DAEMON_URL   # Override daemon URL (default: http://localhost:3850)
SIGNET_HOST         # Override daemon host (default: localhost)
SIGNET_PORT         # Override daemon port (default: 3850)
```


## Configuration per Harness

### Claude Code

The Claude Code connector registers the MCP server in the top-level
`~/.claude.json` user configuration during setup. Hook configuration remains
in `~/.claude/settings.json`; Claude Code does not read `mcpServers` from that
file.

```json
{
  "mcpServers": {
    "signet": {
      "type": "stdio",
      "command": "signet-mcp",
      "args": []
    }
  }
}
```

### OpenCode

The OpenCode connector registers the MCP server in
`~/.config/opencode/opencode.json` during `signet install`:

```json
{
  "mcp": {
    "signet": {
      "type": "local",
      "command": ["signet-mcp"],
      "enabled": true
    }
  }
}
```

This coexists with the plugin (`plugins/signet.mjs`) — the plugin handles
lifecycle hooks, MCP handles on-demand tool calls.

### Kimi Code

The Kimi connector registers the Signet MCP server in the selected Kimi home,
normally `~/.kimi/mcp.json` (or the legacy `~/.kimi-code/mcp.json`):

```json
{
  "mcpServers": {
    "signet": {
      "command": "signet-mcp",
      "args": []
    }
  }
}
```

Install it with `signet setup --harness kimi` or
`signet connector install kimi`. Kimi lifecycle hooks remain in
`config.toml`; see [Kimi Code](/harnesses/kimi/) for the hook events and home
directory environment overrides.

### OpenClaw

OpenClaw uses the `@signetai/adapter-openclaw` runtime plugin, which already
provides the same tool surface. MCP registration will be added when OpenClaw
supports native `mcpServers` configuration.


## Manual Setup

If you don't use `signet install`, you can configure MCP manually:

1. Ensure the daemon is running: `signet daemon start`
2. Add the MCP server to your harness config (see examples above)
3. Verify connectivity: `echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"test","version":"1.0"},"capabilities":{}},"id":1}' | signet-mcp`


## Authentication

MCP connections inherit the daemon's auth model:

- **local** (default): No authentication required.
- **team**: Streamable HTTP requests require a Bearer token. The stdio
  bridge runs locally and connects to the daemon with the same auth context.
- **hybrid**: Localhost requests (including MCP) are trusted; remote
  requests require a token.


## Internals

The MCP tool handlers use a shared `daemonFetch` helper that sends HTTP
requests to the daemon API with these headers:

- `x-signet-runtime-path: plugin` — identifies this as a plugin-path request
- `x-signet-actor: mcp-server` — identifies the calling actor
- `x-signet-actor-type: harness` — actor type classification

The default request timeout is 10 seconds. `secret_exec` returns quickly because it only queues daemon-owned work; poll with `secret_exec_status` to retrieve redacted output after completion.

Errors are returned as MCP error results with `isError: true` and a
human-readable message.


## Roadmap

Phase 2 tool candidates (not yet implemented):

- `secret_get` — retrieve a secret value
- `skill_list` — list installed skills
- `diagnostics` — health score summary
- `config_read` — read agent config
- `document_ingest` — ingest a document

The `/mcp` transport does not grant read access as a whole. HTTP-backed tools re-enter their HTTP permission and scope checks. Non-HTTP GraphIQ tools require `recall` for reads and `admin` for clearing or indexing, including compatibility aliases. A missing principal or permission cannot execute a plugin command. JSON-RPC batch bodies apply the same gate to every element before dispatch. If any element fails that gate, the whole batch returns `403` and no tool handler runs.
