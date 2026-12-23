---
title: "Knowledge commands"
description: "Reference for signet knowledge, ontology, dream, and context."
---

These commands browse and maintain the knowledge graph, run Dreaming, and compile context files. All of them except `ontology config` need a running local daemon. Except `dream status`, they do not work against a remote organization target. For what the graph is, see [Knowledge graph](/knowledge-graph/). For the HTTP routes behind these commands, see [Knowledge and ontology API](/api/knowledge-ontology/).

Most commands accept `--agent <name>` for the agent scope (default `default`) and `--json` for JSON output.

`knowledge` commands and `ontology` commands other than `config` check for a running daemon before they send a request. If the check fails, they print "Daemon is not running" and exit `5`. `dream` and `context compile` exit `1` when the daemon is down. When the daemon answers with an error, `ontology` commands exit `1`. See [Exit codes](/cli/environment/#daemon-not-running).

## `signet knowledge`

Read-only views of the graph. The path is entity, aspect, group, claim, attribute.

| Command | What it shows |
|---|---|
| `signet knowledge tree [entity]` | An outline from the entity down to claims. Without an entity it lists entities. |
| `signet knowledge entities` | Top-level entities. |
| `signet knowledge entity <name>` | One entity, resolved by name. |
| `signet knowledge aspects <entity>` | Aspects of an entity. |
| `signet knowledge groups <entity> <aspect>` | Groups under an aspect. |
| `signet knowledge claims <entity> <aspect> <group>` | Claim slots under a group. |
| `signet knowledge attributes <entity> <aspect> <group> <claim>` | Values under a claim. |
| `signet knowledge hygiene` | A report-only scan for graph problems. It changes nothing. |

| Option | Commands | Meaning |
|---|---|---|
| `--depth <n>` | `tree` | `1` aspects, `2` groups, `3` claims. |
| `--max-aspects`, `--max-groups`, `--max-claims`, `--max-total-claims <n>` | `tree` | Size limits. |
| `-q, --query <query>`, `--type <type>` | `entities` | Filter by name or type. |
| `--status <status>` | `attributes` | `active`, `superseded`, `deleted`, or `all`. |
| `--kind <kind>` | `attributes` | `attribute` or `constraint`. |
| `-l, --limit <n>`, `--offset <n>` | `entities`, `claims`, `attributes` | Paging. |
| `-l, --limit <n>` | `hygiene` | Rows per report section. |
| `--memory-limit <n>` | `hygiene` | Recent memories to scan. |

```bash
signet knowledge tree Nicholai --depth 2
signet knowledge attributes Nicholai food restaurants favorite_restaurant --status all
```

## `signet ontology`

Inspects and changes the operational ontology. Changes are audited. When a request carries a credential, the audit trail records that identity. Otherwise it records the name from `--actor` or `--created-by`.

### Read

| Command | What it shows |
|---|---|
| `signet ontology objects` | Objects (entities). Accepts `-q`, `--type`, `--limit`, `--offset`. |
| `signet ontology object <id-or-name> [--name]` | One object, by ID or, with `--name`, by name. |
| `signet ontology links <object-id> [--direction <d>]` | Links for an object. `--direction` is `incoming`, `outgoing`, or `both`. |
| `signet ontology claims <entity> <aspect> <group>` | Claim slots under a group. |
| `signet ontology claim versions <entity> <aspect> <group> <claim>` | Versions of a claim. Accepts `--kind`. |
| `signet ontology claim show <entity> <aspect> <group> <claim> --version <n>` | One claim version. Accepts `--kind`. |
| `signet ontology claim-evidence <entity> <aspect> <group> <claim>` | Evidence for applied claim values. Accepts `--kind`, `--status`, `--limit`, `--offset`. |
| `signet ontology explain-claim <entity> <aspect> <group> <claim>` | How a claim was derived. See the options below. |
| `signet ontology link-evidence <id>` | Evidence for an applied link. |
| `signet ontology conflicts` | Pending proposals that would set different values for the same claim. `--limit` caps the proposals scanned. |
| `signet ontology contradictions` | Recorded contradictions between claim values. `--status` is `active` (default), `resolved`, or `all`. |
| `signet ontology entity alias list <entity-id> [--status <s>]` | Aliases: `active`, `archived`, or `all`. |

`explain-claim` options: `--kind`, `--version-limit <n>`, `--premise-limit <n>`, `--reverse-limit <n>`, `--max-depth <n>` (0 to 3), and `--session-key <key>`, which fails if the trace leaves that session.

`contradictions` filters: `--entity`, `--entity-id`, `--aspect-id`, `--group`, `--claim`, `--source-id`, `--status`, `--limit`, `--offset`.

### Change

These commands apply a change right away. Each accepts the shared options below.

| Command | What it does |
|---|---|
| `signet ontology entity create <name> --type <type>` | Create an entity. `--type` is required. |
| `signet ontology entity rename <selector> <new-name>` | Rename an entity. The selector is an ID or exact name. |
| `signet ontology entity merge <target> <source...>` | Merge entities into the target. |
| `signet ontology entity archive <selector>` | Archive an entity. |
| `signet ontology aspect create <entity> <name>` | Create an aspect. |
| `signet ontology aspect rename <entity> <selector> <new-name>` | Rename an aspect. |
| `signet ontology aspect archive <entity> <selector>` | Archive an aspect. |
| `signet ontology aspect merge <entity> <target> <source...>` | Move source aspects' values into the target and archive the sources. The `--new-name <name>` option is accepted but currently ignored ([#2412](https://github.com/Signet-AI/signetai/issues/2412)); rename the target afterward with `aspect rename`. |
| `signet ontology claim set <entity> <aspect> <group> <claim> --value <text> [--kind <k>]` | Set a claim's current value. |
| `signet ontology claim archive --attribute-id <id>` | Archive a claim value. |
| `signet ontology claim restore --attribute-id <id>` | Restore a claim version. |
| `signet ontology link create <source> <type> <target>` | Create a link. Accepts `--source-type`, `--target-type`, `--strength`, `--confidence`. |
| `signet ontology link update <id>` | Change `--type`, `--strength`, or `--confidence`. |
| `signet ontology link archive <id>` | Archive a link. |
| `signet ontology stream apply <path>` | Apply a JSONL file of operations, one JSON object per line. Use `-` for stdin. |

Shared options:

| Option | Default | Meaning |
|---|---|---|
| `--dry-run` | off | Validate and preview. Writes nothing. |
| `--propose` | off | Create a pending proposal instead of applying. Use it for large refactors you want to review. Cannot be combined with `--dry-run`. |
| `--actor <name>` | `operator` | Audit name when the request has no credential. |
| `--reason <text>` | | Reason recorded in the audit trail. |
| `--evidence-file <path>` | | JSON evidence, one object or an array. |

`stream apply` accepts `--dry-run`, `--propose`, `--actor`, `--agent`, and `--json`.

Aliases have their own commands:

```bash
signet ontology entity alias add <entity-id> <alias> [--confidence <0..1>] [--source <label>]
signet ontology entity alias archive <entity-id> <alias-id>
```

### Proposals

Proposals are changes waiting for review.

| Command | What it does |
|---|---|
| `signet ontology proposals` | List proposals. Filter with `--status` (`pending`, `applied`, `rejected`, `failed`) and `--operation`. |
| `signet ontology proposal <id>` | Show one proposal. |
| `signet ontology evidence <id>` | Show a proposal's evidence. |
| `signet ontology apply <id>` | Apply a pending proposal. |
| `signet ontology reject <id> [--reason <text>]` | Reject it. |
| `signet ontology propose --operation <op> --payload-file <path>` | Create a proposal from a JSON object. Also accepts `--confidence`, `--rationale`, `--risk`, and the evidence options below. |
| `signet ontology import-proposals --file <path>` | Import proposals from a JSON array, `{ "proposals": [...] }`, or `extract` output. The `--source-*` options set default evidence. |
| `signet ontology entity merge-plan <target> <source...>` | Preview a merge. `--propose` saves it as a proposal; `--force` allows pinned or mixed-type sources. Also accepts `--rationale` and `--evidence-file`. |
| `signet ontology repair --duplicates` | Find entities with the same canonical name. `--limit` caps the results. `--write-proposals` saves merge proposals and cannot be combined with `--dry-run`. `--orphans` is reserved: it adds nothing to `--duplicates`, and on its own the command exits `1`. |

Evidence options: `--evidence-file <path>` (JSON, one object or an array), `--source-kind`, `--source-id`, `--source-path`, and `--source-root`.

`apply` and `reject` accept `--actor <name>` (default `operator`). `import-proposals`, `merge-plan`, and `repair` accept `--created-by <name>`, which defaults to `operator`, `ontology-merge-plan`, and `ontology-repair`.

### Extract and consolidate

| Command | What it does |
|---|---|
| `signet ontology extract --from <source>` | Find candidate changes in `transcript:<id>`, `artifact:<path>`, or `source:<path>`. |
| `signet ontology consolidate` | Combine pending proposals into fewer, higher-confidence ones. `--proposals` picks the status to read (default `pending`). |

Both only preview unless you pass `--write-proposals`, which saves the results as pending proposals even when you also pass `--dry-run` ([#2562](https://github.com/Signet-AI/signetai/issues/2562)). `extract --write-assertions` is always refused ([#2563](https://github.com/Signet-AI/signetai/issues/2563)). `--use-provider` uses the configured extraction model; set `--provider-timeout-ms` and `--provider-max-tokens` to bound it. `extract --limit` caps the candidates returned; `consolidate --limit` caps the proposals read. `--created-by` defaults to `ontology-extract` or `ontology-consolidate`.

### Assertions

Assertions record who said or believed what, with a source.

| Command | What it does |
|---|---|
| `signet ontology assertions` | List assertions. Filters: `--entity`, `--entity-id`, `--predicate`, `--status` (default `active`), `--speaker`, `--source-kind`, `--source-id`, `--query`, `--limit`. |
| `signet ontology assertion show <id>` | Show one. |
| `signet ontology assertion create` | Create one. Needs `--entity` or `--entity-id`, `--predicate`, and `--content`. |
| `signet ontology assertion link-claim <id> --attribute-id <id>` | Link it to an applied claim value. |
| `signet ontology assertion archive <id> [--reason <text>]` | Archive it. |
| `signet ontology assertion supersede <id> --content <text>` | Replace it with a newer assertion. `--content` is required. |
| `signet ontology assertion import --file <path>` | Import from a JSON array or `{ "assertions": [...] }`. |

`--predicate` is one of `claims`, `believes`, `observed`, `decided`, `prefers`, `denies`, `questions`. Other options:

| Option | Commands | Meaning |
|---|---|---|
| `--speaker <name>` | `create`, `supersede` | Who said it. |
| `--asserted-at <iso>` | `create`, `supersede` | When it was said. |
| `--confidence <n>` | `create`, `supersede` | Confidence in the assertion. |
| `--predicate <predicate>` | `supersede` | New predicate. |
| `--claim-attribute-id <id>` | `create` | Applied claim value this assertion supports. |
| `--evidence-file`, `--source-kind`, `--source-id`, `--source-path`, `--source-root` | `create`, `supersede` | Evidence, as for [proposals](#proposals). |
| `--observer <name>` | `assertions`, `show`, `create` | Must equal `--agent` for now. |
| `--created-by <name>` | `create`, `supersede`, `import` | Audit name when the request has no credential. Default `operator`. |
| `--actor <name>` | `archive` | Audit name when the request has no credential. Default `operator`. |

### Pipeline and config

| Command | What it shows |
|---|---|
| `signet ontology pipeline status` | Graph-related pipeline state from the daemon. |
| `signet ontology pipeline config` | Graph-related pipeline settings. |
| `signet ontology pipeline explain` | What can currently write to the graph, and whether automatic writes are blocked. |
| `signet ontology config show`, `validate`, `explain` | A fixed description of how ontology changes are applied. They do not read any file or contact the daemon. |

## `signet dream`

Runs and inspects Dreaming, the background pass that turns sessions and memories into knowledge. See [Pipeline](/pipeline/).

| Command | What it does |
|---|---|
| `signet dream status [--json]` | Worker state and recent passes. Exits `1` if the daemon is unreachable. |
| `signet dream trigger` | Start a pass and wait for its result. |
| `signet dream attach [--pass-id <id>]` | Watch a running pass live. Needs an interactive terminal. Ctrl+V inspects event data; Ctrl+C detaches. |
| `signet dream capabilities [--json]` | List the tools a Dreaming pass can call. |
| `signet dream tool <capability> --input <json>` | Call one of those tools. Accepts `--agent` and `--pass-id` (required by `runbook_write`). |

`trigger` options:

| Option | Default | Meaning |
|---|---|---|
| `--compact` | off | Run a compaction pass (full graph cleanup) instead of an incremental one. |
| `--wait-secs <seconds>` | `720` | How long to wait for the result. |

`trigger` prints the mutations applied, skipped, and failed. It exits `1` when the pass fails. If the pass is still running when the wait ends, it says so and exits `0`; check `signet dream status`.

`attach` picks the active pass. With more than one active pass, pass `--pass-id`.

## `signet context compile`

Uses your inference setup to condense identity files into one short prompt file.

```bash
signet context compile
signet context compile --profile review --max-chars 1500 --dry-run
```

| Option | Default | Meaning |
|---|---|---|
| `--profile <name>` | `coding` | Profile name. |
| `--output <path>` | `context-profiles/<profile>/AGENTS.md` | Output path inside the workspace. It cannot be a symlink or leave the workspace. |
| `--max-chars <n>` | `2200` | Longest output. At most 20000. |
| `--sources <paths>` | `AGENTS.md,USER.md,IDENTITY.md,SOUL.md` | Comma-separated source files. |
| `--agent <agent>`, `--policy <policy>`, `--target <targetRef>` | | Inference routing. See [`signet route`](/cli/operations/#signet-route). |
| `--timeout <ms>` | `120000` | Inference timeout. At most 600000. |
| `--dry-run` | off | Print the prompt without writing it. |
| `--json` | off | Print metadata as JSON. |

It exits `1` when no source file exists or inference fails. See [Hooks configuration](/configuration/hooks/) for how harnesses load these profiles.
