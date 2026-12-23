---
title: "Knowledge and ontology API"
description: "Knowledge navigation, ontology proposal, reflection, Dreaming, and checkpoint endpoints."
---

Knowledge navigation, ontology proposal, reflection, Dreaming, and checkpoint
endpoints. For what the graph is, see [Knowledge graph](/knowledge-graph/). For
the matching CLI, see [`signet knowledge`](/cli/knowledge/#signet-knowledge).

[Back to HTTP API overview](/api/).

## Agent selection

Every route on this page works on one agent's graph. How the agent is chosen
depends on the route group.

**Read routes** (`GET /api/knowledge/*`, `GET /api/ontology/*`,
`GET /api/reflections*`, `GET /api/checkpoints*`, and
`POST /api/knowledge/expand`) use the first of:

1. `agent_id` or `agentId` query parameter
2. `x-signet-agent-id` header
3. the agent in a session key of the form `agent:<id>:...`, from the
   `sessionKey` or `session_key` query parameter or the `x-signet-session-key`
   header
4. the credential's scoped agent
5. the daemon's configured agent (`SIGNET_AGENT_ID`, or `default`)

A credential scoped to one agent that names another gets `403`. In an
organization, selectors that name different agents return `400` with
`reason: "agent_conflict"` instead of applying this order.

**Ontology, pin, and reflection write routes** use the `agent_id` query
parameter (ontology routes also accept `agent_id` in the JSON body, except
alias create and delete ([#2454](https://github.com/Signet-AI/signetai/issues/2454)); reflection routes read `agentId` from
the query), then the credential's
scoped agent, then `default`. They do not fall back to `SIGNET_AGENT_ID`
([#2438](https://github.com/Signet-AI/signetai/issues/2438)).

**Dreaming routes** (`/api/dream/*`) read the agent from `agentId` or
`agent_id` in the JSON body or query, or `x-signet-agent-id`, then the
credential's scoped agent, then the daemon's configured agent. On the read
routes and `POST /api/dream/operations`, two different values among those
sources return `400`.

In a claimed organization, a request without an agent uses the credential's
bound or default agent. A request that conflicts with the credential's agent
binding returns `400` or `403`.

`agent_id=all` is accepted by the read routes only outside organization mode
and requires `admin` permission. In organization mode it returns `403`, except
on `GET /api/knowledge/constellation`, which handles it separately.
Checkpoint routes return `400` for `all`. Knowledge navigation and ontology
reads resolve `all` to the `default` agent, so name an agent to read another
agent's graph.

## Knowledge graph navigation

The navigation routes read the graph as a hierarchy:

```text
Entity -> Aspect -> Group -> ClaimKey -> Attributes
```

Entities and aspects are addressed by name. Names are matched after
normalization. Attributes without a `group_key` are listed under the group
`general`.

All navigation routes return `404` with `{ "error": ... }` when the named
entity (or aspect) is not found, and `400` when a required parameter is
missing.

### GET /api/knowledge/navigation/entities

List active entities with structural counts. Same handler as
[`GET /api/knowledge/entities`](#get-apiknowledgeentities).

| Query | Type | Default | Notes |
|-------|------|---------|-------|
| `q` | string | | Substring match on the canonical name |
| `type` | string | | Exact entity type |
| `limit` | integer | `50` | 1–200 |
| `offset` | integer | `0` | Negative values become `0` |

Response: `{ "items": [...], "limit": n, "offset": n }`. Each item has
`entity`, `aspectCount`, `attributeCount`, `constraintCount`, and
`dependencyCount`. Entities are ordered by pinned status, most recent pin
time, mention count, update time, then name.

### GET /api/knowledge/navigation/entity

Resolve one entity by name. `name` is required.

```text
/api/knowledge/navigation/entity?name=Nicholai
```

Response: `entity`, `aspectCount`, `attributeCount`, `constraintCount`,
`dependencyCount`, `structuralDensity`, `incomingDependencyCount`, and
`outgoingDependencyCount`.

### GET /api/knowledge/navigation/tree

Return a compact outline of one entity: aspects, groups, claim slots, counts,
and a preview of each claim's highest-ranked active value.

| Query | Type | Default | Bounds |
|-------|------|---------|--------|
| `entity` | string | required | |
| `depth` | integer | `3` | 1–3 |
| `max_aspects` | integer | `20` | 1–100 |
| `max_groups` | integer | `20` | 1–100, per aspect |
| `max_claims` | integer | `50` | 1–200, per group |
| `max_total_claims` | integer | `1000` | 1–10000, across the tree |

`depth=1` returns aspects, `2` adds groups, and `3` adds claim slots.
`max_total_claims` is shared across groups by claim rank, so one large group
cannot use the whole budget. A group whose claims were cut returns
`claimsHasMore: true`; read the rest with
[`GET /api/knowledge/navigation/claims`](#get-apiknowledgenavigationclaims).

Response: `{ "entity": ..., "items": [...], "limits": {...} }`. Each item has
`aspect`, `attributeCount`, `constraintCount`, `groupCount`, `claimCount`, and
`groups`. Each group has `groupKey`, counts, `latestUpdatedAt`, `claims`, and
`claimsHasMore`.

```text
/api/knowledge/navigation/tree?entity=Nicholai&depth=3
```

### GET /api/knowledge/navigation/aspects

List an entity's active aspects with active attribute and constraint counts,
ordered by weight. `entity` is required.

Response: `{ "entity": ..., "items": [{ "aspect", "attributeCount", "constraintCount" }] }`.

### GET /api/knowledge/navigation/groups

List groups under one aspect. `entity` and `aspect` are required.

Response: `{ "entity", "aspect", "items": [...] }`. Each item has `groupKey`,
`attributeCount`, `constraintCount`, `claimCount`, and `latestUpdatedAt`.

```text
/api/knowledge/navigation/groups?entity=Nicholai&aspect=food
```

### GET /api/knowledge/navigation/claims

List claim slots under one group. `entity`, `aspect`, and `group` are
required.

| Query | Type | Default | Bounds |
|-------|------|---------|--------|
| `limit` | integer | `50` | 1–200 |
| `offset` | integer | `0` | Negative values become `0` |

Response: `entity`, `aspect`, `items`, `limit`, `offset`, and `hasMore`. Each
item has `claimKey`, `groupKey`, `attributeCount`, `constraintCount`,
`activeCount`, `supersededCount`, `latestUpdatedAt`, and `preview`. When
`hasMore` is `true`, request the next page with `offset` increased by the
number of returned items.

```text
/api/knowledge/navigation/claims?entity=Nicholai&aspect=food&group=restaurants&limit=50&offset=0
```

### GET /api/knowledge/navigation/attributes

List the values in one claim slot. `entity`, `aspect`, `group`, and `claim`
are required.

| Query | Type | Default | Notes |
|-------|------|---------|-------|
| `status` | string | `active` | `active`, `superseded`, `deleted`, or `all` |
| `kind` | string | all kinds | `attribute` or `constraint` |
| `limit` | integer | `50` | 1–200 |
| `offset` | integer | `0` | |

`kind=claim` and any other unrecognized `kind` are ignored and every kind is
returned ([#2359](https://github.com/Signet-AI/signetai/issues/2359)). An
unrecognized `status` falls back to `active`.

Response: `{ "entity", "aspect", "items": [...], "limit", "offset" }`, newest
first.

```text
/api/knowledge/navigation/attributes?entity=Nicholai&aspect=food&group=restaurants&claim=favorite_restaurant
```

### GET /api/knowledge/constellation

Return the bounded graph used by the dashboard Ontology constellation.

| Query | Default | Bounds |
|-------|---------|--------|
| `agent_id` / `agentId` | see [Agent selection](#agent-selection) | `all` for every agent |
| `limit` | `150` | 1–300 entities |
| `max_aspects_per_entity` | `6` | 1–25 |
| `max_attributes_per_aspect` | `4` | 1–250 |
| `max_attributes` | `10000` | 1–10000, across the response |
| `dependency_limit` | `500` | 1–2000 |
| `assertion_limit` | `250` | 1–1000 |

`agent_id=all` requires `admin` permission and returns every agent's
entities; the entity `limit` then applies across all agents, and
`metadata.dreaming` describes the daemon's configured agent. Every entity
carries its `agentId`.

`max_attributes` is spent breadth-first: every aspect receives its
highest-ranked attribute before any aspect receives a second.

Response fields:

| Field | Description |
|-------|-------------|
| `entities` | Entities with `aspects`, each with `attributes` |
| `dependencies` | Links between returned entities |
| `assertions` | Epistemic assertions about returned entities |
| `proposals` | Recent ontology proposals |
| `metadata.dreaming` | `episodicTokensPending`, `episodicBacklogProbe`, `consecutiveFailures`, `lastPassAt`, `lastPassId`, `lastPassMode`, `latestPass` |
| `metadata.proposals` | `pending`, `appliedRecent`, `failedRecent` |
| `metadata.truncated` | `entities`, `aspects`, `attributes`, `dependencies`, `assertions`: `true` when that part omits rows that exist |

Entities, aspects, and attributes carry `createdAt` and `updatedAt` as ISO 8601
UTC timestamps, or `null` when the stored value is missing or unparseable.

The route probes the Dreaming episodic backlog, scanning at most 50 waiting
sources. `metadata.dreaming.episodicTokensPending` is a number only when
`episodicBacklogProbe.kind` is `exact`; it is `null` for `threshold-reached`
or `indeterminate`. An organization read limited to part of the graph skips
the probe, so `episodicBacklogProbe` and `episodicTokensPending` are both
`null`.

Responses carry an `ETag`. A request whose `If-None-Match` matches receives
`304 Not Modified` with no body. The daemon still runs the read to compute
the tag.

### GET /api/knowledge/hygiene

Report-only graph hygiene scan. It does not change graph data.

| Query | Default | Bounds |
|-------|---------|--------|
| `limit` | `50` | 1–500 |
| `memory_limit` | `200` | 1–1000 |

Response: `agentId`, `suspiciousEntities`, `duplicateEntities`,
`attributeSummary` (attributes missing `group_key` or `claim_key`, or without
a source memory), and `safeMentionCandidates` (memories that name an existing
entity but are not linked to it). MCP exposes the same report as
`knowledge_hygiene_report`.

## Entities, stats, and expansion

### GET /api/knowledge/entities

List active entities with structural counts. Same query parameters and
response as
[`GET /api/knowledge/navigation/entities`](#get-apiknowledgenavigationentities).

### GET /api/knowledge/entities/:id

Return one entity by ID with the same fields as
[`GET /api/knowledge/navigation/entity`](#get-apiknowledgenavigationentity).
Returns `404` when the entity is not found for the agent.

### GET /api/knowledge/entities/:id/aspects

List the entity's active aspects. Response: `{ "items": [{ "aspect",
"attributeCount", "constraintCount" }] }`.

### GET /api/knowledge/entities/:id/aspects/:aspectId/attributes

List values under one aspect.

| Query | Default | Notes |
|-------|---------|-------|
| `kind` | all | `attribute`, `claim`, or `constraint`; other values are ignored |
| `status` | all | `active`, `superseded`, or `deleted`; other values are ignored |
| `limit` | `50` | 1–200 |
| `offset` | `0` | |

Response: `{ "items": [...], "limit", "offset" }`.

### GET /api/knowledge/entities/:id/dependencies

List the entity's dependency links. `direction` is `incoming`, `outgoing`, or
`both` (default `both`; any other value is treated as `both`).

Response: `{ "items": [...] }`. Each item has `id`, `direction`,
`dependencyType`, `strength`, `aspectId`, `reason`, `sourceEntityId`,
`sourceEntityName`, `targetEntityId`, `targetEntityName`, `createdAt`, and
`updatedAt`.

### GET /api/knowledge/entities/pinned

List pinned active entities, most recently pinned first. Response: an array
of `{ "id", "name", "pinnedAt" }`.

### POST /api/knowledge/entities/:id/pin

Pin an entity. Requires `modify`. The route applies the audited `pin_entity`
ontology operation, so the change is recorded as an applied proposal. The
actor comes from the credential, or the `x-signet-actor` header for
unauthenticated local requests (default `operator`).

Response: `{ "pinned": true, "pinnedAt": "..." }`. Returns `404` when the
entity is not found.

### DELETE /api/knowledge/entities/:id/pin

Unpin an entity. Requires `modify`. Applies `unpin_entity`. Returns
`{ "pinned": false }`, also when the entity is not found.

### GET /api/knowledge/entities/health

Per-entity predictor comparison health.

| Query | Default | Notes |
|-------|---------|-------|
| `since` | | Timestamp lower bound |
| `min_comparisons` | `3` | Minimum `1` |

Response: an array of `{ "entityId", "entityName", "comparisonCount",
"winRate", "avgMargin", "trend" }`, where `trend` is `improving`, `stable`, or
`declining`. Returns an empty array when no predictor comparisons have been
recorded.

### GET /api/knowledge/stats

Graph counts for the agent: `entityCount`, `aspectCount`, `attributeCount`,
`claimCount`, `constraintCount`, `dependencyCount`, `unassignedMemoryCount`,
`coveragePercent`, `feedbackUpdatedAspectCount`, `averageAspectWeight`,
`maxWeightAspectCount`, and `minWeightAspectCount`.

### GET /api/knowledge/communities

List entity communities for the agent, largest first. Response:
`{ "items": [...], "count": n }`. Each item has `id`, `name`, `cohesion`,
`member_count`, `created_at`, and `updated_at`.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/knowledge/traversal/status` | Traversal status. |

### POST /api/knowledge/expand

Expand one entity into its constraints, aspects and values, dependencies, and
related memories. Requires `recall`. The agent is chosen as for read routes
(see [Agent selection](#agent-selection)); the body has no agent field.

| Body field | Type | Default | Notes |
|------------|------|---------|-------|
| `entity` | string | required | Entity name |
| `aspect` | string | | Aspect-name filter |
| `maxTokens` | number | `2000` | Maximum `10000` |

When the exact name does not resolve, the route matches the name's words and
includes pinned entities, then expands the first match (pinned entities come
first). It returns `404` only when no entity is found.

Response: `entity` (`id`, `name`, `type`, `description`), `constraints`,
`aspects` (each with `attributes`), `dependencies`, `memoryCount`, and
`memories`. When graph traversal times out or fails, the response still
returns what it has, with `partial: true` and `degradation` set to
`graph_traversal_timeout` or `graph_traversal_failed`.

| Status | When |
|--------|------|
| `400` | `entity` is missing or empty |
| `404` | No entity matched; the body has `entity: null` and empty lists |
| `503` | The graph could not be read; `code: "knowledge_graph_unavailable"` |

### POST /api/knowledge/expand/session

Find session summaries that mention an entity, newest first. Requires
`recall`.

| Body field | Type | Default | Notes |
|------------|------|---------|-------|
| `entityName` | string | required | |
| `agentId` | string | | Or the `x-signet-agent-id` header |
| `sessionId` | string | | Restricts results to one session |
| `timeRange` | string | | `last_week`, `last_month`, or a timestamp lower bound |
| `maxResults` | number | `10` | 1–50 |

The agent comes from `agentId` (or `x-signet-agent-id`), the `agent_id` query
parameter, or the agent in a session key of the form `agent:<id>:...` from
`sessionId` (or `x-signet-session-key`); different values among these return
`400`. Outside organization mode, a request with none of them uses the
daemon's configured agent, not the credential's scoped agent, so a credential
scoped to another agent gets `403` unless it names its agent.

Response: `{ "entityName", "summaries": [...], "total": n }`. Each summary has
`id`, `sessionKey`, `harness`, `earliestAt`, `latestAt`, and `content`. An
unknown entity returns `200` with empty `summaries`.

### POST /api/graph/impact

Walk dependency links from one entity to show what it affects. Requires
`recall`.

| Body field | Type | Default | Notes |
|------------|------|---------|-------|
| `entityId` | string | required | |
| `agentId` | string | | Or the `agent_id` query parameter or `x-signet-agent-id` |
| `direction` | string | `downstream` | `downstream` or `upstream` |
| `maxDepth` | number | `3` | 1–10 |

The walk stops after 200 ms and returns the layers found so far.

Response: `{ "entityId", "entityName", "direction", "impact": [...] }`. Each
layer has `depth`, `label` (`WILL BREAK` at depth 1, `LIKELY AFFECTED` at 2,
`MAY NEED TESTING` at 3 and deeper), and `entities` (`id`, `name`, `type`).
An unknown entity returns `200` with an empty `impact`.

## Entity aliases

Entity aliases are reviewed alternate names. Prompt-submit entity detection
matches active aliases as exact normalized phrases and resolves them to the
canonical entity. Aliases do not create entities. Reads require `recall`;
writes require `modify`.

### GET /api/ontology/entities/:id/aliases

List aliases for an entity ID. `status` is `active` (default), `archived`, or
`all`; any other value returns `400`.

Response: `{ "items": [...] }`, ordered by status and alias.

```text
/api/ontology/entities/entity_signet/aliases?agent_id=ant&status=all
```

### POST /api/ontology/entities/:id/aliases

Create an active alias through the audited `create_entity_alias` operation.

| Body field | Type | Default | Notes |
|------------|------|---------|-------|
| `alias` | string | required | |
| `confidence` | number | `1.0` | Clamped to 0–1 |
| `source` | string | `null` | |
| `created_by` | string | `operator` | Actor for unauthenticated local requests |

```json
{
  "alias": "SignetAI",
  "confidence": 0.95,
  "source": "operator"
}
```

Returns `201` with `{ "item": {...} }`. Returns `400` when `alias` is missing,
`404` when the entity is not found, and `409` when the alias already exists.

### DELETE /api/ontology/entities/:id/aliases/:aliasId

Archive an alias through the audited `archive_entity_alias` operation.
Archived aliases remain readable with `status=archived` or `status=all` and
are not used for entity detection. Returns `{ "item": {...} }`, or `404` when
the alias is not found.

CLI equivalents:

```bash
signet ontology entity alias list entity_signet --status all
signet ontology entity alias add entity_signet SignetAI --confidence 0.95 --source operator
signet ontology entity alias archive entity_signet alias_123
```

## Ontology proposal loop

Ontology maintenance writes reviewable proposals before it changes semantic
graph state. `GET` routes under `/api/ontology/proposals`,
`/api/ontology/claims`, `/api/ontology/links`, `/api/ontology/assertions`, and
`/api/ontology/contradictions` require `recall`. Every other route in this
section requires `modify`.

Proposal `status` is `pending`, `applied`, `rejected`, or `failed`. Errors
return `{ "error": "..." }` with `400` (invalid input), `403` (agent or scope
conflict), `404` (not found), or `409` (state conflict, such as a proposal
that is no longer pending).

### GET /api/ontology/proposals

List proposals, most recently updated first.

| Query | Default | Notes |
|-------|---------|-------|
| `status` | all | A proposal status; any other value returns `400` |
| `operation` | | Exact operation name |
| `limit` | `50` | 1–200 |
| `offset` | `0` | 0–10000 |

Response: `{ "items": [...], "limit", "offset" }`.

### GET /api/ontology/proposals/:id

Return one proposal: operation, payload, rationale, confidence, risk, status,
source provenance, and evidence. Returns `404` when it is not found for the
agent.

```text
/api/ontology/proposals/prop_123?agent_id=ant
```

### GET /api/ontology/proposals/conflicts

List pending `add_claim_value` proposals that compete for the same claim
slot. `limit` defaults to `500` (1–1000). Each conflict group names the
entity, aspect, group, claim key, competing values, and proposal IDs.

```text
/api/ontology/proposals/conflicts?agent_id=ant&limit=100
```

### GET /api/ontology/proposals/:id/evidence

Resolve a proposal's evidence references against session transcripts and
indexed memory artifacts.

### POST /api/ontology/proposals

Create one pending proposal. Returns `201` with the proposal.

| Body field | Type | Notes |
|------------|------|-------|
| `operation` | string | Required |
| `payload` | object | Required, non-empty |
| `confidence` | number | |
| `rationale` | string | |
| `evidence` | array | |
| `risk` | string | |
| `source_kind`, `source_id`, `source_path`, `source_root` | string | Source provenance |
| `created_by` | string | Actor for unauthenticated local requests (default `operator`) |

### POST /api/ontology/proposals/batch

Create up to 500 pending proposals in one transaction. Body: `proposals` (an
array of objects shaped like the single-proposal body) plus top-level source
fields and `created_by`, which each proposal may override (`created_by` only
outside organization mode). Returns `201` with
`{ "items": [...], "count": n }`. An empty array returns `400`.

### POST /api/ontology/proposals/:id/apply

Apply one pending proposal through its operation handler. Optional body
field: `actor`. Returns `404` when the proposal is not found and `409` when
it is not pending.

### POST /api/ontology/proposals/:id/reject

Reject one pending proposal without changing graph state. Optional body
fields: `actor` and `reason`. Returns the updated proposal; `404` when not
found, `409` when not pending.

### POST /api/ontology/proposals/repair/duplicates

Find duplicate same-agent entities and optionally write `merge_entities`
proposals.

| Body field | Type | Default | Notes |
|------------|------|---------|-------|
| `limit` | number | `25` | 1–100 |
| `write_proposals` | boolean | `false` | Write proposals for candidates that are not blocked |
| `created_by` | string | `operator` | |

Response: `items` (candidates), `proposals`, `count`, `writtenCount`,
`skippedCount`, and `dryRun`.

### POST /api/ontology/proposals/repair/merge-plan

Plan a merge of source entities into a target entity.

| Body field | Type | Notes |
|------------|------|-------|
| `target_entity` or `target_entity_id` | string | Target by name or ID (`target`, `target_id` also accepted) |
| `source_entities` or `source_entity_ids` | string[] | Sources by name or ID (`sources`, `source_ids` also accepted) |
| `force` | boolean | Allow pinned sources and type mismatches |
| `write_proposal` | boolean | Write a pending proposal |
| `created_by`, `rationale` (or `reason`), `evidence` | | |

Response: `operation` (`merge_entities`), `target`, `sources`, `payload`,
`impact`, `warnings`, `blocked`, `confidence`, `rationale`, `evidence`, `risk`
(`low`, `review_required`, or `blocked`), `dryRun`, and `proposal` when one
was written. A pinned source or a source whose type differs from the target's
adds a warning and blocks the plan unless `force` is true. The route writes a
proposal only when `write_proposal` is true and the plan is not blocked;
otherwise `dryRun` is `true`.

### POST /api/ontology/extract

Extract candidate ontology proposals and source-attributed assertions from one
episodic source. Dry run by default.

| Body field | Type | Default | Notes |
|------------|------|---------|-------|
| `from` | string | required | `memory:<id>`, `transcript:<id>` (or `session:`), `summary:<id>`, `artifact:<source_path>` (or `source:`); a bare value is tried as each kind |
| `write_proposals` | boolean | `false` | Save the proposals as pending |
| `write_assertions` | boolean | `false` | `true` returns `400` |
| `limit` | number | `100` | 1–500 |
| `use_provider` | boolean | `false` | Use the `memory_extraction` inference workload |
| `provider_timeout_ms` | number | `90000` | 1000–600000 |
| `provider_max_tokens` | number | `4096` | 1–16000 |
| `created_by` | string | `ontology-extract` | |

The route returns `404` when the source is not found. Extraction never applies claims; saved proposals
wait for an explicit apply. Each proposal cites the source. When
`use_provider` is true but the provider returns no valid proposals, or no
provider is configured, the route falls back to deterministic extraction and
adds a warning.

Response: `source`, `proposals`, `items` (written proposals), `assertions`,
`assertionItems` (always empty), `count`, `writtenCount`, `assertionCount`,
`writtenAssertionCount`, `dryRun`, `extractionMode` (`mechanical`,
`provider`, or `mixed`), `providerName`, `questions`, and `warnings`.
`questions` lists open questions from the provider or the source; they are
not stored.

### POST /api/ontology/consolidate

Consolidate proposals into higher-confidence pending proposals with the
`memory_extraction` inference workload. It never changes graph state; with
`write_proposals: true` it writes pending proposals only.

| Body field | Type | Default | Notes |
|------------|------|---------|-------|
| `status` | string | `pending` | Which proposals to read; invalid values return `400` |
| `limit` | number | `50` | 1–200 |
| `use_provider` | boolean | `false` | Without it, the route returns a warning and no drafts |
| `write_proposals` | boolean | `false` | |
| `provider_timeout_ms` | number | `120000` | 1000–600000 |
| `provider_max_tokens` | number | `4096` | 1–16000 |
| `created_by` | string | `ontology-consolidate` | |

### POST /api/ontology/operations/apply

Run one ontology operation.

| Body field | Type | Notes |
|------------|------|-------|
| `operation` | string | Required |
| `payload` | object | Required, non-empty |
| `actor` | string | Actor for unauthenticated local requests (default `operator`; `x-signet-actor` header also accepted) |
| `reason` (or `rationale`), `evidence`, `confidence`, `risk` | | Recorded on the proposal |
| `source_kind`, `source_id`, `source_path`, `source_root` | string | Source provenance |
| `dry_run` | boolean | Apply inside a transaction, return the result, and roll back |
| `propose` | boolean | Write a pending proposal instead of applying |

`dry_run` and `propose` together return `400`. Otherwise the operation is
applied and recorded as an applied proposal. Response: `{ "proposal",
"result", "dryRun", "proposed" }`. Operation semantics, `force`, and write caps
are in the [Knowledge graph reference](/knowledge-graph/#ontology-operations).

### POST /api/ontology/operations/batch

Run up to 500 operations. Body: `operations` (or `items`), each with
`operation`, `payload`, and optional `reason`, `evidence`, `confidence`,
`risk`, and source fields; plus top-level `actor`, source fields (used when an
operation omits them), `dry_run`, and `propose`.

An applied batch runs in one transaction; any failure rolls back the whole
batch and returns the error. A dry-run batch reports per-operation failures
in `errors` (`index`, `line`, `operation`, `error`, `status`) and rolls back.
Response: `{ "items", "count", "dryRun", "proposed" }`, plus `errors` on a
dry run with failures. An empty batch returns `400`.

### GET /api/ontology/claims/versions

List every version of one claim slot. `entity`, `aspect`, `group`, and
`claim` are required; `kind` is optional (`attribute`, `claim`, or
`constraint`; other values return `400`).

### GET /api/ontology/claims/version

Return one version of a claim slot. Same parameters as
[`GET /api/ontology/claims/versions`](#get-apiontologyclaimsversions), plus a
required positive integer `version`. Returns `404` when that version does not
exist.

### GET /api/ontology/claims/evidence

Resolve evidence for applied claim values from stored provenance. Values
applied through a proposal return that proposal's ID and copied evidence
before broader source evidence.

| Query | Default | Notes |
|-------|---------|-------|
| `entity`, `aspect`, `group`, `claim` | required | |
| `kind` | | `attribute`, `claim`, or `constraint` |
| `status` | | `active`, `superseded`, `deleted`, or `all` |
| `limit` | `20` | 1–200 |
| `offset` | `0` | 0–10000 |

Invalid `kind` or `status` returns `400`.

```text
/api/ontology/claims/evidence?entity=Signet&aspect=architecture&group=ontology&claim=proposal_loop
```

### GET /api/ontology/claims/explain

Return one bounded, read-only trace of a claim: its versions, linked
epistemic assertions, proposal evidence, episodic sources, and the derived
memories that depend on it.

| Query | Default | Bounds |
|-------|---------|--------|
| `entity`, `aspect`, `group`, `claim` | required | |
| `kind` | | `attribute`, `claim`, or `constraint` |
| `version_limit` | `20` | 1–50 |
| `premise_limit` | `50` | 1–100 |
| `reverse_limit` | `50` | 1–100 |
| `max_depth` | `3` | 0–3 |
| `session_key` | | Or `x-signet-session-key`; must name an existing session for the agent |

A `session_key` that differs from the `x-signet-session-key` header returns
`400`; one the caller may not use returns `403`.

Each premise must resolve to a canonical episodic source (`memory`,
`artifact`, `transcript`, or `summary`). When a premise
includes a `quote`, the quote must occur in the source content.

| Status | When |
|--------|------|
| `403` | A premise fails the caller's scope check |
| `404` | The claim path is not found or has no versions |
| `409` | A premise has no canonical `source_ref`, its source is missing, or its quote does not match |

Response: `current`, `versions`, `competing`, `assertions`, `premises`,
`reverse`, `authorization`, `integrity`, `traversal`, and `latencyMs`.
`versions`, `premises`, and `reverse` include their items and whether they
were truncated. `integrity.status` is `verified`, `unverified`, or
`invalidated`; deleted, superseded, stale, or incomplete sources are reported
as invalidated or unverified, not verified.

```bash
signet ontology explain-claim Signet architecture ontology proposal_loop
signet ontology explain-claim Signet architecture ontology proposal_loop --session-key session-123 --json
```

MCP clients call `signet_explain_claim` with the same selectors and bounds.

### GET /api/ontology/links/:id/evidence

Resolve evidence for an applied ontology link from stored provenance. Links
applied through a proposal return that proposal's ID and copied evidence
before broader source evidence.

### GET /api/ontology/contradictions

List contradiction observations between competing applied claim values.

| Query | Default | Notes |
|-------|---------|-------|
| `status` | `active` | `active`, `resolved`, or `all`; other values return `400` |
| `entity`, `entity_id`, `aspect_id`, `group`, `claim`, `source_id` | | Filters |
| `limit` | `50` | 1–200 |
| `offset` | `0` | 0–10000 |

Each observation has both claim IDs and their content, each side's
confidence, scope and visibility, source provenance, evidence references, the
detector, and resolution metadata.

The detector is deterministic and lexical. An `active` observation means both
claims are still active in the same slot; it does not choose between them.
When a source is removed, the observation keeps its snapshot and becomes
`resolved`.

```text
/api/ontology/contradictions?agent_id=ant&entity=Signet&status=all
```

### GET /api/ontology/contradictions/:id

Read one contradiction observation. Returns `404` when it is not found for
the agent.

```bash
signet ontology contradictions --agent ant --status all
signet ontology contradictions --entity Signet --group architecture --claim current_value
```

### GET /api/ontology/assertions

List source-attributed epistemic assertions: who claimed, believed, observed,
decided, preferred, denied, or questioned something about an entity, without
making it current ontology truth.

| Query | Default | Notes |
|-------|---------|-------|
| `observer_id` | | Must equal the resolved agent; any other value returns `403` |
| `entity`, `entity_id` | | Subject filter |
| `predicate` | | `claims`, `believes`, `observed`, `decided`, `prefers`, `denies`, or `questions`; other values return `400` |
| `status` | `active` | `active`, `archived`, `superseded`, or `all`; other values return `400` |
| `speaker`, `source_kind`, `source_id`, `query` | | Filters |
| `limit` | `50` | 1–200 |
| `offset` | `0` | 0–10000 |

```text
/api/ontology/assertions?entity=Signet&observer_id=ant&predicate=believes&speaker=Nicholai
```

### GET /api/ontology/assertions/:id

Return one assertion. `observer_id`, if given, must equal the resolved agent
(`403` otherwise). Returns `404` when it is not found for the agent.

```text
/api/ontology/assertions/assertion_123?agent_id=ant&observer_id=ant
```

### POST /api/ontology/assertions

Create an assertion. Returns `201` with the assertion.

| Body field | Type | Notes |
|------------|------|-------|
| `entity` or `entity_id` | string | Required subject |
| `predicate` | string | Required; one of the predicates above |
| `content` | string | Required |
| `observer_id` | string | Must equal the resolved agent |
| `speaker`, `asserted_at`, `confidence` | | |
| `evidence` | array | Required unless source fields are given |
| `source_kind`, `source_id`, `source_path`, `source_root` | string | Source provenance |
| `claim_attribute_id` | string | Link to an active applied claim of the same subject |
| `created_by` | string | Default `operator` |

Returns `400` when evidence and source provenance are both missing, `404`
when the entity or claim attribute is not found, and `409` when the claim
attribute belongs to a different entity.

### POST /api/ontology/assertions/:id/link-claim

Link an assertion to an active applied claim attribute of the same agent and
subject entity. Body: `attribute_id` (required).

### POST /api/ontology/assertions/:id/archive

Archive an assertion; evidence is kept. Body: `actor` and `reason`, both
optional.

### POST /api/ontology/assertions/:id/supersede

Create a replacement assertion and mark the old one `superseded`. Body fields
match assertion creation. `content` is required. Omitting `predicate` keeps
the old predicate. Omitting source fields inherits the old assertion's
provenance. Changing the subject entity returns `409`; create a new assertion
instead.

For the matching CLI commands, see [ontology assertions](/cli/knowledge/#assertions).

## Reflections

Daily-brief reflections: a generated summary, patterns, and one question per
reflection that the user can answer. Reads require `recall`; generation
requires `admin`; answering requires `modify`.

Each reflection has `id`, `date`, `summary`, `patterns`, `question`,
`answer`, `answerMemoryId`, `createdAt`, and `answeredAt`.

### GET /api/reflections/today

Return today's reflections. "Today" is computed in
`pipelineV2.reflections.timezone`. `limit` defaults to `30` (maximum `100`).

Response: `{ "reflection": {...} | null, "reflections": [...] }`, where
`reflection` is the first item.

### GET /api/reflections

List reflections. `limit` defaults to `30` (maximum `100`). Response:
`{ "reflections": [...] }`.

### POST /api/reflections/generate

Generate daily-brief questions now. Query parameter `count` defaults to
`pipelineV2.reflections.count` and is capped at `6`.

Response: `{ "reflection", "reflections", "generated" }`. When there is no
source material or no new non-duplicate question, the response is
`{ "reflections": [], "generated": 0, "message": "..." }`.

| Status | When |
|--------|------|
| `400` | Reflections are disabled in the pipeline config |
| `409` | No inference provider is set up; `reason: "inference_not_configured"` |
| `500` | Generation failed |
| `503` | Inference is still starting; `reason: "inference_starting"`, `Retry-After: 5` |

### POST /api/reflections/:id/answer

Answer a reflection. The answer is saved as a memory. Body: `answer`
(required, non-empty, at most 10,000 characters after trimming).

Response: `{ "success": true, "memoryId": "..." }`.

| Status | When |
|--------|------|
| `400` | Invalid JSON or missing `answer` |
| `403` | The reflection belongs to another agent; `reason: "agent_binding_conflict"` |
| `404` | Reflection not found |
| `409` | Already answered |
| `413` | `answer` is longer than 10,000 characters |

## Dreaming

Dreaming is the knowledge-graph consolidation process that reads episodic
evidence and writes cited ontology changes. How passes run is described in
[Dreaming passes](/pipeline/extraction-decisions/#dreaming-passes); its
settings, including per-pass-type policies under `memory.dreaming.policies`,
are in [Pipeline configuration](/configuration/pipeline/#dreaming).

`POST /api/dream/operations`, `GET /api/dream/tools`, and
`POST /api/dream/tools/:capability` require `modify`. Every other
`/api/dream/*` route requires `admin`. See [Agent selection](#agent-selection)
for how the agent is chosen.

### GET /api/dream/status

Return the Dreaming worker state, configuration, recent passes, quarantined
and reviewed evidence, and pending attention for one agent.

| Query | Notes |
|-------|-------|
| `agentId` / `agent_id` | See [Agent selection](#agent-selection) |
| `measure` | `1` runs the bounded backlog probe now (local principal only) |

| Field | Description |
|-------|-------------|
| `worker` | `running`, `active`, `activeAgentId` (the requested agent while one of its passes runs, else `null`), `activePasses` (`passId` and `mode` of each running pass that includes the agent; in organization mode also its author, team, and classifications when recorded) |
| `scheduler` | Scheduler state, or `null` |
| `state` | `consecutiveFailures`, `lastFailureAt`, `lastPassAt`, `evidenceCursor`, `lastPassId`, `lastPassMode` |
| `episodicTokensPending` | Token backlog, or `null` (see below) |
| `config` | `tokenThreshold`, `maxPassTokens`, `backfillOnFirstRun`, `maxInputTokens`, `maxOutputTokens`, `maxConcurrentPasses`, `codemode`, `timeout`, `surprisal`, `policies`, `defaultPolicies`, `policyProblems` |
| `passes` | The 10 most recent passes |
| `attention` | Up to 20 pending attention items: `id`, `kind`, `subjectRef`, `details`, `priority`, `createdAt` |
| `exclusions` | Quarantined evidence sources |
| `reviewedEvidence` | Source revisions a completed pass fully reviewed and found to contain no durable fact |

`episodicTokensPending` is the last fresh exact measurement for the agent, or
`null` when none is cached. With `measure=1`, the route measures now: an exact
count when at most 50 sources are waiting, `null` when more are. The route
never runs an unbounded scan for this field.

Each pass has `agentId`, `id`, `mode`, `status`, `startedAt`, `completedAt`,
token counters (`tokensConsumed`, `tokensInput`, `tokensOutput`,
`tokensCacheRead`, `tokensCacheWrite`, `tokensPeakContext`, `tokensCost`),
mutation counters (`mutationsApplied`, `mutationsSkipped`,
`mutationsFailed`), `summary`, `error`, `policyHash`, and `policySource`
(`default` or `custom`). `tokensConsumed` is the total the inference target
reported for the pass, or `null` when it reported none. `policyHash` and
`policySource` are `null` for passes recorded before policies were tracked.

`config.policies` holds the policy text each pass type uses, and
`config.defaultPolicies` the built-in text. `config.policyProblems` maps each
ignored `agent.yaml` entry, such as `dreaming.policies.content`, to the
reason: not text, over 64,000 characters, or not a pass type. It is empty
when there are none.

Each exclusion has `sourceKind`, `sourceId`, `reason`, `failureClass`,
`sourceFingerprint`, `retryCount`, `lastRequeuedAt`, `passId`, `excludedAt`,
`requeueRequestedAt`, and `resolvedAt`. An exclusion does not change the
underlying evidence. Each `reviewedEvidence` row identifies one exact source
revision (`sourceCapturedAt`, `sourceEntryId`, `sourceRevision`) with
`reason`, `passId`, and `reviewedAt`. Use
[`POST /api/dream/exclusions/requeue`](#post-apidreamexclusionsrequeue) to
send either back to Dreaming.

### GET /api/dream/evidence/coverage

Report how much eligible episodic evidence Dreaming has delivered and
reviewed for one agent. Read-only. The response can instead be
`{ "agentId", "status": "unavailable", "reason": "scoped_totals_omitted" }`.

```json
{
  "agentId": "noam",
  "sources": { "eligible": 12, "fullyReviewed": 10, "partiallyReviewed": 1, "neverDelivered": 1 },
  "chars": {
    "eligible": 48000,
    "reviewed": 40000,
    "unreviewed": 8000,
    "consumedWithoutReview": 0,
    "delivered": 44200,
    "redelivered": 1400,
    "consumedByCursorBasis": { "review": 40000 },
    "stalledRows": 0
  },
  "dreamedFraction": 0.8333,
  "redeliveryRatio": 0.0317,
  "pendingContinuations": 1,
  "openStalledAttention": 0,
  "scanComplete": true,
  "fullyReviewed": false,
  "byKind": {
    "memory": { "sources": { "eligible": 4 }, "chars": { "eligible": 9000 } },
    "transcript": { "sources": { "eligible": 8 }, "chars": { "eligible": 39000 } }
  }
}
```

`dreamedFraction` is `chars.reviewed / chars.eligible`, or `null` when no
evidence is eligible. `consumedByCursorBasis` splits consumed characters by
how the cursor advanced; a `delivery` basis is consumption without a matching
review and is not counted as reviewed.

The scan has a budget of 100,000 sources, 50,000 passes, and two minutes.
`scanComplete` is `false` when the budget ran out, a bounded result was
truncated, or the number of eligible sources changed during the scan; treat
such a result as partial. Read the report after Dreaming has drained its
backlog and ingestion has stopped. `fullyReviewed` is `true` only when the
scan completed, evidence was eligible, and both `chars.unreviewed` and
`chars.consumedWithoutReview` are `0`.

| Status | When |
|--------|------|
| `404` | The agent ID is not registered |
| `503` | The database owner is unavailable; `retryable: true` and a `Retry-After` header |

### GET /api/dream/passes/active

List the running passes for the agent, oldest first. Each item has the same
fields as a pass in `GET /api/dream/status`; the example below is shortened.
`signet dream attach` attaches implicitly only when this list has exactly one
item.

```json
{
  "agentId": "noam",
  "items": [
    {
      "id": "pass-uuid",
      "mode": "incremental",
      "status": "running",
      "startedAt": "2026-04-01 12:00:00",
      "completedAt": null,
      "summary": null,
      "error": null
    }
  ]
}
```

### GET /api/dream/passes/:passId/events

Open a read-only Server-Sent Events stream for one pass. The optional `after`
query parameter, or the `Last-Event-ID` header, resumes after a non-negative
event cursor.

```text
GET /api/dream/passes/pass-uuid/events?after=42
Accept: text/event-stream
```

| Event | Description |
|-------|-------------|
| `snapshot` | First event: pass metadata, replay window, and persisted token, cost, and mutation counters (`null` until the pass writes them) |
| `gap` | The requested cursor is outside the in-memory replay window; carries `requestedCursor`, `availableFrom`, `availableTo`, and `reason`. Continue from the snapshot. |
| live events | Assistant text, agent lifecycle, tool start/progress/end, `tool_trace`, session metadata, and provider reasoning deltas, each with a monotonic `id` |
| `pass_completed`, `pass_failed` | Terminal event; the stream closes |
| `overflow` | The viewer fell behind its bounded queue, or the pass stopped being readable; carries `reason`, `after`, and `reconnect: true`. Reconnect from `after`. |
| `error` | The live stream is unavailable |

Payloads are size-bounded and marked when
truncated. A provider may omit reasoning events or send partial summaries.
Heartbeats are sent as SSE comments. Live events are not stored; the
persisted pass record and `GET /api/dream/passes/:passId/tools` are the
audit source.

Returns `404` when the pass is not found for the agent and `400` when the
cursor is not a non-negative integer.

### GET /api/dream/passes/:passId/tools

Return the ordered capability trace for one pass: each tool call's input,
output, result, and latency. Response: `{ "agentId", "passId", "items": [...] }`;
an unknown pass returns empty `items`.

### GET /api/dream/passes/:passId/policy

Return the policy a pass ran under. Returns `404` when the pass is not found
for the agent. `policy` is `null` for a pass recorded before policies were
tracked.

```json
{
  "agentId": "default",
  "passId": "pass-uuid",
  "policy": {
    "hash": "5be07c19a3d2f640…",
    "source": "custom",
    "text": "File claims only for decisions and shipped changes.\n"
  }
}
```

### GET /api/dream/quality

Return deterministic semantic quality measures for the agent's graph.
`citationCoverage` counts active claim values that keep an exact quote in
proposal evidence and a resolvable episodic source. `graphGarbageRate` applies
the entity-quality classifier and detects possessive duplicates.
`structureQuality` reports the unknown entity-type rate, the `profile`
aspect rate, and the generic-aspect rate (`profile`, `details`, `general`,
`information`).

The response can instead be `{ "agentId", "unavailable": true }`.

### POST /api/dream/exclusions/requeue

Send one quarantined or reviewed evidence source back to Dreaming, for
example after fixing the model or configuration problem that caused the
rejection.

```json
{
  "sourceKind": "artifact",
  "sourceId": "sources/notebook/large-export.md",
  "agentId": "noam"
}
```

`sourceKind` is `memory`, `artifact`, `transcript`, or `summary`. `sourceId`
is the identifier from `GET /api/dream/status`. For `memory`, `artifact`, and
`transcript`, the route clears an active exclusion and a reviewed
disposition, whichever exist, and records an `evidence_requeue` attention
item so a pass can start without new evidence.

Response: `{ "requeued": true, "reviewedExcluded": true?, "agentId",
"sourceKind", "sourceId" }`. `reviewedExcluded` is present when a reviewed
disposition was cleared.

| Status | When |
|--------|------|
| `400` | Malformed JSON, invalid `sourceKind`, or missing `sourceId` |
| `404` | Neither an active exclusion nor a reviewed disposition exists |
| `410` | `summary` source with an active exclusion, or with no reviewed disposition; requeue the transcript instead |
| `503` | Database owner maintenance is unavailable (summary sources) |

### POST /api/dream/operations

Apply a batch of cited ontology operations for an external Dreaming agent.

| Body field | Type | Notes |
|------------|------|-------|
| `operations` | array | Required, 1–100 entries |
| `passId` | string | A running pass of the resolved agent; must be a non-empty string if present |
| `agentId` | string | See [Agent selection](#agent-selection) |
| `actor` | string | Default: `x-signet-actor` header, then `dreaming-agent` |

Each operation has `operation`, `payload`, `reason` (or `rationale`),
`evidence`, `confidence` (0–1), and `risk`. It must match one of the
operation schemas listed under `apply_ontology_ops` in
[`GET /api/dream/tools`](#get-apidreamtools).

```json
{
  "agentId": "noam",
  "passId": "pass-uuid",
  "operations": [
    {
      "operation": "set_claim_value",
      "payload": { "entityId": "entity-id", "aspectId": "aspect-id", "claimKey": "role", "value": "Engineer" },
      "reason": "The cited note explicitly identifies this role.",
      "evidence": [{ "source_ref": "artifact:note.md", "quote": "..." }],
      "confidence": 0.9
    }
  ]
}
```

Without `passId`, the caller needs `admin` permission and an explicit agent
target; otherwise `403`. A `passId` that does not name a running pass of the
agent returns `404`.

The daemon validates every operation, citation, and target before it writes.
A validation failure returns `400` and nothing is written. It then applies the
operations in order in bounded write transactions; each operation is atomic
on its own, and a failed operation does not stop later ones. The request as a
whole is not atomic.

Response: `{ "ok", "items": [...], "agentId" }`, plus `error`, `retryFrom`,
and `retryable` when set. Each item has `index`, `ok`, and `proposal` and
`result`, or `error` (with `retryable` when a retry may succeed).

| Status | When |
|--------|------|
| `200` | At least one operation applied |
| `400` | Validation failed, or no operation applied (`error: "No ontology operations applied"`) |
| `403` | Agent scope conflict, or no `passId` without an admin target |
| `404` | `passId` is not a running pass of the agent |
| `503` | A write transaction failed after earlier ones committed; `retryable: true` and `retryFrom` |

On `503`, retry `operations.slice(retryFrom)`, never the applied prefix. The
response's `items` cover the prefix; an item there with `ok: false` and
`retryable: true` was not applied, so send it again separately. Replace any
`attention:$<index>` reference to a committed flag with
`attention:<uuid>`, using that flag item's `result.attentionId`, and subtract
`retryFrom` from references to flags that are retried.

**Provenance by operation.** Content operations (claims, entities, entity
aliases including `archive_entity_alias`, links) need exact-quote evidence
from a canonical episodic source. Other archives and entity merges need
hygiene attention provenance (`attention:$<index>` or `attention:<uuid>`).
This route drops each operation's `provenance` field, so those archives and
entity merges sent here fail validation with `400`
([#2455](https://github.com/Signet-AI/signetai/issues/2455)). `merge_aspects` and `rename_aspect` need only a
`reason`; a `merge_aspects` that cites a hygiene flag also resolves it. An
entity holds at most `memory.pipelineV2.traversal.maxWriteAspectsPerEntity`
aspects (default 20); creating one past the cap fails with the entity's
existing aspects listed.

**Claim time.** `add_claim_value`, `set_claim_value`, and
`supersede_claim_value` accept `occurredAt` and `occurredUntil` for an event,
`validFrom` and `validUntil` for a state, and `timePrecision` (`day`, `week`,
`month`, `year`, or `approximate`). `supersede_claim_value` also accepts
`reviewAfter`. Values are ISO dates or timestamps resolved against the cited
source's capture time; a date-only value defaults to `day` precision. The time
is stored on the claim, returned in its version history, and added to the
claim's semantic memory as `occurred` and `valid` temporal edges, so temporal
recall finds claims by when the event happened. An `occurred` edge without
`occurredUntil` spans the precision: a day for `day` and `approximate`,
otherwise a week, month, or year.

When an incoming claim's evidence time (`validFrom`, else `occurredAt`) is
earlier than the active claim's, the incoming claim is recorded as already
superseded and the result names it in `supersededByNewerEvidence`. When the
times are equal or both missing, the claim whose cited source was captured
later stays current. A claim whose source has no capture time falls back to
the newest write.

A claim value that contains a relative time ("yesterday", "last weekend",
"three weeks ago") and no absolute date is rejected with an error asking for
the absolute date and time field. A relative phrase next to its resolved
date, a duration ("in one day"), or a vague time ("recently") is allowed. A
claim value that names an ISO date (`2023-04-15`) must also set a claim time
(`occurredAt`, `validFrom`, `validUntil`, or `reviewAfter`), or it is
rejected.

### GET /api/dream/tools

List the Dreaming capability registry. Pi sessions, restricted Dreaming MCP,
and `signet dream` use this same registry.

Response: `{ "items": [...] }`. Each item has `id`, `title`, `description`,
`readOnly`, and `inputSchema` (JSON Schema). The capabilities are
`memory_head_read`, `memory_head_commit`, `search_entities`, `get_entity`,
`list_aspect_claims`, `search_evidence`, `review_evidence`,
`validate_proposal`, `zoom_history`, `runbook_write`, `attention_list`, and
`apply_ontology_ops`.

`get_entity` accepts `include: ["aspects", "links"]`. `list_aspect_claims`
returns each active claim with its evidence quote and `source_ref`;
`include: ["contradictions"]` adds the aspect's contradiction observations.
`apply_ontology_ops` takes a cited `operations` batch, validated against a
closed union of the audited operation schemas. `memory_head_commit` stages the
complete `MEMORY.md` entry set for the running content pass; the rendered
head must be at most 1000 tokens.

### POST /api/dream/tools/:capability

Invoke one capability. `input` must match the capability's `inputSchema`.

```json
{
  "agentId": "noam",
  "passId": "pass-uuid",
  "input": { "query": "deployment target" }
}
```

| Body field | Type | Notes |
|------------|------|-------|
| `input` | object | Capability input |
| `passId` | string | Optional; must be a non-empty string if present |
| `agentId` | string | See [Agent selection](#agent-selection) |
| `actor` | string | Default: `x-signet-actor`, then `dreaming-client` |

A request with `passId` is served by that running pass's own tools, with the
pass's capability set, scopes, write caps, evidence cursor, and trace. In
organization mode, read-only capabilities ignore `passId` and run as a request
without one. A
request without `passId` runs outside any pass: a write capability then needs
`admin` permission and an explicit agent target, and `review_evidence` and
`memory_head_commit` return an error result because they need a live pass.
`zoom_history` opens a line of the pass history; outside a pass, it addresses
readable passes by zero-based position, and a range covers at most 128
passes.

Response: the capability result plus `agentId`.

| Status | When |
|--------|------|
| `200` | The capability returned `ok: true` |
| `400` | Malformed JSON, invalid `passId`, or a result with `ok: false` |
| `403` | Agent scope mismatch, or a write without `passId` and an admin target |
| `404` | Unknown capability, or (for callers other than the local daemon) `passId` is not a running pass of the agent |
| `409` | The pass is not accepting tool calls |
| `503` | A write failed after a committed prefix; `retryable: true`, `retryFrom`, and the prefix `items`. Retry `operations.slice(retryFrom)` and any prefix item with `ok: false` and `retryable: true`, rewriting `attention:$<index>` references as for [`POST /api/dream/operations`](#post-apidreamoperations). |

### POST /api/dream/trigger

Start a Dreaming pass. Returns `202 Accepted` at once; the pass runs in the
background.

The body is read only when `Content-Type` is `application/json`.

| Body field | Type | Notes |
|------------|------|-------|
| `mode` | string | `compact`; any other value runs `incremental` (default) |
| `agentId` | string | See [Agent selection](#agent-selection) |
| `compartmentId` | integer or `null` | Classification partition; `null` or omitted selects unclassified evidence |
| `instructionSourceRef` | string | Up to 200 characters; recorded evidence in the agent's scope that holds a directed instruction |

A `compartmentId` requires a caller with unrestricted project access who can
read that classification. With `instructionSourceRef`, the daemon reads the
complete instruction from that evidence; the directed pass runs even if the
normal backlog is empty.

Each trigger starts one pass for the resolved agent. A pass finishes when it
no longer appears in `worker.activePasses` from `GET /api/dream/status`. Poll
that route, or follow
[`GET /api/dream/passes/:passId/events`](#get-apidreampassespassidevents).
Explicit triggers run the combined `incremental` runbook; `state.lastPassMode`
records the runbook a pass actually ran.

```json
{
  "mode": "incremental",
  "agentId": "noam"
}
```

**Response** — `202 Accepted`

```json
{
  "accepted": true,
  "passId": "pass-uuid",
  "status": "running",
  "mode": "incremental",
  "agentId": "noam"
}
```

| Status | When |
|--------|------|
| `400` | Malformed JSON, invalid `compartmentId`, or an invalid, missing, or too-long instruction |
| `403` | Agent scope conflict, a project-restricted caller with `compartmentId`, or an unreadable classification |
| `409` | A pipeline transition is in progress, or a pass is already running |
| `500` | The pass could not start for another reason |
| `503` | Pipeline disabled or paused, mutations frozen, worker not running, `"No inference provider is connected"`, or write pressure (`retryable: true`, `Retry-After`) |

## Checkpoints

Session checkpoints record continuity state at compaction boundaries. The
agent is chosen as for read routes.

Each checkpoint has `id`, `session_key`, `harness`, `project`,
`project_normalized`, `trigger`, `digest`, `prompt_count`, `memory_queries`,
`recent_remembers`, `focal_entity_ids`, `focal_entity_names`,
`active_aspect_ids`, `surfaced_constraint_count`, `traversal_memory_count`,
and `created_at`. List fields are JSON-encoded strings.

### GET /api/checkpoints

List checkpoints for a project.

| Query | Type | Required | Notes |
|-------|------|----------|-------|
| `project` | string | yes | Project path; resolved to its real path when it exists |
| `limit` | integer | no | Default `10`, 1–100 |

Response: `{ "checkpoints": [...], "count": n }`. Returns `400` when
`project` is missing.

### GET /api/checkpoints/:sessionKey

List up to 500 checkpoints for one session. Response:
`{ "checkpoints": [...], "count": n }`.
