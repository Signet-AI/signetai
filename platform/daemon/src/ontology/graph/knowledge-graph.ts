import { reconcileContradictionsInTx } from "@signet/core-binding";
import { isAgentWriteFencedInTx } from "../../agents/identity/removal";
import { knowledgeReadDb, type KnowledgeReadDb } from "./hygiene";
import { readScopeSql, type ReadScope } from "../../recall/scope/read-scope";
import type { AttributeStatus } from "@signet/core";
import { SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES } from "@signet/core";
import type { DbAccessor, ReadDb } from "../../db/owner/accessor";
import { DbOwnerError } from "../../db/owner/errors";
import { runWriteTxAsync } from "../../db/owner/accessor";
import { utcTimestampMs } from "../../dreaming/evidence/episodic-sources";
import type { DreamingEpisodicBacklogProbe } from "../../dreaming/passes/dreaming";
import { getDreamingEpisodicTokenBacklogCachedOrNull } from "../../dreaming/passes/token-cache";

function toCanonicalName(raw: string): string {
	return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function now(): string {
	return new Date().toISOString();
}

function parseJsonArray(value: unknown): readonly unknown[] {
	if (typeof value !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function resolveEntityIdByName(
	db: ReadDb,
	params: {
		readonly agentId: string;
		readonly name: string;
	},
	readScope?: ReadScope,
): string | null {
	const scope = readScope ? readScopeSql("", readScope, { visibility: null }) : { sql: "", args: [] };
	const canonical = toCanonicalName(params.name);
	if (canonical.length === 0) return null;
	const escaped = canonical.replace(/\\/g, "\\\\").replace(/[%_]/g, "\\$&");
	const starts = `${escaped}%`;
	const contains = `%${escaped}%`;
	const row = db
		.prepare(
			`SELECT id
			 FROM entities
			 WHERE agent_id = ? ${scope.sql}
			   AND COALESCE(status, 'active') = 'active'
			   AND (
					COALESCE(canonical_name, LOWER(name)) = ?
					OR LOWER(name) = ?
					OR COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\'
					OR LOWER(name) LIKE ? ESCAPE '\\'
					OR COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\'
					OR LOWER(name) LIKE ? ESCAPE '\\'
			   )
			 ORDER BY
			   CASE
				 WHEN COALESCE(canonical_name, LOWER(name)) = ? THEN 0
				 WHEN LOWER(name) = ? THEN 1
				 WHEN COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\' THEN 2
				 WHEN LOWER(name) LIKE ? ESCAPE '\\' THEN 3
				 WHEN COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\' THEN 4
				 WHEN LOWER(name) LIKE ? ESCAPE '\\' THEN 5
				 ELSE 6
			   END ASC,
			   mentions DESC,
			   updated_at DESC,
			   name ASC
			 LIMIT 1`,
		)
		.get(
			params.agentId,
			...scope.args,
			canonical,
			canonical,
			starts,
			starts,
			contains,
			contains,
			canonical,
			canonical,
			starts,
			starts,
			contains,
			contains,
		) as { readonly id: string } | undefined;
	return row?.id ?? null;
}

export async function propagateMemoryStatus(accessor: DbAccessor, agentId: string): Promise<number> {
	return await runWriteTxAsync(accessor, (db) => {
		if (isAgentWriteFencedInTx(db, agentId)) return 0;
		const stale = db
			.prepare(
				`SELECT id
				 FROM entity_attributes
				 WHERE agent_id = ?
				   AND status = 'active'
				   AND memory_id IS NOT NULL
				   AND memory_id NOT IN (
				     SELECT id FROM memories WHERE is_deleted = 0
				   )`,
			)
			.all(agentId) as Array<Record<string, unknown>>;
		if (stale.length === 0) return 0;

		const ids = stale.flatMap((row) => (typeof row.id === "string" ? [row.id] : []));
		if (ids.length === 0) return 0;

		const placeholders = ids.map(() => "?").join(", ");
		db.prepare(
			`UPDATE entity_attributes
			 SET status = 'superseded', updated_at = ?
			 WHERE id IN (${placeholders}) AND agent_id = ?`,
		).run(now(), ...ids, agentId);
		reconcileContradictionsInTx(db, { agentId, affected: { kind: "agent" } });
		return ids.length;
	});
}

const SOURCE_CLAIM_ENTITY_TYPES = ["source_document", "source_document_reference"] as const;

function isoTimestamp(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const ms = utcTimestampMs(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export interface ConstellationAttribute {
	readonly id: string;
	readonly content: string;
	readonly kind: "attribute" | "constraint" | "claim";
	readonly importance: number;
	readonly confidence: number;
	readonly memoryId: string | null;
	readonly status: AttributeStatus;
	readonly version: number;
	readonly versionRootId: string | null;
	readonly previousAttributeId: string | null;
	readonly groupKey: string | null;
	readonly claimKey: string | null;
	readonly sourceKind: string | null;
	readonly sourceId: string | null;
	readonly sourcePath: string | null;
	readonly sourceRoot: string | null;
	readonly proposalId: string | null;
	readonly proposalEvidenceCount: number;
	readonly createdAt: string | null;
	readonly updatedAt: string | null;
}

export interface ConstellationAssertion {
	readonly id: string;
	readonly subjectEntityId: string;
	readonly claimAttributeId: string | null;
	readonly predicate: string;
	readonly content: string;
	readonly confidence: number;
	readonly speaker: string | null;
	readonly sourceKind: string | null;
	readonly sourceId: string | null;
	readonly sourcePath: string | null;
	readonly sourceRoot: string | null;
	readonly evidenceCount: number;
	readonly assertedAt: string;
}

export interface ConstellationAspect {
	readonly id: string;
	readonly name: string;
	readonly weight: number;
	readonly status: "active" | "archived";
	readonly proposalId: string | null;
	readonly createdAt: string | null;
	readonly updatedAt: string | null;
	readonly attributes: readonly ConstellationAttribute[];
}

export interface ConstellationEntity {
	readonly id: string;
	readonly agentId: string;
	readonly name: string;
	readonly entityType: string;
	readonly mentions: number;
	readonly pinned: boolean;
	readonly status: "active" | "archived";
	readonly proposalId: string | null;
	readonly sourceId: string | null;
	readonly sourceKind: string | null;
	readonly sourcePath: string | null;
	readonly createdAt: string | null;
	readonly updatedAt: string | null;
	readonly aspects: readonly ConstellationAspect[];
}

export interface ConstellationDependency {
	readonly sourceEntityId: string;
	readonly targetEntityId: string;
	readonly dependencyType: string;
	readonly strength: number;
	readonly status: "active" | "archived";
	readonly proposalId: string | null;
	readonly proposalEvidenceCount: number;
}

export interface ConstellationProposal {
	readonly id: string;
	readonly operation: string;
	readonly confidence: number;
	readonly rationale: string;
	readonly evidenceCount: number;
	readonly sourceKind: string | null;
	readonly sourcePath: string | null;
	readonly updatedAt: string;
	readonly targetEntityId: string | null;
	readonly targetEntityName: string | null;
	readonly targetAspectName: string | null;
	readonly preview: string | null;
}

export interface ConstellationBacklogProbeSummary {
	readonly kind: DreamingEpisodicBacklogProbe["kind"];
}

export interface ConstellationDreamingSummary {
	readonly episodicTokensPending: number | null;
	readonly episodicBacklogProbe: ConstellationBacklogProbeSummary | null;
	readonly consecutiveFailures: number;
	readonly lastPassAt: string | null;
	readonly lastPassId: string | null;
	readonly lastPassMode: string | null;
	readonly latestPass: {
		readonly id: string;
		readonly mode: string;
		readonly status: string;
		readonly completedAt: string | null;
		readonly mutationsApplied: number | null;
		readonly mutationsSkipped: number | null;
		readonly mutationsFailed: number | null;
	} | null;
}

export interface ConstellationProposalSummary {
	readonly pending: number;
	readonly appliedRecent: number;
	readonly failedRecent: number;
}
export interface ConstellationTruncation {
	readonly entities: boolean;
	readonly aspects: boolean;
	readonly attributes: boolean;
	readonly dependencies: boolean;
	readonly assertions: boolean;
}

export interface ConstellationGraph {
	readonly entities: readonly ConstellationEntity[];
	readonly dependencies: readonly ConstellationDependency[];
	readonly assertions: readonly ConstellationAssertion[];
	readonly proposals: readonly ConstellationProposal[];
	readonly metadata: {
		readonly dreaming: ConstellationDreamingSummary;
		readonly proposals: ConstellationProposalSummary;
		readonly truncated: ConstellationTruncation;
	};
}

export interface ConstellationGraphOptions {
	readonly limit?: number;
	readonly maxAspectsPerEntity?: number;
	readonly maxAttributesPerAspect?: number;
	readonly maxAttributes?: number;
	readonly dependencyLimit?: number;
	readonly assertionLimit?: number;
	readonly backlogProbe?: DreamingEpisodicBacklogProbe;
	readonly allAgents?: boolean;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
	return Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value as number), min), max) : fallback;
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => "?").join(", ");
}

async function getConstellationAllAgentIds(
	db: KnowledgeReadDb,
	agentId: string,
	_readScope?: ReadScope,
): Promise<readonly string[]> {
	const rows = (await db
		.prepare("SELECT id FROM agents UNION SELECT DISTINCT agent_id AS id FROM entities")
		.all()) as Array<Record<string, unknown>>;
	const ids = new Set<string>([agentId]);
	for (const row of rows) if (typeof row.id === "string" && row.id.trim().length > 0) ids.add(row.id);
	return [...ids];
}

async function getConstellationVisibleAgentIds(
	db: KnowledgeReadDb,
	agentId: string,
	_readScope?: ReadScope,
): Promise<readonly string[]> {
	const ids = new Set<string>([agentId]);
	try {
		const rows = (await db
			.prepare("SELECT id FROM agents WHERE id = ? OR read_policy = 'shared'")
			.all(agentId)) as Array<Record<string, unknown>>;
		for (const row of rows) {
			if (typeof row.id === "string" && row.id.trim().length > 0) {
				ids.add(row.id);
			}
		}
	} catch {}
	return [...ids];
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
	if (typeof value !== "string") return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function readStringValue(record: Record<string, unknown>, keys: readonly string[]): string | null {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
	}
	return null;
}

function previewFromProposalPayload(payload: Record<string, unknown>): string | null {
	const value = readStringValue(payload, ["value", "content", "name", "target", "reason"]);
	if (!value) return null;
	return value.length > 140 ? `${value.slice(0, 137)}...` : value;
}

function resolveProposalTargetEntity(
	payload: Record<string, unknown>,
	entitiesById: ReadonlyMap<string, string>,
	entitiesByName: ReadonlyMap<string, string>,
): { readonly id: string | null; readonly name: string | null } {
	const id = readStringValue(payload, ["entity_id", "target_entity_id", "target_id"]);
	if (id && entitiesById.has(id)) return { id, name: entitiesById.get(id) ?? null };

	const name = readStringValue(payload, ["entity", "target_entity", "name", "target"]);
	if (!name) return { id: null, name: null };
	return { id: entitiesByName.get(toCanonicalName(name)) ?? null, name };
}

async function getConstellationDreamingSummary(
	db: KnowledgeReadDb,
	agentId: string,
	backlogProbe?: DreamingEpisodicBacklogProbe,
	readScope?: ReadScope,
): Promise<ConstellationDreamingSummary> {
	if (
		readScope &&
		readScope.organizationMode !== false &&
		(readScope.reach.kind !== "all" || readScope.compartments !== "all")
	)
		return {
			episodicTokensPending: null,
			episodicBacklogProbe: null,
			consecutiveFailures: 0,
			lastPassAt: null,
			lastPassId: null,
			lastPassMode: null,
			latestPass: null,
		};
	let state:
		| {
				consecutive_failures: number;
				last_pass_at: string | null;
				last_pass_id: string | null;
				last_pass_mode: string | null;
		  }
		| undefined;
	let latestPass:
		| {
				id: string;
				mode: string;
				status: string;
				completed_at: string | null;
				mutations_applied: number | null;
				mutations_skipped: number | null;
				mutations_failed: number | null;
		  }
		| undefined;
	try {
		state = (await db
			.prepare(
				`SELECT consecutive_failures, last_pass_at, last_pass_id, last_pass_mode
			 FROM dreaming_state WHERE agent_id = ?`,
			)
			.get(agentId)) as typeof state;
		latestPass = (await db
			.prepare(
				`SELECT id, mode, status, completed_at, mutations_applied, mutations_skipped, mutations_failed
			 FROM dreaming_passes
			 WHERE agent_id = ?
			 ORDER BY created_at DESC
			 LIMIT 1`,
			)
			.get(agentId)) as typeof latestPass;
	} catch {
		state = undefined;
		latestPass = undefined;
	}

	return {
		episodicTokensPending:
			backlogProbe === undefined
				? getDreamingEpisodicTokenBacklogCachedOrNull(agentId)
				: backlogProbe.kind === "exact"
					? backlogProbe.tokens
					: null,
		episodicBacklogProbe: backlogProbe
			? {
					kind: backlogProbe.kind,
				}
			: null,
		consecutiveFailures: Math.max(0, state?.consecutive_failures ?? 0),
		lastPassAt: state?.last_pass_at ?? null,
		lastPassId: state?.last_pass_id ?? null,
		lastPassMode: state?.last_pass_mode ?? null,
		latestPass: latestPass
			? {
					id: latestPass.id,
					mode: latestPass.mode,
					status: latestPass.status,
					completedAt: latestPass.completed_at,
					mutationsApplied: latestPass.mutations_applied,
					mutationsSkipped: latestPass.mutations_skipped,
					mutationsFailed: latestPass.mutations_failed,
				}
			: null,
	};
}

async function getConstellationProposalSummary(
	db: KnowledgeReadDb,
	agentId: string,
	_readScope?: ReadScope,
): Promise<ConstellationProposalSummary> {
	const counts = (await db
		.prepare(
			`SELECT SUM(status = 'pending') AS pending,
			        SUM(status = 'applied' AND updated_at >= datetime('now', '-7 days')) AS applied,
			        SUM(status = 'failed' AND updated_at >= datetime('now', '-7 days')) AS failed
			 FROM ontology_proposals
			 WHERE agent_id = ?`,
		)
		.get(agentId)) as { pending: number | null; applied: number | null; failed: number | null } | undefined;
	return {
		pending: counts?.pending ?? 0,
		appliedRecent: counts?.applied ?? 0,
		failedRecent: counts?.failed ?? 0,
	};
}

const CONSTELLATION_PAGE_ROWS = 500;

async function readConstellationPages(
	limit: number,
	read: (count: number, offset: number) => Promise<unknown>,
): Promise<{ readonly rows: Array<Record<string, unknown>>; readonly omitted: boolean }> {
	const rows = new Map<unknown, Record<string, unknown>>();
	let omitted = false;
	let offset = 0;
	let size = CONSTELLATION_PAGE_ROWS;
	while (offset < limit) {
		const count = Math.min(size, limit - offset);
		try {
			const page = (await read(count, offset)) as Array<Record<string, unknown>>;
			for (const row of page) rows.set(row.id, row);
			if (page.length < count) break;
			offset += count;
			size = Math.min(CONSTELLATION_PAGE_ROWS, size * 2);
		} catch (error) {
			if (!(error instanceof DbOwnerError) || error.code !== "DB_OWNER_RESULT_TOO_LARGE") throw error;
			if (count === 1) {
				omitted = true;
				offset++;
			} else size = Math.ceil(count / 2);
		}
	}
	return { rows: [...rows.values()], omitted };
}

export const MAX_CONSTELLATION_ATTRIBUTES = 10_000;

export async function getKnowledgeGraphForConstellation(
	_accessor: DbAccessor,
	agentId: string,
	options: ConstellationGraphOptions = {},
	readScope?: ReadScope,
): Promise<ConstellationGraph> {
	const limit = boundedInteger(options.limit, 150, 1, 300);
	const maxAspectsPerEntity = boundedInteger(options.maxAspectsPerEntity, 6, 1, 25);
	const maxAttributesPerAspect = boundedInteger(options.maxAttributesPerAspect, 4, 1, 250);
	const maxAttributes = boundedInteger(
		options.maxAttributes,
		MAX_CONSTELLATION_ATTRIBUTES,
		1,
		MAX_CONSTELLATION_ATTRIBUTES,
	);
	const dependencyLimit = boundedInteger(options.dependencyLimit, 500, 1, 2000);
	const assertionLimit = boundedInteger(options.assertionLimit, 250, 1, 1000);

	return await (async (db) => {
		const visibleAgentIds =
			options.allAgents || readScope?.reach.kind === "all"
				? await getConstellationAllAgentIds(db, agentId, readScope)
				: await getConstellationVisibleAgentIds(db, agentId, readScope);
		const agentPlaceholders = placeholders(visibleAgentIds.length);
		const topologyPlaceholders = placeholders(SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES.length);
		const sourceClaimEntityTypePlaceholders = placeholders(SOURCE_CLAIM_ENTITY_TYPES.length);
		const entityRows = (await db
			.prepare(
				`SELECT e.id, e.agent_id, e.name, e.entity_type, e.mentions, e.pinned, e.status, e.proposal_id,
				        e.source_id, e.source_kind, e.source_path, e.created_at, e.updated_at
				 FROM entities e
				 WHERE e.agent_id IN (${agentPlaceholders})
				   AND COALESCE(e.status, 'active') = 'active'
				   AND (
						NOT (
							LOWER(TRIM(e.entity_type)) IN (${topologyPlaceholders})
							OR (LOWER(TRIM(e.entity_type)) = 'source' AND e.source_root IS NOT NULL)
						)
						OR (
							LOWER(TRIM(e.entity_type)) IN (${sourceClaimEntityTypePlaceholders})
							AND (e.agent_id, e.source_id, e.source_path) IN (
								SELECT attr.agent_id, attr.source_id, attr.source_path
								FROM entity_attributes attr
								WHERE attr.source_root = 'dreaming'
								  AND attr.status = 'active'
							)
						)
				   )
				   -- Entity mentions are a legacy-memory projection. Dreaming writes
				   -- semantic structure with episodic provenance directly, so a valid
				   -- entity can have zero legacy mentions and any entity type.
				   AND (
						e.mentions > 0
						OR e.pinned = 1
						OR EXISTS (
							SELECT 1 FROM entity_aspects asp
							WHERE asp.entity_id = e.id
							  AND asp.agent_id = e.agent_id
							  AND COALESCE(asp.status, 'active') = 'active'
						)
						OR EXISTS (
							SELECT 1 FROM entity_dependencies dep
							WHERE dep.agent_id = e.agent_id
							  AND COALESCE(dep.status, 'active') = 'active'
							  AND (dep.source_entity_id = e.id OR dep.target_entity_id = e.id)
						)
				   )
				 ORDER BY e.pinned DESC, e.mentions DESC, e.name ASC, e.id ASC
				 LIMIT ?`,
			)
			.all(
				...visibleAgentIds,
				...SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES,
				...SOURCE_CLAIM_ENTITY_TYPES,
				limit + 1,
			)) as Array<Record<string, unknown>>;
		const truncated = {
			entities: entityRows.length > limit,
			aspects: false,
			attributes: false,
			dependencies: false,
			assertions: false,
		};
		entityRows.length = Math.min(entityRows.length, limit);

		const entityIds = entityRows.map((r) => r.id as string).filter((id) => typeof id === "string");

		if (entityIds.length === 0) {
			return {
				entities: [],
				dependencies: [],
				assertions: [],
				proposals: [],
				metadata: {
					dreaming: await getConstellationDreamingSummary(db, agentId, options.backlogProbe, readScope),
					proposals: await getConstellationProposalSummary(db, agentId, readScope),
					truncated,
				},
			};
		}

		const entityIdSet = new Set(entityIds);
		const entityIdPlaceholders = placeholders(entityIds.length);
		const aspectStatement = db.prepare(
			`SELECT id, entity_id, name, weight, status, proposal_id, created_at, updated_at, rn
				 FROM (
				   SELECT id, entity_id, name, weight, status, proposal_id, created_at, updated_at,
				          ROW_NUMBER() OVER (
							  PARTITION BY entity_id
							  ORDER BY CASE WHEN EXISTS (
								  SELECT 1
								  FROM entity_attributes attr
								  WHERE attr.aspect_id = entity_aspects.id
									AND attr.agent_id = entity_aspects.agent_id
									AND attr.status = 'active'
									AND attr.kind = 'claim'
									AND (
									attr.source_id IS NOT NULL OR
									attr.source_path IS NOT NULL OR
									NULLIF(TRIM(attr.source_kind), '') IS NOT NULL
								)
							  ) THEN 0 ELSE 1 END,
							  weight DESC,
							  name ASC,
							  id ASC
						  ) AS rn
				   FROM entity_aspects
				   WHERE agent_id IN (${agentPlaceholders})
				     AND COALESCE(status, 'active') = 'active'
				     AND entity_id IN (${entityIdPlaceholders})
				 ) ranked_aspects
				 WHERE rn <= ?
				 ORDER BY entity_id ASC, weight DESC, name ASC, id ASC
				 LIMIT ? OFFSET ?`,
		);
		const aspectPage = await readConstellationPages(entityIds.length * (maxAspectsPerEntity + 1), (count, offset) =>
			aspectStatement.all(...visibleAgentIds, ...entityIds, maxAspectsPerEntity + 1, count, offset),
		);
		const aspectRows = aspectPage.rows;
		truncated.aspects = aspectPage.omitted;

		const aspectsByEntity = new Map<
			string,
			Array<{
				id: string;
				name: string;
				weight: number;
				status: "active" | "archived";
				proposalId: string | null;
				createdAt: string | null;
				updatedAt: string | null;
			}>
		>();
		const aspectIds: string[] = [];

		for (const row of aspectRows) {
			const entityId = row.entity_id as string;
			if (!entityIdSet.has(entityId)) continue;
			if (Number(row.rn) > maxAspectsPerEntity) {
				truncated.aspects = true;
				continue;
			}
			const bucket = aspectsByEntity.get(entityId) ?? [];
			const aspectId = row.id as string;
			aspectIds.push(aspectId);
			bucket.push({
				id: aspectId,
				name: row.name as string,
				weight: Number(row.weight ?? 0.5),
				status: row.status === "archived" ? "archived" : "active",
				proposalId: typeof row.proposal_id === "string" ? row.proposal_id : null,
				createdAt: isoTimestamp(row.created_at),
				updatedAt: isoTimestamp(row.updated_at),
			});
			aspectsByEntity.set(entityId, bucket);
		}

		const attrsByAspect = new Map<string, ConstellationAttribute[]>();
		if (aspectIds.length > 0) {
			const aspectIdSet = new Set(aspectIds);
			const aspectIdPlaceholders = placeholders(aspectIds.length);
			const ranked = (await db
				.prepare(
					`SELECT id, rn FROM (
					   SELECT id, aspect_id,
					          ROW_NUMBER() OVER (
						  PARTITION BY aspect_id
						  ORDER BY CASE WHEN kind = 'claim' THEN 0 ELSE 1 END,
							       importance DESC,
							       id ASC
					          ) AS rn
					   FROM entity_attributes
					   WHERE agent_id IN (${agentPlaceholders}) AND status = 'active' AND aspect_id IN (${aspectIdPlaceholders})
					 ) ranked_attributes
					 WHERE rn <= ?
					 ORDER BY rn ASC, aspect_id ASC
					 LIMIT ?`,
				)
				.all(...visibleAgentIds, ...aspectIds, maxAttributesPerAspect + 1, maxAttributes + 1)) as Array<{
				id: string;
				rn: number;
			}>;
			const keptIds = ranked
				.filter((row) => row.rn <= maxAttributesPerAspect)
				.slice(0, maxAttributes)
				.map((row) => row.id);
			const attrStatement = db.prepare(
				`SELECT a.id, a.aspect_id, a.content, a.kind, a.importance, a.confidence, a.memory_id, a.status,
				        a.version, a.version_root_id, a.previous_attribute_id,
				        a.group_key, a.claim_key, a.source_kind, a.source_id, a.source_path, a.source_root,
				        a.proposal_id, a.proposal_evidence, a.created_at, a.updated_at
				 FROM json_each(?) ranked
				 LEFT JOIN entity_attributes a ON a.id = ranked.value
				 ORDER BY ranked.key ASC`,
			);
			const attrPage = await readConstellationPages(keptIds.length, (count, offset) =>
				attrStatement.all(JSON.stringify(keptIds.slice(offset, offset + count))),
			);
			truncated.attributes = attrPage.omitted || ranked.length > keptIds.length;
			for (const row of attrPage.rows) {
				const aspectId = row.aspect_id as string;
				if (!aspectIdSet.has(aspectId)) continue;
				const bucket = attrsByAspect.get(aspectId) ?? [];
				bucket.push({
					id: row.id as string,
					content: row.content as string,
					kind: row.kind as "attribute" | "constraint" | "claim",
					importance: Number(row.importance ?? 0.5),
					confidence: Number(row.confidence ?? 0),
					memoryId: typeof row.memory_id === "string" ? row.memory_id : null,
					status: row.status as AttributeStatus,
					version: typeof row.version === "number" ? row.version : 1,
					versionRootId: typeof row.version_root_id === "string" ? row.version_root_id : null,
					previousAttributeId: typeof row.previous_attribute_id === "string" ? row.previous_attribute_id : null,
					groupKey: typeof row.group_key === "string" ? row.group_key : null,
					claimKey: typeof row.claim_key === "string" ? row.claim_key : null,
					sourceKind: typeof row.source_kind === "string" ? row.source_kind : null,
					sourceId: typeof row.source_id === "string" ? row.source_id : null,
					sourcePath: typeof row.source_path === "string" ? row.source_path : null,
					sourceRoot: typeof row.source_root === "string" ? row.source_root : null,
					proposalId: typeof row.proposal_id === "string" ? row.proposal_id : null,
					proposalEvidenceCount: parseJsonArray(row.proposal_evidence).length,
					createdAt: isoTimestamp(row.created_at),
					updatedAt: isoTimestamp(row.updated_at),
				});
				attrsByAspect.set(aspectId, bucket);
			}
		}

		const entitiesById = new Map<string, string>();
		const entitiesByName = new Map<string, string>();
		const entities: ConstellationEntity[] = entityRows.map((row) => {
			const eid = row.id as string;
			const name = row.name as string;
			entitiesById.set(eid, name);
			entitiesByName.set(toCanonicalName(name), eid);
			const aspects: ConstellationAspect[] = (aspectsByEntity.get(eid) ?? []).map((asp) => ({
				id: asp.id,
				name: asp.name,
				weight: asp.weight,
				status: asp.status,
				proposalId: asp.proposalId,
				createdAt: asp.createdAt,
				updatedAt: asp.updatedAt,
				attributes: attrsByAspect.get(asp.id) ?? [],
			}));
			return {
				id: eid,
				agentId: row.agent_id as string,
				name,
				entityType: row.entity_type as string,
				mentions: typeof row.mentions === "number" ? row.mentions : 0,
				pinned: row.pinned === 1,
				status: row.status === "archived" ? "archived" : "active",
				proposalId: typeof row.proposal_id === "string" ? row.proposal_id : null,
				sourceId: typeof row.source_id === "string" ? row.source_id : null,
				sourceKind: typeof row.source_kind === "string" ? row.source_kind : null,
				sourcePath: typeof row.source_path === "string" ? row.source_path : null,
				createdAt: isoTimestamp(row.created_at),
				updatedAt: isoTimestamp(row.updated_at),
				aspects,
			};
		});

		const depStatement = db.prepare(
			`SELECT id, source_entity_id, target_entity_id, dependency_type, strength, status, proposal_id, proposal_evidence
				 FROM entity_dependencies
				 WHERE agent_id IN (${agentPlaceholders})
				   AND COALESCE(status, 'active') = 'active'
				   AND source_entity_id IN (${entityIdPlaceholders})
				   AND target_entity_id IN (${entityIdPlaceholders})
				 ORDER BY strength DESC,
				          source_entity_id ASC,
				          target_entity_id ASC,
				          dependency_type ASC,
				          id ASC
				 LIMIT ? OFFSET ?`,
		);
		const depPage = await readConstellationPages(dependencyLimit + 1, (count, offset) =>
			depStatement.all(...visibleAgentIds, ...entityIds, ...entityIds, count, offset),
		);
		const depRows = depPage.rows;
		truncated.dependencies = depPage.omitted || depRows.length > dependencyLimit;
		depRows.length = Math.min(depRows.length, dependencyLimit);

		const dependencies: ConstellationDependency[] = depRows.map((row) => ({
			sourceEntityId: row.source_entity_id as string,
			targetEntityId: row.target_entity_id as string,
			dependencyType: row.dependency_type as string,
			strength: Number(row.strength ?? 0.5),
			status: row.status === "archived" ? "archived" : "active",
			proposalId: typeof row.proposal_id === "string" ? row.proposal_id : null,
			proposalEvidenceCount: parseJsonArray(row.proposal_evidence).length,
		}));

		let assertionRows: Array<Record<string, unknown>> = [];
		try {
			const assertionStatement = db.prepare(
				`SELECT a.id, a.subject_entity_id, a.claim_attribute_id, a.predicate,
						        a.content, a.confidence, a.speaker, a.evidence,
						        a.source_kind, a.source_id, a.source_path, a.source_root,
						        a.asserted_at
					 FROM epistemic_assertions a
					 WHERE a.agent_id IN (${agentPlaceholders})
					   AND a.subject_entity_id IN (${entityIdPlaceholders})
					   AND a.status = 'active'
					 ORDER BY a.confidence DESC, a.asserted_at DESC, a.id ASC
				 LIMIT ? OFFSET ?`,
			);
			const assertionPage = await readConstellationPages(assertionLimit + 1, (count, offset) =>
				assertionStatement.all(...visibleAgentIds, ...entityIds, count, offset),
			);
			assertionRows = assertionPage.rows;
			truncated.assertions = assertionPage.omitted || assertionRows.length > assertionLimit;
			assertionRows.length = Math.min(assertionRows.length, assertionLimit);
		} catch (error) {
			if (!(error instanceof Error) || !error.message.includes("no such table: epistemic_assertions")) throw error;
		}
		const assertions: ConstellationAssertion[] = assertionRows.map((row) => ({
			id: row.id as string,
			subjectEntityId: row.subject_entity_id as string,
			claimAttributeId: typeof row.claim_attribute_id === "string" ? row.claim_attribute_id : null,
			predicate: row.predicate as string,
			content: row.content as string,
			confidence: Number(row.confidence ?? 0),
			speaker: typeof row.speaker === "string" ? row.speaker : null,
			sourceKind: typeof row.source_kind === "string" ? row.source_kind : null,
			sourceId: typeof row.source_id === "string" ? row.source_id : null,
			sourcePath: typeof row.source_path === "string" ? row.source_path : null,
			sourceRoot: typeof row.source_root === "string" ? row.source_root : null,
			evidenceCount: parseJsonArray(row.evidence).length,
			assertedAt: row.asserted_at as string,
		}));

		const proposalStatement = db.prepare(
			`SELECT id, operation, payload, confidence, rationale, evidence,
				        source_kind, source_path, updated_at
				 FROM ontology_proposals
				 WHERE agent_id IN (${agentPlaceholders}) AND status = 'pending'
				 ORDER BY updated_at DESC, id ASC
				 LIMIT ? OFFSET ?`,
		);
		const proposalPage = await readConstellationPages(80, (count, offset) =>
			proposalStatement.all(...visibleAgentIds, count, offset),
		);
		const proposals: ConstellationProposal[] = proposalPage.rows.map((row) => {
			const payload = parseJsonRecord(row.payload);
			const target = resolveProposalTargetEntity(payload, entitiesById, entitiesByName);
			return {
				id: row.id as string,
				operation: row.operation as string,
				confidence: Number(row.confidence ?? 0),
				rationale: typeof row.rationale === "string" ? row.rationale : "",
				evidenceCount: parseJsonArray(row.evidence).length,
				sourceKind: typeof row.source_kind === "string" ? row.source_kind : null,
				sourcePath: typeof row.source_path === "string" ? row.source_path : null,
				updatedAt: row.updated_at as string,
				targetEntityId: target.id,
				targetEntityName: target.name,
				targetAspectName: readStringValue(payload, ["aspect", "target_aspect", "aspect_name"]),
				preview: previewFromProposalPayload(payload),
			};
		});

		return {
			entities,
			dependencies,
			assertions,
			proposals,
			metadata: {
				dreaming: await getConstellationDreamingSummary(db, agentId, options.backlogProbe, readScope),
				proposals: await getConstellationProposalSummary(db, agentId, readScope),
				truncated,
			},
		};
	})(knowledgeReadDb(readScope));
}
