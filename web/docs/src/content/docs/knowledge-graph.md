---
title: "Knowledge Graph"
description: "Reference for Signet's ontology objects, operations, traversal settings, and audit records."
---

The knowledge graph stores entities, aspects, claim values, links, proposals, and assertions for each agent. This page is the reference for those objects and the operations on them. For the model behind it, see [Knowledge Architecture](/knowledge-architecture/). For routes, parameters, and permissions, see the [knowledge and ontology API](/api/knowledge-ontology/).

## Objects

### Entities

An entity has a name, a type, an optional description, a mention count, and a status of `active` or `archived`. It can be pinned; entity lists show pinned entities first.

Types: `person`, `project`, `system`, `tool`, `concept`, `skill`, `task`, `source`, `artifact`, `agent`, `policy`, `action`, `workflow`, `event`, `object_type`, `interface`, `observation`, `claim_slot`, `claim_value`, and `unknown`.

Task entities also carry a task status, expiry, retention, and completion time.

### Aspects

An aspect is a named dimension of one entity. Its `weight` orders it during traversal. Aspect names are unique within an entity.

### Values

A value belongs to an aspect and is addressed by a group and a claim key:

```text
entity -> aspect -> group_key -> claim_key -> versions
```

- `kind`: `attribute`, `claim`, or `constraint`
- `status`: `active`, `superseded`, or `deleted`
- `confidence`, `importance`, version lineage, and source provenance

A missing `group_key` is treated as `general`. Versioning and replacement apply to one claim slot: the same aspect, kind, group, and claim key.

### Links

A link is a directed, typed edge between two entities, with a `strength`, a `confidence`, and an optional `reason`. A `related_to` link must have a reason. Signet keeps a history of link changes.

Types: `uses`, `requires`, `owned_by`, `owns`, `blocks`, `informs`, `maintains`, `implements`, `built`, `depends_on`, `related_to`, `learned_from`, `teaches`, `knows`, `assumes`, `supports_claim`, `authored_by`, `links_to`, `contains`, `contains_note`, `contradicts`, `supersedes`, `part_of`, `produced_artifact`, `precedes`, `follows`, `triggers`, `may_execute`, `requires_approval_from`, `impacts`, `produces`, and `consumes`.

### Proposals

A proposal records one operation with its payload, rationale, evidence, risk, actor, and result. Its status is `pending`, `applied`, `rejected`, or `failed`. Applied operations are recorded as proposals too, so this is also the audit log.

### Assertions

An assertion attributes a statement to a speaker without making it current truth.

- `predicate`: `claims`, `believes`, `observed`, `decided`, `prefers`, `denies`, or `questions`
- `status`: `active`, `archived`, or `superseded`
- `content`, `speaker`, `asserted_at`, `confidence`, `evidence`, and an optional linked claim value

Assertions have their own endpoints. The operations below do not apply to them.

### Contradictions

Signet records a contradiction when two active values in the same claim slot conflict in wording, such as a negation or a pair of opposites. The record is `active` while the conflict lasts, then `resolved`. It does not pick a winner or change either value.

## Ontology Operations

| Target | Operations |
|---|---|
| Entities | `create_entity`, `rename_entity`, `archive_entity`, `merge_entities` |
| Aspects | `create_aspect`, `rename_aspect`, `archive_aspect`, `merge_aspects` |
| Claim values | `add_claim_value`, `set_claim_value`, `supersede_claim_value`, `archive_claim_value`, `restore_claim_version` |
| Links | `create_link`, `update_link`, `archive_link` |
| Policies and interfaces | `create_policy`, `create_action_type`, `create_interface`, `attach_interface` |

Pins and [aliases](/api/knowledge-ontology/#entity-aliases) have their own API routes.

### Modes

- Dry run: return the result without changing the graph.
- Apply: change the graph and record an `applied` proposal.
- Propose: record a `pending` proposal and change nothing else.

Dry run and propose cannot be combined. A batch applies as a unit: one failure rolls back the whole batch. A dry-run batch reports failures per operation instead.

### Claim values

- `add_claim_value` adds an active value to a slot and keeps the other active values. If the same value is already active there, it returns that value.
- `set_claim_value` makes the new value current and marks the slot's other active values `superseded`. If an active value has newer evidence, the new value is stored as `superseded` instead.
- `supersede_claim_value` supersedes the values selected by `attribute_id` or `old_value`, and writes `new_value` as the replacement when you give one.

### Force and write caps

These operations return `409` unless the payload sets `force: true`:

- `set_claim_value` when the slot holds an active constraint;
- `archive_claim_value` on a constraint;
- `archive_aspect` when the aspect has active constraints;
- `archive_entity` on a pinned entity.

Two settings under `memory.pipelineV2.traversal` cap graph growth. An operation that would add an aspect or a new claim slot value past a cap returns `409`:

| Key | Default | Range | Caps |
|---|---|---|---|
| `maxWriteAspectsPerEntity` | 20 | 1–50 | Active aspects per entity |
| `maxWriteAttributesPerAspect` | 50 | 1–100 | Active values per aspect |

## Traversal

Traversal is how recall uses the graph. It starts from entities that match the current project, or otherwise the query, and adds pinned entities. From those it collects:

1. constraints;
2. memories linked to values in the highest-weighted aspects;
3. memories that mention the entities;
4. the same for entities one outgoing link away, strongest links first.

Recall blends the result with its other sources; see [How recall ranks candidates](/architecture/pipeline-storage/#how-recall-ranks-candidates).

### Configuration

Settings live under `memory.pipelineV2.traversal` in `agent.yaml`:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | Run traversal (also needs `graph.enabled`) |
| `primary` | `true` | | Use traversal as a primary recall candidate source |
| `maxAspectsPerEntity` | 20 | 1–100 | Aspects read per entity |
| `maxAttributesPerAspect` | 50 | 1–200 | Memories taken per aspect |
| `minDependencyStrength` | 0.3 | 0–1 | Minimum `confidence * strength` for a link to be followed |
| `minConfidence` | 0.5 | 0–1 | Minimum link confidence |
| `maxBranching` | 4 | 1–50 | Scales how many links traversal follows |
| `maxTraversalPaths` | 50 | 1–500 | Total memories collected |
| `timeoutMs` | 500 | 50–5000 | Deadline in milliseconds |
| `boostWeight` | 0.2 | 0–1 | Weight of traversal hits in recall scores |
| `constraintBudgetChars` | 1000 | 200–10000 | Character budget for constraints injected at session start |

## Aspect Weights and Maintenance

Maintenance can lower the weight of aspects that have not changed recently. This is off by default. It needs `graph.enabled` and these settings under `memory.pipelineV2.feedback`:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | Run graph feedback |
| `decayEnabled` | `false` | | Lower the weight of stale aspects |
| `decayRate` | 0 | 0–1 | Weight removed each time; set it above 0 for decay to have an effect |
| `staleDays` | 14 | 1–365 | Days without an update before an aspect is stale |
| `minAspectWeight` | 0.1 | 0–1 | Lowest weight decay can reach |

## CLI

`signet knowledge` reads the graph: `entities`, `entity`, `tree`, `aspects`, `groups`, `claims`, `attributes`, and `hygiene`. The hygiene report lists suspicious or duplicate entities and values with missing keys. It changes nothing.

`signet ontology` changes and inspects it:

- `entity`, `aspect`, `claim`, and `link` subcommands apply operations;
- `stream apply` applies a JSONL operation stream;
- `proposals`, `proposal`, `propose`, `apply`, `reject`, and `conflicts` work with the proposal queue;
- `assertions` and `assertion` manage assertions;
- `contradictions`, `claim-evidence`, `link-evidence`, and `explain-claim` read audit data;
- `extract` and `consolidate` build proposals from sources.

Operation commands accept `--dry-run`, `--propose`, `--actor`, `--reason`, and `--evidence-file`. Both command groups accept `--agent` and `--json`. Usage examples are next to each route in the [knowledge and ontology API](/api/knowledge-ontology/).

To explore the graph visually, use the dashboard's [Memory graph](/dashboard/#memory-graph).

## Agent Scope

Graph data belongs to one agent. Most knowledge routes use the requested `agent_id`, then the credential's agent, then `default`.

When [scopes are enforced](/auth/#roles-and-scopes), a credential restricted to one agent gets `403` when it requests another. Admin credentials can request any agent.
