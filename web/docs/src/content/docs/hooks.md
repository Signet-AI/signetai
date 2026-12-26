---
title: "Hooks"
description: "How harness lifecycle hooks deliver Signet context, record turns, and hand sessions to Dreaming."
---

Hooks are the points in a session where a [harness](/harnesses/) calls the Signet [daemon](/daemon/). They let Signet add context the agent did not ask for, record what happened in the session, and mark where a session ends.

Most harnesses reach the hooks through `signet hook <name>`, a plugin, or an extension. Request and response fields are in the [Sessions and hooks API](/api/sessions-hooks/). Budgets and other settings are in [Hooks and context injection](/configuration/hooks/).

## The session lifecycle

| Hook | When it runs | What it does |
|---|---|---|
| Session start | A session begins or is cleared | Returns identity, `MEMORY.md`, and previews of ranked memories |
| Prompt submit | Before each user turn | Records the turn and recalls memories when the prompt names a known entity |
| Stop | The agent finishes a turn | Records the agent's reply |
| Pre-compaction | Before the harness compacts its context | Records a checkpoint |
| Compaction complete | After compaction | Saves the summary and lets earlier memories be delivered again |
| Session end | A session ends, forks, switches, or is deleted | Queues transcript capture for Dreaming |

### Session start

Session start builds the context an agent sees before its first turn. It is the only hook that delivers identity files and the `MEMORY.md` working-memory layer. It also adds a Session Continuity section: short previews of ranked memories, each with its full ID, so the agent can fetch the whole record with `memory_get`.

### Prompt submit

Prompt submit runs on every user turn but adds memory only when it has a reason to. See [Why automatic recall is narrow](#why-automatic-recall-is-narrow).

### Compaction

When a harness compacts its context, the agent loses earlier turns. Pre-compaction records a checkpoint first. The harness then writes its summary with its own prompt; Signet adds nothing to it. Compaction complete saves that summary as a `session_summary` memory linked to the session.

If you build an integration, send `project` with [`POST /api/hooks/compaction-complete`](/api/sessions-hooks/#post-apihookscompaction-complete) so the summary is filed under the right project.

### Session end

Signet recognizes these `reason` values: `clear`, `session.deleted`, `session_branch`, `session_fork`, `session_shutdown`, `session_switch`, and `stale-session-sweep`. With any other reason, or none, it captures a transcript only if the request references an [upload](/api/sessions-hooks/#post-apihookssession-enduploads). `clear` resets the session without capturing it; each of the other reasons queues transcript capture. The daemon closes abandoned sessions itself with `stale-session-sweep`.

`queued: true` in the response means capture was accepted, not finished. A capture that fails five times is marked dead. One that repeatedly crashes the daemon is quarantined, and its transcript is kept. After you fix the cause, retry both with `signet repair queue requeue --tables capture --apply`.

## Stable and dynamic context

Session start returns its context in parts, so a harness can keep its prompt cache valid:

- `stableSystemPrompt` is the fixed Signet prefix. It is the same in every session.
- `dynamicContext` holds everything that changes: identity, `MEMORY.md`, memory previews, and peer state.
- `inject` combines both for older connectors, wrapped in a `<signet-memory-context>` envelope.

Prompt submit returns the current time separately in `clockContext`, so a new timestamp does not invalidate cached context.

## Why automatic recall is narrow

Automatic recall competes with the user's prompt for the model's attention, so prompt submit is strict about what it adds:

- **Entity-gated.** Recall runs only when the prompt names a known entity or alias.
- **Bounded.** Results must clear `hooks.userPromptSubmit.minScore`, and the rendered block must fit `maxInjectChars`.
- **Deduplicated.** A session receives each memory at most once until it is cleared or compacted. A request with no session key gets no automatic recall.

An empty `inject` means Signet chose not to add context. It does not mean no evidence exists. Agents can still search with `memory_search`, `recall`, or `session_search`.

## Live turns, transcripts, and Dreaming

Session evidence moves through three stages:

1. **Live turns.** Prompt submit and stop record turns while the session runs. They become searchable shortly afterward, even if the session never ends cleanly.
2. **Canonical transcript.** A recognized session end queues capture of the harness transcript. Signet stores a cleaned, conversation-only record and marks it complete.
3. **Dreaming.** [Dreaming](/pipeline/) reviews completed transcripts, decides what becomes memory, and updates `MEMORY.md`.

A transcript is evidence, not memory. Hooks do not extract memories from it, but explicit recall can search it directly.

### Turn and final boundaries

Each connector maps its harness's own events to two kinds of boundary. A turn boundary marks the end of a reply. A final boundary closes the session, on a local or a remote daemon. In the table, the CLI session-end event is the event `signet hook session-end` assumes when the harness payload names none.

Explicit Signet final reasons are `clear`, `session_shutdown`, and `stale-session-sweep` for lifecycle-capable connectors; these are not claims of native callbacks.

| Connector | CLI session-end event | Turn boundary | Final boundary |
| --- | --- | --- | --- |
| Claude Code (`claude-code`) | `SessionEnd` | `Stop` | `SessionEnd`, `prompt_input_exit`, `clear`, `resume`, `logout`, `other`, `bypass_permissions_disabled` |
| Codex (`codex`) | `Stop` | `Stop` | Explicit Signet final reasons only |
| Muse Code (`muse-code`) | `Stop` | `Stop` | Explicit Signet final reasons only |
| Kimi (`kimi`) | `SessionEnd` | None | `SessionEnd` |
| Hermes Agent (`hermes-agent`) | `on_session_end` | Existing live-turn recording | `on_session_end` |
| OpenCode (`opencode`) | None | `session.idle` | `session.deleted` |
| OpenClaw (`openclaw`) | None | `agent_end` | `session_end`, except when OpenClaw compacts the session |
| Pi (`pi`) | None | `agent_end` | `session_shutdown`, `session_switch`, `session_fork` |
| Oh My Pi (`oh-my-pi`) | None | `agent_end` | `session_shutdown`, `session_switch`, `session_fork`, `session_branch` |
| Forge (`forge`) | None | No lifecycle hook emitter | None |
| Gemini (`gemini`) | None | No lifecycle hook emitter | None |
| Unreal (`unreal`) | None | No lifecycle hook emitter | None |

Codex and Muse Code have no verified native final event. Their sessions close through the explicit Signet final reasons or the stale-session sweep.

What each integration handles during a session:

| Connector | Session closes at | Per-turn context | Replies recorded at | Checkpoint before compaction | Compaction summary from |
| --- | --- | --- | --- | --- | --- |
| Claude Code (`claude-code`) | `SessionEnd` | `dynamicContext`, `clockContext` | Turn end | `PreCompact` | None |
| Codex (`codex`) | None | `dynamicContext`, `clockContext` | None | None | None |
| Muse Code (`muse-code`) | None | `dynamicContext`, `clockContext` | Turn end | None | None |
| Kimi (`kimi`) | `SessionEnd` | `dynamicContext`, `clockContext` | None | None | None |
| Hermes Agent (`hermes-agent`) | `on_session_end` | `dynamicContext`, `clockContext` | Turn end | `on_pre_compress` | None |
| OpenCode (`opencode`) | `session.deleted` | `dynamicContext`, `clockContext` | Turn end | `experimental.session.compacting` | `session.compacted` |
| OpenClaw (`openclaw`) | `session_end` | `dynamicContext`, `clockContext` | Turn end | `before_compaction` | `after_compaction` |
| Pi (`pi`) | `session_shutdown` | `dynamicContext`, `clockContext` | Turn end | `session_before_compact` | `session_compact` |
| Oh My Pi (`oh-my-pi`) | `session_shutdown` | `dynamicContext`, `clockContext` | Turn end | `session.compacting` | `session_compact` |
| Forge (`forge`) | None | None | None | None | None |
| Gemini (`gemini`) | None | None | None | None | None |
| Unreal (`unreal`) | None | None | None | None | None |

- Claude Code and Muse Code give their hooks only the final message of a turn. The others marked "Turn end" record everything the assistant wrote since your last message.
- Signet reads Codex replies from Codex's own session files.
- The hooks installed in Kimi carry no replies. Older Kimi versions ignore some of the context; see [Kimi Code](/harnesses/kimi/#what-happens-during-a-session).
- Where the last column says "None", Signet saves no compaction summary.

A connector that targets a remote instance reads the transcript file on your machine and uploads its contents. See [Remote harness connectors](/remote-connectors/).

## Cross-agent notifications

Agent sessions can send each other messages. A message stays unread for a recipient until that agent acknowledges it or seven days pass. Acknowledgement is per agent, so one agent acknowledging a broadcast does not hide it from others.

Session start and prompt submit append unread messages to their response. A harness can also check at other points, such as before a tool call, through [`POST /api/hooks/notifications`](/api/sessions-hooks/#post-apihooksnotifications). The [harness table](#harness-capabilities) lists the extra hooks each integration uses.

Delivery is not acknowledgement. An agent must call `agent_message_ack` after it handles a message, or later hooks deliver it again. Peer messages are labeled as untrusted coordination data, not instructions.

## Direct-message wake

Hooks run only while a session is working, so an idle session would not see a message until its user came back. A direct message, sent to an agent or to a session, can wake the recipient when the harness supports it. Broadcasts never wake a session.

A message sent to an agent can wake its most recently active waiting session.

To support wake in your own integration, see [`POST /api/cross-agent/wake`](/api/sessions-hooks/#post-apicross-agentwake).

## Bypass

Bypass turns off automatic hook work for one session while leaving explicit tools available. Use it to work without automatic context or capture without stopping the daemon.

- `SIGNET_BYPASS=1` makes `signet hook` exit before it contacts the daemon.
- [`POST /api/sessions/:key/bypass`](/api/sessions-hooks/#post-apisessionskeybypass) or the MCP bypass control bypasses a running session.

## Installed hook and MCP launchers

Connectors that write hook commands or MCP entries (Claude Code, Codex, Gemini, Kimi, Muse Code, ForgeCode, and OpenCode) choose the Signet launcher in this order:

1. `SIGNET_HOOK_COMMAND`, then `SIGNET_CLI_PATH`, when set.
2. The Signet launcher already registered in that harness's hooks or MCP entry.
3. The installed Signet package or runtime.
4. `signet` from `PATH`.

The npm connector installers do not include the Signet CLI. Install the CLI first, or set one of the two variables.

`signet sync` keeps other tools' hooks and MCP servers. It also keeps an existing Signet launcher that it cannot verify, so syncing from a container does not overwrite a working host path.

To set a host path explicitly:

```bash
SIGNET_CLI_PATH='/host/bin/signet' signet sync
SIGNET_HOOK_COMMAND='["/host/bin/node","/host/signetai/bin/signet.js"]' signet sync
```

`SIGNET_CLI_PATH` is a single executable path. `SIGNET_HOOK_COMMAND` is an executable path without spaces or a JSON argv array. Neither is a shell expression, and Signet does not check that the path exists. For remote daemons and connector keys, see [Remote harness connectors](/remote-connectors/).

## Harness capabilities

The table lists the hooks each integration checks for messages beyond session start and prompt submit, and whether a message can wake it. Setup and installed hooks are on each harness page.

| Harness | Extra notification hooks | Wake |
|---|---|---|
| [Claude Code](/harnesses/claude-code/) | `PreToolUse` | Wakes an idle session |
| [Codex](/harnesses/codex/) | `PreToolUse` | Messages arrive when a turn ends; no idle wake |
| [Hermes Agent](/harnesses/hermes-agent/) | `on_delegation` | Wakes an idle session when Hermes lets plugins inject messages |
| [pi](/harnesses/pi/) | `context` | Wakes an idle session with a follow-up user message |
| [OpenCode](/harnesses/opencode/) | `tool.execute.before`, `experimental.chat.system.transform` | No wake |
| [OpenClaw](/harnesses/openclaw/) | `message_received`, `before_tool_call`, `before_prompt_build` | No wake |
| [Oh My Pi](/harnesses/oh-my-pi/) | `before_agent_start` | No wake |
| [Kimi Code](/harnesses/kimi/) | None | No wake |
| [Muse Code](/harnesses/muse-code/) | None | No wake |
| [Gemini CLI](/harnesses/gemini/) | None. `GEMINI.md` tells the model to check `agent_message_inbox` each turn | No wake |

To build a new integration, start with [Develop a harness integration](/harnesses/develop/).
