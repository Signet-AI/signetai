import { isAgentWriteFencedInTx } from "../../agents/identity/removal";
import { knowledgeReadDb, knowledgeReadQuery, type KnowledgeReadDb } from "./hygiene";
import { readScopeSql, type ReadScope } from "../../recall/scope/read-scope";
import type {
	AttributeKind,
	AttributeStatus,
	ClaimTimePrecision,
	DependencyType,
	Entity,
	EntityAlias,
	EntityAspect,
	EntityAttribute,
	EntityDependency,
	TaskMeta,
	TaskStatus,
} from "@signet/core";
import { CLAIM_TIME_PRECISIONS, SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES } from "@signet/core";
import type { DbAccessor, ReadDb } from "../../db/owner/accessor";
import { DbOwnerError } from "../../db/owner/errors";
import { escapeLike } from "../../db/owner/sql-utils";
import { DB_OWNER_READ_DEADLINE_MS } from "../../db/owner/runtime";
import { runWriteTxAsync } from "../../db/owner/accessor";
import { utcTimestampMs } from "../../dreaming/evidence/episodic-sources";
import { reconcileOntologyContradictionsInTx } from "../contradictions/state";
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

function rowToEntity(r: Record<string, unknown>): Entity {
	return {
		...(typeof r.person_user_id === "string" ? { personUserId: r.person_user_id } : {}),
		id: r.id as string,
		name: r.name as string,
		canonicalName: typeof r.canonical_name === "string" ? r.canonical_name : undefined,
		entityType: r.entity_type as string,
		agentId: r.agent_id as string,
		description: typeof r.description === "string" ? r.description : undefined,
		mentions: typeof r.mentions === "number" ? r.mentions : undefined,
		pinned: r.pinned === 1,
		pinnedAt: typeof r.pinned_at === "string" ? r.pinned_at : null,
		status: r.status === "archived" ? "archived" : "active",
		archivedAt: typeof r.archived_at === "string" ? r.archived_at : null,
		archivedBy: typeof r.archived_by === "string" ? r.archived_by : null,
		archiveReason: typeof r.archive_reason === "string" ? r.archive_reason : null,
		proposalId: typeof r.proposal_id === "string" ? r.proposal_id : null,
		proposalEvidence: parseJsonArray(r.proposal_evidence),
		createdAt: r.created_at as string,
		updatedAt: r.updated_at as string,
	};
}

function rowToEntityAlias(r: Record<string, unknown>): EntityAlias {
	return {
		id: r.id as string,
		entityId: r.entity_id as string,
		agentId: r.agent_id as string,
		alias: r.alias as string,
		canonicalAlias: r.canonical_alias as string,
		confidence: typeof r.confidence === "number" ? r.confidence : 1,
		source: typeof r.source === "string" ? r.source : null,
		status: r.status === "archived" ? "archived" : "active",
		createdAt: r.created_at as string,
		updatedAt: r.updated_at as string,
	};
}

function rowToAspect(r: Record<string, unknown>): EntityAspect {
	return {
		id: r.id as string,
		entityId: r.entity_id as string,
		agentId: r.agent_id as string,
		name: r.name as string,
		canonicalName: r.canonical_name as string,
		weight: r.weight as number,
		status: r.status === "archived" ? "archived" : "active",
		archivedAt: typeof r.archived_at === "string" ? r.archived_at : null,
		archivedBy: typeof r.archived_by === "string" ? r.archived_by : null,
		archiveReason: typeof r.archive_reason === "string" ? r.archive_reason : null,
		proposalId: typeof r.proposal_id === "string" ? r.proposal_id : null,
		proposalEvidence: parseJsonArray(r.proposal_evidence),
		createdAt: r.created_at as string,
		updatedAt: r.updated_at as string,
	};
}

function rowToAttribute(r: Record<string, unknown>): EntityAttribute {
	const proposalEvidence = parseJsonArray(r.proposal_evidence);
	return {
		id: r.id as string,
		aspectId: r.aspect_id as string,
		agentId: r.agent_id as string,
		memoryId: (r.memory_id as string) ?? null,
		kind: r.kind as AttributeKind,
		content: r.content as string,
		normalizedContent: r.normalized_content as string,
		groupKey: (r.group_key as string) ?? null,
		claimKey: (r.claim_key as string) ?? null,
		confidence: r.confidence as number,
		importance: r.importance as number,
		status: r.status as AttributeStatus,
		supersededBy: (r.superseded_by as string) ?? null,
		version: typeof r.version === "number" ? r.version : 1,
		versionRootId: typeof r.version_root_id === "string" ? r.version_root_id : (r.id as string),
		previousAttributeId: typeof r.previous_attribute_id === "string" ? r.previous_attribute_id : null,
		archivedAt: typeof r.archived_at === "string" ? r.archived_at : null,
		archivedBy: typeof r.archived_by === "string" ? r.archived_by : null,
		archiveReason: typeof r.archive_reason === "string" ? r.archive_reason : null,
		sourceKind: (r.source_kind as string) ?? null,
		sourceId: (r.source_id as string) ?? null,
		sourcePath: (r.source_path as string) ?? null,
		sourceRoot: (r.source_root as string) ?? null,
		proposalId: (r.proposal_id as string) ?? null,
		proposalEvidence,
		occurredStart: typeof r.occurred_start === "string" ? r.occurred_start : null,
		occurredEnd: typeof r.occurred_end === "string" ? r.occurred_end : null,
		validFrom: typeof r.valid_from === "string" ? r.valid_from : null,
		validUntil: typeof r.valid_until === "string" ? r.valid_until : null,
		timePrecision: CLAIM_TIME_PRECISIONS.includes(r.time_precision as ClaimTimePrecision)
			? (r.time_precision as ClaimTimePrecision)
			: null,
		createdAt: r.created_at as string,
		updatedAt: r.updated_at as string,
	};
}

function rowToDependency(r: Record<string, unknown>): EntityDependency {
	const proposalEvidence = parseJsonArray(r.proposal_evidence);
	return {
		id: r.id as string,
		sourceEntityId: r.source_entity_id as string,
		targetEntityId: r.target_entity_id as string,
		agentId: r.agent_id as string,
		aspectId: (r.aspect_id as string) ?? null,
		dependencyType: r.dependency_type as DependencyType,
		strength: r.strength as number,
		confidence: typeof r.confidence === "number" ? r.confidence : 0.7,
		reason: typeof r.reason === "string" ? r.reason : null,
		status: r.status === "archived" ? "archived" : "active",
		archivedAt: typeof r.archived_at === "string" ? r.archived_at : null,
		archivedBy: typeof r.archived_by === "string" ? r.archived_by : null,
		archiveReason: typeof r.archive_reason === "string" ? r.archive_reason : null,
		sourceKind: (r.source_kind as string) ?? null,
		sourceId: (r.source_id as string) ?? null,
		sourcePath: (r.source_path as string) ?? null,
		sourceRoot: (r.source_root as string) ?? null,
		proposalId: (r.proposal_id as string) ?? null,
		proposalEvidence,
		createdAt: r.created_at as string,
		updatedAt: r.updated_at as string,
	};
}

function rowToTaskMeta(r: Record<string, unknown>): TaskMeta {
	return {
		entityId: r.entity_id as string,
		agentId: r.agent_id as string,
		status: r.status as TaskStatus,
		expiresAt: (r.expires_at as string) ?? null,
		retentionUntil: (r.retention_until as string) ?? null,
		completedAt: (r.completed_at as string) ?? null,
		updatedAt: r.updated_at as string,
	};
}

export async function getAspectsForEntity(
	_accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<readonly EntityAspect[]> {
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT * FROM entity_aspects
			 WHERE entity_id = ? AND agent_id = ?
			   AND COALESCE(status, 'active') = 'active'
			 ORDER BY weight DESC`,
			params: [entityId, agentId],
			result: "all",
		},
		{ operation: "db:knowledge.aspects-for-entity.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.map(rowToAspect);
}

export async function getAttributesForAspect(
	_accessor: DbAccessor,
	aspectId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<readonly EntityAttribute[]> {
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT * FROM entity_attributes
			 WHERE aspect_id = ? AND agent_id = ? AND status = 'active'
			 ORDER BY importance DESC`,
			params: [aspectId, agentId],
			result: "all",
		},
		{ operation: "db:knowledge.attributes-for-aspect.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.map(rowToAttribute);
}
export async function getConstraintsForEntity(
	_accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<readonly EntityAttribute[]> {
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT ea.* FROM entity_attributes ea
			 JOIN entity_aspects asp ON asp.id = ea.aspect_id
			 WHERE asp.entity_id = ? AND asp.agent_id = ?
			   AND ea.agent_id = ?
			   AND COALESCE(asp.status, 'active') = 'active'
			   AND ea.kind = 'constraint'
			   AND ea.status = 'active'
			 ORDER BY ea.importance DESC`,
			params: [entityId, agentId, agentId],
			result: "all",
		},
		{ operation: "db:knowledge.constraints-for-entity.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.map(rowToAttribute);
}

export async function getEntityDependencyById(
	_accessor: DbAccessor,
	params: { readonly id: string; readonly agentId: string },
	readScope?: ReadScope,
): Promise<EntityDependency | null> {
	const row = await knowledgeReadQuery<Record<string, unknown> | null>(
		{
			sql: "SELECT * FROM entity_dependencies WHERE id = ? AND agent_id = ?",
			params: [params.id, params.agentId],
			result: "get",
		},
		{ operation: "db:knowledge.dependency-by-id.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return row === null ? null : rowToDependency(row);
}

export async function getDependenciesFrom(
	_accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<readonly EntityDependency[]> {
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT dep.*
			 FROM entity_dependencies dep
			 JOIN entities src ON src.id = dep.source_entity_id AND src.agent_id = dep.agent_id
			 JOIN entities dst ON dst.id = dep.target_entity_id AND dst.agent_id = dep.agent_id
			 WHERE dep.source_entity_id = ? AND dep.agent_id = ?
			   AND COALESCE(dep.status, 'active') = 'active'
			   AND COALESCE(src.status, 'active') = 'active'
			   AND COALESCE(dst.status, 'active') = 'active'`,
			params: [entityId, agentId],
			result: "all",
		},
		{ operation: "db:knowledge.dependencies-from.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.map(rowToDependency);
}

export async function getDependenciesTo(
	_accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<readonly EntityDependency[]> {
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT dep.*
			 FROM entity_dependencies dep
			 JOIN entities src ON src.id = dep.source_entity_id AND src.agent_id = dep.agent_id
			 JOIN entities dst ON dst.id = dep.target_entity_id AND dst.agent_id = dep.agent_id
			 WHERE dep.target_entity_id = ? AND dep.agent_id = ?
			   AND COALESCE(dep.status, 'active') = 'active'
			   AND COALESCE(src.status, 'active') = 'active'
			   AND COALESCE(dst.status, 'active') = 'active'`,
			params: [entityId, agentId],
			result: "all",
		},
		{ operation: "db:knowledge.dependencies-to.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.map(rowToDependency);
}

export async function getPinnedEntities(
	_accessor: DbAccessor,
	agentId: string,
	readScope?: ReadScope,
): Promise<ReadonlyArray<PinnedEntitySummary>> {
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT id, name, pinned_at
			 FROM entities
			 WHERE agent_id = ?
			   AND pinned = 1
			   AND COALESCE(status, 'active') = 'active'
			 ORDER BY pinned_at DESC, updated_at DESC, name ASC`,
			params: [agentId],
			result: "all",
		},
		{ operation: "db:knowledge.pinned-entities.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.flatMap((row) => {
		if (typeof row.id !== "string" || typeof row.name !== "string") return [];
		return [{ id: row.id, name: row.name, pinnedAt: typeof row.pinned_at === "string" ? row.pinned_at : "" }];
	});
}

export interface UpsertTaskMetaParams {
	readonly entityId: string;
	readonly agentId: string;
	readonly status: TaskStatus;
	readonly expiresAt?: string;
	readonly retentionUntil?: string;
}

export async function upsertTaskMeta(accessor: DbAccessor, params: UpsertTaskMetaParams): Promise<TaskMeta> {
	const ts = now();

	const completedAt = params.status === "done" || params.status === "cancelled" ? ts : null;

	return await runWriteTxAsync(accessor, (db) => {
		db.prepare(
			`INSERT INTO task_meta
			 (entity_id, agent_id, status, expires_at, retention_until,
			  completed_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(entity_id) DO UPDATE SET
			   status = excluded.status,
			   expires_at = excluded.expires_at,
			   retention_until = excluded.retention_until,
			   completed_at = excluded.completed_at,
			   updated_at = excluded.updated_at`,
		).run(
			params.entityId,
			params.agentId,
			params.status,
			params.expiresAt ?? null,
			params.retentionUntil ?? null,
			completedAt,
			ts,
		);

		return {
			entityId: params.entityId,
			agentId: params.agentId,
			status: params.status,
			expiresAt: params.expiresAt ?? null,
			retentionUntil: params.retentionUntil ?? null,
			completedAt,
			updatedAt: ts,
		};
	});
}

export async function getTaskMeta(
	_accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<TaskMeta | null> {
	const row = await knowledgeReadQuery<Record<string, unknown> | null>(
		{
			sql: "SELECT * FROM task_meta WHERE entity_id = ? AND agent_id = ?",
			params: [entityId, agentId],
			result: "get",
		},
		{ operation: "db:knowledge.task-meta.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return row ? rowToTaskMeta(row) : null;
}

export async function updateTaskStatus(
	accessor: DbAccessor,
	entityId: string,
	agentId: string,
	status: TaskStatus,
): Promise<void> {
	const ts = now();
	await runWriteTxAsync(accessor, (db) => {
		db.prepare(
			`UPDATE task_meta
			 SET status = ?, completed_at = ?, updated_at = ?
			 WHERE entity_id = ? AND agent_id = ?`,
		).run(status, status === "done" || status === "cancelled" ? ts : null, ts, entityId, agentId);
	});
}

export interface StructuralDensity {
	readonly aspectCount: number;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly dependencyCount: number;
}

export interface KnowledgeEntityListItem {
	readonly entity: Entity;
	readonly aspectCount: number;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly dependencyCount: number;
}

export interface KnowledgeEntityDetail {
	readonly entity: Entity;
	readonly aspectCount: number;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly dependencyCount: number;
	readonly structuralDensity: StructuralDensity;
	readonly incomingDependencyCount: number;
	readonly outgoingDependencyCount: number;
}

export interface AspectWithCounts {
	readonly aspect: EntityAspect;
	readonly attributeCount: number;
	readonly constraintCount: number;
}

export interface KnowledgeDependencyEdge {
	readonly id: string;
	readonly direction: "incoming" | "outgoing";
	readonly dependencyType: string;
	readonly strength: number;
	readonly aspectId: string | null;
	readonly reason: string | null;
	readonly sourceEntityId: string;
	readonly sourceEntityName: string;
	readonly targetEntityId: string;
	readonly targetEntityName: string;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface KnowledgeStats {
	readonly entityCount: number;
	readonly aspectCount: number;
	readonly attributeCount: number;
	readonly claimCount: number;
	readonly constraintCount: number;
	readonly dependencyCount: number;
	readonly unassignedMemoryCount: number;
	readonly coveragePercent: number;
	readonly feedbackUpdatedAspectCount: number;
	readonly averageAspectWeight: number;
	readonly maxWeightAspectCount: number;
	readonly minWeightAspectCount: number;
}

export interface PinnedEntitySummary {
	readonly id: string;
	readonly name: string;
	readonly pinnedAt: string;
}

export interface EntityHealth {
	readonly entityId: string;
	readonly entityName: string;
	readonly comparisonCount: number;
	readonly winRate: number;
	readonly avgMargin: number;
	readonly trend: "improving" | "stable" | "declining";
}

export interface ResolvedNamedEntity {
	readonly id: string;
	readonly name: string;
	readonly canonicalName: string;
	readonly entityType: string;
	readonly description: string | null;
}

export interface EntityGroupSummary {
	readonly groupKey: string;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly claimCount: number;
	readonly latestUpdatedAt: string | null;
}

export interface EntityClaimSummary {
	readonly claimKey: string;
	readonly groupKey: string | null;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly activeCount: number;
	readonly supersededCount: number;
	readonly latestUpdatedAt: string | null;
	readonly preview: string | null;
}

export interface EntityTreeClaim {
	readonly claimKey: string;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly activeCount: number;
	readonly supersededCount: number;
	readonly latestUpdatedAt: string | null;
	readonly preview: string | null;
}

export interface EntityTreeGroup {
	readonly groupKey: string;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly claimCount: number;
	readonly latestUpdatedAt: string | null;
	readonly claims: readonly EntityTreeClaim[];
	readonly claimsHasMore: boolean;
}

export interface EntityTreeAspect {
	readonly aspect: EntityAspect;
	readonly attributeCount: number;
	readonly constraintCount: number;
	readonly groupCount: number;
	readonly claimCount: number;
	readonly groups: readonly EntityTreeGroup[];
}

export interface EntityKnowledgeTree {
	readonly entity: Entity;
	readonly items: readonly EntityTreeAspect[];
	readonly limits: {
		readonly maxAspects: number;
		readonly maxGroups: number;
		readonly maxClaims: number;
		readonly maxTotalClaims: number;
		readonly depth: number;
	};
}

export async function resolveNamedEntity(
	_accessor: DbAccessor,
	input: {
		readonly agentId: string;
		readonly name: string;
		readonly deadlineAt?: number;
	},
	readScope?: ReadScope,
): Promise<ResolvedNamedEntity | null> {
	const canonical = toCanonicalName(input.name);
	if (canonical.length === 0) return null;

	const escaped = canonical.replace(/\\/g, "\\\\").replace(/[%_]/g, "\\$&");
	const starts = `${escaped}%`;
	const contains = `%${escaped}%`;
	const rows = await knowledgeReadQuery<{
		readonly id: string;
		readonly name: string;
		readonly canonical_name: string;
		readonly entity_type: string;
		readonly description: string | null;
	} | null>(
		{
			sql: `SELECT
					id,
					name,
					COALESCE(canonical_name, LOWER(name)) AS canonical_name,
					entity_type,
					description,
					mentions,
					updated_at,
					CASE
						WHEN COALESCE(canonical_name, LOWER(name)) = ? THEN 0
						WHEN LOWER(name) = ? THEN 1
						WHEN COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\' THEN 2
						WHEN LOWER(name) LIKE ? ESCAPE '\\' THEN 3
						WHEN COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\' THEN 4
						WHEN LOWER(name) LIKE ? ESCAPE '\\' THEN 5
						ELSE 6
					END AS match_rank
				 FROM entities
				 WHERE agent_id = ?
				   AND COALESCE(status, 'active') = 'active'
				   AND (
						COALESCE(canonical_name, LOWER(name)) = ?
						OR LOWER(name) = ?
						OR COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\'
						OR LOWER(name) LIKE ? ESCAPE '\\'
						OR COALESCE(canonical_name, LOWER(name)) LIKE ? ESCAPE '\\'
						OR LOWER(name) LIKE ? ESCAPE '\\'
				   )
				 ORDER BY match_rank ASC, mentions DESC, ${readScope && readScope.organizationMode !== false ? "name ASC, id ASC" : "updated_at DESC, name ASC"}
				 LIMIT 1`,
			params: [
				canonical,
				canonical,
				starts,
				starts,
				contains,
				contains,
				input.agentId,
				canonical,
				canonical,
				starts,
				starts,
				contains,
				contains,
			],
			result: "get",
		},
		{
			operation: "db:knowledge.resolve-entity.read",
			deadlineMs:
				input.deadlineAt === undefined ? DB_OWNER_READ_DEADLINE_MS : Math.max(1, input.deadlineAt - Date.now()),
		},
		readScope,
	);
	if (!rows) return null;
	return {
		id: rows.id,
		name: rows.name,
		canonicalName: rows.canonical_name,
		entityType: rows.entity_type,
		description: rows.description,
	};
}

async function resolveEntityByNameOnOwner(
	accessor: DbAccessor,
	params: { readonly agentId: string; readonly name: string },
	readScope?: ReadScope,
): Promise<Entity | null> {
	const resolved = await resolveNamedEntity(accessor, params, readScope);
	if (!resolved) return null;
	const row = await knowledgeReadQuery<Record<string, unknown> | null>(
		{
			sql: "SELECT * FROM entities WHERE id = ? AND agent_id = ? AND COALESCE(status, 'active') = 'active'",
			params: [resolved.id, params.agentId],
			result: "get",
		},
		{ operation: "db:knowledge.entity-by-name.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return row ? rowToEntity(row) : null;
}

async function resolveAspectByNameOnOwner(
	params: {
		readonly entityId: string;
		readonly agentId: string;
		readonly aspect: string;
	},
	readScope?: ReadScope,
): Promise<EntityAspect | null> {
	const canonical = toCanonicalName(params.aspect);
	if (canonical.length === 0) return null;
	const row = await knowledgeReadQuery<Record<string, unknown> | null>(
		{
			sql: `SELECT * FROM entity_aspects
			 WHERE entity_id = ? AND agent_id = ?
			   AND COALESCE(status, 'active') = 'active'
			   AND (canonical_name = ? OR LOWER(name) = ?)
			 ORDER BY weight DESC, updated_at DESC LIMIT 1`,
			params: [params.entityId, params.agentId, canonical, canonical],
			result: "get",
		},
		{ operation: "db:knowledge.aspect-by-name.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return row ? rowToAspect(row) : null;
}

export function resolveEntityRecordByName(
	db: ReadDb,
	params: {
		readonly agentId: string;
		readonly name: string;
	},
	readScope?: ReadScope,
): Entity | null {
	const scope = readScope ? readScopeSql("", readScope, { visibility: null }) : { sql: "", args: [] };
	const canonical = toCanonicalName(params.name);
	if (canonical.length === 0) return null;
	const escaped = canonical.replace(/\\/g, "\\\\").replace(/[%_]/g, "\\$&");
	const starts = `${escaped}%`;
	const contains = `%${escaped}%`;
	const row = db
		.prepare(
			`SELECT *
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
		) as Record<string, unknown> | undefined;
	return row ? rowToEntity(row) : null;
}

export async function getKnowledgeEntityByName(
	accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly name: string;
	},
	readScope?: ReadScope,
): Promise<KnowledgeEntityDetail | null> {
	const resolved = await resolveNamedEntity(accessor, params, readScope);
	return resolved ? await getKnowledgeEntityDetail(accessor, resolved.id, params.agentId, readScope) : null;
}

export async function listEntityAliases(
	_accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly entityId: string;
		readonly status?: "active" | "archived" | "all";
	},
	readScope?: ReadScope,
): Promise<readonly EntityAlias[]> {
	const conditions = ["entity_id = ?", "agent_id = ?"];
	const args: Array<string | number> = [params.entityId, params.agentId];
	if (params.status && params.status !== "all") {
		conditions.push("status = ?");
		args.push(params.status);
	} else if (!params.status) {
		conditions.push("status = 'active'");
	}
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT * FROM entity_aliases WHERE ${conditions.join(" AND ")} ORDER BY status ASC, alias ASC`,
			params: args,
			result: "all",
		},
		{ operation: "db:knowledge.entity-aliases.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.map(rowToEntityAlias);
}

export async function getEntityAspectsByName(
	accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly entity: string;
	},
	readScope?: ReadScope,
): Promise<{ readonly entity: Entity; readonly items: readonly AspectWithCounts[] } | null> {
	const entity = await resolveEntityByNameOnOwner(
		accessor,
		{ agentId: params.agentId, name: params.entity },
		readScope,
	);
	if (!entity) return null;
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT asp.*, COUNT(DISTINCT CASE WHEN attr.kind = 'attribute' AND attr.status = 'active' THEN attr.id END) AS attribute_count,
				COUNT(DISTINCT CASE WHEN attr.kind = 'constraint' AND attr.status = 'active' THEN attr.id END) AS constraint_count
			 FROM entity_aspects asp LEFT JOIN entity_attributes attr ON attr.aspect_id = asp.id AND attr.agent_id = asp.agent_id
			 WHERE asp.entity_id = ? AND asp.agent_id = ? AND COALESCE(asp.status, 'active') = 'active'
			 GROUP BY asp.id ORDER BY asp.weight DESC, asp.name ASC`,
			params: [entity.id, params.agentId],
			result: "all",
		},
		{ operation: "db:knowledge.entity-aspects-with-counts.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return {
		entity,
		items: rows.map((row) => ({
			aspect: rowToAspect(row),
			attributeCount: Number(row.attribute_count ?? 0),
			constraintCount: Number(row.constraint_count ?? 0),
		})),
	};
}

type MutableEntityTreeGroup = {
	groupKey: string;
	attributeCount: number;
	constraintCount: number;
	claimCount: number;
	latestUpdatedAt: string | null;
	claims: EntityTreeClaim[];
};

async function readEntityTreeGroups(
	db: KnowledgeReadDb,
	params: {
		readonly agentId: string;
		readonly aspectRows: readonly Record<string, unknown>[];
		readonly maxGroups: number;
		readonly maxClaims: number;
		readonly maxTotalClaims: number;
		readonly depth: number;
	},
	_readScope?: ReadScope,
): Promise<ReadonlyMap<string, readonly EntityTreeGroup[]>> {
	if (params.depth < 2 || params.aspectRows.length === 0) return new Map<string, readonly EntityTreeGroup[]>();
	const groupsByAspect = new Map<string, Map<string, MutableEntityTreeGroup>>();

	const aspectValues = params.aspectRows.map(() => "(?, ?)").join(", ");
	const aspectParams = params.aspectRows.flatMap((row, index) => [row.id, index]);
	const groupCtes = `WITH selected_aspects(aspect_id, aspect_rank) AS (VALUES ${aspectValues}),
		group_stats AS (
			SELECT
				sa.aspect_rank,
				ea.aspect_id,
				COALESCE(ea.group_key, 'general') AS group_key,
				COUNT(DISTINCT CASE WHEN ea.kind = 'attribute' AND ea.status = 'active' THEN ea.id END) AS attribute_count,
				COUNT(DISTINCT CASE WHEN ea.kind = 'constraint' AND ea.status = 'active' THEN ea.id END) AS constraint_count,
				COUNT(DISTINCT ea.claim_key) AS claim_count,
				MAX(ea.updated_at) AS latest_updated_at
			FROM selected_aspects sa
			JOIN entity_attributes ea ON ea.aspect_id = sa.aspect_id
			WHERE ea.agent_id = ? AND ea.status != 'deleted'
			GROUP BY sa.aspect_rank, ea.aspect_id, COALESCE(ea.group_key, 'general')
		),
		ranked_groups AS (
			SELECT group_stats.*,
				ROW_NUMBER() OVER (
					PARTITION BY aspect_id
					ORDER BY attribute_count DESC, constraint_count DESC, claim_count DESC, group_key ASC
				) AS group_rank
			FROM group_stats
		),
		selected_groups AS (
			SELECT * FROM ranked_groups WHERE group_rank <= ?
		)`;
	const groupSelect = `SELECT
		sg.aspect_id,
		sg.group_key,
		sg.attribute_count AS group_attribute_count,
		sg.constraint_count AS group_constraint_count,
		sg.claim_count AS group_claim_count,
		sg.latest_updated_at AS group_latest_updated_at`;
	const rows =
		params.depth >= 3
			? ((await db
					.prepare(
						`${groupCtes},
						 claim_stats AS (
							SELECT
								ea.aspect_id,
								COALESCE(ea.group_key, 'general') AS group_key,
								ea.claim_key,
								COUNT(DISTINCT CASE WHEN ea.kind = 'attribute' THEN ea.id END) AS attribute_count,
								COUNT(DISTINCT CASE WHEN ea.kind = 'constraint' THEN ea.id END) AS constraint_count,
								COUNT(DISTINCT CASE WHEN ea.status = 'active' THEN ea.id END) AS active_count,
								COUNT(DISTINCT CASE WHEN ea.status = 'superseded' THEN ea.id END) AS superseded_count,
								MAX(ea.updated_at) AS latest_updated_at
							FROM entity_attributes ea
							JOIN selected_groups sg ON sg.aspect_id = ea.aspect_id
								AND sg.group_key = COALESCE(ea.group_key, 'general')
							WHERE ea.agent_id = ?
								AND ea.aspect_id IN (SELECT aspect_id FROM selected_aspects)
								AND ea.claim_key IS NOT NULL
								AND ea.status != 'deleted'
							GROUP BY ea.aspect_id, COALESCE(ea.group_key, 'general'), ea.claim_key
						),
						claim_previews AS (
							SELECT aspect_id, group_key, claim_key, content
							FROM (
								SELECT
									ea.aspect_id,
									COALESCE(ea.group_key, 'general') AS group_key,
									ea.claim_key,
									ea.content,
									ROW_NUMBER() OVER (
										PARTITION BY ea.aspect_id, COALESCE(ea.group_key, 'general'), ea.claim_key
										ORDER BY ea.importance DESC, ea.updated_at DESC, ea.id ASC
									) AS preview_rank
								FROM entity_attributes ea
								JOIN selected_groups sg ON sg.aspect_id = ea.aspect_id
									AND sg.group_key = COALESCE(ea.group_key, 'general')
								WHERE ea.agent_id = ?
									AND ea.aspect_id IN (SELECT aspect_id FROM selected_aspects)
									AND ea.claim_key IS NOT NULL
									AND ea.status = 'active'
							)
							WHERE preview_rank = 1
						),
						ranked_claims AS (
							SELECT claim_stats.*, claim_previews.content AS preview,
								ROW_NUMBER() OVER (
									PARTITION BY claim_stats.aspect_id, claim_stats.group_key
									ORDER BY claim_stats.active_count DESC, claim_stats.latest_updated_at DESC, claim_stats.claim_key ASC
								) AS claim_rank
							FROM claim_stats
							LEFT JOIN claim_previews ON claim_previews.aspect_id = claim_stats.aspect_id
								AND claim_previews.group_key = claim_stats.group_key
								AND claim_previews.claim_key = claim_stats.claim_key
						),
						prioritized_claims AS (
							SELECT
								rc.*,
								ROW_NUMBER() OVER (
									ORDER BY rc.claim_rank ASC, sg.aspect_rank ASC, sg.group_rank ASC, rc.claim_key ASC
								) AS response_rank
							FROM ranked_claims rc
							JOIN selected_groups sg ON sg.aspect_id = rc.aspect_id AND sg.group_key = rc.group_key
							WHERE rc.claim_rank <= ?
						),
						budgeted_claims AS (
							SELECT * FROM prioritized_claims WHERE response_rank <= ?
						)
					${groupSelect},
					bc.claim_key,
					bc.attribute_count AS claim_attribute_count,
					bc.constraint_count AS claim_constraint_count,
					bc.active_count,
					bc.superseded_count,
					bc.latest_updated_at AS claim_latest_updated_at,
					bc.preview
					FROM selected_groups sg
					LEFT JOIN budgeted_claims bc ON bc.aspect_id = sg.aspect_id AND bc.group_key = sg.group_key
					ORDER BY sg.aspect_rank ASC, sg.group_rank ASC, bc.claim_rank ASC`,
					)
					.all(
						...aspectParams,
						params.agentId,
						params.maxGroups,
						params.agentId,
						params.agentId,
						params.maxClaims,
						params.maxTotalClaims,
					)) as Array<Record<string, unknown>>)
			: ((await db
					.prepare(
						`${groupCtes}
						 ${groupSelect}, NULL AS claim_key, NULL AS claim_attribute_count,
						 NULL AS claim_constraint_count, NULL AS active_count,
						 NULL AS superseded_count, NULL AS claim_latest_updated_at, NULL AS preview
						 FROM selected_groups sg
						 ORDER BY sg.aspect_rank ASC, sg.group_rank ASC`,
					)
					.all(...aspectParams, params.agentId, params.maxGroups)) as Array<Record<string, unknown>>);

	for (const row of rows) {
		const aspectId = row.aspect_id as string;
		const groupKey = row.group_key as string;
		let groups = groupsByAspect.get(aspectId);
		if (!groups) {
			groups = new Map();
			groupsByAspect.set(aspectId, groups);
		}
		let group = groups.get(groupKey);
		if (!group) {
			group = {
				groupKey,
				attributeCount: Number(row.group_attribute_count ?? 0),
				constraintCount: Number(row.group_constraint_count ?? 0),
				claimCount: Number(row.group_claim_count ?? 0),
				latestUpdatedAt: typeof row.group_latest_updated_at === "string" ? row.group_latest_updated_at : null,
				claims: [],
			};
			groups.set(groupKey, group);
		}
		if (typeof row.claim_key === "string") {
			group.claims.push({
				claimKey: row.claim_key,
				attributeCount: Number(row.claim_attribute_count ?? 0),
				constraintCount: Number(row.claim_constraint_count ?? 0),
				activeCount: Number(row.active_count ?? 0),
				supersededCount: Number(row.superseded_count ?? 0),
				latestUpdatedAt: typeof row.claim_latest_updated_at === "string" ? row.claim_latest_updated_at : null,
				preview: typeof row.preview === "string" ? row.preview : null,
			});
		}
	}

	return new Map(
		Array.from(groupsByAspect, ([aspectId, groups]) => [
			aspectId,
			Array.from(groups.values(), (group) => ({
				...group,
				claimsHasMore: group.claims.length < group.claimCount,
			})),
		]),
	);
}

export async function getEntityKnowledgeTree(
	accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly entity: string;
		readonly maxAspects: number;
		readonly maxGroups: number;
		readonly maxClaims: number;
		readonly maxTotalClaims: number;
		readonly depth: number;
	},
	readScope?: ReadScope,
): Promise<EntityKnowledgeTree | null> {
	return await (async (db) => {
		const entity = await resolveEntityByNameOnOwner(
			accessor,
			{
				agentId: params.agentId,
				name: params.entity,
			},
			readScope,
		);
		if (!entity) return null;

		const aspectRows = (await db
			.prepare(
				`SELECT
				   asp.*,
				   COUNT(DISTINCT CASE
				     WHEN attr.kind = 'attribute' AND attr.status = 'active' THEN attr.id
				   END) AS attribute_count,
				   COUNT(DISTINCT CASE
				     WHEN attr.kind = 'constraint' AND attr.status = 'active' THEN attr.id
				   END) AS constraint_count,
				   COUNT(DISTINCT CASE
				     WHEN attr.status != 'deleted' THEN COALESCE(attr.group_key, 'general')
				   END) AS group_count,
				   COUNT(DISTINCT CASE
				     WHEN attr.status != 'deleted' AND attr.claim_key IS NOT NULL
				     THEN COALESCE(attr.group_key, 'general') || ':' || attr.claim_key
				   END) AS claim_count
				 FROM entity_aspects asp
				 LEFT JOIN entity_attributes attr
				   ON attr.aspect_id = asp.id AND attr.agent_id = asp.agent_id
				 WHERE asp.entity_id = ? AND asp.agent_id = ?
				   AND COALESCE(asp.status, 'active') = 'active'
				 GROUP BY asp.id
				 ORDER BY asp.weight DESC, asp.name ASC
				 LIMIT ?`,
			)
			.all(entity.id, params.agentId, params.maxAspects)) as Array<Record<string, unknown>>;
		const groupsByAspect = await readEntityTreeGroups(
			db,
			{
				agentId: params.agentId,
				aspectRows,
				maxGroups: params.maxGroups,
				maxClaims: params.maxClaims,
				maxTotalClaims: params.maxTotalClaims,
				depth: params.depth,
			},
			readScope,
		);

		return {
			entity,
			limits: {
				maxAspects: params.maxAspects,
				maxGroups: params.maxGroups,
				maxClaims: params.maxClaims,
				maxTotalClaims: params.maxTotalClaims,
				depth: params.depth,
			},
			items: aspectRows.map((aspectRow) => {
				const aspect = rowToAspect(aspectRow);
				const groupRows = groupsByAspect.get(aspect.id) ?? [];

				return {
					aspect,
					attributeCount: Number(aspectRow.attribute_count ?? 0),
					constraintCount: Number(aspectRow.constraint_count ?? 0),
					groupCount: Number(aspectRow.group_count ?? 0),
					claimCount: Number(aspectRow.claim_count ?? 0),
					groups: groupRows,
				};
			}),
		};
	})(knowledgeReadDb(readScope));
}

export async function listEntityGroups(
	accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly entity: string;
		readonly aspect: string;
	},
	readScope?: ReadScope,
): Promise<{
	readonly entity: Entity;
	readonly aspect: EntityAspect;
	readonly items: readonly EntityGroupSummary[];
} | null> {
	const entity = await resolveEntityByNameOnOwner(
		accessor,
		{ agentId: params.agentId, name: params.entity },
		readScope,
	);
	if (!entity) return null;
	const aspect = await resolveAspectByNameOnOwner(
		{
			entityId: entity.id,
			agentId: params.agentId,
			aspect: params.aspect,
		},
		readScope,
	);
	if (!aspect) return null;
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT
				   COALESCE(ea.group_key, 'general') AS group_key,
				   COUNT(DISTINCT CASE
				     WHEN ea.kind = 'attribute' AND ea.status = 'active' THEN ea.id
				   END) AS attribute_count,
				   COUNT(DISTINCT CASE
				     WHEN ea.kind = 'constraint' AND ea.status = 'active' THEN ea.id
				   END) AS constraint_count,
				   COUNT(DISTINCT CASE
				     WHEN ea.claim_key IS NOT NULL THEN ea.claim_key
				   END) AS claim_count,
				   MAX(ea.updated_at) AS latest_updated_at
				 FROM entity_attributes ea
				 WHERE ea.aspect_id = ?
				   AND ea.agent_id = ?
				   AND ea.status != 'deleted'
				 GROUP BY COALESCE(ea.group_key, 'general')
				 ORDER BY attribute_count DESC, constraint_count DESC, group_key ASC`,
			params: [aspect.id, params.agentId],
			result: "all",
		},
		{ operation: "db:knowledge.entity-groups.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return {
		entity,
		aspect,
		items: rows.map((row) => ({
			groupKey: row.group_key as string,
			attributeCount: Number(row.attribute_count ?? 0),
			constraintCount: Number(row.constraint_count ?? 0),
			claimCount: Number(row.claim_count ?? 0),
			latestUpdatedAt: typeof row.latest_updated_at === "string" ? row.latest_updated_at : null,
		})),
	};
}

export async function listEntityClaims(
	accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly entity: string;
		readonly aspect: string;
		readonly group: string;
		readonly limit: number;
		readonly offset: number;
	},
	readScope?: ReadScope,
): Promise<{
	readonly entity: Entity;
	readonly aspect: EntityAspect;
	readonly items: readonly EntityClaimSummary[];
	readonly limit: number;
	readonly offset: number;
	readonly hasMore: boolean;
} | null> {
	const entity = await resolveEntityByNameOnOwner(
		accessor,
		{ agentId: params.agentId, name: params.entity },
		readScope,
	);
	if (!entity) return null;
	const aspect = await resolveAspectByNameOnOwner(
		{
			entityId: entity.id,
			agentId: params.agentId,
			aspect: params.aspect,
		},
		readScope,
	);
	if (!aspect) return null;
	const group = toCanonicalName(params.group).replace(/\s+/g, "_");
	const limit = Number.isFinite(params.limit) ? Math.min(Math.max(Math.trunc(params.limit), 1), 200) : 50;
	const offset = Number.isFinite(params.offset)
		? Math.min(Math.max(Math.trunc(params.offset), 0), Number.MAX_SAFE_INTEGER)
		: 0;
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT
				   ea.claim_key,
				   ea.group_key,
				   COUNT(DISTINCT CASE WHEN ea.kind = 'attribute' THEN ea.id END) AS attribute_count,
				   COUNT(DISTINCT CASE WHEN ea.kind = 'constraint' THEN ea.id END) AS constraint_count,
				   COUNT(DISTINCT CASE WHEN ea.status = 'active' THEN ea.id END) AS active_count,
				   COUNT(DISTINCT CASE WHEN ea.status = 'superseded' THEN ea.id END) AS superseded_count,
				   MAX(ea.updated_at) AS latest_updated_at,
				   (
				     SELECT inner_attr.content
				     FROM entity_attributes inner_attr
				     WHERE inner_attr.aspect_id = ea.aspect_id
				       AND inner_attr.agent_id = ea.agent_id
				       AND COALESCE(inner_attr.group_key, 'general') = COALESCE(ea.group_key, 'general')
				       AND inner_attr.claim_key = ea.claim_key
				       AND inner_attr.status = 'active'
				     ORDER BY inner_attr.importance DESC, inner_attr.updated_at DESC
				     LIMIT 1
				   ) AS preview
				 FROM entity_attributes ea
				 WHERE ea.aspect_id = ?
				   AND ea.agent_id = ?
				   AND COALESCE(ea.group_key, 'general') = ?
				   AND ea.claim_key IS NOT NULL
				   AND ea.status != 'deleted'
				 GROUP BY ea.claim_key, COALESCE(ea.group_key, 'general')
				 ORDER BY active_count DESC, latest_updated_at DESC, ea.claim_key ASC
				 LIMIT ? OFFSET ?`,
			params: [aspect.id, params.agentId, group.length > 0 ? group : "general", limit + 1, offset],
			result: "all",
		},
		{ operation: "db:knowledge.entity-claims.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return {
		entity,
		aspect,
		items: rows.slice(0, limit).map((row) => ({
			claimKey: row.claim_key as string,
			groupKey: typeof row.group_key === "string" ? row.group_key : null,
			attributeCount: Number(row.attribute_count ?? 0),
			constraintCount: Number(row.constraint_count ?? 0),
			activeCount: Number(row.active_count ?? 0),
			supersededCount: Number(row.superseded_count ?? 0),
			latestUpdatedAt: typeof row.latest_updated_at === "string" ? row.latest_updated_at : null,
			preview: typeof row.preview === "string" ? row.preview : null,
		})),
		limit,
		offset,
		hasMore: rows.length > limit,
	};
}

export async function listEntityAttributesByPath(
	accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly entity: string;
		readonly aspect: string;
		readonly group: string;
		readonly claim: string;
		readonly kind?: AttributeKind;
		readonly status?: AttributeStatus | "all";
		readonly limit: number;
		readonly offset: number;
	},
	readScope?: ReadScope,
): Promise<{
	readonly entity: Entity;
	readonly aspect: EntityAspect;
	readonly items: readonly EntityAttribute[];
} | null> {
	const entity = await resolveEntityByNameOnOwner(
		accessor,
		{ agentId: params.agentId, name: params.entity },
		readScope,
	);
	if (!entity) return null;
	const aspect = await resolveAspectByNameOnOwner(
		{
			entityId: entity.id,
			agentId: params.agentId,
			aspect: params.aspect,
		},
		readScope,
	);
	if (!aspect) return null;
	const group = toCanonicalName(params.group).replace(/\s+/g, "_");
	const claim = toCanonicalName(params.claim).replace(/\s+/g, "_");
	if (claim.length === 0) return { entity, aspect, items: [] };

	const conditions = [
		"ea.aspect_id = ?",
		"ea.agent_id = ?",
		"COALESCE(ea.group_key, 'general') = ?",
		"ea.claim_key = ?",
	];
	const args: Array<string | number> = [aspect.id, params.agentId, group.length > 0 ? group : "general", claim];
	if (params.kind) {
		conditions.push("ea.kind = ?");
		args.push(params.kind);
	}
	if (params.status && params.status !== "all") {
		conditions.push("ea.status = ?");
		args.push(params.status);
	} else if (!params.status) {
		conditions.push("ea.status = 'active'");
	}

	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT ea.*
				 FROM entity_attributes ea
				 WHERE ${conditions.join(" AND ")}
				 ORDER BY ea.created_at DESC, ea.importance DESC
				 LIMIT ? OFFSET ?`,
			params: [...args, params.limit, params.offset],
			result: "all",
		},
		{ operation: "db:knowledge.attributes-by-path.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return { entity, aspect, items: rows.map(rowToAttribute) };
}

export async function listKnowledgeEntities(
	_accessor: DbAccessor,
	params: {
		readonly agentId: string;
		readonly type?: string;
		readonly query?: string;
		readonly limit: number;
		readonly offset: number;
	},
	readScope?: ReadScope,
): Promise<readonly KnowledgeEntityListItem[]> {
	const conditions = ["e.agent_id = ?"];
	const args: Array<string | number> = [params.agentId];
	conditions.push("COALESCE(e.status, 'active') = 'active'");
	if (params.type) {
		conditions.push("e.entity_type = ?");
		args.push(params.type);
	}
	if (params.query) {
		conditions.push("e.canonical_name LIKE ? ESCAPE '\\'");
		args.push(`%${escapeLike(params.query.trim().toLowerCase())}%`);
	}
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `WITH page AS (
					SELECT e.id
					FROM entities e
					WHERE ${conditions.join(" AND ")}
					ORDER BY e.pinned DESC, e.pinned_at DESC, e.mentions DESC, e.updated_at DESC, e.name ASC
					LIMIT ? OFFSET ?
				)
				SELECT
					e.*,
					(
						SELECT COUNT(*) FROM entity_aspects asp
						WHERE asp.entity_id = e.id AND asp.agent_id = e.agent_id
						  AND COALESCE(asp.status, 'active') = 'active'
					) AS aspect_count,
					(
						SELECT COUNT(*) FROM entity_attributes attr
						JOIN entity_aspects asp ON asp.id = attr.aspect_id
						WHERE asp.entity_id = e.id
						  AND asp.agent_id = e.agent_id
						  AND COALESCE(asp.status, 'active') = 'active'
						  AND attr.agent_id = e.agent_id
						  AND attr.kind = 'attribute'
						  AND attr.status = 'active'
					) AS attribute_count,
					(
						SELECT COUNT(*) FROM entity_attributes attr
						JOIN entity_aspects asp ON asp.id = attr.aspect_id
						WHERE asp.entity_id = e.id
						  AND asp.agent_id = e.agent_id
						  AND COALESCE(asp.status, 'active') = 'active'
						  AND attr.agent_id = e.agent_id
						  AND attr.kind = 'constraint'
						  AND attr.status = 'active'
					) AS constraint_count,
					(
						SELECT COUNT(*) FROM entity_dependencies dep
						JOIN entities src ON src.id = dep.source_entity_id AND src.agent_id = dep.agent_id
						JOIN entities dst ON dst.id = dep.target_entity_id AND dst.agent_id = dep.agent_id
						WHERE dep.agent_id = e.agent_id
						  AND COALESCE(dep.status, 'active') = 'active'
						  AND COALESCE(src.status, 'active') = 'active'
						  AND COALESCE(dst.status, 'active') = 'active'
						  AND (dep.source_entity_id = e.id OR dep.target_entity_id = e.id)
					) AS dependency_count
				 FROM page p
				 JOIN entities e ON e.id = p.id
				 ORDER BY e.pinned DESC, e.pinned_at DESC, e.mentions DESC, e.updated_at DESC, e.name ASC`,
			params: [...args, params.limit, params.offset],
			result: "all",
		},
		{ operation: "db:knowledge.entities-list.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);

	return rows.map((row) => ({
		entity: rowToEntity(row),
		aspectCount: Number(row.aspect_count ?? 0),
		attributeCount: Number(row.attribute_count ?? 0),
		constraintCount: Number(row.constraint_count ?? 0),
		dependencyCount: Number(row.dependency_count ?? 0),
	}));
}

export async function getKnowledgeEntityDetail(
	accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<KnowledgeEntityDetail | null> {
	const row = await knowledgeReadQuery<Record<string, unknown> | null>(
		{
			sql: `SELECT
					e.*,
					(
						SELECT COUNT(*) FROM entity_aspects asp
						  WHERE asp.entity_id = e.id AND asp.agent_id = e.agent_id
						    AND COALESCE(asp.status, 'active') = 'active'
					) AS aspect_count,
					(
						SELECT COUNT(*) FROM entity_attributes attr
						JOIN entity_aspects asp ON asp.id = attr.aspect_id
						  WHERE asp.entity_id = e.id
						  AND asp.agent_id = e.agent_id
						  AND COALESCE(asp.status, 'active') = 'active'
						  AND attr.agent_id = e.agent_id
						  AND attr.kind = 'attribute'
						  AND attr.status = 'active'
					) AS attribute_count,
					(
						SELECT COUNT(*) FROM entity_attributes attr
						JOIN entity_aspects asp ON asp.id = attr.aspect_id
						  WHERE asp.entity_id = e.id
						  AND asp.agent_id = e.agent_id
						  AND COALESCE(asp.status, 'active') = 'active'
						  AND attr.agent_id = e.agent_id
						  AND attr.kind = 'constraint'
						  AND attr.status = 'active'
					) AS constraint_count,
					(
						SELECT COUNT(*) FROM entity_dependencies dep
						JOIN entities dst ON dst.id = dep.target_entity_id AND dst.agent_id = dep.agent_id
						WHERE dep.agent_id = e.agent_id
						  AND COALESCE(dep.status, 'active') = 'active'
						  AND COALESCE(dst.status, 'active') = 'active'
						  AND dep.source_entity_id = e.id
					) AS outgoing_dependency_count,
					(
						SELECT COUNT(*) FROM entity_dependencies dep
						JOIN entities src ON src.id = dep.source_entity_id AND src.agent_id = dep.agent_id
						WHERE dep.agent_id = e.agent_id
						  AND COALESCE(dep.status, 'active') = 'active'
						  AND COALESCE(src.status, 'active') = 'active'
						  AND dep.target_entity_id = e.id
					) AS incoming_dependency_count
			 FROM entities e
			 WHERE e.id = ? AND e.agent_id = ?
			   AND COALESCE(e.status, 'active') = 'active'`,
			params: [entityId, agentId],
			result: "get",
		},
		{ operation: "db:knowledge.entity-detail.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);

	if (!row) return null;
	const structuralDensity = await getStructuralDensity(accessor, entityId, agentId, readScope);
	const incomingDependencyCount = Number(row.incoming_dependency_count ?? 0);
	const outgoingDependencyCount = Number(row.outgoing_dependency_count ?? 0);

	return {
		entity: rowToEntity(row),
		aspectCount: Number(row.aspect_count ?? 0),
		attributeCount: Number(row.attribute_count ?? 0),
		constraintCount: Number(row.constraint_count ?? 0),
		dependencyCount: incomingDependencyCount + outgoingDependencyCount,
		structuralDensity,
		incomingDependencyCount,
		outgoingDependencyCount,
	};
}

export async function getEntityAspectsWithCounts(
	_accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<readonly AspectWithCounts[]> {
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT
				asp.*,
				COUNT(DISTINCT CASE
					WHEN attr.kind = 'attribute' AND attr.status = 'active' THEN attr.id
				END) AS attribute_count,
				COUNT(DISTINCT CASE
					WHEN attr.kind = 'constraint' AND attr.status = 'active' THEN attr.id
				END) AS constraint_count
			 FROM entity_aspects asp
			 LEFT JOIN entity_attributes attr
			   ON attr.aspect_id = asp.id AND attr.agent_id = asp.agent_id
			 WHERE asp.entity_id = ? AND asp.agent_id = ?
			   AND COALESCE(asp.status, 'active') = 'active'
			 GROUP BY asp.id
			 ORDER BY asp.weight DESC, asp.name ASC`,
			params: [entityId, agentId],
			result: "all",
		},
		{ operation: "db:knowledge.aspects-with-counts.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);

	return rows.map((row) => ({
		aspect: rowToAspect(row),
		attributeCount: Number(row.attribute_count ?? 0),
		constraintCount: Number(row.constraint_count ?? 0),
	}));
}

export async function getAttributesForAspectFiltered(
	_accessor: DbAccessor,
	params: {
		readonly entityId: string;
		readonly aspectId: string;
		readonly agentId: string;
		readonly kind?: AttributeKind;
		readonly status?: AttributeStatus;
		readonly limit: number;
		readonly offset: number;
	},
	readScope?: ReadScope,
): Promise<readonly EntityAttribute[]> {
	const conditions = [
		"asp.entity_id = ?",
		"asp.id = ?",
		"asp.agent_id = ?",
		"ea.agent_id = ?",
		"COALESCE(e.status, 'active') = 'active'",
		"COALESCE(asp.status, 'active') = 'active'",
	];
	const args: Array<string | number> = [params.entityId, params.aspectId, params.agentId, params.agentId];
	if (params.kind) {
		conditions.push("ea.kind = ?");
		args.push(params.kind);
	}
	if (params.status) {
		conditions.push("ea.status = ?");
		args.push(params.status);
	}

	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT ea.*
			 FROM entity_attributes ea
			 JOIN entity_aspects asp ON asp.id = ea.aspect_id
			 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE ${conditions.join(" AND ")}
			 ORDER BY ea.importance DESC, ea.created_at DESC
			 LIMIT ? OFFSET ?`,
			params: [...args, params.limit, params.offset],
			result: "all",
		},
		{ operation: "db:knowledge.attributes-filtered.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	return rows.map(rowToAttribute);
}

export async function getEntityDependenciesDetailed(
	_accessor: DbAccessor,
	params: {
		readonly entityId: string;
		readonly agentId: string;
		readonly direction: "incoming" | "outgoing" | "both";
	},
	readScope?: ReadScope,
): Promise<readonly KnowledgeDependencyEdge[]> {
	const directionClauses: string[] = [];
	if (params.direction === "incoming" || params.direction === "both") {
		directionClauses.push("dep.target_entity_id = ?");
	}
	if (params.direction === "outgoing" || params.direction === "both") {
		directionClauses.push("dep.source_entity_id = ?");
	}
	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT
				dep.*,
				src.name AS source_entity_name,
				dst.name AS target_entity_name
			 FROM entity_dependencies dep
			 JOIN entities src ON src.id = dep.source_entity_id
			 JOIN entities dst ON dst.id = dep.target_entity_id
			 WHERE dep.agent_id = ?
			   AND (${directionClauses.join(" OR ")})
			   AND COALESCE(dep.status, 'active') = 'active'
			   AND COALESCE(src.status, 'active') = 'active'
			   AND COALESCE(dst.status, 'active') = 'active'
			 ORDER BY dep.strength DESC, dep.updated_at DESC`,
			params: [
				params.agentId,
				...(params.direction === "incoming" || params.direction === "both" ? [params.entityId] : []),
				...(params.direction === "outgoing" || params.direction === "both" ? [params.entityId] : []),
			],
			result: "all",
		},
		{ operation: "db:knowledge.dependencies-detailed.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);

	return rows.map((row) => ({
		id: row.id as string,
		direction: row.source_entity_id === params.entityId ? "outgoing" : "incoming",
		dependencyType: row.dependency_type as string,
		strength: Number(row.strength ?? 0),
		aspectId: (row.aspect_id as string) ?? null,
		reason: typeof row.reason === "string" ? row.reason : null,
		sourceEntityId: row.source_entity_id as string,
		sourceEntityName: row.source_entity_name as string,
		targetEntityId: row.target_entity_id as string,
		targetEntityName: row.target_entity_name as string,
		createdAt: row.created_at as string,
		updatedAt: row.updated_at as string,
	}));
}

export const KNOWLEDGE_STATS_SQL = `SELECT
			(SELECT COUNT(DISTINCT mem.memory_id) FROM memory_entity_mentions mem
			 JOIN entities e ON e.id = mem.entity_id AND e.agent_id = ?
			 JOIN memories m ON m.id = mem.memory_id AND m.is_deleted = 0
			 WHERE COALESCE(e.status, 'active') = 'active') AS scopedMemoryCount,
			(SELECT COUNT(*) FROM entities WHERE agent_id = ? AND COALESCE(status, 'active') = 'active') AS entityCount,
			(SELECT COUNT(*) FROM entity_aspects asp JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE asp.agent_id = ? AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS aspectCount,
			(SELECT COUNT(*) FROM entity_attributes attr JOIN entity_aspects asp ON asp.id = attr.aspect_id AND asp.agent_id = attr.agent_id
			 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE attr.agent_id = ? AND attr.kind = 'attribute' AND attr.status = 'active'
			 AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS attributeCount,
			(SELECT COUNT(*) FROM entity_attributes attr JOIN entity_aspects asp ON asp.id = attr.aspect_id AND asp.agent_id = attr.agent_id
			 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE attr.agent_id = ? AND attr.kind = 'claim' AND attr.status = 'active'
			 AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS claimCount,
			(SELECT COUNT(*) FROM entity_attributes attr JOIN entity_aspects asp ON asp.id = attr.aspect_id AND asp.agent_id = attr.agent_id
			 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE attr.agent_id = ? AND attr.kind = 'constraint' AND attr.status = 'active'
			 AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS constraintCount,
			(SELECT COUNT(*) FROM entity_dependencies dep JOIN entities src ON src.id = dep.source_entity_id AND src.agent_id = dep.agent_id
			 JOIN entities dst ON dst.id = dep.target_entity_id AND dst.agent_id = dep.agent_id
			 WHERE dep.agent_id = ? AND COALESCE(dep.status, 'active') = 'active'
			 AND COALESCE(src.status, 'active') = 'active' AND COALESCE(dst.status, 'active') = 'active') AS dependencyCount,
			(SELECT COUNT(DISTINCT attr.memory_id) FROM entity_attributes attr JOIN entity_aspects asp ON asp.id = attr.aspect_id AND asp.agent_id = attr.agent_id
			 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE attr.agent_id = ? AND attr.status = 'active' AND attr.memory_id IS NOT NULL
			 AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS assignedMemoryCount,
			(SELECT COUNT(CASE WHEN asp.updated_at >= datetime('now', '-7 days') THEN 1 END) FROM entity_aspects asp
			 JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE asp.agent_id = ? AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS feedbackUpdatedAspectCount,
			(SELECT COALESCE(AVG(weight), 0) FROM entity_aspects asp JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE asp.agent_id = ? AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS averageAspectWeight,
			(SELECT COUNT(CASE WHEN weight >= 1.0 THEN 1 END) FROM entity_aspects asp JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE asp.agent_id = ? AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS maxWeightAspectCount,
			(SELECT COUNT(CASE WHEN weight <= 0.1 THEN 1 END) FROM entity_aspects asp JOIN entities e ON e.id = asp.entity_id AND e.agent_id = asp.agent_id
			 WHERE asp.agent_id = ? AND COALESCE(e.status, 'active') = 'active' AND COALESCE(asp.status, 'active') = 'active') AS minWeightAspectCount`;

function isKnowledgeStatsRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeKnowledgeStatsRow(value: unknown): KnowledgeStats {
	const empty: KnowledgeStats = {
		entityCount: 0,
		aspectCount: 0,
		attributeCount: 0,
		claimCount: 0,
		constraintCount: 0,
		dependencyCount: 0,
		unassignedMemoryCount: 0,
		coveragePercent: 0,
		feedbackUpdatedAspectCount: 0,
		averageAspectWeight: 0,
		maxWeightAspectCount: 0,
		minWeightAspectCount: 0,
	};
	if (!isKnowledgeStatsRecord(value)) return empty;
	const scopedMemoryCount = Number(value.scopedMemoryCount ?? 0);
	const assignedMemoryCount = Number(value.assignedMemoryCount ?? 0);
	return {
		entityCount: Number(value.entityCount ?? 0),
		aspectCount: Number(value.aspectCount ?? 0),
		attributeCount: Number(value.attributeCount ?? 0),
		claimCount: Number(value.claimCount ?? 0),
		constraintCount: Number(value.constraintCount ?? 0),
		dependencyCount: Number(value.dependencyCount ?? 0),
		unassignedMemoryCount: Math.max(scopedMemoryCount - assignedMemoryCount, 0),
		coveragePercent: scopedMemoryCount > 0 ? Math.round((assignedMemoryCount / scopedMemoryCount) * 1000) / 10 : 0,
		feedbackUpdatedAspectCount: Number(value.feedbackUpdatedAspectCount ?? 0),
		averageAspectWeight: Math.round(Number(value.averageAspectWeight ?? 0) * 1000) / 1000,
		maxWeightAspectCount: Number(value.maxWeightAspectCount ?? 0),
		minWeightAspectCount: Number(value.minWeightAspectCount ?? 0),
	};
}

export async function getKnowledgeStats(
	_accessor: DbAccessor,
	agentId: string,
	readScope?: ReadScope,
): Promise<KnowledgeStats> {
	const row = await knowledgeReadQuery<{
		readonly scopedMemoryCount: number;
		readonly entityCount: number;
		readonly aspectCount: number;
		readonly attributeCount: number;
		readonly claimCount: number;
		readonly constraintCount: number;
		readonly dependencyCount: number;
		readonly assignedMemoryCount: number;
		readonly feedbackUpdatedAspectCount: number;
		readonly averageAspectWeight: number;
		readonly maxWeightAspectCount: number;
		readonly minWeightAspectCount: number;
	}>(
		{ sql: KNOWLEDGE_STATS_SQL, params: Array(12).fill(agentId), result: "get" },
		{
			operation: "knowledge.stats",
			deadlineMs: 5_000,
			estimatedWorkUnits: 12,
		},
		readScope,
	);
	return normalizeKnowledgeStatsRow(row);
}

export async function getEntityHealth(
	_accessor: DbAccessor,
	agentId: string,
	since?: string,
	minComparisons = 3,
	readScope?: ReadScope,
): Promise<ReadonlyArray<EntityHealth>> {
	const predictorTable = await knowledgeReadQuery<Record<string, unknown> | null>(
		{
			sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'predictor_comparisons'",
			params: [],
			result: "get",
		},
		{ operation: "db:knowledge.predictor-table.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);
	if (predictorTable === null) return [];

	const args: Array<string | number> = [agentId];
	const sinceClause = typeof since === "string" && since.length > 0 ? " AND created_at >= ?" : "";
	if (sinceClause && since !== undefined) {
		args.push(since);
	}

	const rows = await knowledgeReadQuery<Array<Record<string, unknown>>>(
		{
			sql: `SELECT
			focal_entity_id,
			COALESCE(focal_entity_name, '') AS focal_entity_name,
			predictor_won,
			margin,
			created_at
		 FROM predictor_comparisons
		 WHERE agent_id = ?
		   AND focal_entity_id IS NOT NULL
		   ${sinceClause}
		 ORDER BY focal_entity_id ASC, created_at ASC`,
			params: args,
			result: "all",
		},
		{ operation: "db:knowledge.entity-health.read", deadlineMs: DB_OWNER_READ_DEADLINE_MS },
		readScope,
	);

	const grouped = new Map<
		string,
		Array<{
			readonly entityName: string;
			readonly predictorWon: number;
			readonly margin: number;
		}>
	>();
	for (const row of rows) {
		if (typeof row.focal_entity_id !== "string") continue;
		const bucket = grouped.get(row.focal_entity_id) ?? [];
		bucket.push({
			entityName:
				typeof row.focal_entity_name === "string" && row.focal_entity_name.length > 0
					? row.focal_entity_name
					: row.focal_entity_id,
			predictorWon: Number(row.predictor_won ?? 0),
			margin: Number(row.margin ?? 0),
		});
		grouped.set(row.focal_entity_id, bucket);
	}

	const health: EntityHealth[] = [];
	for (const [entityId, comparisons] of grouped) {
		if (comparisons.length < minComparisons) continue;

		const wins = comparisons.reduce((total, row) => total + (row.predictorWon > 0 ? 1 : 0), 0);
		const avgMargin = comparisons.reduce((total, row) => total + row.margin, 0) / comparisons.length;
		const midpoint = Math.max(1, Math.floor(comparisons.length / 2));
		const firstHalf = comparisons.slice(0, midpoint);
		const secondHalf = comparisons.slice(midpoint);
		const firstHalfRate =
			firstHalf.reduce((total, row) => total + (row.predictorWon > 0 ? 1 : 0), 0) / firstHalf.length;
		const secondHalfRate =
			secondHalf.length > 0
				? secondHalf.reduce((total, row) => total + (row.predictorWon > 0 ? 1 : 0), 0) / secondHalf.length
				: firstHalfRate;
		const rateDelta = secondHalfRate - firstHalfRate;
		health.push({
			entityId,
			entityName: comparisons[0]?.entityName ?? entityId,
			comparisonCount: comparisons.length,
			winRate: wins / comparisons.length,
			avgMargin,
			trend: rateDelta > 0.1 ? "improving" : rateDelta < -0.1 ? "declining" : "stable",
		});
	}

	health.sort((a, b) => {
		if (b.winRate !== a.winRate) return b.winRate - a.winRate;
		return b.comparisonCount - a.comparisonCount;
	});
	return health;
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
		reconcileOntologyContradictionsInTx(db, { agentId });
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

export async function getStructuralDensity(
	_accessor: DbAccessor,
	entityId: string,
	agentId: string,
	readScope?: ReadScope,
): Promise<StructuralDensity> {
	const row = await knowledgeReadQuery<{
		readonly aspectCount: number;
		readonly attributeCount: number;
		readonly constraintCount: number;
		readonly dependencyCount: number;
	}>(
		{
			sql: `SELECT
			(SELECT COUNT(*) FROM entity_aspects WHERE entity_id = ? AND agent_id = ?) AS aspectCount,
			(SELECT COUNT(*) FROM entity_attributes ea JOIN entity_aspects asp ON asp.id = ea.aspect_id
			 WHERE asp.entity_id = ? AND asp.agent_id = ? AND ea.agent_id = ?
			 AND ea.kind = 'attribute' AND ea.status = 'active') AS attributeCount,
			(SELECT COUNT(*) FROM entity_attributes ea JOIN entity_aspects asp ON asp.id = ea.aspect_id
			 WHERE asp.entity_id = ? AND asp.agent_id = ? AND ea.agent_id = ?
			 AND ea.kind = 'constraint' AND ea.status = 'active') AS constraintCount,
			(SELECT COUNT(*) FROM entity_dependencies
			 WHERE (source_entity_id = ? OR target_entity_id = ?) AND agent_id = ?) AS dependencyCount`,
			params: [entityId, agentId, entityId, agentId, agentId, entityId, agentId, agentId, entityId, entityId, agentId],
			result: "get",
		},
		{ operation: "knowledge.structural-density", deadlineMs: DB_OWNER_READ_DEADLINE_MS, estimatedWorkUnits: 4 },
		readScope,
	);
	return {
		aspectCount: Number(row?.aspectCount ?? 0),
		attributeCount: Number(row?.attributeCount ?? 0),
		constraintCount: Number(row?.constraintCount ?? 0),
		dependencyCount: Number(row?.dependencyCount ?? 0),
	};
}
