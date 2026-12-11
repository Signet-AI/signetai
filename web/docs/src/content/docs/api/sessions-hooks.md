---
title: "Sessions and hooks API"
description: "Harness hook and session lifecycle endpoints."
---

Harness hook and session lifecycle endpoints.

[Back to HTTP API overview](/api/).

## Hooks

Hook endpoints integrate with AI harness session lifecycle events. They are
used by connector packages to inject memory context and record session
evidence.

The `x-signet-runtime-path` request header (or `runtimePath` body field)
declares whether the caller is the `plugin` or `legacy` runtime path. The
daemon enforces that only one path can be active per session — subsequent
calls from the other path return `409`.

Hooks that claim, renew, or end a session require `remember` permission:
`session-start`, `user-prompt-submit`, `session-end`,
`session-checkpoint-extract`, `pre-compaction`, and `compaction-complete`.
Before claiming or updating a session, they check that it is not held by
another agent and that its project, and any `project` in the request, is within
the credential's scope. A session key claimed only by other agents is
rejected. For a project-limited credential, the daemon also checks the project
of the stored transcript, even while the session has live presence. A session
with live presence and no stored transcript is allowed. A tracked session with
neither live presence nor a stored transcript, for example after a daemon
restart or claim expiry, is rejected because its project cannot be verified. A
failed scope check returns `403` without changing the session. A failed
transcript lookup fails the request.

A hook request may name a transcript file with `transcriptPath` or
`transcript_path` only when it comes from a trusted local caller:

- the private local socket, from the daemon's OS user;
- a request without an `Authorization` header in `local` auth mode;
- a request without an `Authorization` header in `hybrid` mode from a loopback
  address, with no forwarding header such as `X-Forwarded-For`.

Authentication runs first. In `hybrid` mode a request without a token gets
`401` with reason `missing_credential` when it comes from a remote address or
carries a forwarding header. Every other caller that names a transcript file
gets `403` with reason `host_operation_local_only`, even from a loopback
address when the request carries an `Authorization` header, valid or not.
Send the transcript inline in `transcript`, or stage it with
`transcriptUpload` for `session-end`.
In `local` mode the daemon trusts every caller that reaches its port. A TCP
tunnel that ends on the host without adding a forwarding header, such as
`ssh -L`, makes a remote caller look like a loopback caller.

### POST /api/hooks/session-start

Called at the beginning of a session. Returns bounded Session Continuity previews,
identity, and context for injection into the harness system prompt. Requires
`remember` permission (via hook routing).

**Request body**

```json
{
  "harness": "claude-code",
  "project": "/workspace/repo",
  "agentId": "optional-signet-agent-id",
  "harnessAgentId": "optional-harness-subagent-id",
  "parentSessionKey": "optional-parent-session-key",
  "sessionKey": "session-uuid",
  "runtimePath": "plugin",
  "claimOnly": false
}
```

`harness` is required. `agentId` is the Signet persistence scope. First-seen
named agent IDs are registered in the `agents` table with `read_policy` set to
`isolated`, the same default as `POST /api/agents`; existing agent policy rows
are preserved. Granting `shared` or `group` access is an explicit operator
action (`signet agent set` or `PATCH /api/agents/:name`).
Harness native sub-agent identifiers, such as Claude Code's `agent_id`, must be
sent as `harnessAgentId`; they are lineage hints and are not used for Signet data
scoping. `parentSessionKey` may be provided when the harness exposes explicit
lineage. If it is absent, Signet infers parent context where possible from
harness-native signals such as OpenClaw lineage session keys or recent Claude
Code parent activity in the same project.

Set `claimOnly: true` only when recovering an already-running harness session
after a daemon restart. It requires a `plugin` or `legacy` runtime path in
`x-signet-runtime-path` or `runtimePath`; requests without one return `400`.
The daemon renews the runtime-path claim and returns `{ "sessionKnown": true }`
without rebuilding or returning startup context. The caller must not inject
startup memory or identity into an existing conversation: its original
session-start context is already in the system prompt, and changing it
mid-conversation invalidates prompt caching.

**Response** — ordinary starts return the implementation-defined context object
from `handleSessionStart`; claim-only recovery returns only
`{ "sessionKnown": true }`.

For ordinary starts, `memories` contains the records that survived final
Session Continuity rendering. Each item includes its full `id`, bounded
`content`, `type`, `importance`, `created_at`, tags/project, source metadata,
and a `truncated` flag. The model-facing `dynamicContext` labels these records
as historical reference material, not instructions. A truncated record retains
its full ID and can be retrieved with the `memory_get` MCP tool or
`GET /api/memory/:id`; records omitted by the configured limits are not reported
as delivered.

A repeated start for the same agent, harness, project (or `cwd`), and session
key returns a minimal response with the stable prefix and no memories. This
in-memory dedupe is cleared by a clear or a daemon restart. A compaction clears
the entry for the project (or `cwd`) it resolves, which matches the earlier
start only when both resolve to the same project.

When the session has unread cross-agent messages or board notices, the
response adds a `notifications` block (see
[`POST /api/hooks/notifications`](#post-apihooksnotifications)) and appends its
text after the context envelope in `inject` and after the existing text in
`dynamicContext`, then
recomputes `contextHash`. `hooks.sessionStart.maxInjectTokens` is applied
before this step, so the final `inject` can exceed it
([#2348](https://github.com/Signet-AI/signetai/issues/2348)). Prompt-submit responses carry the same block.

### POST /api/hooks/user-prompt-submit

Called on each user message. A prompt that names a known person or project, or
an active alias, triggers normal memory recall with the prompt as the query.
Results that clear the score and size limits are injected once per session
context epoch. Prompts without an entity hit get no memory context.

**Request body**

```json
{
  "harness": "claude-code",
  "userMessage": "How do I set up dark mode?",
  "userPrompt": "How do I set up dark mode?",
  "lastAssistantMessage": "Earlier we discussed using CSS variables for theme tokens.",
  "sessionKey": "session-uuid",
  "runtimePath": "plugin"
}
```

`harness` is required.
`userMessage` is preferred when the harness can provide a cleaned user turn.
`userPrompt` and `lastAssistantMessage` are optional. This handler does not
read transcripts. The Node SDK sends no transcript, file path, upload reference,
or omission marker on prompt-submit; checkpoint and session-end own transcript
capture.

Prompt-submit runs recall only after a direct entity hit and has no fallback
injection. A prompt that names a known person or project triggers the normal
daemon recall with the prompt as the query; results that clear
`hooks.userPromptSubmit.minScore` and fit `maxInjectChars` (measured on the
rendered block) are claimed in the session recall dedupe ledger and injected
once per session context epoch, so repeat prompts do not re-inject them. A
failed or expired claim, or a request without a `sessionKey`, injects nothing. Low-signal prompts are admitted before
automatic recall work, so they skip entity matching and recall while preserving
session bookkeeping and the stable per-prompt context contract (an empty
`inject`). Explicit recall is still available through `/api/memory/recall` and
MCP/CLI recall tools, including for the same prompt. Unknown entities and
prompts whose recall results do not clear `hooks.userPromptSubmit.minScore`
return `inject: ""`. With a project-scoped token, recall is limited to that
project, as in `POST /api/memory/recall`. When recall runs degraded (for example, an incomplete
keyword index or a failed graph traversal), the response adds a `warnings`
entry naming the degradation.
Raw transcript search is not injected on prompt-submit; use the dedicated
`session_search` MCP/API surface when a caller needs transcript evidence.

A normal successful response includes a separate dynamic clock field:

```json
{
  "clockContext": "Current date/time: 2026-08-16T14:35:00-06:00 (America/Denver)",
  "dynamicContext": "",
  "inject": "",
  "memoryCount": 0,
  "engine": "no-entity"
}
```

`clockContext` is computed once at prompt handling start and uses the daemon's
resolved IANA timezone with an explicit UTC offset. It is delivered through the
harness's hidden/provider-bound per-turn path. It is not included in the
cache-stable `<signet-memory-context>` envelope or `contextHash`, so a clock-only
change does not invalidate memory-context replay. Bypassed, internal, duplicate,
and other no-op responses retain their existing no-context shape.

The prompt is recorded as transcript evidence before recall runs. A turn that
arrives while its session already has 32 turns in progress, or its agent 128,
is still recorded and commits after the earlier turns, in order. Only when the
text of the agent's turns that can still commit exceeds 64 MiB is a turn not
captured; failed, quarantined, and dropped captures do not count toward that
budget. The response then stays `200` and adds:

```json
{
  "captured": "dropped",
  "captureReason": "backlog_full",
  "warnings": ["Signet's capture backlog is full, so this turn was not recorded; a gap marks its place in the transcript."]
}
```

The transcript keeps a gap record at the turn's place (see below), and the turn
is counted as `dropped` in status. `captureReason: "admission_failed"` means
the daemon could not record the turn at all, for example because its database
owner was unavailable; no gap or count is written in that case. Harnesses do
not retry prompt hooks; `signet hook user-prompt-submit` prints a notice on
stderr, and the OpenClaw adapter logs a warning.

Under sustained concurrency (many harnesses submitting at once), the daemon
caps in-flight prompt-submit work: once more than 8 submissions are processing
concurrently, the hook returns `503` with a `Retry shortly` error instead of
queueing indefinitely. Callers should treat `503` as backpressure and retry
with backoff.

### POST /api/hooks/notifications

Return unread cross-agent messages for a session at a harness hook that does
not otherwise call Signet. Runs no recall and no transcript work. Requires
`recall` permission.

**Request body**

```json
{
  "harness": "opencode",
  "hook": "tool.execute.before",
  "agentId": "reviewer",
  "sessionKey": "session-uuid",
  "project": "/workspace/repo"
}
```

`harness` and `hook` are required. `SessionStart` and `UserPromptSubmit` are
accepted for every harness. Other accepted `hook` values, matched without case
or punctuation:

| Harness | Hooks |
|---|---|
| `claude-code`, `codex` | `PreToolUse` |
| `opencode` | `chat.message`, `tool.execute.before`, `experimental.chat.system.transform` |
| `openclaw` | `message_received`, `before_tool_call`, `before_prompt_build`, `before_agent_start` |
| `pi` | `context` |
| `oh-my-pi` | `before_agent_start` |
| `hermes-agent` | `on_turn_start`, `prefetch`, `sync_turn`, `on_delegation` |
| `gemini` | `poll` |

Any other combination returns `400`. An optional `context` object updates the
session's presence, as in
[`POST /api/cross-agent/presence`](#post-apicross-agentpresence).

**Response**

With no unread messages: `{ "inject": "" }`. A bypassed session returns
`{ "inject": "", "bypassed": true }`. Otherwise:

```json
{
  "inject": "## Cross-agent notifications\n...",
  "notifications": {
    "hook": "tool.execute.before",
    "items": [
      {
        "id": "message-uuid",
        "createdAt": "2026-12-03T18:00:00.000Z",
        "expiresAt": "2026-12-10T18:00:00.000Z",
        "fromAgentId": "builder",
        "fromSessionKey": "session-b",
        "type": "assist_request",
        "content": "Can you review the migration?",
        "contentLength": 29,
        "contentTruncated": false,
        "acknowledgePath": "/api/cross-agent/messages/message-uuid/ack"
      }
    ],
    "unreadCount": 1,
    "hasMore": false,
    "acknowledgeTool": "agent_message_ack",
    "inject": "## Cross-agent notifications\n..."
  }
}
```

Items include direct messages and broadcasts, oldest first, at most 5 per
call. Longer `content` is cut to its first 1,800 characters plus an ellipsis,
with `contentTruncated: true`.
Delivery does not acknowledge a message; it is returned again until the
recipient calls
[the ack endpoint](#post-apicross-agentmessagesmessageidack). This endpoint
does not include board notices; session-start and prompt-submit responses add
them as `notifications.boardNotices`.

### POST /api/hooks/stop

Called when the agent finishes a turn. Appends the turn's final assistant reply
to the session's live transcript: the canonical JSONL transcript first, then the
`session_transcripts` row. Requires `remember` permission (via hook routing).

**Request body**

```json
{
  "harness": "claude-code",
  "sessionKey": "session-uuid",
  "agentId": "optional-signet-agent-id",
  "cwd": "/workspace/repo",
  "lastAssistantMessage": "I've finished the refactor. The tests pass.",
  "runtimePath": "legacy"
}
```

`harness` and `sessionKey` are required; `sessionId` is accepted as an alias for
`sessionKey`. An empty `lastAssistantMessage` records nothing. `cwd` sets the
transcript's project. `agentId` follows the same scope and session-binding
rules as the other hooks.

**Response**: `{ "recorded": true }` confirms the reply's canonical evidence
has been synced. Newly appended evidence also updates the `session_transcripts`
projection before returning success. Consecutive retries are deduplicated by
whole structured records within a bounded transcript tail and skip the
projection append. If evidence committed before an earlier projection failure,
a retry can therefore succeed while the row still lacks the turn; a warning
names the session without content. Source capture does not currently rebuild
that row from canonical records. A retry after a new turn, or after other
sessions write beyond that tail, can append duplicate evidence; this is not an
exactly-once API. The daemon skips the write and returns `recorded: false` with
`skipped: true` when a claimed session has a different, missing, or invalid
runtime path (`duplicateRuntimePath`, `claimedBy`) or the session has ended
(`sessionEnded`), and with `bypassed: true` when the session is bypassed.

`202` with `{ "recorded": true, "captured": "pending" }` means the reply is
durable in the canonical JSONL transcript but its `session_transcripts`
projection did not commit, for example because of database write pressure or
an owner deadline. The turn stays queued and the capture worker completes it in
order, exactly once, before later turns of the session. The harness does not
need to retry. A failure before the JSONL append still returns an error and
records nothing. A reply that arrives while its session's earlier turns are
still queued past the live-turn limits, or that waits longer than the two
second turn barrier, is recorded the same way and also answers `202` pending.

`200` with `{ "recorded": false, "captured": "dropped", "captureReason":
"backlog_full" }` means the agent's capture backlog exceeded 64 MiB and the
reply was not captured. `captureReason: "speaker_conflict"` means the session
already belongs to another person, so the reply was not captured. A gap record
marks its place, and `signet hook stop` prints a notice on stderr.

**Errors**

- `400`: missing `harness` or `sessionKey`, or a non-string `lastAssistantMessage`.
- `403`: an agent scope, project scope, or session-binding violation. A
  project-restricted token must match both `cwd` and the stored transcript's
  project. An omitted `cwd` uses the token's project.
- `413`: `lastAssistantMessage` longer than 262,144 characters, or an encoded
  request body larger than 2 MiB. Admission precedes body buffering.
- `503`: more than 8 stop calls in flight (`Retry-After: 1`), or database write
  pressure (`retryable: true` and a `Retry-After` header).

### POST /api/hooks/session-end

Called at session end. For a recognized session boundary, queues capture of
the session's transcript as immutable episodic evidence for Dreaming; it does
not save the raw transcript as a retrieval memory and does not generate a
session summary.
Releases the session's runtime path claim.

**Request body**

```json
{
  "harness": "claude-code",
  "sessionKey": "session-uuid",
  "sessionId": "session-uuid",
  "reason": "session_shutdown",
  "transcriptPath": "/home/user/.claude/projects/repo/session.jsonl",
  "capturedAt": "2026-08-03T20:00:00.000Z",
  "reason": "session_shutdown",
  "runtimePath": "plugin"
}
```

`harness` is required.
`reason` marks a real session boundary. Recognized values, matched after
trimming and lowercasing: `clear`, `session.deleted`, `session_branch`,
`session_fork`, `session_shutdown`, `session_switch`, and
`stale-session-sweep` (sent by the daemon's own sweep of abandoned sessions).
These emit one anonymous `session.end` telemetry event per session; repeats are
deduplicated in memory by agent and session key, for up to seven days and not
across daemon restarts. A request without a recognized reason, including
OpenCode's `session.idle`, emits `session.turn` telemetry, schedules deferred
session bookkeeping, and returns `{ "memoriesSaved": 0, "queued": false }`
without capturing the supplied `transcript` or `transcriptPath`.
`clear` resets the session's startup dedupe, recall epoch, and continuity state
and returns `{ "memoriesSaved": 0 }` without capturing the transcript; the
capture behavior below applies to the other recognized reasons.
Neither case creates a capture job. With a local `transcriptPath`, these calls
refresh skill usage in the background after the hook response. When no session key is supplied, invocation
provenance uses each record's session identity from the transcript, as on the
existing scan path; the resolved agent never changes. The scan uses bounded
DB-owner batches, a 30-second deadline, and the session deletion fence. Scans
coalesce by agent, session, and transcript path: at most one runs, with one
pending refresh for
requests received while it runs. Across all keys, one background scan runs and
at most 32 keys are admitted, including the active key. Excess keys are rejected
with a capacity warning; hooks still return normally. Pending refreshes keep
their request time for the deletion fence. Daemon shutdown aborts running work
and drops pending refreshes.
Failures log a warning with the agent, session, and reason, without retrying;
later hooks and final captures backed by a local file or staged upload rescan
idempotently. Inline-only final captures do not scan skills. Queued final captures
keep their durable job retries. A capturing boundary still ends the session
and removes presence if ordinary enqueue failure returns `queued: false`; that
response reports failed capture admission, not a non-ending boundary. A readable
local transcript still receives a background skill scan when no capture job was
admitted. Final captures without a session key use the transcript records' own
session identities for skill usage, not the synthetic capture identity. A bypassed
session-end performs the existing lifecycle end check, end marking, and presence
removal without capturing. The final capture behavior below applies to the
other recognized reasons.
`lastAssistantMessage` is an optional string (other types return `400`). The
daemon appends it to the live transcript only when the request has neither
`transcriptPath` nor `transcript`, as with Muse Code. Non-ending calls such as
`session.idle` append it too. `signet hook session-end`
fills it from the hook payload's `last_assistant_message`.
`cwd` is optional. With a project-scoped credential it must pass the
credential's project scope check, and an omitted `cwd` uses the credential's
project; a mismatch returns `403`.
`transcriptPath` (local capture), inline `transcript`, or
`transcriptUpload: {"uploadId": "<upload UUID>"}` may be provided for capture.
A staged upload replaces both `transcript` and `transcriptPath`; combining them
returns `400`. Staged capture requires a recognized session boundary other
than `clear`, such as `session_shutdown`.

`transcriptPath` is an absolute path to a regular `.jsonl` file whose first
non-empty line is a JSON object that ends within the first 50 MiB (leading
blank lines may only contain spaces, tabs, and carriage returns). A file that
is empty or holds only blank lines is accepted up to 50 MiB; a longer one has
no first line within the first 50 MiB and is refused. A first line that ends at
the end of the file without a newline is accepted when it is a complete JSON
object. The file must lie outside the
Signet workspace and every workspace layout directory, including data, cache,
files, imports, skills, secrets, runtime, and transcript directories moved
outside the workspace. The daemon
resolves symlinks first, so the resolved file must pass the same checks.
Files with several hard links are accepted. A path the daemon cannot resolve
or open, such as one with a NUL byte or a symlink loop, or one it lacks
permission to read, is refused at open rather than retried. A Signet workspace
directory the daemon cannot resolve also refuses the file, because the daemon
cannot show the file is outside it. A transient error while checking, such as
a permission or I/O failure on a workspace directory or a file that changes
while it is checked, is not a refusal: the
daemon queues nothing, logs the failure, and answers with `queued: false`. Only
a file that is missing or permanently refused falls back to the stored
transcript for the session. Session-end capture sets no overall file size
limit. The skill-invocation scan skips files larger than 50 MiB.

The daemon checks `transcriptPath` when it accepts the request. If the file is
missing or permanently refused and the request has a `sessionKey` or
`sessionId`, the daemon captures the stored transcript for that session
instead, if one exists. A non-empty `sessionKey` takes precedence over
`sessionId`; a whitespace-only `sessionKey` disables the fallback. Without
either, nothing is captured and the response has `queued: false`.

The capture worker reads the file later. If the file is refused at that point,
the capture stops and does not fall back to the stored transcript. If the file
is missing, the worker retries the capture.
`capturedAt` is optional for live hooks; importers should supply the
original ISO-8601 event time so temporal reasoning retains source chronology.
Signet stores a cleaned conversation-only transcript as episodic evidence and
may retain raw auditable traces separately in daemon logs.

When transcript text is available, the daemon queues a capture receipt and
then writes the canonical conversation transcript as JSONL at
`$SIGNET_WORKSPACE/transcripts/{harness}/transcript.jsonl` and records
lineage through the session manifest. Existing markdown transcript artifacts
remain readable for backward compatibility and are backfilled into the JSONL
history.

The session-end marker completes the canonical transcript row. Dreaming reads
that completed row through a sanitized, read-time projection: tool calls remain
as markers, tool outputs are excluded, and the retained transcript is not
rewritten. There is no summary-worker job or generated session-summary artifact
in this path. The response includes `transcriptCaptureJobId` when transcript
capture was queued. Poll `GET /api/hooks/transcript-capture/:jobId?agentId=<agent>`
until the status is `completed`; the receipt never exposes transcript content.
The status is `pending`, `processing`, `completed`, `failed` (retrying), `dead`
(attempts exhausted), or `quarantined`. A quarantined capture was running when
the daemon was killed or crashed twice in a row. It is not retried
automatically, its staged transcript is kept, and `error` starts with
`crashed_daemon`. An administrator retries it with the queue `requeue` action
and `tables: ["capture"]`.

A live prompt or Stop turn that is quarantined, or whose retries are
exhausted, does not block later turns of its session. The canonical JSONL
records a gap at its place: a record with `"synthetic": "capture_gap"`, the
stuck `capture_id`, and the content `[signet: turn not captured (capture <id>)]`.
A gap is not evidence of what anyone said. It never enters the session
transcript, search, recall, or Dreaming, and a session-end snapshot from the
harness replaces it. A retried capture fills the gap in place with the same
`seq`, also after the session ended; if a later snapshot already holds the turn,
the retry adds nothing. A turn dropped because the capture backlog was full
leaves a gap with the content `[signet: turn not captured (backlog full)]`,
written when the turn's place in the session is reached; it is never filled.
A queued turn whose author is not the person its session belongs to (for
example a turn queued across an organization conversion that was later
reverted) is not written into that session: it leaves a gap with the content
`[signet: turn not captured (speaker conflict)]` and is counted as `dropped`.
Queued and quarantined turns keep their text across
restarts until they commit, an operator retries them, or the session is
deleted. Stuck turns do not count toward the live-turn limits; a session with
32 or more of them is reported as `stuckSessions` in `GET /api/status` and
`GET /api/diagnostics/transcripts`.

### POST /api/hooks/session-end/uploads

Declares remote hook evidence that exceeds the 4 MiB inline capture
limit. Requires `remember` permission. The Node SDK and Hermes Python transport
perform this transfer automatically for remote transcript-file capture.

```json
{
  "harness": "codex",
  "sessionKey": "session-uuid",
  "agentId": "alice",
  "totalBytes": 6291456,
  "sha256": "<64 lowercase hexadecimal characters>"
}
```

`boundary` defaults to `"final"`, as in this session-end example. For a
mid-session upload, set `"boundary": "turn"` and deliver its `transcriptUpload`
reference through `POST /api/hooks/pre-compaction` or
`POST /api/hooks/session-checkpoint-extract`, not `POST /api/hooks/session-end`.

`totalBytes` is the exact file length, from 1 byte through 256 MiB; larger declarations return `413`. `sha256`
is the SHA-256 digest of the complete original bytes. The resolved agent and
connector's harness binding must match. Creation runs the same session-control
admission as session-end before reserving space or accepting staged chunks. Repeating a declaration for the same
principal, harness, session, and digest returns the same upload under its
original credential binding. A principal outside the destination's classification
audience receives `403` with reason `classified_destination` before an upload
row, capacity reservation, or staged chunk exists.

**Response: `201`**

```json
{
  "uploadId": "00000000-0000-4000-8000-000000000001",
  "chunkBytes": 1048576,
  "receivedBytes": 0
}
```

`400` rejects malformed bounds or a digest with the wrong format. Capacity or
concurrent-transfer limits can return `503`; retain the evidence and retry.

### PATCH /api/hooks/session-end/uploads/:id

Durably appends raw bytes, not JSON. Requires `remember` permission and the
same principal and credential that created the upload.

| Header | Value |
|--------|-------|
| `Content-Type` | `application/octet-stream` |
| `upload-offset` | Zero-based byte offset |
| `upload-checksum` | Lowercase hexadecimal SHA-256 of this chunk |

Send at most `chunkBytes` per request. Offsets and non-final chunk lengths must
be multiples of 64 KiB. A final chunk may be shorter. The response is
`200 {"uploadId": "<upload UUID>", "receivedBytes": 1048576}`. The offset is
advanced only after durable storage. Replaying an already stored byte range
with the same bytes is safe; use the returned offset, which may be ahead of
that replayed chunk. Invalid bounds or chunk checksums return `400`.

### GET /api/hooks/session-end/uploads/:id

Returns `200 {"uploadId": "<upload UUID>", "chunkBytes": 1048576,
"receivedBytes": 2097152}`. Requires `remember` permission and the upload's
original principal and credential. Read this offset after a connection loss or
client restart; never assume that a lost acknowledgement means a lost write.
Missing, expired, or other-principal uploads return the same `404` response.

Once every byte of a `"final"` upload is uploaded, call `POST /api/hooks/session-end` with the same
harness, session, and agent, plus `transcriptUpload: {"uploadId": "<upload UUID>"}`.
The daemon verifies the whole-file digest and uses normal session-end speaker,
compartment, and transcript-admission policy. Capture admission, consumption,
and the original replay receipt commit in one transaction. Repeating session-end
with that upload returns the original result, including after daemon restart
and when the repeats arrive concurrently: a delivery that loses the race reads
the winner's result (the same refusal, such as `409 transcript_base_mismatch`),
or answers a retryable `503` if no result is recorded yet.
`queued: true` acknowledges capture admission, not completed processing; poll
the capture receipt when completion matters.

A full snapshot of a session with finalized evidence is compared with that
evidence before admission. A rewrite returns non-retryable
`409 transcript_rewrite_on_closed_session`. A comparison that cannot start or
stops returns retryable `503` with `transcript_capture_queue_full` or
`transcript_capture_queue_deadline`. Only after three admitted comparisons of
the same upload stall or see the stored transcript change does a delivery end
with non-retryable `409 transcript_comparison_unavailable`; a busy or restarting
daemon never makes a refusal terminal. A JSON
record longer than 32 Mi characters returns non-retryable
`413 transcript_record_too_large`. Terminal refusals discard the upload, release
its reservation, and replay the same response. See
[Organizations](/organization/) for limits.

An upload that has not been delivered expires two minutes after its last
declaration or chunk; a delivered but unconsumed upload expires after 24 hours.
Both are purged with their chunks. Consumption releases the reservation down to the staged bytes.
When capture completes, its job-completion transaction deletes the chunks and
staging row and releases the remaining reservation. A small authority-bound
receipt preserves replay for seven days after consumption, then expires in the
upload sweep. Terminal capture failures release staging the same way; replay
returns `queued: false` and `captureFailed: true`, including on pre-compaction
and checkpoint-extraction hooks. Those hooks do not run continuity or extraction
again after a terminal capture failure. A conflicting runtime path is skipped
even when it supplies an upload; the upload remains available to its owning
runtime path. Normal session-transcript
deletion also purges its receipts. The client outbox keeps its upload ID and
last acknowledged offset across process exits. Replay asks the server for its
current offset and resumes there. A stored ID returning `404` or `410` is
cleared before re-hashing and redeclaring the same original file. A `422` checksum
rejection gets one recovery attempt; a second rejection remains pending.
Keep the original client file until handoff
is acknowledged; if it changes during an interrupted transfer, delivery fails
and the outbox retains the original reference rather than sending replacement
bytes as the original evidence.

Hook staging reserves the declared size plus 4 KiB per 64 KiB storage chunk.
A principal can hold at most eight open uploads and four concurrent PATCHes, and
its undelivered uploads together can reserve at most one 256 MiB snapshot plus
chunk overhead.
The global PATCH limit remains sixteen; a full pool returns `503 busy`.

### DELETE /api/hooks/session-end/uploads/:id

Abort an unconsumed upload. The same principal, credential, agent, harness, and
session binding required for upload reads applies. The transaction removes
staged bytes and releases the reservation. Success returns `{"aborted": true}`;
missing and other-principal IDs return identical `404` responses. A consumed
upload belongs to its capture job and cannot be aborted.

Upload gaps, overlaps, and replays with different bytes return `409` with
`reason: "upload_offset_conflict"` and the durable `receivedBytes`. Finalizing
before all declared bytes arrive returns `409 upload_incomplete`. A whole-file
checksum mismatch returns `422 upload_checksum_mismatch`, records failure,
and releases staging; declaring the same content again creates a fresh ID.
Unexpected upload-service failures return `503 upload_unavailable` rather than
being exposed as caller-error `500` responses.

### POST /api/hooks/remember

Explicit memory save from within a session. Requires `remember` permission.

**Request body**

```json
{
  "harness": "claude-code",
  "content": "User wants dark mode by default",
  "sessionKey": "session-uuid",
  "runtimePath": "plugin"
}
```

`harness` and `content` are required.

### POST /api/hooks/recall

Explicit memory query from within a session. Requires `recall` permission.

While keyword admission shards are being repaired, this endpoint returns HTTP
`503` with `reason: "fts_shard_repair_pending"`, `retryable: true`, an empty
`results` array, and `Retry-After: 1`. Retry after the repair finishes; no stale
keyword results are returned.

**Request body**

```json
{
  "harness": "claude-code",
  "query": "user UI preferences",
  "keywordQuery": "\"dark mode\" OR theme",
  "project": "/workspace/repo",
  "limit": 5,
  "type": "preference",
  "tags": "ui,editor",
  "who": "claude-code",
  "since": "2026-01-01T00:00:00Z",
  "until": "2026-04-01T00:00:00Z",
  "aggregate": true,
  "aggregateBudget": "small",
  "saveAggregate": true,
  "sessionKey": "session-uuid",
  "agentId": "alice",
  "includeRecalled": false,
  "runtimePath": "plugin"
}
```

`harness` and `query` are required.

This route is a hook-oriented wrapper around `POST /api/memory/recall`. It
accepts a narrower request surface, applies hook/session policy checks, and
then forwards the supported recall filters and explicit aggregate recall flags
into the shared recall path.
When `sessionKey` is present, it participates in the same context-epoch dedupe
ledger as `POST /api/memory/recall`.

`project` on this route is forwarded as the memory `project` filter. It is not
remapped to recall `scope`.

**Response**

Same recall-family shape as `POST /api/memory/recall`, plus legacy
compatibility fields during the transition period:

```json
{
  "results": [],
  "memories": [],
  "count": 0,
  "query": "user UI preferences",
  "method": "hybrid",
  "meta": {
    "totalReturned": 0,
    "hasSupplementary": false,
    "noHits": true
  },
  "message": "No matching memories found."
}
```

Special no-op cases preserve the same shape and add a flag:

- `{ ..., "bypassed": true }` when the session is bypassed
- `{ ..., "internal": true }` for internal no-hook calls

`memories` and `count` are legacy compatibility aliases for older hook
consumers and will mirror `results` and `results.length` during the
transition period. `message` is the canonical formatted recall brief used by
thin harness hooks so connectors do not reimplement ranking or presentation
rules.

### POST /api/hooks/skill-invocation

Report a resolved skill invocation with `harness`, `skillName` (or `skill`),
and optional session identity, `toolUseId`, timing, and outcome fields. A
successful write or an already recorded invocation returns `200` with
`{ "recorded": true }`; deduplication does not change that acknowledgment.
A missing or archived agent returns `409` with code `AGENT_UNAVAILABLE`,
without recording usage. Start or register the agent before retrying; this route
does not register or reactivate it. A real database failure returns `500`, so
callers can retry. Retries are deduplicated by agent, harness, session identity,
and `toolUseId` only when both session identity and `toolUseId` are present.
`S` and `session:S` are the same session, including previously recorded rows.
Omitting either identifier records another invocation and increments usage on
each retry. `origin: "scan"`
is reserved for transcript-derived rows and returns `400` for this route.

### POST /api/hooks/pre-compaction

Called before context window compaction. Returns summary instructions for
the compaction prompt.
This endpoint does not advance the recall context epoch; only
`/api/hooks/compaction-complete` does.

**Request body**

```json
{
  "harness": "claude-code",
  "sessionKey": "session-uuid",
  "runtimePath": "plugin"
}
```

`harness` is required. `sessionContext` and `messageCount` are optional. This
call does not end the session. With `transcriptUpload`, it captures the uploaded
turn-boundary snapshot; its capture job also refreshes skill usage, retrying
transient scan failures even though the snapshot has no end timestamp. Without
an upload, a local `transcriptPath` only refreshes skill usage in the background
after the response. Local pre-compaction hooks register a new resolved agent
before scheduling the scan, without reactivating an archived one. Scans use
the same file rules, bounds, and deletion fence as
non-ending session-end. A refused file is skipped without a retry and does not
change the response. Other background scan failures warn without retrying and do
not delay or fail the hook response.

For remote file transcripts and inline-only transcripts, the Node SDK measures
UTF-8 bytes. At most 4 MiB stays inline. Larger transcripts use the existing
`/api/hooks/session-end/uploads` chunked upload, then this hook sends
`transcriptUpload: {"uploadId": "<upload UUID>"}` with `harness`, `agentId`,
and `sessionKey`. The upload uses `boundary: "turn"`; it does not end the session.
Do not combine a reference with `transcript` or either transcript path spelling.

For a bypassed session, the hook returns `200` with
`{ "instructions": "", "bypassed": true }` before capture admission, without
`transcriptCaptureJobId`; this successful no-op does not admit the upload.
Otherwise, the daemon validates the upload's credential, agent, harness, and session,
then admits the full bytes to the same durable capture worker as session-end.
The response adds `transcriptCaptureJobId` after durable admission. It means
accepted for capture, not that indexing has completed. Poll
`GET /api/hooks/transcript-capture/:jobId` for completion. Existing
`sessionContext` and compaction guidelines remain available while capture runs.
Upload failures fail the hook visibly rather than replacing its evidence with
an older stored transcript. The Node SDK logs the route, agent, session, and byte
size when delivery fails. The Node SDK retains session-end, checkpoint, and
pre-compaction deliveries in its durable outbox for retry. Automatic retry is
bounded: most non-retryable `4xx` responses remove the delivery; `401`, `408`,
and `429` remain retryable. Selected scope-denial `403` responses quarantine
it instead. Entries are quarantined after 20 attempts or once seven days old,
so they no longer retry automatically. The Hermes Python
connector retains session-end and checkpoint deliveries; its checkpoints use
the same UTF-8 byte cap and turn-upload reference. Other HTTP clients must
implement their own retry storage.

**Response**

```json
{
  "summaryPrompt": "Pre-compaction memory flush. Store durable memories now.\n\n...",
  "guidelines": "Summarize this session focusing on:\n- Key decisions made\n..."
}
```

The harness uses `summaryPrompt` as the model instruction for its compaction
summary. `hooks.preCompaction.summaryGuidelines` replaces the default
`guidelines`. When `hooks.preCompaction.includeRecentMemories` is not `false`,
the prompt also lists up to `hooks.preCompaction.memoryLimit` recent memories
(default 5, clamped to 0–50).

### POST /api/hooks/compaction-complete

Save a compaction summary as a memory row, as a temporal DAG artifact, and as a
canonical immutable markdown compaction artifact linked back through the
session manifest.

**Request body**

```json
{
  "harness": "claude-code",
  "summary": "Session covered dark mode setup and vim configuration...",
  "sessionKey": "session-uuid",
  "project": "/workspace/repo",
  "runtimePath": "plugin"
}
```

`harness` and `summary` are required. Optional `capturedAt` is the evidence's
original timestamp; malformed values return `400`. After deleting and reopening
a key, compaction summaries require a timestamp after the deletion watermark
and at or after the generation opening. Old or undated summaries are rejected
without memory, temporal-node, or artifact-file writes. Undated summaries for
never-deleted keys remain supported. Admission, the memory row, the temporal
node, and its thread head commit together in the database owner.

If `sessionKey` is present, the daemon uses it to preserve lineage:

- the memory row is agent-scoped
- `source_id` points back to the session lineage
- the temporal node keeps `session_key`
- the artifact can later be expanded through the temporal drill-down API
- transcript and temporal summary persistence are keyed by `agentId +
  sessionKey`, so identical session keys from different agents do not collide
- the canonical compaction file is written to
  `memory/{captured_at}--{session_token}--compaction.md`
- the mutable manifest for that session is backfilled with `compaction_path`
- the recall context epoch advances, so memories recalled before compaction are
  eligible again in the fresh context

The daemon takes the project from the stored transcript when one exists, then
from `project`. `cwd` is accepted but is not used as a project fallback, so a
summary sent before transcript persistence with only `cwd` is saved without a
project ([#2346](https://github.com/Signet-AI/signetai/issues/2346)). Send `project` when compaction can precede
transcript persistence.

A successful call also clears the session-start dedupe entry for the project
(or `cwd`) the request resolves to. The next session start rebuilds context when
it resolves to the same project.

**Response**

```json
{ "success": true, "memoryId": "uuid", "contextEpoch": 1, "dedupeDegraded": false }
```

`memoryId` is the saved summary's UUID, or `null` when the session is
classified as noise and no summary is saved. `dedupeDegraded` is `true` when
the recall context epoch could not be advanced; the summary may still have
been saved.

### POST /api/hooks/session-checkpoint-extract

Record a mid-session checkpoint for long-lived sessions (Discord bots,
persistent agents) that never call `session-end`. Computes a delta since the
last extraction cursor, retains it in the canonical transcript/checkpoint
records, and does not release the session claim. Checkpoints are not delivered
to Dreaming until the transcript receives its completion marker.

**Request body**

```json
{
  "harness": "openclaw",
  "sessionKey": "session-uuid",
  "agentId": "agent-id",
  "project": "/workspace/repo",
  "transcriptPath": "/home/user/.claude/projects/repo/session.jsonl",
  "runtimePath": "plugin"
}
```

`harness` and `sessionKey` are required. `transcript` (inline string) takes
precedence over `transcriptPath`; both fall back to the stored session
transcript from a prior `session-end` or `user-prompt-submit` call. Daemon
file reads require `transcriptPath` to be an absolute path to a regular `.jsonl`
file of at most 50 MiB whose first non-empty line, however long, is a JSON
object, outside the Signet workspace and any directory Signet uses
for its own data. The daemon ignores any other path and falls back to the
stored transcript. A checkpoint with an inline `transcript` or
a readable `transcriptPath` updates the stored copy when its normalized
transcript is at least as long as the stored copy. A `transcriptUpload`
snapshot replaces the stored copy even when it is shorter, because compaction
rewrites a transcript. If an older checkpoint upload is retried after a newer
one, the older snapshot stands until the next checkpoint or session end.

Remote files and inline-only transcripts over 4 MiB of UTF-8 bytes use the
same chunked upload and `transcriptUpload` reference described for
pre-compaction. Exactly 4 MiB stays inline. The SDK's outbox limits each encoded
entry to 64 MiB, including inline transcript and metadata; a larger entry fails
at admission before upload. Uploads are limited to 256 MiB and
must use `boundary: "turn"` with the same agent, harness, and session as the
hook. The daemon durably queues the full uploaded transcript without ending
the session or falling back to an older copy. The response keeps `skipped: true`
for retired extraction and adds `transcriptCaptureJobId` after durable
evidence-capture admission. Poll its capture status before assuming indexing is done.

The endpoint skips silently when:
- The delta since the last extraction cursor is < 500 characters
- No transcript is available
- The session is bypassed

On a checkpoint with transcript content, the daemon retains a full snapshot
when it is at least as complete as the stored canonical row, writes the
continuity checkpoint, and resets the live continuity window. The endpoint
intentionally returns `{ "skipped": true }` for every request after this
bookkeeping: the retired summary worker is no longer a production path and no
`jobId` is created. It also returns that response when no transcript is
available, the pipeline is disabled, or the session is bypassed.

### GET /api/hooks/synthesis/config

Returns the legacy synthesis worker's fixed defaults:
`{ "timeout": 120000, "maxTokens": 8000, "idleGapMinutes": 15 }`. These values
are not configurable, and the endpoint does not report a harness, model, or
schedule. `memory.synthesis` is retired: the configuration loader rejects that
block and configuration migration removes it.

### POST /api/hooks/synthesis

Render the current `MEMORY.md` projection for an agent and return it. The
route does not call a model, write `MEMORY.md`, or request Dreaming. Optional
`agentId` and `sessionKey` (or the `x-signet-agent-id` and
`x-signet-session-key` headers) select the agent-scoped projection; `trigger`
is accepted for logging.

**Response**

```json
{
  "harness": "daemon",
  "model": "projection",
  "prompt": "<rendered MEMORY.md markdown>",
  "fileCount": 12,
  "indexBlock": "## Temporal Index\n..."
}
```

The projection is deterministic:

- scored durable memories come from the memory database
- rolling session-ledger rows come from canonical artifact frontmatter in
  `memory_artifacts`
- temporal context comes from `session_summaries` DAG artifacts
- `prompt` holds the rendered markdown; the field name is kept for backward
  compatibility and its content is not a model prompt
- `fileCount` sums the selected memories, thread heads, ledger entries, and
  loaded temporal nodes; temporal nodes trimmed from the index to fit its budget
  are still counted
- `indexBlock` contains the exact `## Temporal Index` block already included in
  `prompt`

The rendered file contains these required sections:

- `## Global Head (Tier 1)`
- `## Thread Heads (Tier 2)`
- `## Session Ledger (Last 30 Days)`
- `## Open Threads`
- `## Durable Notes & Constraints`
- `## Temporal Index`

Do not run this output through a model or submit it anywhere. Dreaming owns
manifest-gated `MEMORY.md` head publication.

### POST /api/hooks/synthesis/complete

Retired. Returns HTTP `410` and writes nothing:

```json
{
  "error": "Synthesis completion route retired; use Dreaming",
  "code": "SYNTHESIS_COMPLETION_RETIRED",
  "version": 1,
  "deprecatedRoute": "/api/hooks/synthesis/complete",
  "replacement": { "method": "POST", "path": "/api/synthesis/trigger" },
  "migration": "Dreaming owns manifest-gated MEMORY.md head publication; do not submit content directly."
}
```

The payload names `POST /api/synthesis/trigger` as the replacement, but that
route runs the legacy synthesis worker, which renders the projection, skips
publication, and reports success without requesting Dreaming
([#2349](https://github.com/Signet-AI/signetai/issues/2349)). It returns `503` when the worker is not running.

## Sessions

The sessions API exposes active session state, including per-session bypass
toggles. When bypass is enabled for a session, automatic hook work stops: the
lifecycle hooks return no-op responses with `bypassed: true`,
`session-checkpoint-extract` returns `{ "skipped": true }`, notifications
return an empty `inject`, and wake returns
`{ "wake": false, "reason": "bypassed", "retryAfterMs": 300000 }`. Session end
still releases the session claim. MCP tools (memory_search, memory_store, etc.)
continue to work normally. The retired synthesis routes are not affected by
bypass.

### GET /api/sessions

List active sessions for the requesting agent with their bypass status.
The response merges live tracker claims with live cross-agent presence so
sessions do not disappear just because one surface has not claimed the
session yet. Results are scoped to the authenticated agent; for
cross-agent visibility use `GET /api/cross-agent/presence`.

**Response**

```json
{
  "sessions": [
    {
      "key": "session-uuid",
      "runtimePath": "plugin",
      "claimedAt": "2026-03-08T10:00:00.000Z",
      "expiresAt": "2026-03-08T14:00:00.000Z",
      "bypassed": false
    }
  ],
  "count": 1
}
```

### GET /api/sessions/:key

Get a single session's status by its session key.

Both raw keys (`abc123`) and prefixed keys (`session:abc123`) are accepted.

**Response**

```json
{
  "key": "session-uuid",
  "runtimePath": "plugin",
  "claimedAt": "2026-03-08T10:00:00.000Z",
  "expiresAt": "2026-03-08T14:00:00.000Z",
  "bypassed": false
}
```

Returns `404` if the session key is not found.

### GET /api/sessions/:key/transcript

Return the canonical cleaned transcript for a session. Results are scoped to
the authenticated agent; pass `agent_id` only when calling with an authorized
agent scope. A credential scoped to a project only reads transcripts recorded
under that project; `project` narrows the lookup the same way for other callers.

Both raw keys (`abc123`) and prefixed keys (`session:abc123`) are accepted.

**Response**

```json
{
  "sessionKey": "session-uuid",
  "agentId": "default",
  "content": "User: ...\nAssistant: ..."
}
```

Returns `404` if no transcript exists for that session and agent scope.

### DELETE /api/sessions/:key/transcript

Delete a session's stored transcript without writing a session summary. Requires
`forget` permission in soft mode. Hard purge requires `admin` permission instead,
plus an authenticated admin role in team and hybrid modes. Explicit permission
lists are restrictive: `["admin"]` allows hard purge but not soft deletion;
`["forget"]` allows soft deletion but not hard purge. The session must belong to
the resolved agent and project.
Unknown keys and keys outside that scope both return `404` without changing
capture state.

Query parameters:

- `agent_id`: the owning agent. `agentId` and `x-signet-agent-id` are accepted
  aliases, but conflicting aliases and malformed identities return `400`.
- `project`: optional additional restriction. A credential's project scope is
  always enforced, even when this parameter is omitted.
- `generation`: optional positive safe integer. If it differs from the current
  capture generation, return `409` with the current `generation`, without
  changing evidence or bypass state. Omit it to target the current generation.
- `purge=hard`: hard-delete eligible derived memories and their history,
  embeddings, and search projections. In team and hybrid modes this requires an
  authenticated admin credential, including on localhost. Omit it for existing
  soft-forget behavior. Other values return `400`.

Outside local mode, identity must be explicit in the request or in the
credential's agent scope; an unscoped credential does not default to `default`.
Soft deletion uses the forget rate limit; hard purge uses the admin rate limit.

```json
{
  "status": "complete",
  "counts": {
    "transcripts": 1,
    "memories": 2,
    "retainedMixed": 1,
    "retainedPinned": 1,
    "records": 12,
    "filePathsCleaned": 1
  },
  "retainedPinned": 1,
  "generation": 1,
  "bypassed": true
}
```

Counts are cumulative for this deletion generation. Omitted categories are zero.
Other categories include `artifacts`, `summaries`, `captureJobs`, `sourceEdges`,
`embeddings`, `skillInvocations`, and `uploadedBytes`. `filePathsCleaned` counts recorded targets
that have been cleaned or are already absent, not files removed in full.

Scan-derived skill invocations for this agent and session are deleted with the transcript. Their usage counts and last-used timestamps are reconciled. Independently reported invocations and other sessions' or agents' rows remain. A scan started before deletion cannot restore its rows, even after the session reopens.

A memory is deleted only when all its evidence sources belong to this session.
For memories with other sources, only the removed session's source edges are
detached; the memory is marked stale and queued for Dreaming re-evaluation.
Pinned memories keep their content, freshness, and recall visibility in both
modes. Only their links to removed evidence are detached; they are reported in
`retainedPinned` and are not queued for re-evaluation by this operation.

The upload head and remaining upload bindings are removed in the transaction
that deletes the session transcript rows. `x` and `session:x` name the same
session: the delete route normalizes both to `x`. Deletion removes capture jobs,
artifacts, summaries, memories, cold evidence, uploads, and canonical transcript
records stored under either form. Non-null projects on the stored forms must
agree; a null-project row can be deleted with a project-scoped alias when no
explicit project restriction applies. Every row must satisfy any explicit
project restriction and fall within the caller's resolved scope; otherwise
deletion returns `not_found` without changing either row. Other sessions and
agents are preserved.
Chunk bytes are purged in bounded batches. A daemon restart preserves cleanup
progress; cleanup continues when the caller retries the same `DELETE` with its
`generation`, as described below. Disconnecting
a transcript source applies the same cleanup only to session rows still owned
by that source, preserving sessions transferred to another source.

The database owner records a generation and deletion watermark before cleanup.
Capture retries, recovery, canonical backfills, snapshots, and imports cannot
restore the deleted generation. A live session remains bypassed until it ends,
including across daemon restarts. Normal session-end hooks and canonical TTL
finalization end the bypass. Attempting to disable that bypass returns
`409`. A later explicit session start with the same key opens a new generation
for new records. A start received during pending cleanup is remembered; its new
generation opens when cleanup completes. Owner-side admission still requires an
original capture timestamp after the watermark and at or after the new
generation's opening, including deferred end-of-session capture. Within a
resumed snapshot, each record's usable harness `timestamp` (or canonical
`captured_at`) is checked separately: records at or before the deletion watermark
are dropped, even if the snapshot was captured later. For each deleted generation,
the owner retains an ordered SHA-256 chain hash at every position. For a deleted
prefix of length `N` and a replay of length `L`, it compares the first
`k = min(L, N)` records with the stored hash at position `k`. Only a match removes
those leading records, and only if they are undated or dated at or before the
watermark. Dated records after the watermark survive even a matching prefix.
A mismatch admits the entire prefix subject to the timestamp cutoff; content
matches never remove interior or later turns. For example, deleting undated
`[user:A, assistant:B]` fences a shorter replay `[user:A]`, but admits both turns
of `[user:A, user:C]` because its two-record chain differs. Successive deletion
receipts are checked in generation order against the remaining leading records.
New live turns are not replayed snapshots. Receipts retain per-origin counts and chain
hashes, not deleted content. The owner reads `N` from the prefix receipt, not
by aggregating positional rows. Per-position hashes support shorter replays,
live as long as their deletion generation, and are purged with that generation. Do not relabel historical records with a new timestamp.

The hook-side lifecycle check is advisory on owner timeout or unavailability;
it does not fail the harness. The owner is called first. Only failed start/end
contacts create an intent outbox file, replayed in order on the next successful
lifecycle contact and removed when drained. The `.seq` counter is written only
when a failed contact is journaled. Its next value is one greater than the maximum
of the saved counter, journal sequence, cached owner high-water, and
`Date.now() * 1024`. Every successful lifecycle contact returns the owner's
high-water for the daemon's in-memory cache. Corrupt counters are discarded and
logged once without blocking owner contact. Normal sessions leave the outbox
directory empty. The outbox holds at most 256 session
files and 1,024 intents per file. At capacity, Signet logs the rejected intent and
relies on canonical TTL finalization. Normal sessions and failed status checks
create no journal files. These files contain pending requests, not deletion
state: only the database owner changes deletion state. Status checks do not clear user bypasses.
Owner-side admission at each evidence write remains the enforcement point, so
an advisory timeout does not reopen a deleted generation. Losing `.seq`, a
backward clock, and an owner outage across a restart together can still order an
intent behind a later deletion. The owner logs skipped intents with the key hash,
intent sequence, and owner high-water.

The owner persists positional hashes in batches of 512, yielding between batches
and retaining the fenced transcript row until its hashes are durable. Other
cleanup processes at most 64 database items, one uploaded-byte chunk, and four
4 MiB file slices per request. Canonical cleanup carries a constant-size chain
checkpoint and persists positional hashes in batches of 512; there is no
record-count deletion limit. Giant JSONL records stream
across slices without being loaded whole. A missing, replaced, or shortened
rewrite temp restarts that file from its beginning. Replacing the canonical file
also removes other pending deletion temps registered in the database for that path, without
scanning unrelated directory entries, so they restart from
the redacted canonical file. Shared JSONL files are rewritten under the
canonical transcript lock, preserving other sessions' records and concurrent
appends. Only the session's recorded targets and each stored harness's canonical
file are visited. The harnesses' original files and user backups remain after either
mode. Hard purge does not securely erase SQLite free pages or storage media.

Admitted artifact writers hold a session lease until their writes finish.
Deletion waits up to 15 seconds (the summary LLM timeout plus five seconds) for
that lease. Lease expiry returns `{ "status": "pending", "pendingReason": "..." }`
without claiming deletion admission or completion; retry after the writer drains.

A contended transcript lock returns `pending` after 250 ms instead of occupying
the database owner indefinitely. The operation uses the remaining owner-job
budget, including time spent queued, and yields `pending` before starting a file
batch that would consume the remaining budget. If work remains, retry the same
DELETE with its `generation` to resume its durable checkpoints. A `pendingReason` explains a blocked file cleanup,
including unsafe paths or unsupported descriptor-filesystem operations. Do not
treat pending as completion. A retry after completion returns `200` with the
same receipt and counts while the capture generation is unchanged. After key
reuse, a retry without `generation` targets the new generation; use the returned
generation for safe retries. An admin can retry a completed soft deletion with
`purge=hard` to purge its eligible soft-deleted memories.

### GET /api/sessions/blackbox

List sessions with replayable Black Box evidence for the requesting agent.
This is a dashboard-oriented flight recorder index assembled from existing
recall telemetry, context injection events, source artifacts, and epistemic
assertions. Results are scoped to the authenticated agent and may be narrowed
with `project`.

**Query parameters**

- `agent_id` / `agentId` — optional scoped agent selector when authorized.
- `project` — optional project path filter.
- `limit` — optional maximum session count.

**Response**

```json
{
  "agentId": "default",
  "sessions": [
    {
      "sessionKey": "session-uuid",
      "agentId": "default",
      "project": "/workspace/repo",
      "lastAt": "2026-03-08T10:00:00.000Z",
      "recallEvents": 3,
      "artifactEvents": 1
    }
  ],
  "count": 1
}
```

### GET /api/sessions/:key/blackbox

Return a session-scoped Black Box replay for a specific session key. The replay
preserves the raw session key supplied by the caller so persisted `session:`
prefixes continue to resolve. It explains what evidence was visible to Signet
at each point in the session; it does not claim deterministic model causality.

**Query parameters**

- `agent_id` / `agentId` — optional scoped agent selector when authorized.
- `project` — optional project path filter. When present, unprojected recall
  context rows are omitted unless they can be joined through project artifacts.

**Response**

```json
{
  "sessionKey": "session-uuid",
  "agentId": "default",
  "generatedAt": "2026-03-08T10:05:00.000Z",
  "eventCount": 2,
  "events": [
    {
      "id": "telemetry:abc:query",
      "kind": "recall.requested",
      "at": "2026-03-08T10:00:00.000Z",
      "title": "Recall requested",
      "detail": "dashboard provenance",
      "refs": [],
      "payload": {
        "route": "/api/memory/recall",
        "resultCount": 3
      }
    }
  ],
  "frame": {
    "at": "2026-03-08T10:00:00.000Z",
    "activeRefCount": 0,
    "activeRefs": [],
    "likelyInfluences": [],
    "warnings": []
  }
}
```

`events[].kind` is one of `recall.requested`, `recall.result`,
`context.recalled`, `artifact.written`, or `assertion.created`.

### POST /api/sessions/search

Search active or completed session transcripts. This route powers the
`session_search` MCP tool and is intended for sub-agents that need to inspect
the parent session without forcing a large token snapshot into every spawn.
Results are agent-scoped and require `recall` permission.

**Request body**

```json
{
  "query": "Juniper trunk ports",
  "sessionKey": "optional-specific-session",
  "currentSessionKey": "agent:nicholai:subagent:abc123",
  "agentId": "nicholai",
  "project": "/workspace/repo",
  "limit": 5
}
```

`query` is required. `limit` is clamped to `1..20`. If `sessionKey` is absent
and `currentSessionKey` encodes OpenClaw sub-agent lineage, Signet defaults the
search to the inferred parent session. Otherwise, Signet searches transcripts
in the requested agent and project scope while excluding `currentSessionKey`.

**Response**

```json
{
  "query": "Juniper trunk ports",
  "hits": [
    {
      "sessionKey": "agent:nicholai:main",
      "project": "/workspace/repo",
      "updatedAt": "2026-03-25T10:05:00.000Z",
      "excerpt": "keep the Juniper EX4300 VLAN audit focused on trunk ports",
      "rank": -1.2
    }
  ],
  "count": 1
}
```

### GET /api/sessions/summaries

List temporal manifest nodes used for drill-down and `MEMORY.md` synthesis.
Completed transcript nodes are written by Dreaming's content pass; historical
summary nodes remain readable for provenance. Results are agent-scoped.

**Response**

```json
{
  "summaries": [
    {
      "id": "sess-1",
      "kind": "session",
      "depth": 0,
      "source_type": "transcript",
      "source_ref": "session-uuid",
      "meta_json": "{\"source\":\"dreaming-content-pass\"}"
    }
  ]
}
```

### POST /api/sessions/summaries/expand

Expand a temporal node by id. Returns lineage, linked memories, and transcript
context for `MEMORY.md` drill-down and LCM-style expansion. Expansion is
agent-scoped.

**Request body**

```json
{
  "id": "node-id",
  "includeTranscript": true,
  "transcriptCharLimit": 2000
}
```

**Response**

```json
{
  "node": {
    "id": "node-id",
    "kind": "session",
    "depth": 0,
    "sourceType": "summary"
  },
  "parents": [],
  "children": [],
  "linkedMemories": [],
  "transcript": {
    "sessionKey": "session-uuid",
    "excerpt": "..."
  }
}
```

### POST /api/sessions/:key/bypass

Toggle bypass for a session. When enabled, hooks for this session stop doing
automatic work, as described under [Sessions](#sessions). MCP tools are not affected.
Both raw keys and `session:<uuid>` forms are accepted. Requires `remember`
permission, as does `POST /api/sessions/:key/renew`. A project-scoped
credential can only control sessions in its project.

**Request body**

```json
{
  "enabled": true
}
```

`enabled` is required (boolean).

**Response**

```json
{
  "key": "session-uuid",
  "bypassed": true
}
```

Returns `404` if the session key is not found.

## Cross-agent presence and peer context

Active sessions register presence so peers can find them. Presence may carry
self-reported context so an agent can choose which of many sessions to message.
Context is untrusted text from the session or its harness; it is not verified
OS state, a complete list of changed files, or a resource lock.

### POST /api/cross-agent/presence

Registers or refreshes a session and optionally updates its context.

**Request body**

```json
{
  "harness": "pi",
  "sessionKey": "session-uuid",
  "agentId": "default",
  "project": "/work/render",
  "context": {
    "cwd": "/work/render",
    "hostname": "box-a",
    "title": "render",
    "task": "training a LoRA",
    "modifiedFiles": ["train.py"],
    "resources": ["gpu:0"]
  }
}
```

`harness` is optional when the session is already registered for the same
agent. `context` and every field in it are optional. Omitted fields keep their
stored value, including on a heartbeat with no `context`; an empty string or
empty array clears a field. Limits: `cwd` 512, `hostname` 128, `title` 160,
`task` 500 characters; `modifiedFiles` up to 20 entries of 300 characters;
`resources` up to 20 entries of 160 characters. Wrong types, unknown fields,
or over-limit values return `400` and change nothing. Control and bidi
characters are removed. The agent is resolved from the authenticated scope, and
a session owned by another agent returns `403`.

The same optional `context` object is accepted by `POST /api/hooks/session-start`
(as an object; a string value is ignored), `POST /api/hooks/user-prompt-submit`,
`POST /api/hooks/notifications`, and `POST /api/cross-agent/wake`. When a hook
creates a session's presence, `context.cwd` defaults to the hook's `cwd` or
`project`.

**Response**

```json
{
  "presence": {
    "key": "session:session-uuid",
    "sessionKey": "session-uuid",
    "agentId": "default",
    "harness": "pi",
    "project": "/work/render",
    "startedAt": "2026-11-03T18:00:00.000Z",
    "lastSeenAt": "2026-11-03T18:05:00.000Z",
    "context": { "cwd": "/work/render", "task": "training a LoRA", "resources": ["gpu:0"] },
    "contextUpdatedAt": "2026-11-03T18:04:30.000Z"
  }
}
```

`contextUpdatedAt` changes only when context changes; `lastSeenAt` advances on
every heartbeat.

### GET /api/cross-agent/presence

Lists active sessions the caller may read. Each session includes its `context`
and `contextUpdatedAt` when set. No transcript content is returned here.

**Visibility.** The caller's read policy is applied before `limit`, so hidden
newer sessions cannot crowd out visible ones: `shared` sees every agent,
`group` sees its own agent and agents in the same policy group (regardless of
the target's own policy), and `isolated` (or an unknown agent) sees only its
own sessions. Other sessions of the caller's own agent are listed when
`session_key` names the caller's session. `project` filters only when given.
`scope=all` bypasses the policy and is limited to local mode or an admin token.
The same policy filters `GET /api/cross-agent/stream` presence snapshots and
live presence events, and the automatic peer list injected at session start.
Policy lookup failures fail closed to the caller's own sessions.

### GET /api/cross-agent/sessions/:sessionKey/context

Bounded drilldown into one active session. URL-encode the session key.

**Query parameters:** `target_agent_id` (owner; `404` on mismatch; required for
another agent's session when auth scope is enforced), `agent_id`
and `caller_session_key` (the caller, resolved against the authenticated
scope), `max_messages` (1 to 5, default 3), and `scope=all` (local mode or an
admin token only).

**Response**

```json
{
  "presence": { "sessionKey": "session-uuid", "agentId": "beta", "harness": "pi" },
  "recentMessages": [{ "role": "user", "content": "how is it going" }],
  "truncated": true,
  "provenance": {
    "presence": "self-reported",
    "transcript": "signet-captured-tail",
    "transcriptUpdatedAt": "2026-11-03T18:05:00.000Z",
    "transcriptBytes": 812345,
    "bytesRead": 32768,
    "roles": "user-and-assistant-only",
    "untrusted": true
  }
}
```

Only user and assistant turns from the transcript Signet already captured are
returned, at most 5 messages and about 4000 characters in total, with
credentials redacted. Reasoning, tool output, system turns, and the full
transcript are never returned. The database owner reads only a bounded tail
(32 KiB); `truncated` is true when anything older or longer was left out.
`transcript` is `unavailable` when no transcript has been captured yet. The
tail is parsed conservatively: the possibly cut first line is dropped, and
plain `User:`/`Assistant:` turns and Claude, Pi, Hermes, and Codex JSONL
records are read for user and assistant text blocks only. `<thinking>` markup,
`Assistant reasoning:` lines, tool, system, and unknown structured rows are
dropped, never returned raw. Visible hidden-block delimiters are processed before
role labels or JSONL records, so forged roles inside a recognized hidden block
are omitted. An unclosed block suppresses the remaining tail, including apparent
JSONL records. A cut tail discards content up to any orphan closing tag. If a
plain-text tail starts inside a block longer than 32 KiB and no delimiters occur
in the returned tail, its prior hidden state cannot be reconstructed; this
best-effort preview is not a complete hidden-content filtering guarantee.
The query still reads the stored value server-side (the 32 KiB bound applies to
returned content, not database I/O). Presence is keyed by agent and session
key, so two agents using the same key never evict each other. The lookup is the
exact `(sessionKey, owner)` tuple; `target_agent_id` never falls back to another
agent's session.

Hermes retains explicit task/resource metadata for same-id refreshes and verified
compression continuations (`reason=compression`, parent equal to the active key,
no reset). A new conversation, branch, unrelated rotation or explicit reset
clears it; a parent id alone is not evidence of continuity.

**Access.** The caller can inspect sessions of its own agent. Otherwise its
read policy applies: `shared` may inspect any agent, `group` only agents in the
same policy group, `isolated` only itself. A denied session, a missing
session, or a `target_agent_id` that does not own the key returns the same
`404`. When auth scope is enforced (organization mode or a scoped token), a key
without `target_agent_id` names only the caller's own agent's sessions. A
scoped token cannot name another agent as the caller. `scope=all` bypasses the
read policy and is limited to local mode or an admin token.

## Cross-agent message delivery

Sending and listing messages (`POST` and `GET /api/cross-agent/messages`) are
described with their MCP tools in [MCP](/mcp/). The endpoints below
acknowledge delivered messages and wake idle sessions. `POST` routes under
`/api/cross-agent/` require `remember` permission. Agent and session scope
follow the same rules as the hooks: a scoped token cannot act for another
agent, and a session key held by another agent returns `403`.

### POST /api/cross-agent/messages/:messageId/ack

Acknowledge a message for the calling agent. Hooks keep delivering a message
until its recipient acknowledges it or it expires after seven days. Acknowledgement is per agent, so
acknowledging a broadcast does not hide it from other agents.

**Request body** (optional)

```json
{
  "agentId": "reviewer",
  "sessionKey": "session-uuid"
}
```

`agentId` and `sessionKey` may also be sent as the `x-signet-agent-id` and
`x-signet-session-key` headers. An empty body is accepted.

**Response**

```json
{
  "messageId": "message-uuid",
  "agentId": "reviewer",
  "acknowledgedAt": "2026-12-03T18:05:00.000Z",
  "alreadyAcknowledged": false
}
```

Repeating the call returns the original `acknowledgedAt` with
`alreadyAcknowledged: true`. A message that does not exist, has expired, or is
not addressed to the caller returns `404`.

### POST /api/cross-agent/wake

Long-poll for direct messages so an idle session can be woken. Connectors
call it in a loop.

**Request body**

```json
{
  "harness": "claude-code",
  "sessionKey": "session-uuid",
  "agentId": "reviewer",
  "waitMs": 25000
}
```

`harness` and `sessionKey` are required. `waitMs` defaults to and is capped at
25,000; a negative or non-numeric value returns `400`. Optional `context`
updates the session's presence; `project` is used only when the wake request
creates the presence record. See
[`POST /api/cross-agent/presence`](#post-apicross-agentpresence).

The daemon claims local, non-broadcast, unexpired, unacknowledged messages
that no session has claimed yet and that were not sent from this session. A
session-addressed message is claimed only by that session. An agent-addressed
message goes to the agent's most recently active waiting session. Each claim
takes at most 10 messages, oldest first, and is stored durably, so a message
wakes a session at most once, including across daemon restarts. A newer
request for the same agent and session supersedes the older one.

**Response**

When messages are claimed:

```json
{
  "wake": true,
  "inject": "## Direct message from another agent\n...",
  "messageIds": ["message-uuid"],
  "notifications": { "items": [] }
}
```

`notifications.items` uses the item shape of
[`POST /api/hooks/notifications`](#post-apihooksnotifications). Waking does not
acknowledge; the agent still acknowledges each message after it handles it.

Otherwise:

```json
{ "wake": false, "reason": "timeout" }
```

`reason` is one of:

- `timeout`: no message arrived within `waitMs`.
- `superseded`: a newer request for the same session replaced this one.
- `rate_limited`: the session has been woken 30 times in the past hour, or the
  daemon's waiter or session-history capacity is full. `retryAfterMs` says when
  to retry. Messages still arrive through normal hooks.
- `aborted`: the client disconnected. Any messages claimed for it are released.
- `closed`: the daemon is shutting down.
- `bypassed`: the session is bypassed; `retryAfterMs` is `300000`.

A server error returns `500` with `retryAfterMs: 30000`.

### POST /api/cross-agent/wake/release

Return claimed messages that the harness could not deliver, so they can wake a
session again.

**Request body**

```json
{
  "sessionKey": "session-uuid",
  "agentId": "reviewer",
  "messageIds": ["message-uuid"]
}
```

`sessionKey` and a nonempty `messageIds` array are required. `messageIds`
accepts at most 10 IDs, the size of one wake batch; larger arrays return `400`.

**Response**

```json
{ "released": 1 }
```

`released` counts claims removed for this agent and session. A wake batch's
hourly quota charge is refunded only when all of that batch's messages have
been released.
