---
title: "Skills"
description: "Install, inspect, search, and remove agent skills, and how Signet indexes them."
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

## How Signet indexes skills

Installed skills are also procedural knowledge in Signet's knowledge model. The `SKILL.md` file and its frontmatter stay the source; the daemon derives an index from them.

When `pipelineV2.procedural.enabled` is true (the default) and the pipeline is not paused, the daemon reconciles each direct child directory of `$SIGNET_WORKSPACE/skills/` that contains a `SKILL.md` with parseable YAML frontmatter; a plain Markdown skill without frontmatter is skipped. Each indexed skill becomes a skill node for the `default` agent, with metadata from the frontmatter and, when an embedding is available, an embedding of the skill's name, description, and triggers. Reconciliation runs at startup, on a timer (`pipelineV2.procedural.reconcileIntervalMs`, default 60 seconds), and when a watcher sees a `SKILL.md` added, changed, or removed. Removing a skill removes its node and derived metadata.

If a skill's frontmatter changes while the daemon is not running and the skill has no stored embedding, the next startup scan treats it as unchanged and keeps the old metadata ([#2358](https://github.com/Signet-AI/signetai/issues/2358)).

Frontmatter is used as authored. The retired LLM enrichment settings (`pipelineV2.procedural.enrichOnInstall` and `enrichMinDescription`) are rejected by the daemon.

Skill invocations reported through `POST /api/hooks/skill-invocation` or found in captured transcripts update usage fields such as `use_count` and `last_used_at`. That is a usage ledger, not evidence that Signet chose the skill. Automatic skill retrieval and prompt injection are not a shipped workflow; a user or harness invokes skills. The dashboard's Skills page is a browser for installed skills, not a selector. See [Knowledge architecture](/knowledge-architecture/) for how source files relate to derived indexes.

Queued transcript captures, including noise sessions, scan local files and final or turn-boundary hook uploads for resolved skill calls. Writes run in bounded database-owner batches. Transient scan or write failures leave those jobs retryable; scans with a session identity and tool-use ID do not count an invocation twice. Session IDs with and without the `session:` prefix share one deduplication identity, including existing rows. Files larger than 50 MiB are skipped with a warning identifying the agent, session, and byte size. A deleted session is also a logged terminal skip, not a retryable scan failure. A local transcript file the daemon refuses to read (see the `transcriptPath` rules in the hooks API) is skipped the same way.

If the local transcript file disappears before a failed skill scan retries, the worker retries the whole capture and eventually marks its receipt `dead` when attempts run out. Previously committed conversation evidence remains, but skill usage counts can be incomplete.

Non-ending session-end calls (including `session.idle`, an omitted reason, and `clear`) never capture the transcript. Pre-compaction with an upload captures a turn-boundary snapshot without ending the session; its capture job also scans skills and retries transient failures. Without an upload, pre-compaction and non-ending session-end only refresh skill usage in the background after responding, from a local transcript path or, for pre-compaction with a request session key, from an inline transcript; an inline scan counts only records of that session. Without a request session key, path scans preserve the transcript records' own session identities under the resolved agent. Scans coalesce per agent, session, and transcript path into one scan and at most one pending refresh. Across all keys, one scan runs at a time and at most 32 keys are admitted; excess keys log a capacity warning without failing the hook. Pending refreshes keep their scheduling time for the deletion fence. Scans abort on daemon shutdown. Those scans have a 30-second deadline and the same deletion fence, log failures with agent, session and reason, and do not retry. A later hook or a final capture backed by a local file or staged upload rescans idempotently. Inline-only captures do not scan skills.

Deleting a session transcript removes its scan-derived invocation rows, including stored arguments and working directories, and reconciles usage counts and last-used timestamps. Invocations reported independently through the API and rows from other sessions or agents remain. The API rejects `origin: "scan"`; that provenance is reserved for the transcript scanner.

## Memory skills

Some installations include `remember` and `recall` skills. Where a harness exposes them, `/remember` and `/recall` correspond to the `signet remember` and `signet recall` commands, which call the daemon's memory API. Run `signet skill list` to see which skills your workspace actually has.

Use remember for durable facts, preferences, and decisions, especially ones the system might otherwise miss. Do not use it for transient task progress. Use recall when you need context that was not surfaced automatically. An aggregate recall (`--aggregate`) is saved as a memory unless you pass `--no-save-aggregate`. For syntax and options, see [Memory and search commands](/cli/memory-search/).
