---
title: "Knowledge Graph"
description: "Reference for Signet's ontology objects, operations, traversal settings, and audit records."
---

This page lists what the knowledge graph stores, the operations that change it, and its settings. For the model behind it, see [Knowledge Architecture](/knowledge-architecture/). For routes, see the [knowledge and ontology API](/api/knowledge-ontology/). For commands, see [`signet knowledge` and `signet ontology`](/cli/knowledge/). To explore the graph visually, use the dashboard's [Memory graph](/dashboard/#memory-graph).

## Objects

### Entities

An entity has a name, a type, an optional description, and a status of `active` or `archived`. Pinned entities are listed first and are starting points for graph traversal at session start.

Types: `person`, `project`, `system`, `tool`, `concept`, `skill`, `task`, `source`, `artifact`, `agent`, `policy`, `action`, `workflow`, `event`, `object_type`, `interface`, `observation`, `claim_slot`, `claim_value`, and `unknown`.

### Aspects

An aspect is a named dimension of one entity. Its `weight` orders it during traversal.

### Values

A value belongs to an aspect and is addressed by a group and a claim key:

```text
entity -> aspect -> group_key -> claim_key -> versions
```

- `kind`: `attribute`, `claim`, or `constraint`
- `status`: `active`, `superseded`, or `deleted`
- `confidence`, `importance`, version history, and source provenance

A missing `group_key` is treated as `general`. Values with the same aspect, kind, group, and claim key share one claim slot.

### Links

A link is a directed, typed edge between two entities, with a `strength`, a `confidence`, and an optional `reason`. A `related_to` link must have a reason. Set `confidence` when you create a link: recall follows only links that meet the [traversal minimums](#configuration).

Types: `uses`, `requires`, `owned_by`, `owns`, `blocks`, `informs`, `maintains`, `implements`, `built`, `depends_on`, `related_to`, `learned_from`, `teaches`, `knows`, `assumes`, `supports_claim`, `authored_by`, `links_to`, `contains`, `contains_note`, `contradicts`, `supersedes`, `part_of`, `produced_artifact`, `precedes`, `follows`, `triggers`, `may_execute`, `requires_approval_from`, `impacts`, `produces`, and `consumes`.

### Proposals

A proposal records one operation with its payload, rationale, evidence, risk, actor, and result. Its status is `pending`, `applied`, `rejected`, or `failed`. Applied operations are recorded as proposals too, so this is also the audit log.

### Assertions

An assertion attributes a statement to a speaker without making it current truth. Assertions have their own [routes](/api/knowledge-ontology/#get-apiontologyassertions); the operations below do not create or edit them.

- `predicate`: `claims`, `believes`, `observed`, `decided`, `prefers`, `denies`, or `questions`
- `status`: `active`, `archived`, or `superseded`
- `content`, `speaker`, `asserted_at`, `confidence`, `evidence`, and an optional linked claim value

### Contradictions

Signet records a contradiction when the wording of two active values with the same aspect, group, and claim key conflicts, such as a negation or a pair of opposites. Constraints are not checked. The record is `active` while the conflict lasts, then `resolved`.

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

A batch applies as a unit: one failure rolls back the whole batch.

### Claim values

- `add_claim_value` adds an active value to a slot and keeps the others.
- `set_claim_value` makes the new value current and marks the slot's other active values `superseded`. If an active value has newer evidence, the new value is stored as `superseded` instead.
- `supersede_claim_value` supersedes the value selected by `attribute_id` or `old_value`, and writes `new_value` as the replacement when you give one.

### Force and write caps

These operations return `409` unless the payload sets `force: true`:

- `set_claim_value` when it would replace an active constraint;
- `archive_claim_value` on a constraint;
- `archive_aspect` when the aspect has active constraints;
- `archive_entity` on a pinned entity;
- `merge_entities` when a source is pinned or its type differs from the target's.

Two settings under `memory.pipelineV2.traversal` limit graph growth. `create_aspect` and `add_claim_value` return `409` instead of going past them:

| Key | Default | Range | Limits |
|---|---|---|---|
| `maxWriteAspectsPerEntity` | 20 | 1–50 | Active aspects per entity |
| `maxWriteAttributesPerAspect` | 50 | 1–100 | Active values per aspect |

## Traversal

Traversal is how recall uses the graph. A search starts from the entities the query names. Session start uses pinned entities and those that match the current project. From there, traversal collects:

1. memories behind values in the highest-weighted aspects;
2. memories that mention the entities;
3. the same for entities one outgoing link away, strongest links first.

It does not follow archived links or links to archived entities. Session start also adds the constraints it finds to the agent's context.

For how the results are ranked, see [How recall ranks candidates](/architecture/pipeline-storage/#how-recall-ranks-candidates).

### Configuration

Settings live under `memory.pipelineV2.traversal` in `agent.yaml`:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | Run traversal (also needs `graph.enabled`) |
| `primary` | `true` | | Rank traversal results alongside keyword and vector results. When `false`, blend them in afterward |
| `maxAspectsPerEntity` | 20 | 1–100 | Aspects read per entity |
| `maxAttributesPerAspect` | 50 | 1–200 | Memories taken per aspect |
| `minDependencyStrength` | 0.3 | 0–1 | Minimum `confidence * strength` for a link to be followed |
| `minConfidence` | 0.5 | 0–1 | Minimum link confidence |
| `maxBranching` | 4 | 1–50 | Links followed from each starting entity |
| `maxTraversalPaths` | 50 | 1–500 | Total memories collected |
| `timeoutMs` | 500 | 50–5000 | Deadline in milliseconds |
| `boostWeight` | 0.2 | 0–1 | Weight of traversal results when `primary` is `false` |
| `constraintBudgetChars` | 1000 | 200–10000 | Character budget for constraints added at session start |

## Aspect Weights and Maintenance

[Rating recalled memories](/api/memory/recall-search/#post-apimemoryfeedback) raises or lowers the weight of the aspects behind them. Maintenance can also lower the weight of aspects that have not changed recently. This decay is off by default and needs `graph.enabled`.

Settings live under `memory.pipelineV2.feedback`:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | `true` | | Accept memory ratings sent through hooks, and allow decay |
| `maxAspectWeight` | 1 | 0–1 | Highest weight a rating can set |
| `minAspectWeight` | 0.1 | 0–1 | Lowest weight a rating or decay can set |
| `decayEnabled` | `false` | | Lower the weight of stale aspects |
| `decayRate` | 0 | 0–1 | Weight removed each time; set it above 0 for decay to have an effect |
| `staleDays` | 14 | 1–365 | Days without an update before an aspect is stale |

## Agent Scope

Each agent has its own graph. Sharing memories between agents does not merge their graphs, though the dashboard can show several agents' graphs together.

When [scopes are enforced](/auth/#roles-and-scopes), a credential restricted to one agent gets `403` when it requests another. Admin credentials can request any agent. For how a request selects its agent, see [Agent selection](/api/knowledge-ontology/#agent-selection).
