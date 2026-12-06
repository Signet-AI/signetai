---
title: "Hooks and context injection"
description: "Reference for the hooks block in agent.yaml: session-start, prompt-submit, and pre-compaction budgets, context profiles, and signet context compile."
---

The `hooks` block in `agent.yaml` sets how much context Signet adds when a [harness](/harnesses/) calls a lifecycle hook. For what each hook does and when it runs, see [Hooks](/hooks/).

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

## How the block loads

- On every hook request, the daemon reads `hooks` from the first file that exists among `agent.yaml`, `AGENT.yaml`, and `config.yaml` in the workspace. A change applies to the next hook call without a restart.
- Numbers may be written as numeric strings, and booleans as `"true"` or `"false"`. A value of the wrong type is ignored, and the default applies.
- An unknown key directly under `hooks` logs a warning. Unknown keys inside `sessionStart`, `userPromptSubmit`, or `preCompaction` are ignored without a warning.
- `hooks.sessionStart.query` and `hooks.preCompaction.maxSummaryChars` are parsed but have no effect ([#2369](https://github.com/Signet-AI/signetai/issues/2369)).

## sessionStart

`hooks.sessionStart` controls the context returned by [`POST /api/hooks/session-start`](/api/sessions-hooks/#post-apihookssession-start).

| Key | Default | Range | Meaning |
|---|---|---|---|
| `recallLimit` | `50` | at least 1 | How many top-ranked candidates go to token-budget selection |
| `candidatePoolLimit` | `100` | raised to at least `recallLimit` | How many scored candidates are kept for ranking |
| `includeIdentity` | `true` | | Read identity files and `AGENTS.md` into the startup context |
| `includeRecentContext` | `true` | | Include `MEMORY.md` working memory |
| `recencyBias` | `0.7` | | Parsed, but session-start ranking does not use it ([#2347](https://github.com/Signet-AI/signetai/issues/2347)) |
| `maxInjectTokens` | `12000` | values ≤ 0 become 1 | Token budget for the assembled payload before envelope framing; notices appended afterwards can push the final `inject` past it ([#2348](https://github.com/Signet-AI/signetai/issues/2348)) |
| `sessionContinuityMaxEntries` | `15` | truncated to an integer, at least 0 | Records rendered in the Session Continuity section |
| `sessionContinuityMaxTokens` | `3000` | at least 1 | Budget for the whole Session Continuity section |
| `sessionContinuityEntryMaxTokens` | `250` | at least 1 | Budget for each continuity record preview |

`maxInjectChars` is a deprecated session-start key. When `maxInjectTokens` is not set, Signet uses `maxInjectChars / 4` (rounded) as the token budget and logs a warning.

### How startup memories are selected

1. **Pool.** Signet reads the `3 × candidatePoolLimit` most recently created memories in the agent's scope. It keeps those with an effective score above 0.2, plus pinned memories, sorts them, and keeps the first `candidatePoolLimit`. Older memories outside that window are not in this initial pool, though graph traversal (step 2) can still add them.
2. **Ranking.** Candidates whose project matches the session's project come first. Within each group, candidates are ordered by effective score. When graph traversal is enabled, traversal results join the pool before the cut.
3. **Selection.** Signet takes the first `recallLimit` ranked candidates. It keeps them in order while their estimated tokens fit within `maxInjectTokens`, and stops at the first one that does not fit.
4. **Predicted context.** When the request includes a project, Signet adds up to 10 more memories from that project (600 characters in total). It finds them by matching terms that recur in that project's recent completed transcripts. Without a project, this step is skipped.
5. **Rendering.** Memories already delivered in the current context epoch are removed. The `sessionContinuity*` limits then decide how many records render and how long each preview is.

So `recallLimit` is not the number of memories injected. It caps the ranked list before budgeting. The number that reaches the agent is usually smaller and is bounded by `maxInjectTokens` and the continuity limits.

### Budget order

Signet sets aside room for Session Continuity, active constraints, inherited sub-agent context, and recovery checkpoints first. The other dynamic sections, such as agent instructions, identity files, `MEMORY.md`, peer sessions, and status, are truncated to fit the space left. If the continuity section still does not fit in `maxInjectTokens`, it is dropped. See [Stable and dynamic context](/hooks/#stable-and-dynamic-context) for how the payload is split.

`includeIdentity` has no effect when `identity.mode` is `off`. Identity files and their default budgets are described in [Workspace and identity](/configuration/workspace-identity/).

## userPromptSubmit

`hooks.userPromptSubmit` controls [`POST /api/hooks/user-prompt-submit`](/api/sessions-hooks/#post-apihooksuser-prompt-submit).

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | `false` turns off prompt-time recall. The turn is still recorded in the live transcript |
| `recallLimit` | `10` | | Maximum recall results requested after an entity hit |
| `maxInjectChars` | `500` (see below) | | Character budget for the rendered block, including its envelope |
| `minScore` | `0.8` | clamped to 0–1 | Minimum recall score for a result to be injected |

The `500` default applies only when the config file has no `hooks` block. If a `hooks` block exists and neither it nor the active [context profile](#context-profiles) sets `userPromptSubmit.maxInjectChars`, the budget is `memory.pipelineV2.guardrails.contextBudgetChars`, which defaults to `4000`. Any `hooks` setting switches the default, even an unrelated one such as `hooks.sessionStart.recallLimit` ([#2368](https://github.com/Signet-AI/signetai/issues/2368)). Set `maxInjectChars` explicitly to get a predictable budget.

Recall runs only after a direct entity hit, meaning the prompt contains the name or an alias of an entity the agent knows. Low-signal prompts skip the entity check. Results below `minScore` and model-written recall summaries are dropped. Each remaining result is added in rank order if the rendered block still fits within `maxInjectChars`; a result that does not fit is skipped. The recall deadline is `embedding.promptSubmitTimeoutMs`. When the request's credential is scoped to a project, recall is limited to that project.

## preCompaction

`hooks.preCompaction` controls the instructions returned by [`POST /api/hooks/pre-compaction`](/api/sessions-hooks/#post-apihookspre-compaction). Context profiles do not override it.

| Key | Default | Range | Meaning |
|---|---|---|---|
| `summaryGuidelines` | built-in text | | Instructions placed in the summary prompt. An empty value uses the built-in text |
| `includeRecentMemories` | `true` | | Append recent memories to the prompt |
| `memoryLimit` | `5` | truncated to an integer, 0–50 | How many recent memories to append |

Recent memories for this prompt are ranked by a fixed mix of 10% importance and 90% recency. `recencyBias` does not change it.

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

- `harnessProfiles` maps a harness name to a profile. Names are matched case-insensitively against the `harness` value the connector sends, such as `claude-code`, `codex`, `opencode`, `openclaw`, `pi`, or `hermes-agent`.
- `defaultContextProfile` is used for harnesses that have no mapping.
- If a mapping names a profile that does not exist, Signet logs a warning and uses the base `hooks` settings.
- A profile's `sessionStart` and `userPromptSubmit` keys override the base keys one at a time. Keys the profile does not set keep their base value.

### identity

`identity` replaces the files read into the startup context for that profile.

| Key | Meaning |
|---|---|
| `include` | `false` drops all identity and instruction files for the profile. `MEMORY.md` still follows `includeRecentContext` |
| `files` | Ordered list of files to read in place of the default identity files |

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

`files` can also be a map of path to token budget, such as `{ "AGENTS.md": 1500 }`.

Rules for entries:

- Paths must be relative, end in `.md`, contain no `..` or dot-prefixed segments, stay inside the workspace after symlinks are resolved, and not point into private workspace areas. Other entries are skipped.
- A zero or negative budget drops the entry. An entry without a budget is read in full.
- Missing or empty files are skipped.

When a profile sets `identity.files`, `MEMORY.md` is included only if it is in the list, and `includeRecentContext` is ignored. A listed `MEMORY.md` that Signet generated is withheld if the daemon cannot confirm it is current. A hand-written `MEMORY.md` is injected as written; this check does not apply to it. This rule needs identity injection to be on. When `includeIdentity` or the profile's `identity.include` is `false`, `includeRecentContext` decides again, so set it to `false` too if `MEMORY.md` must stay out.

## signet context compile

`signet context compile` turns the canonical identity files into one short prompt file for a lean profile. Session start then reads that file like any other identity file. No model runs at session start.

```bash
signet context compile --profile coding --max-chars 2200
```

The command:

1. Reads the source files from the workspace. Missing sources are skipped. It fails if none exist.
2. Sends a synthesis prompt to the running daemon's [`POST /api/inference/execute`](/api/inference/) with operation `session_synthesis`. That operation uses the `inference.workloads.memoryExtraction` route, or `inference.workloads.default` when no extraction route is set. See [Inference routing](/configuration/inference-routing/).
3. Strips a surrounding code fence, collapses extra blank lines, and cuts the text at `--max-chars` if needed.
4. Writes the result to the output path. It does not edit `agent.yaml`. Add the file to a profile's `identity.files` yourself.

| Flag | Default | Meaning |
|---|---|---|
| `--profile <name>` | `coding` | Profile name, used for the default output path |
| `--output <path>` | `context-profiles/<profile>/AGENTS.md` | Output path relative to the workspace. Must not be a symlink |
| `--max-chars <n>` | `2200` | Maximum characters, 1–20000 |
| `--sources <paths>` | `AGENTS.md,USER.md,IDENTITY.md,SOUL.md` | Comma-separated source files, relative to the workspace |
| `--agent <agent>` | | Agent ID sent with the inference request |
| `--policy <policy>` | | Inference policy override |
| `--target <targetRef>` | | Explicit inference target |
| `--timeout <ms>` | `120000` | Inference timeout, 1–600000 ms |
| `--dry-run` | | Print the result without writing it |
| `--json` | | Print result metadata as JSON |

Source and output paths follow the same rules as identity file paths. The command exits with status 1 when a flag is out of range, a path is unsafe, no source exists, or inference fails.
