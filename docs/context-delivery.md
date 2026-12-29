# Context delivery

## Memory context is ephemeral

Signet memory context is a delivery artifact, not a user turn. Adapters must not write it into the canonical user and assistant transcript, and when a harness persists it anyway, transcript normalization strips the Signet fences (`stripInternalMemoryContext`) before the text becomes evidence.

Why: transcripts are evidence. Injected context in a transcript would be re-ingested as something the user said.

Owner: `platform/core/src/memory-context.ts`, `platform/daemon/src/transcripts/store/normalization.ts`.

## The clock stays out of the memory hash

`user-prompt-submit` returns `clockContext` separately. It is computed once per request, delivered through the hidden per-turn path, and never added to `inject`, the `<signet-memory-context>` envelope, or `contextHash`.

Why: a clock-only change must not change the memory-context hash, or every turn would look like new context and break provider prompt caching.

Owner: `platform/daemon/src/http/hooks/hooks.ts`.

## Composed bytes are the replay contract

When a harness supports an API-only copy of the user message, the adapter persists the clean message and sends a separate provider-bound copy built by `composeApiUserContent` (a `<signet-memory source="api-context">` block). The adapter keeps the context it received for that turn and reuses it; it never recomputes context from a later clock or recall result.

Why: recomputed context changes the prompt prefix, which breaks provider caching and makes replays disagree with what the model actually saw.

Owner: `platform/core/src/memory-context.ts`, `integrations/opencode/plugin/src/index.ts`.

## Explicit requests bypass the low-signal gate

Automatic prompt recall skips greetings and acknowledgements (`isLowSignalPrompt`) and records a `skipped_low_signal` outcome. The gate is conservative so that short identifiers, project names, and terse corrections still get recall. It never applies to explicit recall or remember tools.

Owner: `platform/daemon/src/recall/text/prompt-text.ts`, `platform/daemon/src/http/hooks/hooks.ts`.

## The stable prompt describes capability, not tools

The session-start capability prompt does not list tool names, slash commands, identity files, or secret names, and it does not prescribe a recall ritual.

Why: the harness already exposes current tool names and schemas. A second inventory in Signet would drift from the real one.

Owner: `platform/daemon/src/recall/context/session-start-format.ts`.

## Startup only delivers a current head

Session start delivers generated memory text only from a current, scoped database head. A stale head, or one whose freshness cannot be verified, is withheld, and ordinary recall still supplies current evidence. Nothing can retract text already loaded into an active chat, so withholding is the only safe choice.

Owner: `platform/daemon/src/dreaming/head/owner.ts` (`inspect`), `platform/daemon/src/http/hooks/hooks.ts`.

## Delivery is not processing

Injecting a cross-agent message into a model's context does not prove the recipient acted on it, so delivery never acknowledges or deletes a message. A wake is a delivery attempt and never acknowledges either. Unacknowledged messages keep appearing at compatible hooks until the recipient acknowledges them.

## A host's message queue is not delivery

Harnesses accept an injected message while a turn runs and hold it until the turn ends, which can take hours. A connector must not hand a busy session's message to that queue: it delivers at the next tool boundary and injects only between turns. The Hermes provider also takes a message back when Hermes ran another prompt first or when the tool result that carried it was cut, because an accepted injection says nothing about whether the model saw it.

A session key can also outlive its session. Hermes replaces the key when it compresses a conversation, and a killed process never reports its end, so a send to either would succeed with nobody listening. The connector names the key it replaced (`continuesSessionKey`), and a client that polls for its whole life says so (`persistent`), so silence means it is gone.

Owner: `integrations/hermes-agent/connector/hermes-plugin/__init__.py` (`_PeerMailbox`), `platform/daemon/src/agents/cross-agent/messages.ts` (`continueAgentSession`, `prunePresence`).

Owner: `platform/daemon/src/agents/cross-agent/messages.ts`, `platform/daemon/src/agents/cross-agent/wake.ts`.

## Harness sub-agent IDs are lineage, not identity

A harness's sub-agent identifier, such as Claude Code's hook `agent_id`, is lineage metadata (`harnessAgentId`) only. It must never become Signet's persistence `agent_id`.

Why: using it would silently fork user memory into a new scope for every sub-agent.

Owner: `platform/daemon/src/agents/cross-agent/subagent-context.ts`, `surfaces/cli/src/commands/hook.ts`.

## Recovery matches on real paths

Session recovery compares project paths after `realpath()`, so symlinks and aliases neither create false matches nor miss real ones.

Owner: `platform/daemon/src/sessions/continuity-state.ts`.
