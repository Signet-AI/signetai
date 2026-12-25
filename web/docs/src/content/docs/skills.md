---
title: "Skills"
description: "Install, inspect, search, and remove agent skills, and how Signet indexes them."
---

Skills are directories under `$SIGNET_WORKSPACE/skills/` with a `SKILL.md` instruction file. A harness can surface installed skills to an agent. A skill is only instructions: it does not grant commands or permissions.

## CLI commands

```bash
# List installed skills
signet skill list

# Search installed skills and GitHub
signet skill search browser

# Install a skill by name or from a repository
signet skill install owner/repository

# Print an installed SKILL.md
signet skill show browser-use

# Remove an installed skill
signet skill uninstall browser-use
```

Start the daemon before you install. Without it, the skill goes to a global skills folder, which may not be your workspace.

You can also browse installed skills on the dashboard's [Skills page](/dashboard/#skills).

## Write a skill

Create a directory in `$SIGNET_WORKSPACE/skills/` with a `SKILL.md`:

```text
$SIGNET_WORKSPACE/skills/
└── release-notes/
    └── SKILL.md
```

`SKILL.md` is Markdown with YAML frontmatter. Say when to use the skill, what inputs it expects, what it must not do, and how to check the result.

```markdown
---
name: release-notes
description: Draft release notes from merged pull requests.
version: 0.1.0
user_invocable: true
arg_hint: "<release range>"
---

# Release notes

Use when the caller asks for release-note drafting.
```

## Safety

Skills can contain untrusted instructions. Install only sources you trust, read a skill before you use it, and do not treat a skill as authorization to access secrets, alter accounts, or run destructive commands.

## How Signet indexes skills

The daemon indexes each installed skill that has YAML frontmatter as a node in the [knowledge graph](/knowledge-graph/). The `SKILL.md` file stays the source; removing the skill removes its node.

Indexing is on by default. These settings are under `memory.pipelineV2` in `agent.yaml`:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `procedural.enabled` | `true` | | Index installed skills |
| `procedural.reconcileIntervalMs` | `60000` | 10000–600000 | Time between checks for changed skills |

Signet also counts how often each skill is used, from session transcripts and [`POST /api/hooks/skill-invocation`](/api/sessions-hooks/). It does not choose skills for you: you or your harness invoke them. Deleting a session transcript also removes the usage recorded from it.

## Memory skills

Some installations include `remember` and `recall` skills. Where a harness exposes them, `/remember` and `/recall` do the same as `signet remember` and `signet recall`. Run `signet skill list` to see which skills your workspace has.

Use remember for durable facts, preferences, and decisions, not for transient task progress. Use recall when you need context that was not surfaced automatically. For options, see [Memory and search commands](/cli/memory-search/).
