---
title: "Skills"
description: "Install, inspect, search, and remove agent skills."
---

Skills are directories under `$SIGNET_WORKSPACE/skills/` with a `SKILL.md` instruction file. A harness can surface installed skills to an agent, but the skill remains instructions: it does not grant commands or permissions by itself.

## CLI commands

The current `signet skill` command set is intentionally small:

```bash
# List installed skills
signet skill list

# Search installed skills and GitHub
signet skill search browser

# Install a registry entry or an owner/repository reference
signet skill install owner/repository

# Print an installed SKILL.md
signet skill show browser-use

# Remove an installed skill
signet skill uninstall browser-use
# `remove` is an alias for `uninstall`
```

`info`, `update`, `create`, and `publish` are not registered Signet CLI commands. Create or edit a local skill directory with your normal editor and publish it through the registry or repository workflow that owns it, rather than treating those retired commands as supported Signet behavior.

## Install and search behavior

When the daemon is running, list, show, install, and uninstall go through its skills API. When it isn't, the CLI lists and shows local skill directories, removes them directly, and installs by running the `skills` package runner with `--global`. That runner installs to its own global skills folder, which is not your workspace if you set a custom `SIGNET_WORKSPACE`.

`signet skill search` matches installed skills by name and description, then searches public GitHub repositories for agent skills, sorted by stars. It does not use the daemon's skills catalog, even though its help text says "skills.sh registry" ([#2336](https://github.com/Signet-AI/signetai/issues/2336)). Search results are discovery aids: read the source before installing an unfamiliar skill.

The dashboard's Skills page lists installed skills and shows each `SKILL.md`; it does not install or remove them.

```text
$SIGNET_WORKSPACE/skills/
└── release-notes/
    └── SKILL.md
```

## SKILL.md shape

A skill is ordinary Markdown with optional YAML frontmatter. Keep the frontmatter truthful and the body specific about when to use the skill, expected inputs, boundaries, and verification.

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

Skills can contain untrusted instructions. Install only sources you trust, review a skill before use, and do not treat a skill as authorization to access secrets, alter accounts, or run destructive commands.

For memory-specific skills, see [Memory skills](/memory-skills/).
