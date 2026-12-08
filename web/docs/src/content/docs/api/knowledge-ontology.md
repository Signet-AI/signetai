---
title: "Knowledge and ontology API"
description: "Knowledge navigation, ontology proposal, dreaming, and checkpoint endpoints."
---

Knowledge navigation, ontology proposal, dreaming, and checkpoint endpoints.

[Back to HTTP API overview](/api/).

## Knowledge graph navigation

Signet exposes the structured memory graph as a navigable hierarchy for agents.
Search discovers unknown paths; navigation inspects known paths without loading
the full constellation graph.

```text
Entity -> Aspect -> Group -> ClaimKey -> Attributes
```

The house/filesystem analogy is intentional: entities are houses or top-level
folders, aspects are rooms, groups are dressers, claim keys are drawers, and
attributes are notes inside those drawers.

Most routes accept optional `agent_id`. Without it, a route uses the
credential's scoped agent, then `default`. The constellation route falls back
to the configured daemon agent instead, and the expansion routes resolve the
agent as described under each one. A credential restricted to one agent
gets `403` when it requests another; see
[Agent scope](/knowledge-graph/#agent-scope) for when this check applies.

In a claimed organization, a route without `agent_id` uses the credential's
bound or default read agent. Organization-agent reads span active agents,
while an explicit personal-agent view remains isolated.

Organization reads apply the caller's classification audiences before pagination,
traversal budgets, and counts. A hidden ID has the same 404 response as a missing
ID. Community membership, cohesion, representative names, and entity mention
counts are computed from readable rows rather than shared cached totals. Entity
FTS reads only readable compartment shards and uses corpus-independent name
ordering for restricted scopes. Project-bound credentials receive no graph rows
from tables that do not carry a project label.

Constellation and traversal metadata from unscoped background caches is `null` in
organization mode; it is not a count of hidden work. Local metadata behavior is
unchanged. Local `shared` and `group` policies do not widen graph or other
derived tables that lack a visibility field: those rows remain own-agent only.
Organization all-agent reach still crosses active agents.

Readable rows do not authorize their linked targets. Hidden or missing memory,
proposal, supersession, version-chain, and source references return `null` or
are absent. A hidden replacement does not remove the readable original from
current-claim queries. Structured evidence/proposal references are checked in
bounded SQL before they are returned. Community IDs are stable keys derived
from readable member IDs, not global cluster numbers. Scoped history text omits
storage indexes, and tool-call sequence numbers are relative to readable calls.

Public graph, ontology, Dreaming, reflection, and inspector responses omit
compartment IDs, SQLite rowids, content hashes, normalized-content columns,
vector clocks, and idempotency keys. Database samples also omit numeric storage
IDs and shared revision/index columns. These internals are not public API fields.

### GET /api/knowledge/navigation/entities

List entities with structural counts. Query parameters: `q`, `type`, `limit`,
`offset`.

### GET /api/knowledge/navigation/entity

Resolve one entity by name.

```text
/api/knowledge/navigation/entity?name=Nicholai
```

### GET /api/knowledge/navigation/tree

Return a compact entity outline for agent browsing. The tree includes aspects,
groups, claim slots, counts, and active previews so agents can decide where to
drill next without loading the full constellation graph. Query parameters:
`entity`, `depth`, `max_aspects`, `max_groups`, `max_claims`, and
`max_total_claims` (default `1000`, maximum `10000`). `max_claims` caps previews
per group. `max_total_claims` caps claim summaries across the whole tree; previews
are allocated across groups by claim rank so one large group cannot consume the
entire budget. Groups with omitted claims return `claimsHasMore: true`.

This budget limits only claims embedded in the tree. It does not change search
results or claim-list pages. Use `GET /api/knowledge/navigation/claims` to read
remaining claims for a group.

Depth controls how far the outline expands: `1` returns aspects, `2` returns
aspects and groups, and `3` returns aspects, groups, and claim slots.

```text
/api/knowledge/navigation/tree?entity=Nicholai&depth=3
```

### GET /api/knowledge/navigation/aspects

List aspects for an entity.

```text
/api/knowledge/navigation/aspects?entity=Nicholai
```

### GET /api/knowledge/navigation/groups

List groups under an entity aspect. Attributes without `group_key` appear under
`general` for backward compatibility.

```text
/api/knowledge/navigation/groups?entity=Nicholai&aspect=food
```

### GET /api/knowledge/navigation/claims

List claim slots under an entity/aspect/group path. Query parameters: `entity`,
`aspect`, `group`, `limit`, and `offset`. The default page size is `50`, the
maximum is `200`, and negative offsets are treated as `0`; larger offsets are
clamped to JavaScript's maximum safe integer. The response
includes `limit`, `offset`, and `hasMore`; when `hasMore` is `true`, request the
next page with `offset` increased by the number of returned items.

```text
/api/knowledge/navigation/claims?entity=Nicholai&aspect=food&group=restaurants&limit=50&offset=0
```

### GET /api/knowledge/navigation/attributes

List attributes under an entity/aspect/group/claim path. Defaults to
`status=active`; pass `status=all` to include superseded history. Query
parameters: `entity`, `aspect`, `group`, `claim`, `status`, `kind`, `limit`,
`offset`. `status` accepts `active`, `superseded`, `deleted`, or `all`. `kind`
accepts `attribute` or `constraint`; any other value, including `claim`, is
ignored and returns every kind
([#2359](https://github.com/Signet-AI/signetai/issues/2359)).

```text
/api/knowledge/navigation/attributes?entity=Nicholai&aspect=food&group=restaurants&claim=favorite_restaurant
```

CLI equivalents:

```bash
signet knowledge tree Nicholai
signet knowledge tree Nicholai --max-total-claims 1000
signet knowledge entities --query Nicholai
signet knowledge entity Nicholai
signet knowledge aspects Nicholai
signet knowledge groups Nicholai food
signet knowledge claims Nicholai food restaurants --limit 50 --offset 0
signet knowledge attributes Nicholai food restaurants favorite_restaurant
signet knowledge attributes Nicholai food restaurants favorite_restaurant --status all
signet knowledge hygiene
```

### GET /api/knowledge/constellation

Return the bounded graph overlay used by the dashboard Ontology constellation.
Query parameters: `agent_id`, `limit`, `max_aspects_per_entity`,
`max_attributes_per_aspect`, `max_attributes`, `dependency_limit`, and
`assertion_limit`. When `agent_id` is
omitted, the daemon uses the credential's scoped agent, then the configured
daemon agent ID (`SIGNET_AGENT_ID`, or `default`). The read includes the requested agent plus agents whose
`read_policy` is `shared`, and clamps limits so dashboard navigation cannot
load the entire knowledge graph into one read response. `agentId` is accepted
as an alias for `agent_id`.

`agent_id=all` returns every agent's graph in one view and requires `admin`
permission outside local mode. The entity limit then applies across all agents,
and `metadata` still describes the configured daemon agent. Every entity carries
its owning `agentId`. For local sessions and credentials with `admin`
permission, the dashboard graph opens on all agents and offers a picker to show
one agent. Other credentials see their own agent scope without the picker. When
more than one agent is shown, the graph colors each agent's entities and rings
their aspects, claims, and evidence in the same color.

`max_attributes` caps the attributes returned across the whole response
(default and maximum `10000`), because the per-entity and per-aspect bounds
alone multiply to millions of rows. The budget is spent breadth-first: every
aspect receives its highest-ranked attribute before any aspect receives a
second.

Responses carry an `ETag` computed from the body. A request with a matching
`If-None-Match` header receives `304 Not Modified` with no body, so a client
polling an unchanged graph does not download or parse it again. The daemon
still runs the read to compute the tag.

Entities, aspects, and attributes carry `createdAt` and `updatedAt` as ISO 8601
UTC timestamps, or `null` when the stored value is missing or unparseable.

`metadata.truncated` reports which bounds omitted rows that exist:
`entities`, `aspects`, `attributes`, `dependencies`, and `assertions` are each
`true` when that part of the response is incomplete.

The dashboard requests 300 entities, matching the server limit, and a budget of
6,000 attributes. It renders no more than 20,000 nodes at once and labels the
view as limited when that display cap is reached or when `metadata.truncated`
reports omitted rows.

The dashboard saves the settled layout in the browser's IndexedDB, keyed by a
digest of the dashboard scope. Later loads start from the saved positions,
place new nodes beside their saved neighbors, and continue the simulation from
its saved heat instead of laying out the graph from scratch.

The route probes the Dreaming episodic backlog using the configured token
threshold and tokenizes at most 50 entries (with one additional source row as
a lookahead). The probe considers only sources still waiting for Dreaming, so
already delivered or reviewed sources do not use up its 50 slots. In `metadata.dreaming`,
`episodicTokensPending` is an exact number only when
`episodicBacklogProbe.kind` is `exact`; it is `null` for a threshold result or
an incomplete scan. The probe exposes its status, not a partial token count.
The dashboard labels incomplete backlog counts rather than displaying them as
exact.

Defaults: `limit=150`, `max_aspects_per_entity=6`,
`max_attributes_per_aspect=4`, and `dependency_limit=500`.

### GET /api/knowledge/hygiene

Return a report-only graph hygiene scan. Query parameters: `agent_id`, `limit`,
and `memory_limit`.

The response includes suspicious entities, duplicate canonical entity groups,
attribute rows missing `group_key` or `claim_key`, attributes without source
memories, and safe mention-link candidates where an existing entity name appears
in a memory that is not yet linked. This endpoint does not mutate graph data.

MCP exposes the same report as `knowledge_hygiene_report`.

## Entities, stats, and expansion

The entity and stats routes take the same optional `agent_id` as the navigation
routes. The expansion routes resolve the agent as described under each one.

### GET /api/knowledge/entities

Same handler as `GET /api/knowledge/navigation/entities`: list active entities
with structural counts, pinned entities first. Query parameters: `q`, `type`,
`limit` (default `50`, maximum `200`), and `offset`.

### GET /api/knowledge/entities/:id

Return one entity with aspect, attribute, constraint, and dependency counts,
incoming and outgoing dependency counts, and structural density. Returns `404`
when the entity is not in the agent scope.

### GET /api/knowledge/entities/:id/aspects

List the entity's aspects with attribute and constraint counts.

### GET /api/knowledge/entities/:id/aspects/:aspectId/attributes

List values under one aspect. Query parameters: `kind` (`attribute`, `claim`,
or `constraint`), `status` (`active`, `superseded`, or `deleted`), `limit`
(default `50`, maximum `200`), and `offset`.

### GET /api/knowledge/entities/:id/dependencies

List dependencies for an entity. Query parameter: `direction` (`incoming`,
`outgoing`, or `both`; default `both`).

### GET /api/knowledge/entities/pinned

List pinned entities with their `id`, `name`, and `pinnedAt`.

### POST /api/knowledge/entities/:id/pin

Pin an entity. Requires `modify`. The route applies the audited `pin_entity`
operation, so the change is recorded in `ontology_proposals`; the
`x-signet-actor` header sets the actor (default `operator`). Returns
`{ "pinned": true, "pinnedAt": ... }`, or `404` when the entity is not found.

### DELETE /api/knowledge/entities/:id/pin

Unpin an entity. Requires `modify`. Applies `unpin_entity` and returns
`{ "pinned": false }`, including when the entity is not found.

### GET /api/knowledge/entities/health

Per-entity predictor comparison health: comparison count, win rate, average
margin, and trend (`improving`, `stable`, or `declining`). Query parameters:
`since` (timestamp) and `min_comparisons` (default `3`). Returns an empty list
when the `predictor_comparisons` table does not exist.

### GET /api/knowledge/stats

Graph counts and coverage for the agent: entities, aspects, attributes,
claims, constraints, dependencies, unassigned memories, coverage percent, and
aspect-weight statistics.

### GET /api/knowledge/communities

List rows from `entity_communities` for the agent, largest first, with `id`,
`name`, `cohesion`, `member_count`, and timestamps. The response is
`{ "items": [...], "count": n }`.

### POST /api/knowledge/expand

Expand one entity with its constraints, aspects and values, dependencies, and
related memories. Requires `recall`. The agent comes from the credential's
scope, or `default`; this route does not read `agent_id`.

Body parameters: `entity` (required), `aspect` (optional aspect-name filter),
and `maxTokens` (default `2000`, maximum `10000`).

Traversal and hydration run on the database-owner boundary. A graph traversal
timeout or failure returns the available result with `partial: true` and a
`degradation` marker. An owner failure before focal resolution, or an owner
read error while expanding the result, returns `503` with
`code: "knowledge_graph_unavailable"`. When the exact name does not resolve,
the route falls back to matching the name's words and adds pinned entities, so
an unknown name can still expand a pinned entity; it returns `404` only when
no focal entity is found.

### POST /api/knowledge/expand/session

Find session summaries that mention an entity. Requires `recall`. Body
parameters: `entityName` (required), `agentId`, `sessionId`, `timeRange`
(`last_week`, `last_month`, or a timestamp), and `maxResults` (default `10`,
maximum `50`). The agent comes from `agentId` in the body or the
`x-signet-agent-id` header; otherwise from a session key of the form
`agent:<id>:...` in `sessionId` or `x-signet-session-key`; otherwise the
configured daemon agent. A credential scoped to a different agent gets `403`,
so a scoped caller should pass its agent explicitly. Project-scoped credentials only see their project's summaries.
Summary content is returned with credentials redacted.

### POST /api/graph/impact

Walk dependencies from one entity to show what it affects. Requires `recall`.
Body parameters: `entityId` (required), `agentId`, `direction` (`downstream`
or `upstream`; default `downstream`), and `maxDepth` (default `3`, maximum
`10`). The response groups entities by depth.

## Entity aliases

Entity aliases are reviewed ontology metadata used by prompt-submit entity
detection and navigation tooling. They do not create duplicate entities. Active
aliases are matched as exact normalized phrases and resolve back to the
canonical entity current view.

### GET /api/ontology/entities/:id/aliases

List aliases for an entity id. Query parameters: `agent_id` and `status`.
`status` may be `active`, `archived`, or `all`; it defaults to `active`.

```text
/api/ontology/entities/entity_signet/aliases?agent_id=ant&status=all
```

### POST /api/ontology/entities/:id/aliases

Create an active alias for an entity id. Body parameters: `alias`,
`confidence`, and `source`. `confidence` is clamped to `0..1` and defaults to
`1.0`.

```json
{
  "alias": "SignetAI",
  "confidence": 0.95,
  "source": "operator"
}
```

### DELETE /api/ontology/entities/:id/aliases/:aliasId

Archive an alias. Archived aliases are retained for inspection but are ignored
by prompt-submit entity matching.

CLI equivalents:

```bash
signet ontology entity alias list entity_signet --status all
signet ontology entity alias add entity_signet SignetAI --confidence 0.95 --source operator
signet ontology entity alias archive entity_signet alias_123
```


## Ontology proposal loop

Ontology maintenance writes reviewable proposals before mutating semantic graph
state. Read routes require `recall`; mutation routes require `modify`. All
routes accept optional `agent_id`.

### GET /api/ontology/proposals

List proposal records. Query parameters: `status`, `operation`, `limit`,
`offset`.

### GET /api/ontology/proposals/:id

Return one ontology proposal by id, scoped to the resolved `agent_id`. Returns
`404` when the proposal does not exist in that agent scope. Use this before
apply/reject flows when an operator needs to inspect the exact operation,
payload, rationale, risk, status, source provenance, and evidence that will be
promoted or rejected.

```text
/api/ontology/proposals/prop_123?agent_id=ant
```

### GET /api/ontology/proposals/conflicts

List pending `add_claim_value` proposal conflicts grouped by claim slot. Query
parameters: `agent_id` and `limit`. Each conflict group includes the entity,
aspect, group, claim key, competing values, and proposal ids so operators can
review contradictory pending proposals before consolidation or apply.

```text
/api/ontology/proposals/conflicts?agent_id=ant&limit=100
```

### GET /api/ontology/contradictions

List persisted contradiction observations between competing applied claim
values. The route is recall-authorized and always scoped to the resolved
`agent_id`. It defaults to `status=active`; pass `status=resolved` or
`status=all` to inspect resolved history. Optional filters are `entity`,
`entity_id`, `aspect_id`, `group`, `claim`, `source_id`, `limit`, and `offset`.
The response contains both claim ids and content, each side's confidence,
scope/visibility, source provenance, evidence references, detector, and
resolution metadata.

```text
/api/ontology/contradictions?agent_id=ant&entity=Signet&status=all
```

The initial persisted detector is deterministic and lexical only. An active
row means both claim rows are still active in the same slot and continue to
match the guard; it is not a third truth value and does not choose between
sources. Source removal retains the contradiction snapshot and marks it
resolved so callers can answer that evidence conflicted without reading a
deleted claim row.

### GET /api/ontology/contradictions/:id

Read one contradiction observation by id in the resolved agent scope. Returns
`404` when the id belongs to another agent or does not exist.

CLI equivalent:

```bash
signet ontology contradictions --agent ant --status all
signet ontology contradictions --entity Signet --group architecture --claim current_value
```

### GET /api/ontology/proposals/:id/evidence

Resolve a proposal's evidence references against session transcripts and
indexed memory artifacts. The endpoint never reads arbitrary filesystem paths.

### GET /api/ontology/claims/evidence

Resolve evidence for already-applied claim values from stored attribute
provenance. Applied rows include the applying proposal id and copied proposal
evidence when the value was promoted through the proposal loop, so this endpoint
returns exact proposal lineage before broader source fallback evidence. Query
parameters: `entity`, `aspect`, `group`, `claim`, `status`, `kind`, `limit`,
`offset`.

```text
/api/ontology/claims/evidence?entity=Signet&aspect=architecture&group=ontology&claim=proposal_loop
```

### GET /api/ontology/claims/explain

Return one bounded, authorized claim trace over the existing ontology
versions, linked epistemic assertions, proposal evidence, episodic sources,
and `derived_memory_sources` reverse lineage. This endpoint is read-only and
does not create a second provenance store or widen cross-agent recall.

Required query parameters are `entity`, `aspect`, `group`, and `claim`.
Optional parameters are `kind` (`attribute`, `claim`, or `constraint`),
`version_limit` (1–50, default 20), `premise_limit` (1–100, default 50),
`reverse_limit` (1–100, default 50), `max_depth` (0–3, default 3),
`agent_id`, and `session_key`.

The resolved agent follows the normal scoped-agent/recall permission path.
Project-scoped tokens can only inspect linked claim memories, premises, and
reverse dependents in their project. A supplied session key may also be sent
as `x-signet-session-key`; conflicting values are rejected, and remote calls
must bind the session to the resolved agent.

Premises must resolve to an existing same-agent canonical episodic source
(`memory`, `artifact`, `transcript`, or `summary`). When a premise includes an
exact `quote`, the quote must occur in the immutable source content. Fabricated
or mismatched references return `409`; cross-agent, cross-project, or
cross-session references return `403`. Session-scoped traces fail closed when
the source session cannot be proven. Deleted, superseded, stale, and
incomplete source records are reported as invalidated or unverified and are
never returned as verified evidence.

The response includes `current`, `versions`, `competing`, `assertions`,
`premises`, `reverse`, `authorization`, `integrity`, `traversal`, and
`latencyMs`. `versions`, `premises`, and `reverse` each expose their bounded
items and truncation state. `integrity.status` is `verified`, `unverified`, or
`invalidated` so consumers cannot silently treat an old explanation as current
truth.

CLI and MCP equivalents:

```bash
signet ontology explain-claim Signet architecture ontology proposal_loop
signet ontology explain-claim Signet architecture ontology proposal_loop --session-key session-123 --json
```

MCP clients call `signet_explain_claim` with the same selectors and bounds.

### GET /api/ontology/links/:id/evidence

Resolve evidence for an already-applied ontology link from stored dependency
provenance. Links applied through proposals include the applying proposal id and
copied proposal evidence before broader source fallback evidence.

### GET /api/ontology/assertions

List source-attributed epistemic assertions. Assertions record who claimed,
believed, observed, decided, preferred, denied, or questioned something about an
entity without promoting that statement into current ontology truth. Query
parameters: `agent_id`, `observer_id`, `entity`, `entity_id`, `predicate`,
`status`, `speaker`, `source_kind`, `source_id`, `query`, `limit`, and `offset`.

`observer_id` is the explicit observer-scoped projection for directional reads.
In the current agent-only model it must match the authorized `agent_id`; arbitrary
peer observer identities are rejected. Omitting it preserves the existing
agent-scoped query behavior.

Valid predicates are `claims`, `believes`, `observed`, `decided`, `prefers`,
`denies`, and `questions`. Valid statuses are `active`, `archived`,
`superseded`, and `all` for list reads.

```text
/api/ontology/assertions?entity=Signet&observer_id=ant&predicate=believes&speaker=Nicholai
```

### GET /api/ontology/assertions/:id

Return one epistemic assertion by id, scoped to the resolved `agent_id`.
The optional `observer_id` query parameter must match that authorized agent
scope. Returns `404` when the assertion does not exist in that agent scope.

```text
/api/ontology/assertions/assertion_123?agent_id=ant&observer_id=ant
```

### POST /api/ontology/assertions

Create a source-attributed epistemic assertion. Body parameters: `agent_id`,
`observer_id`, `entity` or `entity_id`, `predicate`, `content`, `speaker`,
`asserted_at`, `confidence`, `evidence`, `source_kind`, `source_id`,
`source_path`, `source_root`, `claim_attribute_id`, and `created_by`.

`observer_id` is optional and must match the authorized `agent_id`. It records
the same agent-only observer projection returned by assertion queries; it does
not authorize writing on behalf of another agent.

Every assertion must include either structured `evidence` or source provenance
fields. If `claim_attribute_id` is supplied, the referenced applied claim value
must be active and belong to the same agent and subject entity.

### POST /api/ontology/assertions/:id/link-claim

Link an existing assertion to an applied claim attribute. Body parameters:
`agent_id` and `attribute_id`. The daemon rejects cross-agent and cross-entity
links, and it only accepts active claim attribute rows.

### POST /api/ontology/assertions/:id/archive

Archive an assertion without deleting evidence. Body parameters: `agent_id`,
`actor`, and `reason`.

### POST /api/ontology/assertions/:id/supersede

Create a replacement assertion and mark the old assertion `superseded`. Body
parameters match assertion creation plus `agent_id`. Omitting `predicate`
preserves the old assertion predicate; pass a predicate only when the epistemic
meaning is intentionally changing. Omitting source fields inherits source
provenance from the old assertion, but replacement content is still required.
Supersede keeps the old subject entity; use a new assertion when the subject
entity changes.

CLI equivalents:

```bash
signet ontology assertions --entity Signet --predicate believes --speaker Nicholai
signet ontology assertion create --entity Signet --predicate believes --content "Signet should model attributed beliefs." --source-kind transcript
signet ontology assertion show <assertion-id>
signet ontology assertion link-claim <assertion-id> --attribute-id <claim-attribute-id>
signet ontology assertion archive <assertion-id> --reason "superseded by newer evidence"
signet ontology assertion supersede <assertion-id> --content "Updated attributed belief." --source-kind transcript
signet ontology assertion import --file assertions.json
```

### POST /api/ontology/extract

Extract candidate ontology proposals and source-attributed assertions from an
agent-scoped transcript or memory artifact. Body parameters: `from`, `agent_id`,
`write_proposals`, `write_assertions`, `created_by`, `limit`, `use_provider`,
`provider_timeout_ms`, and `provider_max_tokens`. `from` accepts refs such as
`transcript:<id>`, `artifact:<source_path>`, or `source:<source_path>`.

The route dry-runs by default. `write_proposals` saves pending proposals for a
person to apply explicitly; extraction never applies claims or writes assertions.
`write_assertions: true` is rejected. Sources are resolved under the caller's
read scope before any provider call. Proposals and applied claims retain their
source citations and inherit the source labels, including later reclassification.
When `use_provider` is true, the route uses the configured
`memory_extraction` inference workload and falls back to deterministic
extraction if no valid provider proposals are returned. Provider-returned
`questions` are surfaced in the response for review; this route does not persist
first-class question objects yet.

### POST /api/ontology/consolidate

Consolidate pending ontology proposals into higher-confidence pending proposals.
Body parameters: `agent_id`, `status`, `limit`, `write_proposals`, `created_by`,
`use_provider`, `provider_timeout_ms`, and `provider_max_tokens`. The route
dry-runs by default. Provider-backed consolidation uses the configured
`memory_extraction` inference workload and never mutates ontology state directly;
it writes only pending proposals when `write_proposals` is true. Only proposals
readable by the caller contribute to counts or provider inputs; consolidated
proposals retain the supporting evidence and its labels.

### POST /api/ontology/proposals

Create one pending ontology proposal.

### POST /api/ontology/proposals/batch

Create multiple pending proposals atomically.

### POST /api/ontology/proposals/:id/apply

Apply one pending proposal through its explicit operation handler.

### POST /api/ontology/proposals/:id/reject

Reject one pending proposal without mutating graph state.

### POST /api/ontology/proposals/repair/duplicates

Detect duplicate same-agent entities and optionally write merge proposals.

### POST /api/ontology/proposals/repair/merge-plan

Plan a merge of source entities into a target entity. Requires `modify`. Body
parameters: `target_entity` or `target_entity_id`, `source_entities` or
`source_entity_ids`, `force`, `write_proposal`, `created_by`, `rationale`, and
`evidence`. The response lists the target, sources, impact counts, warnings,
risk, and the `merge_entities` payload. Pinned sources or a type mismatch
block the plan unless `force` is true. The route writes a pending proposal only
when `write_proposal` is true and the plan is not blocked; otherwise it returns
`dryRun: true`.

### POST /api/ontology/operations/apply

Run one ontology operation. Requires `modify`. Body parameters: `operation`,
`payload` (required, non-empty), `agent_id`, `actor` (or the `x-signet-actor`
header; default `operator`), `reason`, `evidence`, `confidence`, `risk`,
`source_kind`, `source_id`, `source_path`, `source_root`, `dry_run`, and
`propose`.

`dry_run` applies the operation inside a transaction, returns the result, and
rolls back. `propose` writes a pending proposal instead of applying. The two
cannot be combined. Otherwise the operation is applied and recorded as an
`applied` row in `ontology_proposals`. Operation semantics, `force`, and write
caps are described in the [Knowledge Graph reference](/knowledge-graph/#ontology-operations).

### POST /api/ontology/operations/batch

Run up to 500 operations. Requires `modify`. Body parameters: `operations`
(or `items`), each with `operation`, `payload`, and optional `reason`,
`evidence`, `confidence`, `risk`, and source fields, plus top-level
`agent_id`, `actor`, source fields, `dry_run`, and `propose`. An applied batch
runs in one transaction, and any failure rolls back the whole batch. A dry-run
batch reports per-operation failures in `errors`.

### GET /api/ontology/claims/versions

List every version of one claim slot. Requires `recall`. Query parameters:
`entity`, `aspect`, `group`, and `claim` (all required), plus `kind`
(`attribute`, `claim`, or `constraint`) and `agent_id`.

### GET /api/ontology/claims/version

Return one version of a claim slot. Same parameters as
`GET /api/ontology/claims/versions`, plus a required `version` number. Returns
`404` when that version does not exist.


## Dreaming

Dreaming is a periodic knowledge-graph consolidation process that uses a
smart model to merge, prune, and enrich the entity graph.

Each pass type runs under a policy prompt: `hygiene` for
`incremental-hygiene` passes, `content` for `incremental-content` passes, and
`combined` for `incremental` and `compact` passes. Signet ships a default
policy for each. To replace one, set it under `memory.dreaming.policies` in
`agent.yaml`, or edit it under Settings → Advanced → Dreaming in the dashboard:

```yaml
memory:
  dreaming:
    policies:
      content: |
        File claims only for decisions and shipped changes.
```

- A configured policy replaces the default for its pass type. Pass types you
  do not set keep the default.
- A blank value keeps the default. A value that is not text, or is longer than
  64,000 characters, keeps the default. An unknown pass type key is ignored.
  The daemon logs a warning for each and reports it in
  `config.policyProblems` from `GET /api/dream/status`, which the dashboard
  shows next to the policy.
- The daemon reads the policies and `enabled` when each pass starts, so an edit
  applies to the next pass without a restart. Other Dreaming settings, such as
  `tokenThreshold`, `timeout`, and `maxConcurrentPasses`, are read when the
  daemon starts and need a restart.
- `DREAMING.md` and `kind: dreaming` identity entries are retired. The daemon
  ignores them and logs a warning at startup when `identity.special` still
  lists one.
- A policy cannot change the tools, their descriptions, or the write gate.
  Citation, scope, and provenance checks apply to every pass.
- After the policy, the daemon appends the pass's agent scopes when there is
  more than one, the codemode note when `codemode` is on, a directed
  instruction when one was given, the pass history, pending attention, and the
  current time.
- Each pass records the policy it ran under: `policySource` is `default` or
  `custom`, and `policyHash` is the SHA-256 of the policy text. The text is
  stored once per distinct policy and returned by
  `GET /api/dream/passes/:passId/policy`. The dashboard shows it in the pass
  details. Passes from before this record have `null` for both fields.

### GET /api/dream/status

In a claimed organization, passes and logs are visible only through the caller's
agent reach and the pass compartment's audience. This also gates policy, runbook,
tool-call, history, attention, and SSE reads. Hidden SSE attachment returns the
same 404 as a missing pass. A stream emits a terminal `overflow` event before
closing when its pass becomes unreadable or its scoped pending queue overflows.
Unscoped `state`, `scheduler`, and `episodicTokensPending` values are `null` rather
than exposing shared counters.

Return the current dreaming worker state, configuration, recent passes,
quarantined evidence, and pending agent-scoped semantic attention. Attention
is operational context for work such as due reviews, hygiene, contested claims,
or an explicitly requeued evidence source; it never copies or replaces
episodic evidence. Requires `admin` permission.

**Query parameters**

| Parameter  | Type   | Required | Description                                  |
|------------|--------|----------|----------------------------------------------|
| `agentId`  | string | no       | Agent ID (default: daemon configured agent)  |
| `agent_id` | string | no       | Alias for `agentId`                          |
| `measure`  | string | no       | `1` probes the episodic backlog now          |

`episodicTokensPending` normally reports the last measurement, which is `null`
when none is fresh. With `measure=1` the route runs the bounded backlog probe:
an exact count when at most 50 sources are waiting, `null` when more are.

`config.policies` holds the policy each pass type runs under, and
`config.defaultPolicies` holds the built-in ones. `config.policyProblems` maps
each `agent.yaml` policy entry that is not in use, such as
`dreaming.policies.content`, to the reason. It lists entries that are not
text, are over 64,000 characters, or name an unknown pass type, and is empty
when there are none. A null or blank entry keeps the default without a
problem.

**Response**

```json
{
  "enabled": true,
  "worker": {
    "running": true,
    "active": false,
    "activeAgentId": null,
    "activePasses": [
      { "passId": "pass-uuid", "mode": "incremental" }
    ]
  },
  "episodicTokensPending": 42000,
  "state": {
    "tokensSinceLastPass": 42000,
    "lastPassAt": "2026-04-01T12:00:00.000Z",
    "lastPassId": "abc-123",
    "lastPassMode": "incremental"
  },
  "config": {
    "tokenThreshold": 100000,
    "maxPassTokens": 200000,
    "backfillOnFirstRun": true,
    "maxInputTokens": 128000,
    "maxOutputTokens": null,
    "maxConcurrentPasses": 2,
    "codemode": false,
    "timeout": 300000,
    "policies": {
      "hygiene": "You are a bounded Signet maintenance agent. ...",
      "content": "File claims only for decisions and shipped changes.\n",
      "combined": "You are a bounded Signet maintenance agent. ..."
    },
    "defaultPolicies": {
      "hygiene": "You are a bounded Signet maintenance agent. ...",
      "content": "You are a bounded Signet maintenance agent. ...",
      "combined": "You are a bounded Signet maintenance agent. ..."
    },
    "policyProblems": {}
  },
  "passes": [
    {
      "id": "pass-uuid",
      "mode": "incremental",
      "status": "completed",
      "startedAt": "2026-04-01T12:00:00.000Z",
      "completedAt": "2026-04-01T12:05:00.000Z",
      "tokensConsumed": 8000,
      "mutationsApplied": 12,
      "mutationsSkipped": 3,
      "mutationsFailed": 1,
      "summary": "Merged 3 duplicate entities, pruned 5 junk attributes",
      "error": null,
      "policyHash": "5be07c19a3d2f640…",
      "policySource": "custom"
    }
  ],
  "exclusions": [
    {
      "sourceKind": "artifact",
      "sourceId": "sources/notebook/large-export.md",
      "reason": "semantic_operation_rejected",
      "failureClass": "quote_mismatch",
      "retryCount": 0,
      "passId": "pass-uuid",
      "excludedAt": "2026-04-01 12:00:00",
      "requeueRequestedAt": null,
      "resolvedAt": null
    }
  ],
  "attention": [
    {
      "id": "attention-uuid",
      "kind": "review_due",
      "subjectRef": "entity:aster",
      "details": { "reason": "review_after reached" },
      "priority": 90,
      "createdAt": "2026-04-01 12:00:00"
    }
  ]
}
```

The `episodicTokensPending` field is a number only when a recent exact
backlog measurement is available for the resolved agent. It is `null` when the
backlog has not been measured, the cached measurement was invalidated, or the
measurement expired. The status endpoint does not perform an unbounded token
scan to populate this field.

A pass's `tokensConsumed` is the total token count its inference target
reported for the pass. It is `null` when the target reported no usage. A pass
recorded by an earlier release without reported usage holds an estimate of its
prompt size instead.

The status response also includes `reviewedEvidence`, containing immutable
source revisions that a completed pass fully inspected and intentionally found
to contain no durable fact. These rows are excluded from scan-first backlog
accounting but remain available to direct evidence lookup and recall. The
`reviewedEvidence` rows include `sourceCapturedAt`, `sourceEntryId`,
`sourceRevision`, `reason`, `passId`, and `reviewedAt`, so the terminal decision
is tied to one exact source revision rather than to a mutable source ID.

An exclusion preserves only the source identity and processing status; it does
not modify or discard the underlying episodic evidence. Current Dreaming passes
record `semantic_operation_rejected` when the daemon rejects an agent's cited
semantic operation. Oversized immutable evidence is instead resumed at a safe
boundary across passes and is not quarantined.

Transient exclusions are classified as `incomplete_transcript`,
`source_projection`, `scope_mismatch`, or `quote_mismatch`. The worker compares
the current canonical source fingerprint with the quarantined fingerprint and
automatically requests a bounded retry when a repair is visible. Automatic
retries use the repair cooldown and hourly budget, allow at most three attempts
per exclusion, and mint the same scoped `evidence_requeue` attention as an
explicit request. An unchanged source, an unknown failure, or a source outside
the agent scope remains quarantined. The exclusion row stays auditable until a
subsequent accepted citation resolves it.

An attention item is selected with the next scoped pass and rendered as
non-evidentiary context. It resolves when the pass applies a hygiene operation
citing it, or when the agent explicitly declines it (the `decline_attention`
operation, used when the agent inspects the target and judges it should stay as
is). Records the agent could not complete stay pending, and a failed pass
leaves everything pending. The worker can run for pending attention even
when no new episodic evidence has arrived, while normal failure backoff still
applies.

### GET /api/dream/evidence/coverage

Organization callers receive `{ agentId, status: "unavailable", reason:
"scoped_totals_omitted" }`; the legacy global delivery and token counters are not
an audience-scoped coverage measure.

Report how much eligible episodic evidence Dreaming has delivered and reviewed
in one agent scope, using the same eligibility enumeration and evidence cursor
the pass pipeline uses. Read-only; reads run through the database owner.
Requires `admin` permission. Read the report after Dreaming has drained its
backlog and ingestion has stopped: a source that becomes eligible mid-scan may
fall outside the walked cursor window, and the walk reports such drift by
setting `scanComplete` to false.

**Query parameters**

| Parameter  | Type   | Required | Description                                  |
|------------|--------|----------|----------------------------------------------|
| `agentId`  | string | no       | Agent ID (default: daemon configured agent)  |
| `agent_id` | string | no       | Alias for `agentId`                          |

**Response**

```json
{
  "agentId": "noam",
  "sources": {
    "eligible": 12,
    "fullyReviewed": 10,
    "partiallyReviewed": 1,
    "neverDelivered": 1
  },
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
    "artifact": { "sources": { "eligible": 3 }, "chars": { "eligible": 7000 } },
    "transcript": { "sources": { "eligible": 5 }, "chars": { "eligible": 32000 } }
  }
}
```

`dreamedFraction` is `chars.reviewed / chars.eligible`, or `null` when no
evidence is eligible. Eligible evidence is the episodic sources the pass
pipeline itself enumerates (requeued evidence is counted once, by cursor
paging); reviewed characters come from the evidence cursor, which only
advances through review. `consumedByCursorBasis` splits consumed characters by
`dreaming_evidence_consumption.cursor_basis`: a `delivery` basis is legacy
consumption without a matching review and is never counted as reviewed.
`stalledRows` counts sources with `stalled_passes > 0`.

The scan walks the whole agent scope as a sequence of bounded database-owner
jobs (100 sources, 100 passes, or 100 classifications per job) within an
overall budget of 100,000 sources, 50,000 passes, and a two-minute deadline.
`scanComplete` is false when the budget or deadline ran out, a bounded result
was truncated, or the number of eligible sources changed during the scan.
Treat an incomplete result as partial: sources added during the scan make the
counts lower bounds, and sources that left the eligible set can leave counts
above the current eligible population. `fullyReviewed` is true only when the scan
completed, evidence was eligible, `chars.unreviewed` is zero, and
`chars.consumedWithoutReview` is zero. Requests for an agent ID that is
not registered return 404. Like `GET /api/dream/status`, the route requires
`admin` permission; an `admin` token may read any agent's coverage, while a
scoped non-admin token can only read its own scope.

### GET /api/dream/passes/active

List the currently running passes in the resolved agent scope. This is the
selection endpoint used by `signet dream attach`: the CLI attaches implicitly
only when this list contains exactly one item. Requires `admin` permission.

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

The response is always scoped to the daemon's current agent context unless an
agent selector is supplied through the existing scoped-agent headers/query
parameters. A pass ID from another agent is never accepted by the live stream
route.

### GET /api/dream/passes/:passId/events

Open a read-only Server-Sent Events (SSE) stream for one agent-scoped pass.
Requires `admin` permission. The optional `after` query parameter, or the
`Last-Event-ID` header, resumes after a non-negative event cursor:

```text
GET /api/dream/passes/pass-uuid/events?after=42
Accept: text/event-stream
```

The `snapshot` event includes the current pass metadata, replay window, and
persisted token/cache/cost and mutation counters. Counters may be `null` until
the pass writes its final measurements.

Subsequent events carry a monotonic `id` and include visible assistant text,
Pi lifecycle transitions, tool start/progress/end events, detailed `tool_trace`
events, session metadata, and a terminal `pass_completed` or `pass_failed`
event. Tool arguments, progress payloads, results, traces, session prompt data, full
message frames, and provider-emitted reasoning deltas are available in the
stream by default. The legacy `verbose` query value is accepted but does not
change the event payload. In `signet dream attach`, reasoning deltas appear in
the activity timeline as `Model reasoning`; **Ctrl+V** toggles the local raw
event-data view without reconnecting. A provider may omit reasoning events or
provide only partial summaries; the stream reports what it emits and does not
promise a complete or faithful chain-of-thought transcript.

This admin-only diagnostic stream does not redact event content. Event payloads
remain size-bounded; a truncated payload is marked as such. Tool traces and Pi
events remain ephemeral; the durable `dreaming_passes` and
`dreaming_tool_calls` rows are the audit source.

When the requested cursor is outside the bounded in-memory replay window, the
stream sends a `gap` event with `requestedCursor`, `availableFrom`,
`availableTo`, and `reason`. The snapshot is authoritative and the client can
continue from the latest cursor. Heartbeats are sent as SSE comments so idle
connections remain detectable. Slow viewers are disconnected once their
bounded stream queue fills and can reconnect from the last delivered cursor.

### POST /api/dream/exclusions/requeue

Request one quarantined or reviewed evidence source be considered again after
correcting the model or configuration issue that caused it to be rejected, or
after deciding that a previously reviewed source deserves another look.
Requires `admin` permission.

**Request body**

```json
{
  "sourceKind": "artifact",
  "sourceId": "sources/notebook/large-export.md",
  "agentId": "noam"
}
```

`sourceKind` must be one of `memory`, `artifact`, `transcript`, or `summary`.
`sourceId` is the identifier returned by `GET /api/dream/status`. `agentId`
uses the same scoped-agent resolution as Dreaming trigger requests.

For `memory`, `artifact`, and `transcript`, returns `404` when neither the
scoped transient exclusion nor a reviewed revision is active. When both states
exist for those kinds, both are cleared. Summary sources retain their retired
requeue behavior: a transient summary exclusion returns `410`, and a reviewed
summary can be reopened only when no transient summary exclusion is active.
Requeueing also records an `evidence_requeue` attention item, so it can wake a
scoped Dreaming pass without waiting for unrelated new evidence. The same
endpoint reopens a `reviewedEvidence` disposition for the requested source;
the response includes `reviewedExcluded: true` when that state was cleared.

### POST /api/dream/operations

Apply a batch of cited ontology operations for an external Dreaming agent.
Requires `modify` permission and a `passId` naming a running pass owned by the
caller's agent whose partition the caller can read. An administrator may omit
`passId` only when explicitly targeting an agent. Hidden, foreign, and absent
citations return the same error and are rejected before any effects. Writes
inherit cited evidence labels. Pass-bound tool calls enforce the same ownership
and readability checks; knowing a pass ID is not authorization.

**Request body**

```json
{
  "agentId": "noam",
  "actor": "dreaming-agent",
  "operations": [
    {
      "operation": "set_claim_value",
      "payload": { "entityId": "entity-id", "aspect": "role", "value": "Engineer" },
      "reason": "The cited note explicitly identifies this role.",
      "evidence": [{ "source_ref": "artifact:note.md", "quote": "..." }],
      "confidence": 0.9
    }
  ]
}
```

`operations` must contain 1–100 entries. Each entry must use one of the same closed,
payload-validated ontology operation schemas exposed by `apply_ontology_ops`
from `GET /api/dream/tools`; a write requires a canonical episodic source and
an exact supporting quote. The daemon validates every input, citation, and
resolvable target before it mints hygiene attention or writes graph state. It
then applies operations in order through bounded, yielding write transactions.
Each operation's savepoint, provenance, and attention resolution are atomic,
while an application failure is reported without blocking later operations.
The whole request is not an all-or-nothing transaction. If writer admission
fails after earlier chunks committed, the response is `503` with the committed
`items`, `retryable: true`, and `retryFrom`. Retry only the uncommitted suffix,
never the returned prefix; replace any earlier `attention:$<index>` reference with `attention:<uuid>` built from the flag item’s returned `result.attentionId`. Other validation failures
return `400`; a fully handled request returns `200`.
`agentId` uses scoped-agent resolution and cannot cross the credential's agent
scope.

**Provenance by operation.** Content operations (claims, entities, links)
require exact-quote evidence. Archives and entity merges require hygiene
attention provenance (`attention:$<index>` or `attention:<uuid>`).
`merge_aspects` and `rename_aspect` restructure an entity's existing aspects
without adding facts, so any pass may apply them with a `reason` and no
evidence or attention; a `merge_aspects` that cites a hygiene flag still
resolves that flag. An entity holds at most
`memory.pipelineV2.traversal.maxWriteAspectsPerEntity` aspects (default 20).
Creating one past the cap fails with the entity's existing aspects listed, so
the pass can file under one of them or merge or rename to make room.

**Claim time.** `add_claim_value`, `set_claim_value`, and
`supersede_claim_value` accept `occurredAt` and `occurredUntil` for an event,
`validFrom` and `validUntil` for a state, and `timePrecision` (`day`, `week`,
`month`, `year`, or `approximate`). Values are ISO dates or timestamps resolved
against the cited source's capture time; a date-only value defaults to `day`
precision. `supersede_claim_value` also accepts `reviewAfter`. The time is
stored on the claim and returned in its version history, and the claim's
semantic memory gets matching `occurred` and `valid` temporal edges, so
temporal recall finds claims by when the event happened rather than when it
was filed. An `occurred` edge without `occurredUntil` spans the precision:
a day for `day` and `approximate`, a week, month, or year otherwise. Edges are derived from the claim and removed when its memory is
purged.

When a claim arrives for a slot whose active claim has a later evidence time
(`validFrom`, else `occurredAt`), the incoming claim is recorded as already
superseded by the active one and the result names it in
`supersededByNewerEvidence`. When the evidence times are equal (two updates on
the same day) or neither claim has one, the claim whose cited source was
captured later stays current, so the order Dreaming happens to file sources in
does not decide the current value. A claim whose source has no capture time
falls back to the newest write.

Claim text that contains a relative time such as "yesterday", "last
weekend", or "three weeks ago" and no absolute date is rejected before any
write, with an error asking for the absolute date and the matching time field.
A relative phrase kept next to its resolved date ("the next week (week of
2023-06-05)") is allowed, as are durations ("in one day") and vague times with
no anchor ("recently").

Claim text that names an ISO date (`2023-04-15`) must also set a claim time
(`occurredAt`, `validFrom`, `validUntil`, or `reviewAfter`); otherwise that
operation is rejected with an error asking for the time field, using
`timePrecision: approximate` when the source is vague ("shortly before
2023-04-15"). Without a stored time, date-filtered recall cannot find the
claim.

### GET /api/dream/passes/:passId/tools

Return the local, ordered Pi capability trace for one Dreaming pass: every
tool's input, output, success result, and latency. The route is agent-scoped
and requires `admin` permission. It is intended for reviewing whether the
agent searched graph or episodic evidence before proposing semantic writes.

### GET /api/dream/passes/:passId/policy

Return the policy one Dreaming pass ran under. The route is agent-scoped and
requires `admin` permission. It returns `404` when the pass does not exist for
the resolved agent, and `policy: null` for a pass recorded before policies were.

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

Return deterministic, agent-scoped semantic quality measures for the current
Dreaming graph. `citationCoverage` counts active claim values that retain an
exact quote in canonical proposal evidence plus a resolvable episodic source;
a source pointer without a quote is not citation coverage. `graphGarbageRate` applies the shared
entity-quality classifier and detects possessive duplicates, excluding
source-native topology. `structureQuality` reports the unknown entity-type
rate, exact `profile` aspect rate, and generic-aspect rate (`profile`,
`details`, `general`, and `information`) for model-ablation comparisons.
Requires `admin` permission.

### GET /api/dream/tools

List the canonical Dreaming capability registry, including each capability's
JSON Schema. Pi sessions, restricted Dreaming MCP, and `signet dream` bind
this same registry; clients must not reproduce a separate tool list. Requires
`modify` permission.

`list_aspect_claims` returns each active claim with its evidence quote and
`source_ref`; `include: ["contradictions"]` adds the aspect's persisted
competing-claim observations, exposing claim snapshots and their source and
evidence metadata without selecting a winner. Correction still goes through
`apply_ontology_ops` and the normal proposal governance path. Dependency links
come from `get_entity` with `include: ["links"]`. `walk_links`, `get_evidence`,
and `list_contradictions` were removed from the registry; callers use these
options instead.

Each pass prompt also carries the pending attention for the pass's scopes
(hygiene, review_due, contested_claim, evidence_requeue, and surprisal, as fits
the pass mode), up to 20 records per kind with long text bounded, so a pass
works its queue without polling `attention_list`. `attention_list` remains for
kinds marked `"more": true` and for re-checking after the pass flags something.
The prompt ends with the current date and time in the daemon's local timezone,
for judging what is current, upcoming, or past due; relative times inside
evidence still resolve against each source's `capturedAt`.

A `contested_claim` record with reason `source_changed` names a claim whose
source was edited after the claim was filed and no longer contains the cited
quote. Source re-indexing writes it instead of deleting the claim. A content
pass reads the source's current text and keeps the claim (`decline_attention`),
supersedes it with a quote from the new text, or archives it with
`archive_claim_value` citing the record as `attention:<id>`, the one archive a
content pass may make. Deleting a synced file or provider item writes the same
record with reason `source_removed`, and the pass archives the claim unless other
evidence still states it. Removing a whole source still purges its Dreaming rows.

`memory_head_commit` is the sole working-memory publication capability. Submit
its complete retained entry set with exact source/quote support and the revision
and hash from `memory_head_read`, under the active content pass. The owner renders
the body and records removals for omitted entries. The rendered body, one
`- text` line per entry, must be at most 1000 tokens. `memory_head_read` reports
the head's `tokens` and `maxTokens`, plus `committedTokens` for the committed
entries during a content pass. An over-budget commit returns `INVALID_HEAD`
with its `tokens` and `maxTokens` and is not staged, so the pass can shorten the
entries and commit again. `curate_memory_head` is retired
and returns 404; historical freeform audit rows remain intact. Every content
pass stages exactly one commit, even when nothing changes: resubmit the current
entries, or an empty entry set while the head is still empty. An empty set never
clears a published head. Record deferrals and no-change explanations with
`runbook_write`.

### POST /api/dream/tools/:capability

Public organization reads use the same caller predicate as knowledge navigation,
not an internal pass's broader derivation access. `memory_head_read` returns a
scoped rendering with readable token counts and no global revision/hash metadata.
`validate_proposal` reports `duplicateCheck: "unavailable"` when the legacy merge
candidate detector cannot enforce that predicate; its scoped claim/conflict
checks remain available. Internal pass writes keep their separate pass binding.

Invoke one canonical Dreaming capability through the daemon. This is the
transport binding for restricted MCP and shell-driven harnesses; the daemon
validates the registry schema and pins all reads and writes to the credential's
agent scope. Requires `modify` permission.

**Request body**

```json
{
  "agentId": "noam",
  "input": { "query": "deployment target" }
}
```

`passId` is optional. A request that names a pass is served by that running
pass's own tools: the same capability set, agent scopes, write caps, evidence
cursor, and tool-call trace an in-process agent gets. The daemon binds those
tools while an ACPX agent runs the pass, and only for the pass's own agent.
The response is `409` when the pass is not accepting tool calls, `404` for a
capability the pass does not expose, and `403` for another agent's credential
or a scope the pass does not allow. A `passId` that is not a non-empty string
is rejected with `400`. A request without `passId` runs outside any pass and
cannot use `review_evidence`, `runbook_write`, or `memory_head_commit`.

`input` must satisfy the selected capability's schema from `GET /api/dream/tools`.
For example, `search_entities` accepts `query`, `type`, `limit`, and `offset`;
`apply_ontology_ops` accepts a cited `operations` batch. Its schema is a
closed union of the 19 audited ontology operations and each operation's
payload fields, so clients can validate an operation before attempting a
write. The daemon bounds each write transaction by operation count and
elapsed processing time, yielding between chunks while preserving request
order. `check_entity_label`, `find_duplicate_entities`, and
`check_contradiction` expose the daemon's read-only deterministic guards so a
reasoner can consult them before proposing a write; cited operation validation
and semantic writes remain daemon-owned. The request body cannot supply a
second agent scope inside `input`. A writer failure after a committed prefix
returns `503` with `retryable: true`, `retryFrom`, and the committed `items`;
retry only `operations.slice(retryFrom)`, never the returned prefix.
`runbook_write` stores one short structured note on a currently running pass.
`zoom_history` opens a line of the scope's pass history (see **Pass history**
below): `zoom_history(id, n)` returns the two lines it was merged from, and
`n = 1` returns that pass's record (note, operation counts and failures,
evidence window, unresolved quarantines). CLI callers supply that pass with `--pass-id`; the Pi
and restricted ACPX bindings receive it from the daemon-owned pass context.

**Pass history.** Each Dreaming pass starts with the scope's pass history in
its prompt instead of reading recent pass logs: one line per earlier pass,
oldest first, with older passes folded pairwise into coarser lines so the
history stays within a fixed budget (24,000 bytes) however many passes have
run. Lines read `id+n|text`, covering passes `id` through `id+n-1`. The prompt
shows only the coarsest line covering each stretch of passes, so building it
reads a few lines per level of folding rather than the whole history. After a
pass finishes, while it still holds its slot, the daemon asks the same
Dreaming model, in a fresh request with no tools and no pass context, to
merge two adjacent lines while that scope set's history is over the full
24,000-byte budget, and otherwise to compress the next finished pass's stored record into one line of
at most 512 bytes; a line still over 512 bytes after three attempts is cut at
the limit, and longer lines stored before that rule are shown cut, ending in
`…`. Lines are stored in `dreaming_history_nodes` and derived from the
pass records, which stay the verbatim source. A pass appears in the history
once its line is built; a pass whose line could not be built is retried the
next time the history of the same scope set is compacted, after a later pass
in that scope set. The merged pair is the one most overdue: each pair's age in
passes, divided by the number of passes it covers, so old fine-grained lines
merge before old coarse ones and a coarse line can wait while newer pass lines
merge. If the lines do not fit the budget, the prompt shows the newest lines
that fit and a first line saying how many older lines it left out. History is
kept per scope set: a pass sees only the history of passes whose scopes are
all within its own. The prompt omits the `scopes=` heading only when the one
scope set with history is exactly the pass's own; otherwise each scope set is
shown under a `scopes=` heading, whose value is what `zoom_history` takes to
open its lines. The budget, headings included, is split equally between those
scope sets, its own first. Each one shown gets at least 2,048 bytes, and a
note names how many scope sets it left out when they do not all fit. A scope
set whose heading alone leaves less than 2,048 bytes is always left out, so
it does not crowd out the ones after it. Lines
left out only because several scope sets share the budget stay out until the
pass sees fewer scope sets: compaction does not merge for a share.
`zoom_history` refuses lines outside the pass's scopes.

### POST /api/dream/trigger

Manually trigger a dreaming pass. Requires `admin` permission.
An optional `compartmentId` selects its classification partition; omitting it or
passing `null` selects unclassified evidence. A classified trigger requires the
caller to belong to the entire partition audience and to have unrestricted project
access. A partition outside the caller's audience is rejected before a pass is admitted.
Returns `202 Accepted` immediately and runs the pass in the background
(passes can take up to several minutes on large graphs).
The daemon keeps the worker available for manual triggers when automatic
Dreaming is disabled; scheduled sweeps remain idle. The pipeline must be
enabled, must not be paused, and mutations must not be frozen. Returns 409 when
no pass can start, 503 if the pipeline prevents worker startup, and 503 with
`"No inference provider is connected"` when no inference route resolves.

An incremental trigger may start several passes. The daemon splits the agents
that are not already in a running pass into up to `memory.dreaming.maxConcurrentPasses`
groups (default 2), balanced by evidence backlog, and runs one pass per group.
A group holds at most `memory.dreaming.maxPassTokens` of measured backlog
(default 200,000 tokens, range 10,000-2,000,000); an agent whose backlog alone
exceeds it gets a group to itself. The same budget caps the evidence one pass is
delivered: once the delivery queue has served about `maxPassTokens` of evidence
(estimated at four characters per token), it closes (`deliveryClosed: true`) and
the rest waits for the next pass, so even one agent with a very large backlog
works through it in passes that can finish. Agents that do not fit wait for a later
trigger or sweep, so every pass stays small enough to finish and commit before
its `timeout`. Scheduled content sweeps use the same budget for their one pass
and leave out agents with no backlog.
It never starts more passes than `worker.maxLlmConcurrency` allows, because a
pass waiting for a shared LLM permit would spend its own timeout waiting. The
daemon allows that many Pi agent workers plus three for retained dashboard chats.
Each pass may read and write only its own group's agents. Admission is partitioned
by agent and classification compartment. By default, one pass runs per partition;
`memory.dreaming.maxPassesPerScope` (1–16, default 1) allows extra incremental
passes when a deep backlog and spare global inference slots permit them. Concurrent
passes lease whole evidence sources through the database owner, receive disjoint
queue pages, and cannot settle evidence held by a peer. Expired leases and leases
from failed passes become available again. One shared pass handles a partition's
attention queue; its peers focus on evidence.

A pass has one classification label. Its queue contains only that exact label;
historical evidence and graph reads can also use unclassified material and labels
that are subsets of its own. New derivations inherit the pass label. Renaming,
archiving, merging, superseding, or deleting another label's rows is rejected with
`compartment_mismatch` before the operation changes anything. Classification changes
invalidate running pass authority, so stale model context cannot authorize a later
write. In an organization using personal agents, the organization agent is a read
aggregator and does not Dream; with the single-agent model it Dreams normally.

Connector-bound evidence identifies the human speaker and a person entity in the
pass's agent. Account and grant management maintain one structural person entity
per authorized human in that agent, with disambiguated names when needed. Entity
responses include `personUserId` for these structural identities; ordinary entities
omit it. Dreaming
never creates, renames, merges, or archives these identities. An ordinary entity
with the same name cannot block account creation, grants, or identity renames.
A `create_entity` request for an existing person’s name resolves to that person
without changing either entity; new claims attach to the person. Renaming an ordinary entity to a
person’s name is rejected with `person_identity_immutable`. Self-disclosures are
filed under the same person across classification partitions, even when a person
never says their name. The identity remains unclassified; its claims, aliases, and
other derived children retain their own pass label and audience. Missing identity
state defers processing with `person_identity_missing`, rather than inventing a
replacement person. Imported documents and conversations retain their external authors.
History, tool traces, runbooks, and curated head streams retain their pass label.
Only the unclassified curated head is projected to public `MEMORY.md`; a classified
head remains in its scoped database stream.

The first pass starts immediately; the other groups start
only after it completes a tool call, so an unavailable provider is not called once
per group. The response's `passId` is the first pass. `worker.activePasses` in
`GET /api/dream/status` lists every running pass that includes the requested
agent, as `passId` and `mode` only (no other agent's id or scopes), and
`worker.activeAgentId` is the requested agent while it is dreaming, otherwise `null`; the trigger is complete when it
is empty. Compact passes, directed passes, and scheduled content and hygiene
passes run alone. `maxOutputTokens` is unset by default, so each reply may use
the model's own output limit. `maxInputTokens` (default 128,000) sizes evidence
reads: a delivery-queue page holds up to a sixteenth of it (32,000 characters by
default, at least 16,000), so most sessions arrive whole instead of in
2,000-character fragments. Lower it for a model with a small context window.
A Dreaming pass retries provider throttling and transient provider errors up to
eight times with exponential backoff capped at 60 seconds (about four minutes in
total) before the pass fails; interactive chat keeps the shorter default.
`memory.dreaming.codemode` (default `false`) moves Dreaming's read-only lookups
(`search_entities`, `get_entity`, `list_aspect_claims`, `validate_proposal`,
`attention_list`, `zoom_history`)
behind Pi's `codemode` tool, so a pass can batch them in one script. Evidence
reads and writes stay direct calls, and scripts cannot call them. Nested calls
run through the same audited tools and are traced like direct calls.

Poll `GET /api/dream/status` and check `passes[0].status` for completion, or
use `GET /api/dream/passes/:passId/events` for a live read-only view.

**Request body**

```json
{
  "mode": "incremental",
  "agentId": "noam"
}
```

`mode` is `"incremental"` (default) or `"compact"`. `agentId` is optional
and defaults to the daemon configured agent; `agent_id`, the `agentId` query
parameter, the `agent_id` query parameter, and `x-signet-agent-id` are also
accepted.

Optional `instructionSourceRef` identifies already-recorded evidence in the resolved
agent scope. The daemon retrieves the complete instruction from that evidence;
inaccessible, missing, or fragmented instructions fail explicitly. A directed
pass stays within that agent scope and runs even if its normal backlog is empty.
The instruction uses the existing audited Dreaming tools and citation gates.

Explicit triggers always run the combined `incremental` runbook (hygiene
queue first, then content ingestion). The worker's scheduled sweep passes,
in contrast, alternate between two focused runbooks when both kinds of work
are pending — `incremental-hygiene` (attention queue only) and
`incremental-content` (new evidence only) — so content ingestion gets a
guaranteed turn even while the hygiene queue stays full (#1098). The pass
row's `mode` column and the status response's `state.lastPassMode` record
the runbook that actually ran.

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


## Checkpoints

Session checkpoints track continuity state at compaction boundaries.

### GET /api/checkpoints

List session checkpoints for a project.

**Query parameters**

| Parameter | Type   | Required | Description                          |
|-----------|--------|----------|--------------------------------------|
| `project` | string | yes      | Project path to filter by            |
| `limit`   | integer | no      | Max results (default: 10, max: 100)  |

**Response**

```json
{
  "checkpoints": [
    {
      "session_key": "abc-123",
      "project": "/path/to/project",
      "trigger": "periodic",
      "created_at": "2026-02-21T10:00:00.000Z"
    }
  ],
  "count": 1
}
```

### GET /api/checkpoints/:sessionKey

Get all checkpoints for a specific session.

**Response**

```json
{
  "checkpoints": [ ... ],
  "count": 3
}
```

For public `zoom_history` reads, `id` is a zero-based position among readable leaf passes, not a stored history index. Ranges contain at most 128 readable leaf passes. Internal Dreaming passes retain their compressed history-tree addressing. Hidden passes and physical rowid changes do not shift public positions.
