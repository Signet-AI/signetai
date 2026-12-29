---
title: "Skills"
description: "Install, inspect, search, and remove agent skills, and how Signet indexes them."
---

Skills are directories under `$SIGNET_WORKSPACE/skills/` with a `SKILL.md` instruction file. A harness can surface installed skills to an agent.

## CLI commands

```bash
# List installed skills
signet skill list

# Search installed skills and the skills catalog (needs the daemon)
signet skill search browser

# Install skills from a GitHub repository
signet skill install owner/repository

# Print an installed SKILL.md
signet skill show browser-use

# Remove an installed skill
signet skill uninstall browser-use
```

`signet skill install` needs the running daemon. Skills go into the `skills/` folder of the workspace the daemon uses, and the command prints each skill's path. If a skill in the repository has the name of an installed skill, nothing is installed. Remove that skill first, or install one skill with `owner/repository@skill`. To update a skill, remove it with `signet skill uninstall <name>`, then install it again.

Earlier versions installed GitHub skills into the global `~/.agents/skills/` folder. Those skills stay there; Signet does not move or delete them. If your workspace is elsewhere, install them again or copy them into its `skills/` folder. Rename a folder first if its name starts with a dot or contains `..`; Signet ignores such names.

Some connectors link your workspace skills into the harness. After you add a skill, run `signet sync` to update the links.

You can also browse installed skills on the dashboard's [Skills page](/dashboard/#skills).

## Write a skill

Create a directory in `$SIGNET_WORKSPACE/skills/` with a `SKILL.md`:

```text
$SIGNET_WORKSPACE/skills/
└── release-notes/
    └── SKILL.md
```

`SKILL.md` is Markdown with YAML frontmatter. Give `name` the same value as the directory. Say when to use the skill, what inputs it expects, what it must not do, and how to check the result.

```markdown
---
name: release-notes
description: Draft release notes from merged pull requests.
version: 0.1.0
---

# Release notes

Use when the caller asks for release-note drafting.
```

Signet comes with the `dreaming` and `onboarding` skills. `signet sync` and updates overwrite them, so put your changes in a skill with another name.

## Safety

Skills can contain untrusted instructions. Install only sources you trust, read a skill before you use it, and do not treat a skill as authorization to access secrets, alter accounts, or run destructive commands.

## How Signet indexes skills

The daemon indexes each installed skill that has YAML frontmatter as a node in the [knowledge graph](/knowledge-graph/).

Indexing is on by default. These settings are under `memory.pipelineV2` in `agent.yaml`:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `procedural.enabled` | `true` | | Index installed skills |
| `procedural.reconcileIntervalMs` | `60000` | 10000–600000 | Milliseconds between checks for added and removed skills |
