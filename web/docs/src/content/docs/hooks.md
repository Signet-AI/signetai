---
title: "Hooks"
description: "What Signet does during an agent session: the context it adds, the turns it records, and the messages it delivers between agents."
---

Hooks are the points in a session where a [harness](/harnesses/) calls the Signet [daemon](/daemon/). Signet uses them to add context, record the conversation, and deliver messages from other agents.

[Connecting a harness](/harnesses/#choose-a-harness) installs the hooks it supports. Budgets and other settings are in [Hooks and context injection](/configuration/hooks/). Request and response fields are in the [Sessions and hooks API](/api/sessions-hooks/).

## The session lifecycle

| Hook | When it runs | What it does |
|---|---|---|
| Session start | A session begins or is cleared | Adds identity, `MEMORY.md`, and previews of ranked memories |
| Prompt submit | Before each user turn | Records your prompt and recalls memories when it names a known entity |
| Stop | The agent finishes a turn | Records the agent's reply |
| Pre-compaction | Before the harness compacts its context | Records a checkpoint |
| Compaction complete | After compaction | Saves the summary |
| Session end | A session ends, forks, switches, or is deleted | Queues the transcript for Dreaming |

Not every harness has every hook. See [Turn and final boundaries](#turn-and-final-boundaries).

### Session start

Session start builds the context an agent sees before its first turn: your identity files, the `MEMORY.md` working memory, and short previews of ranked memories. Each preview has an ID, so the agent can fetch the full record with `memory_get`.

This context has a token budget. When it is too long, Signet shortens instructions, identity files, and `MEMORY.md` first. Messages from other agents are not cut to fit.

### Prompt submit

Prompt submit records prompts and adds memory only when it has a reason to. See [Why automatic recall is narrow](#why-automatic-recall-is-narrow).

### Compaction

When a harness compacts its context, the agent loses earlier turns. Signet records a checkpoint first. If the harness shares its summary, Signet saves it as a memory for the session's project.

## Stable and dynamic context

Session start returns fixed text (`stableSystemPrompt`) separately from context that changes, such as identity and memory (`dynamicContext`). Prompt submit returns the current time on its own (`clockContext`). A harness can then keep the fixed part in its prompt cache.

## Why automatic recall is narrow

Recalled memories compete with your prompt for the model's attention, so prompt submit is strict about what it adds:

- **Named entities only.** Recall runs only when the prompt names an entity the agent knows, or one of its aliases.
- **Strong matches only.** A result must reach a minimum score, and the added text has a size limit. You can [change both](/configuration/hooks/#userpromptsubmit).
- **No repeats.** A session gets each memory once. Clearing the session, or saving its compaction summary, resets this.

When Signet adds nothing, a relevant memory can still exist. The agent can search for it with `memory_search`, `recall`, or `session_search`.

## Live turns, transcripts, and Dreaming

What happens in a session reaches memory in three stages:

1. **Live turns.** Signet records turns while the session runs. You can search them soon afterward, even if the session never ends cleanly.
2. **Transcript.** When the session ends, Signet stores a cleaned record of the conversation.
3. **Dreaming.** [Dreaming](/pipeline/) reviews finished transcripts, decides what becomes memory, and updates `MEMORY.md`.

Hooks do not turn a transcript into memories. It is evidence that agents can search.

### Turn and final boundaries

A turn boundary marks the end of a reply. A final boundary closes the session. Each connector maps its harness's own events to these two. The CLI session-end event is the one `signet hook session-end` assumes when the harness names none.

Explicit Signet final reasons are `clear`, `session_shutdown`, and `stale-session-sweep` for lifecycle-capable connectors.

| Connector | CLI session-end event | Turn boundary | Final boundary |
| --- | --- | --- | --- |
| Claude Code (`claude-code`) | `SessionEnd` | `Stop` | `SessionEnd`, `prompt_input_exit`, `clear`, `resume`, `logout`, `other`, `bypass_permissions_disabled` |
| Codex (`codex`) | `Stop` | `Stop` | Explicit Signet final reasons only |
| Muse Code (`muse-code`) | `Stop` | `Stop` | Explicit Signet final reasons only |
| Kimi (`kimi`) | `SessionEnd` | None | `SessionEnd` |
| Hermes Agent (`hermes-agent`) | `on_session_end` | None | `on_session_end` |
| OpenCode (`opencode`) | None | `session.idle` | `session.deleted` |
| OpenClaw (`openclaw`) | None | `agent_end` | `session_end` |
| Pi (`pi`) | None | `agent_end` | `session_shutdown`, `session_switch`, `session_fork` |
| Oh My Pi (`oh-my-pi`) | None | `agent_end` | `session_shutdown`, `session_switch`, `session_fork`, `session_branch` |
| Forge (`forge`) | None | None | None |
| Gemini (`gemini`) | None | None | None |
| Unreal (`unreal`) | None | None | None |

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

- Codex and Muse Code do not tell Signet when a session ends. Signet closes their sessions, and other abandoned ones, after they go idle.
- An OpenClaw `session_end` caused by compaction does not close the session.
- Claude Code and Muse Code give their hooks only the final message of a turn. The others marked "Turn end" give everything the assistant wrote since your last message.
- Signet reads Codex replies from Codex's own session files. It does not record Kimi's replies.

## Cross-agent notifications

Agent sessions can send each other messages. A message can go to a session, an agent, or everyone:

| Sent to | Who sees it |
|---|---|
| A session | That session. If it is gone, the agent's other sessions see the message and who it was for |
| An agent | All of the agent's sessions, until one of them acknowledges it |
| Everyone (broadcast) | Every other agent, until that agent acknowledges it. The sender's own agent does not see it |

If a harness gives a running session a new key, as Hermes Agent does when it compresses a conversation, its messages follow it.

Signet adds unread messages at session start and with each prompt. Some harnesses also [receive them while working](#direct-message-wake). A message keeps appearing until the agent acknowledges it with `agent_message_ack` or it expires, because seeing a message is not the same as handling it.

Messages are labeled as untrusted data from another agent, not instructions. For decisions and status that should last, use the [message board](/board/).

## Direct-message wake

An idle session normally sees a message only when you next use it. On some harnesses, a direct message to a session or an agent wakes it. Broadcasts never do.

| Harness | Idle session | A working session sees the message |
|---|---|---|
| [Claude Code](/harnesses/claude-code/) | Wakes, for up to an hour after its last turn | At its next tool call |
| [Hermes Agent](/harnesses/hermes-agent/) | Wakes when Hermes lets plugins inject messages | With its next tool result |
| [Pi](/harnesses/pi/) | Wakes in interactive and RPC modes | After its current tool calls |
| [Codex](/harnesses/codex/) | Does not wake | By the end of its turn |
| [OpenCode](/harnesses/opencode/) | Does not wake | At its next model call |
| [OpenClaw](/harnesses/openclaw/) | Does not wake | The next time OpenClaw builds a prompt |
| [Oh My Pi](/harnesses/oh-my-pi/), [Kimi Code](/harnesses/kimi/), [Muse Code](/harnesses/muse-code/) | Does not wake | With your next prompt |
| [Gemini CLI](/harnesses/gemini/), [ForgeCode](/harnesses/forge/) | Does not wake | When the agent checks `agent_message_inbox` |

OpenClaw and Oh My Pi agents can see messages but have no Signet tools to send or acknowledge them.

## Bypass

Bypass turns off Signet's automatic work for one session: no added context, no recording, and no messages. The agent can still use Signet's memory tools.

- For a running session, use [`signet bypass <session-key>`](/cli/operations/#signet-bypass).
- For a whole process, start the harness with `SIGNET_BYPASS=1`. This works for Claude Code, Codex, Kimi Code, Muse Code, Pi, and Oh My Pi.

## Installed hook and MCP launchers

Connectors write a command that starts Signet into the harness's hooks or MCP entry. They choose it in this order:

1. `SIGNET_HOOK_COMMAND`, then `SIGNET_CLI_PATH`, when set.
2. The Signet command already in that harness's configuration, unless Signet can confirm that its file is gone.
3. The installed Signet package or runtime.
4. `signet` from `PATH`.

`signet sync` keeps an existing command that it cannot check, so syncing from a container does not overwrite a working host path. To set a host path yourself:

```bash
SIGNET_CLI_PATH='/host/bin/signet' signet sync
SIGNET_HOOK_COMMAND='["/host/bin/node","/host/signetai/bin/signet.js"]' signet sync
```

`SIGNET_CLI_PATH` is one executable path. `SIGNET_HOOK_COMMAND` is an executable path without spaces, or a JSON array of the command and its arguments.
