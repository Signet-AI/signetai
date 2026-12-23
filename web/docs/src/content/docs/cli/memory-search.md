---
title: "Memory and search commands"
description: "Save, recall, search, and list memories, search transcripts, and speed up recall from the Signet CLI."
---

These commands need the daemon, except `signet accelerate` (see below). When the daemon is down, `remember`, `recall`, `search`, and `memory` print "Daemon is not running" and exit `5`; `session` exits `1`. See [Exit codes](/cli/environment/#daemon-not-running).

Against a signed-in organization, they act on the organization's memory. `remember`, `recall`, `search`, and `memory` can still exit `5` when no daemon runs on your own machine ([#2560](https://github.com/Signet-AI/signetai/issues/2560)). Set `SIGNET_DAEMON_URL` to the organization's address to avoid this.

## `signet remember`

Saves a memory. The daemon embeds it for vector search when an embedding provider is configured.

```bash
signet remember "User prefers dark mode"
signet remember "never push to main" --critical
signet remember "deploy runs on Friday" --tags devops,deploy
signet remember "the incident started before it was reported" --occurred-at 2026-05-13T18:00:00Z
```

| Option | Default | Meaning |
|---|---|---|
| `-w, --who <who>` | `user` | Who is remembering. |
| `-t, --tags <tags>` | | Comma-separated tags. |
| `-i, --importance <n>` | `0.7` | Importance from 0 to 1. |
| `--critical` | off | Pin the memory. |
| `--private` | off | Make the memory private. |
| `--agent <name>` | | Agent to save it for. |
| `--project <project>` | | Project. Signet does not guess a project from the content or the current directory. |
| `--hint <hint>` | | A question this memory should answer later. Repeatable. |
| `--supersedes <id>` | | ID of the memory this one replaces. |
| `--occurred-at <iso>` | | When the event happened. |
| `--observed-at <iso>` | | When it was observed. |
| `--source-created-at <iso>` | | When the source system created it. |
| `--valid-from <iso>`, `--valid-until <iso>` | | When the fact is true. |
| `--review-after <iso>` | | When to review the claim again. |

Output:

```
✔ Saved memory: mem_abc123 (embedded)
  Tags: devops,deploy
```

- A long memory is saved in chunks; the command prints the group ID and each chunk ID.
- A duplicate prints `Already saved`.
- `(embedded)` or `(no embedding)` appears only when the daemon reports it.
- A rejected save exits `1`.

## `signet recall`

Searches memories with combined vector and keyword search.

```bash
signet recall "user preferences"
signet recall "deploy process" --limit 5 --type decision
signet recall "auth" --tags backend --who claude-code --since 2026-01-01
signet recall "2026/05/13"
signet recall "project history" --aggregate
```

| Option | Meaning |
|---|---|
| `-l, --limit <n>` | Results to return. Default 10, at most 50. |
| `--project <project>` | Only this project. |
| `-t, --type <type>` | Only this memory type. |
| `--tags <tags>` | Only these tags (comma-separated). |
| `--who <who>` | Only memories from this author. |
| `--since <date>`, `--until <date>` | Only memories created in this range. ISO or `YYYY-MM-DD`. |
| `--agent <name>` | Only this agent. |
| `--pinned` | Only pinned memories. |
| `--importance-min <n>` | Only memories at or above this importance. |
| `--min-score <n>` | Drop results below this score. |
| `--keyword-query <query>` | Use this text for the keyword search instead of the query. |
| `--json` | Print the response as JSON. |

Time options:

| Option | Default | Meaning |
|---|---|---|
| `--time-start <iso>`, `--time-end <iso>` | | Time range. |
| `--time-facets <facets>` | | Which times to match: `session`, `source`, `captured`, `observed`, `occurred`, `valid`. |
| `--time-mode <mode>` | `auto` | `auto`, `timeline`, or `filter`. |

A query that is a date, such as `2026/05/13`, `2026-05-13`, or `May 13 2026`, turns on time search. A date alone returns a timeline. A date with a topic filters to that time. Ranges such as `2026-05-13/2026-05-20`, `2026-05-13/20`, and `July 25/26 2026` also work.

Aggregate options:

| Option | Default | Meaning |
|---|---|---|
| `--aggregate` | off | Write one answer from the recalled memories. |
| `--aggregate-budget <budget>` | `small` | `small`, `medium`, or `large`. A value other than `small` turns on `--aggregate`. |
| `--no-save-aggregate` | | Do not save the answer as a memory. Saving needs remember permission. |

Session options, used by harness integrations:

| Option | Meaning |
|---|---|
| `--session-key <key>` | Skip memories already recalled in this session. |
| `--include-recalled` | Include them anyway. |

With `--json`, `meta.partial: true` means the keyword index is still being built and results may be incomplete. Retry later.

## `signet search`

```bash
signet search "deploy checklist"
signet search "deploy checklist" --json
```

Searches memories you can see, with default recall settings. Use `signet recall` for filters. `--agent <id>` selects the agent.

## `signet memory`

| Command | What it does |
|---|---|
| `signet memory list [--json]` | Print the 100 most recent memories you can see. |
| `signet memory show <id> [--json]` | Print one memory. |

Each memory prints with who it is attributed to. `--agent <id>` selects the agent.

## `signet session`

| Command | What it does |
|---|---|
| `signet session list [--json]` | List active sessions. |
| `signet session search <query>` | Search session transcripts. |

`signet session search` searches transcripts, not memories.

```bash
signet session search "Juniper trunk ports"
signet session search "handoff notes" --session-key parent-session --limit 5
```

| Option | Default | Meaning |
|---|---|---|
| `--session-key <key>` | | Search one session. |
| `--current-session-key <key>` | | Your current session. A sub-agent session may resolve to its parent. |
| `--agent <name>` | | Agent scope. |
| `--project <project>` | | Only this project. |
| `-l, --limit <n>` | `10` | Results, at most 20. |
| `--json` | off | Print JSON. |

## `signet accelerate`

Speeds up recall by running the embedding model and the reranker on a native runtime or a GPU. See [Recall acceleration](/recall-acceleration/).

These commands work on the machine you run them on and do not need the daemon, except `verify`. Run them on the host that runs the daemon.

| Command | What it does |
|---|---|
| `signet accelerate` or `signet accelerate status [--json]` | Show detected hardware and the runtimes in use. |
| `signet accelerate cpu` | Use the native ONNX runtime on CPU for embeddings and the reranker. |
| `signet accelerate cuda` | Run the reranker on an NVIDIA GPU. Installs ONNX Runtime CUDA and CUDA 12 libraries. |
| `signet accelerate metal` | Run the reranker on an Apple silicon GPU. |
| `signet accelerate off` | Go back to the default WebAssembly runtime. Downloaded files stay. |
| `signet accelerate verify [--timeout <seconds>]` | Check that the running daemon reranks on the chosen device. Waits up to 120 seconds by default. |

After `cpu`, `cuda`, `metal`, or `off`, restart the daemon with `signet restart`, then run `signet accelerate verify`.
