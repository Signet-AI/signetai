---
title: "Hooks and context injection"
description: "Reference for the hooks block in agent.yaml: session-start, prompt-submit, and pre-compaction budgets, context profiles, and signet context compile."
---

The `hooks` block in `agent.yaml` sets how much context Signet adds when a [harness](/harnesses/) calls a lifecycle hook. For what each hook does and when it runs, see [Hooks](/hooks/). A change applies to the next hook call without a restart.

```yaml
hooks:
  sessionStart:
    recallLimit: 50
    candidatePoolLimit: 100
    maxInjectTokens: 12000
  userPromptSubmit:
    enabled: true
    recallLimit: 10
    maxInjectChars: 500
    minScore: 0.8
  preCompaction:
    includeRecentMemories: true
    memoryLimit: 5
  contextProfiles:
    coding:
      sessionStart:
        recallLimit: 5
        maxInjectTokens: 5000
      userPromptSubmit:
        maxInjectChars: 300
      identity:
        files:
          - path: context-profiles/coding/AGENTS.md
            maxChars: 2200
  harnessProfiles:
    codex: coding
    pi: coding
  defaultContextProfile: coding
```

## sessionStart

`hooks.sessionStart` controls the context returned by [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start).

| Key | Default | Range | Meaning |
|---|---|---|---|
| `recallLimit` | `50` | at least 1 | Most memories considered for injection. The number injected is usually smaller |
| `candidatePoolLimit` | `100` | at least `recallLimit` | How many scored candidates are kept for ranking |
| `includeIdentity` | `true` | | Read identity files and `AGENTS.md` into the startup context |
| `includeRecentContext` | `true` | | Include `MEMORY.md` working memory |
| `maxInjectTokens` | `12000` | at least 1 | Token budget for the assembled startup context |
| `sessionContinuityMaxEntries` | `15` | integer, at least 0 | Records rendered in the Session Continuity section |
| `sessionContinuityMaxTokens` | `3000` | at least 1 | Budget for the whole Session Continuity section |
| `sessionContinuityEntryMaxTokens` | `250` | at least 1 | Budget for each continuity record preview |

### How startup memories are selected

1. Signet scores the agent's recent and pinned memories, and adds graph traversal results when traversal is on.
2. Memories from the session's project come first. Within each group, higher scores come first.
3. Signet takes the first `recallLimit` memories and keeps those that fit in `maxInjectTokens`.
4. When the request includes a project, Signet adds a few more memories that match recurring terms in that project's recent transcripts.
5. Memories already delivered in the current context are removed, and the `sessionContinuity*` limits are applied.

Session continuity, active constraints, inherited sub-agent context, and recovery checkpoints get room first. Instructions, identity files, `MEMORY.md`, peer sessions, and status are truncated to fit the space left. See [Stable and dynamic context](/hooks/#stable-and-dynamic-context).

Identity files and their default budgets are described in [Workspace and identity](/configuration/workspace-identity/#identity-files).

## userPromptSubmit

`hooks.userPromptSubmit` controls [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit).

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | `false` turns off prompt-time recall. The turn is still recorded in the live transcript |
| `recallLimit` | `10` | | Maximum recall results requested |
| `maxInjectChars` | `500` without a `hooks` block | | Character budget for the injected block. Set it whenever you add a `hooks` block |
| `minScore` | `0.8` | 0–1 | Minimum recall score for a result to be injected |

Recall runs only when the prompt contains the name or an alias of an entity the agent knows. Results are added in rank order while they fit in `maxInjectChars`. `embedding.promptSubmitTimeoutMs` limits how long recall can take.

## preCompaction

`hooks.preCompaction` controls the instructions returned by [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction). Context profiles do not override it.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `summaryGuidelines` | built-in text | | Instructions placed in the summary prompt |
| `includeRecentMemories` | `true` | | Append recent memories to the prompt |
| `memoryLimit` | `5` | integer, 0–50 | How many recent memories to append |

## Context profiles

A context profile is a named set of overrides for one kind of harness, for example a lean profile for coding agents and a larger one for chat agents.

```yaml
hooks:
  contextProfiles:
    <profile>:
      sessionStart: { ... }      # any sessionStart key
      userPromptSubmit: { ... }  # any userPromptSubmit key
      identity:
        include: true
        files: [ ... ]
  harnessProfiles:
    <harness>: <profile>
  defaultContextProfile: <profile>
```

- `harnessProfiles` maps a harness name to a profile. Use the name the connector sends, such as `claude-code`, `codex`, `opencode`, `openclaw`, `pi`, or `hermes-agent`.
- `defaultContextProfile` is used for harnesses that have no mapping.
- A profile's `sessionStart` and `userPromptSubmit` keys override the base keys one at a time. Keys the profile does not set keep their base value.

### identity

`identity` replaces the files read into the startup context for that profile.

| Key | Meaning |
|---|---|
| `include` | `false` drops all identity and instruction files for the profile. `MEMORY.md` still follows `includeRecentContext` |
| `files` | Ordered list of files to read in place of the default identity files. `MEMORY.md` is included only if you list it |

Each `files` entry is either a path string or an object:

| Field | Meaning |
|---|---|
| `path` | Required. A `.md` path relative to the workspace |
| `maxTokens` | Token budget for this file |
| `maxChars` | Character budget, used when `maxTokens` is not set |
| `budget` | Character budget, used when neither `maxTokens` nor `maxChars` is set |
| `header` | Section heading. Defaults to the standard heading for known files, then `role`, then the file name |
| `role` | Fallback heading for files without a standard heading |
| `enabled` | `false` skips the entry |

Paths must stay inside the workspace and cannot contain `..`, dot-prefixed segments, or private workspace areas. Budgets must be positive. An entry without a budget is read in full. Invalid entries and missing files are skipped.

## signet context compile

`signet context compile` uses a model to turn the identity files into one short prompt file for a lean profile. Session start then reads that file like any other identity file.

```bash
signet context compile --profile coding --max-chars 2200
```

The command needs a running daemon. It uses the `memoryExtraction` workload from [Inference and routing](/configuration/inference-routing/#inferenceworkloads). It does not edit `agent.yaml`; add the output file to a profile's `identity.files` yourself.

| Flag | Default | Meaning |
|---|---|---|
| `--profile <name>` | `coding` | Profile name, used for the default output path |
| `--output <path>` | `context-profiles/<profile>/AGENTS.md` | Output path relative to the workspace. Must not be a symlink |
| `--max-chars <n>` | `2200` | Maximum characters, 1–20000 |
| `--sources <paths>` | `AGENTS.md,USER.md,IDENTITY.md,SOUL.md` | Comma-separated source files, relative to the workspace. Missing files are skipped |
| `--agent <agent>` | | Agent ID sent with the inference request |
| `--policy <policy>` | | Inference policy override |
| `--target <targetRef>` | | Explicit inference target |
| `--timeout <ms>` | `120000` | Inference timeout, 1–600000 ms |
| `--dry-run` | | Print the result without writing it |
| `--json` | | Print result metadata as JSON |

Source and output paths follow the same rules as identity file paths.

## Troubleshooting

### Prompts get more injected context than expected

When `agent.yaml` has a `hooks` block without `userPromptSubmit.maxInjectChars`, the budget is 4,000 characters instead of 500. Set `maxInjectChars` explicitly ([#2368](https://github.com/Signet-AI/signetai/issues/2368)).
