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

When a harness supports an API-only copy of the user message, the adapter persists the clean message and sends a separate provider-bound copy built by `composeApiUserContent`. The adapter keeps the context it received for that turn and reuses it; it never recomputes context from a later clock or recall result.

Why: recomputed context changes the prompt prefix, which breaks provider caching and makes replays disagree with what the model actually saw.

Owner: `platform/core/src/memory-context.ts`, `integrations/opencode/plugin/src/index.ts`.

## Explicit requests bypass the low-signal gate

Automatic prompt recall skips greetings and acknowledgements (`isLowSignalPrompt`). The gate is conservative so that short identifiers, project names, and terse corrections still get recall. It never applies to explicit recall or remember tools.

Owner: `platform/daemon/src/recall/text/prompt-text.ts`, `platform/daemon/src/http/hooks/hooks.ts`.

## A claim's deadline limits the commit, not the wait

A recall claim records an item as delivered, so a claim that commits must reach its caller. `commitDeadlineMs` tells the owner to refuse the claim before commit once the deadline passes, queue time included. The caller gives up at that deadline only if the claim has not started; otherwise it waits up to three more seconds for the real outcome. A claim that stalls longer can be recorded and not returned: Claude Code drops a prompt hook after ten seconds, so a longer wait would lose the reply anyway and keep a hung owner from being replaced. Giving the owner job itself the prompt deadline would drop the reply of a claim that commits late.

Why: the client can read the owner's start event late. The owner therefore leaves a start mark on disk before it checks for a cancellation, and the client records the cancellation before it looks for the mark, so one of them always sees the other.

Owner: `platform/daemon/src/recall/context/session-recall-dedupe.ts`, `platform/daemon/src/db/owner/client.ts`, `platform/daemon/src/db/owner/db-owner-worker.ts`.

## The stable prompt describes capability, not tools

The session-start capability prompt does not list tool names, slash commands, identity files, or secret names, and it does not prescribe a recall ritual.

Why: the harness already exposes current tool names and schemas. A second inventory in Signet would drift from the real one.

Owner: `platform/daemon/src/recall/context/session-start-format.ts`.

## Startup only delivers a current head

Session start delivers generated memory text only from a current, scoped database head. A stale head, or one whose freshness cannot be verified, is withheld, and ordinary recall still supplies current evidence. Nothing can retract text already loaded into an active chat, so withholding is the only safe choice.

Owner: `platform/daemon/src/dreaming/head/owner.ts` (`inspect`), `platform/daemon/src/http/hooks/hooks.ts`.

## Delivery is not processing

Injecting a cross-agent message into a model's context does not prove the recipient acted on it, so delivery never acknowledges or deletes a message. A wake is a delivery attempt and never acknowledges either. Unacknowledged messages keep appearing at compatible hooks until the recipient acknowledges them.

Owner: `platform/daemon/src/agents/cross-agent/messages.ts`, `platform/daemon/src/agents/cross-agent/wake.ts`.

## A host's message queue is not delivery

A harness can hold an injected message until the running turn ends, which can take hours. The Hermes connector therefore gives a busy session its messages with tool results, not through the Hermes injection queue. An accepted injection does not show that the model saw the message, so the Hermes provider takes it back when the prompt or tool result that reached the model does not contain it.

A session key can also outlive its session. Hermes replaces the key when it compresses a conversation, and a killed process never reports its end, so a send to either would succeed with nobody listening. The connector must therefore name the key it replaced (`continuesSessionKey`), and a client that polls for its whole life must say so (`persistent`).

Owner: `integrations/hermes-agent/connector/hermes-plugin/__init__.py` (`_PeerMailbox`), `platform/daemon/src/agents/cross-agent/messages.ts` (`continueAgentSession`, `prunePresence`).

## Harness sub-agent IDs are lineage, not identity

A harness's sub-agent identifier, such as Claude Code's hook `agent_id`, is lineage metadata (`harnessAgentId`) only. It must never become Signet's persistence `agent_id`.

Why: using it would silently fork user memory into a new scope for every sub-agent.

Owner: `platform/daemon/src/agents/cross-agent/subagent-context.ts`, `surfaces/cli/src/commands/hook.ts`.

## Recovery matches on real paths

Session recovery compares project paths after `realpath()`, so symlinks and aliases neither create false matches nor miss real ones.

Owner: `platform/daemon/src/sessions/continuity-state.ts`.
