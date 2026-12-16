import { compartmentForWrite } from "@signet/core-binding";
import { auditAuthoredWriteInTx, requireWriteAuthor, type WriteAuthor } from "../auth/audit-owner";
import { prepareTypedStatement, type WriteDb } from "../db/owner/accessor";
import { dreamingPassPartitionInDb, assertDreamingMutationLabelInDb } from "./classifications/owner";
import { readScopeSql, type ReadScope } from "@signet/core";
import {
	classificationVisibilityInDb,
	detachNarrowingSupersedeLinkInTx,
	supersedeAudienceCoversInDb,
} from "./classifications/owner";
import {
	evidenceCompartmentInTx,
	memoryWriteDedupeSql,
	recordEvidenceCitationsInTx,
	syncVecDeleteBySourceExceptHash,
	syncVecDeleteBySourceId,
	syncVecInsert,
	vectorToBlob,
} from "../db/owner/helpers";
import { markDerivedMemoriesStaleForSourceInTx } from "./derived-memory-provenance";
import { isActiveEmbeddingConfig, resolveActiveEmbeddingConfig } from "../embeddings/index/state";
import type { EmbeddingConfig } from "../config/memory-config";
import { requireWriteProject, type WriteProject } from "./write-project";

export interface IngestEnvelope {
	author: WriteAuthor;
	id: string;
	content: string;
	normalizedContent?: string | null;
	contentHash: string;
	who: string;
	why: string | null;
	project: WriteProject;
	importance: number;
	type: string;
	tags: string | null;
	pinned: number;
	isDeleted?: number;
	extractionStatus?: string;
	embeddingModel?: string | null;
	extractionModel?: string | null;
	updatedBy?: string;
	memoryKind?: string | null;
	evidenceMeta?: string | null;
	sourceType: string;
	sourceId: string | null;
	sourcePath?: string | null;
	runtimePath?: string | null;
	idempotencyKey?: string | null;
	scope?: string | null;
	agentId?: string;
	visibility?: "global" | "private" | "archived";
	reviewAfter?: string | null;
	createdAt: string;
	sessionKey?: string | null;
	parentCompartment?: number | null;
	evidence?: readonly import("../db/owner/helpers").CitationEvidence[];
}

export interface AccessUpdate {
	id: string;
	lastAccessed: string;
}

export interface ModifyMemoryPatch {
	content?: string;
	normalizedContent?: string;
	contentHash?: string;
	type?: string;
	tags?: string | null;
	importance?: number;
	pinned?: number;
}

export interface MutationContext {
	readonly readScope: ReadScope | "internal";
	passId?: string;
	author?: WriteAuthor;
	actorType?: string;
	sessionId?: string;
	requestId?: string;
}

export interface ModifyMemoryTxInput {
	memoryId: string;
	patch: ModifyMemoryPatch;
	reason: string;
	changedBy: string;
	changedAt: string;
	ifVersion?: number;
	extractionStatusOnContentChange?: string;
	extractionModelOnContentChange?: string | null;
	embeddingModelOnContentChange?: string | null;
	embeddingVector?: readonly number[] | null;
	embeddingConfig?: EmbeddingConfig;
	ctx: MutationContext & { readonly author: WriteAuthor };
}

export type ModifyMemoryTxStatus =
	| "updated"
	| "not_found"
	| "deleted"
	| "version_conflict"
	| "duplicate_content_hash"
	| "episodic_content_immutable"
	| "semantic_projection_content_immutable"
	| "no_changes";

export interface ModifyMemoryTxResult {
	status: ModifyMemoryTxStatus;
	memoryId: string;
	currentVersion?: number;
	newVersion?: number;
	duplicateMemoryId?: string;
	contentChanged?: boolean;
}

export interface ForgetMemoryTxInput {
	readonly preservePinnedDerived?: boolean;
	memoryId: string;
	reason: string;
	changedBy: string;
	changedAt: string;
	force: boolean;
	ifVersion?: number;
	ctx: MutationContext;
}

export type ForgetMemoryTxStatus =
	| "deleted"
	| "not_found"
	| "already_deleted"
	| "version_conflict"
	| "pinned_requires_force"
	| "autonomous_force_denied";

export interface ForgetMemoryTxResult {
	status: ForgetMemoryTxStatus;
	memoryId: string;
	currentVersion?: number;
	newVersion?: number;
}

export interface RecoverMemoryTxInput {
	memoryId: string;
	reason: string;
	changedBy: string;
	changedAt: string;
	retentionWindowMs: number;
	ifVersion?: number;
	ctx: MutationContext;
}

export type RecoverMemoryTxStatus =
	| "recovered"
	| "not_found"
	| "not_deleted"
	| "retention_expired"
	| "version_conflict";

export interface RecoverMemoryTxResult {
	status: RecoverMemoryTxStatus;
	memoryId: string;
	currentVersion?: number;
	newVersion?: number;
}

export interface SupersedeMemoryTxInput {
	memoryId: string;
	supersededBy: string;
	reason: string | null;
	changedBy: string;
	changedAt: string;
	ctx: MutationContext;
}

export type SupersedeMemoryTxStatus =
	| "superseded"
	| "not_found"
	| "target_not_found"
	| "deleted"
	| "target_deleted"
	| "self_supersede"
	| "scope_mismatch"
	| "already_superseded"
	| "already_superseded_by_other"
	| "supersede_narrows_audience";

export interface SupersedeMemoryTxResult {
	status: SupersedeMemoryTxStatus;
	memoryId: string;
	supersededBy?: string;
	currentSupersededBy?: string | null;
	newVersion?: number;
	currentVersion?: number;
}

interface MutableMemoryRow {
	id: string;
	content: string;
	type: string;
	tags: string | null;
	importance: number;
	pinned: number;
	version: number;
	is_deleted: number;
	agent_id: string | null;
	project: string | null;
	scope: string | null;
	visibility: string | null;
	memory_kind: string | null;
}

export function insertHistoryEvent(
	db: WriteDb,
	args: {
		readonly memoryId: string;
		readonly workspaceAudit?: true;
		readonly passId?: string;
		readonly author?: WriteAuthor;
		readonly agentId?: string | null;
		readonly event: string;
		readonly oldContent: string | null;
		readonly newContent: string | null;
		readonly changedBy: string;
		readonly reason: string;
		readonly metadata: string | null;
		readonly createdAt: string;
		readonly actorType?: string;
		readonly sessionId?: string;
		readonly requestId?: string;
	},
): void {
	const id = crypto.randomUUID();
	if (args.workspaceAudit && (args.memoryId !== "system" || args.agentId !== undefined || args.passId !== undefined))
		throw new Error("invalid_workspace_audit_scope");
	const source = args.workspaceAudit ? "(SELECT NULL AS agent_id,NULL AS compartment_id)" : "memories";
	const filter = args.workspaceAudit ? "" : "WHERE m.id=? AND (? IS NULL OR m.agent_id=?)";
	const sourceArgs = args.workspaceAudit ? [] : [args.memoryId, args.agentId ?? null, args.agentId ?? null];
	if (args.passId !== undefined) {
		if (!args.agentId) throw new Error("history_agent_required");
		assertDreamingMutationLabelInDb(
			db,
			"memories",
			args.memoryId,
			dreamingPassPartitionInDb(db, args.passId, args.agentId),
		);
	}
	const result = db
		.prepare(
			`INSERT INTO memory_history
		 (id, memory_id, event, old_content, new_content, changed_by, reason,
		  metadata, created_at, actor_type, session_id, request_id, agent_id, compartment_id, dreaming_pass_id)
		 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, m.agent_id, m.compartment_id, ? FROM ${source} m ${filter} RETURNING id`,
		)
		.get(
			id,
			args.memoryId,
			args.event,
			args.oldContent,
			args.newContent,
			args.changedBy,
			args.reason,
			args.metadata,
			args.createdAt,
			args.actorType ?? null,
			args.sessionId ?? null,
			args.requestId ?? null,
			args.passId ?? null,
			...sourceArgs,
		);
	if (result?.id !== id) throw new Error("history_memory_scope_missing");
	auditAuthoredWriteInTx(db, args.author, `memory.${args.event}`, "memory", args.memoryId, args.agentId ?? null);
}

function invalidateDerivedMemoriesForMemoryInTx(
	db: WriteDb,
	memoryId: string,
	agentId: string,
	changedAt: string,
	preservePinned = false,
): void {
	markDerivedMemoriesStaleForSourceInTx(db, {
		sourceKind: "memory",
		sourceId: memoryId,
		agentId,
		staleAt: changedAt,
		preservePinned,
	});
}
export function txIngestEnvelope(db: WriteDb, mem: IngestEnvelope): string {
	if (!mem.agentId) throw new Error("agent_required");
	const parentCompartment = mem.evidence
		? evidenceCompartmentInTx(db, mem.agentId, mem.evidence, mem.parentCompartment)
		: mem.parentCompartment;
	const compartment = compartmentForWrite(db, {
		agentId: mem.agentId,
		sessionKey: mem.sessionKey,
		memoryId: mem.id,
		sourceId: mem.sourceId,
		parentCompartment,
	});
	db.prepare(
		`INSERT INTO memories
		 (id, content, normalized_content, content_hash, who, why, project,
		  importance, type, tags, pinned, is_deleted, extraction_status,
		  embedding_model, extraction_model, created_at, updated_at, updated_by,
		  source_type, source_id, source_path, runtime_path, idempotency_key, scope, agent_id, visibility,
		  memory_kind, evidence_meta, review_after, author_user_id,compartment_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		mem.id,
		mem.content,
		mem.normalizedContent ?? mem.content,
		mem.contentHash,
		mem.who,
		mem.why,
		requireWriteProject(mem.project).value,
		mem.importance,
		mem.type,
		mem.tags,
		mem.pinned,
		mem.isDeleted ?? 0,
		mem.extractionStatus ?? "none",
		mem.embeddingModel ?? null,
		mem.extractionModel ?? null,
		mem.createdAt,
		mem.createdAt,
		mem.updatedBy ?? mem.who,
		mem.sourceType,
		mem.sourceId,
		mem.sourcePath ?? null,
		mem.runtimePath ?? null,
		mem.idempotencyKey ?? null,
		mem.scope ?? null,
		mem.agentId,
		mem.visibility ?? "global",
		mem.memoryKind ?? null,
		mem.evidenceMeta ?? null,
		mem.reviewAfter ?? null,
		mem.author.userId,
		compartment,
	);
	if (mem.evidence)
		recordEvidenceCitationsInTx(db, {
			agentId: mem.agentId,
			derivedKind: "memory",
			derivedId: mem.id,
			evidence: mem.evidence,
		});
	auditAuthoredWriteInTx(db, mem.author, "memory.created", "memory", mem.id, mem.agentId);
	return mem.id;
}
function mutationReadPredicate(db: WriteDb, readScope: ReadScope | "internal", author?: WriteAuthor) {
	if (readScope === "internal") return { sql: "", args: [] };
	if (!readScope) throw new Error("Mutation read scope is required");
	const userId = author?.userId;
	const scope =
		readScope.organizationMode && userId
			? { ...readScope, ...classificationVisibilityInDb(db, { userId, groupIds: [], local: false }) }
			: readScope;
	return readScopeSql("memories", scope);
}

export function txModifyMemory(db: WriteDb, input: ModifyMemoryTxInput): ModifyMemoryTxResult {
	const access = mutationReadPredicate(db, input.ctx.readScope, input.ctx.author);
	const author = requireWriteAuthor(input.ctx?.author);
	const existing = db
		.prepare(
			`SELECT id, content, type, tags, importance, pinned, version, is_deleted,
			        agent_id, project, scope, visibility, memory_kind
			 FROM memories
			 WHERE id = ?${access.sql}`,
		)
		.get(input.memoryId, ...access.args) as MutableMemoryRow | undefined;

	if (!existing) {
		return { status: "not_found", memoryId: input.memoryId };
	}
	if (existing.is_deleted === 1) {
		return {
			status: "deleted",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	if (input.ifVersion !== undefined && Number.isFinite(input.ifVersion) && existing.version !== input.ifVersion) {
		return {
			status: "version_conflict",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	const isImmutableEvidence = existing.memory_kind === "episodic" || existing.type === "session_summary";
	if (
		isImmutableEvidence &&
		((input.patch.content !== undefined && input.patch.content !== existing.content) ||
			(input.patch.type !== undefined && input.patch.type !== existing.type))
	) {
		return {
			status: "episodic_content_immutable",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	const isAttributeProjection =
		existing.memory_kind === "derived" &&
		Boolean(
			db
				.prepare("SELECT 1 FROM entity_attributes WHERE id = ? AND memory_id = ? AND agent_id = ?")
				.get(existing.id, existing.id, existing.agent_id),
		);
	if (
		isAttributeProjection &&
		((input.patch.content !== undefined && input.patch.content !== existing.content) ||
			(input.patch.type !== undefined && input.patch.type !== existing.type))
	) {
		return {
			status: "semantic_projection_content_immutable",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}

	const updates: string[] = [];
	const args: unknown[] = [];
	const changedFields: string[] = [];

	let contentChanged = false;
	let finalContent = existing.content;
	const activeEmbeddingCfg =
		input.embeddingConfig === undefined
			? undefined
			: resolveActiveEmbeddingConfig(db, { ...input.embeddingConfig, profile: undefined });
	const embeddingGenerationActive =
		!input.embeddingVector || activeEmbeddingCfg === undefined || isActiveEmbeddingConfig(db, activeEmbeddingCfg);

	if (input.patch.content !== undefined && input.patch.content !== existing.content) {
		contentChanged = true;
		finalContent = input.patch.content;

		if (input.patch.contentHash !== undefined && input.patch.contentHash !== null) {
			if (!existing.agent_id) throw new Error("agent_required");
			const boundary = memoryWriteDedupeSql(db, {
				writeScope: { agentId: existing.agent_id, memoryId: input.memoryId },
				author,
			});
			const duplicate = db
				.prepare(
					`SELECT id FROM memories
					 WHERE id <> ?
					   AND content_hash = ?
					   AND COALESCE(NULLIF(agent_id, ''), 'default') = COALESCE(NULLIF(?, ''), 'default')
					   AND COALESCE(project, '') = COALESCE(?, '')
					   AND COALESCE(scope, '__NULL__') = COALESCE(?, '__NULL__')
					   AND COALESCE(visibility, 'global') = COALESCE(?, 'global')
					   AND is_deleted = 0 ${boundary.sql}
					 LIMIT 1`,
				)
				.get(
					input.memoryId,
					input.patch.contentHash,
					existing.agent_id,
					existing.project,
					existing.scope,
					existing.visibility,
					...boundary.params,
				) as { id: string } | undefined;
			if (duplicate) {
				return {
					status: "duplicate_content_hash",
					memoryId: input.memoryId,
					currentVersion: existing.version,
					duplicateMemoryId: duplicate.id,
				};
			}
		}

		updates.push("content = ?");
		args.push(input.patch.content);
		updates.push("normalized_content = ?");
		args.push(input.patch.normalizedContent ?? input.patch.content);
		updates.push("content_hash = ?");
		args.push(input.patch.contentHash ?? null);
		updates.push("extraction_status = ?");
		args.push(input.extractionStatusOnContentChange ?? "none");
		updates.push("extraction_model = ?");
		args.push(input.extractionModelOnContentChange ?? null);
		updates.push("embedding_model = ?");
		args.push(
			input.embeddingVector && input.embeddingVector.length > 0 && embeddingGenerationActive
				? (input.embeddingModelOnContentChange ?? null)
				: null,
		);
		changedFields.push("content");
	}

	if (input.patch.type !== undefined && input.patch.type !== existing.type) {
		updates.push("type = ?");
		args.push(input.patch.type);
		changedFields.push("type");
	}

	if (input.patch.tags !== undefined && input.patch.tags !== (existing.tags ?? null)) {
		updates.push("tags = ?");
		args.push(input.patch.tags);
		changedFields.push("tags");
	}

	if (input.patch.importance !== undefined && input.patch.importance !== existing.importance) {
		updates.push("importance = ?");
		args.push(input.patch.importance);
		changedFields.push("importance");
	}

	if (input.patch.pinned !== undefined && input.patch.pinned !== existing.pinned) {
		updates.push("pinned = ?");
		args.push(input.patch.pinned);
		changedFields.push("pinned");
	}

	if (updates.length === 0) {
		return {
			status: "no_changes",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}

	updates.push("updated_at = ?");
	args.push(input.changedAt);
	updates.push("updated_by = ?");
	args.push(input.changedBy);
	updates.push("version = version + 1");
	updates.push("update_count = COALESCE(update_count, 0) + 1");
	args.push(input.memoryId);

	db.prepare(`UPDATE memories SET ${updates.join(", ")} WHERE id = ?`).run(...args);
	if (contentChanged) {
		invalidateDerivedMemoriesForMemoryInTx(db, input.memoryId, existing.agent_id ?? "default", input.changedAt);
		const newHash = input.patch.contentHash ?? null;
		if (newHash) {
			syncVecDeleteBySourceExceptHash(db, "memory", input.memoryId, newHash);
			db.prepare(
				`DELETE FROM embeddings
				 WHERE source_type = 'memory' AND source_id = ? AND content_hash <> ?`,
			).run(input.memoryId, newHash);
		} else {
			syncVecDeleteBySourceId(db, "memory", input.memoryId);
			db.prepare(
				`DELETE FROM embeddings
				 WHERE source_type = 'memory' AND source_id = ?`,
			).run(input.memoryId);
		}

		if (newHash && input.embeddingVector && input.embeddingVector.length > 0 && embeddingGenerationActive) {
			if (!existing.agent_id) throw new Error("agent_required");
			const compartment = compartmentForWrite(db, { agentId: existing.agent_id, memoryId: input.memoryId });
			const blob = vectorToBlob(input.embeddingVector);
			const stored = db
				.prepare(
					`INSERT INTO embeddings
				 (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id, compartment_id)
				 VALUES (COALESCE((SELECT id FROM embeddings WHERE source_type='memory' AND source_id=? AND agent_id=? AND content_hash=? AND compartment_id IS ? ORDER BY id LIMIT 1),?), ?, ?, ?, 'memory', ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   vector = excluded.vector,
				   dimensions = excluded.dimensions,
				   source_type = excluded.source_type,
				   source_id = excluded.source_id,
				   chunk_text = excluded.chunk_text,
				   created_at = excluded.created_at, agent_id = excluded.agent_id, compartment_id = excluded.compartment_id RETURNING id`,
				)
				.get(
					input.memoryId,
					existing.agent_id,
					newHash,
					compartment,
					crypto.randomUUID(),
					newHash,
					blob,
					input.embeddingVector.length,
					input.memoryId,
					input.patch.content,
					input.changedAt,
					existing.agent_id,
					compartment,
				);
			if (typeof stored?.id !== "string") throw new Error("embedding_write_failed");
			syncVecInsert(db, stored.id, input.embeddingVector);
		}
	}

	insertHistoryEvent(db, {
		memoryId: input.memoryId,
		event: "updated",
		oldContent: existing.content,
		newContent: finalContent,
		changedBy: input.changedBy,
		reason: input.reason,
		metadata: JSON.stringify({
			changedFields,
			ifVersion: input.ifVersion ?? null,
			contentChanged,
		}),
		createdAt: input.changedAt,
		author,
		agentId: existing.agent_id,
		passId: input.ctx?.passId,
		actorType: input.ctx?.actorType,
		sessionId: input.ctx?.sessionId,
		requestId: input.ctx?.requestId,
	});

	return {
		status: "updated",
		memoryId: input.memoryId,
		currentVersion: existing.version,
		newVersion: existing.version + 1,
		contentChanged,
	};
}
export function txForgetMemory(db: WriteDb, input: ForgetMemoryTxInput): ForgetMemoryTxResult {
	const access = mutationReadPredicate(db, input.ctx.readScope, input.ctx.author);
	const existing = db
		.prepare(
			`SELECT id, content, pinned, version, is_deleted, agent_id
			 FROM memories
			 WHERE id = ?${access.sql}`,
		)
		.get(input.memoryId, ...access.args) as
		| {
				id: string;
				content: string;
				pinned: number;
				version: number;
				is_deleted: number;
				agent_id: string | null;
		  }
		| undefined;

	if (!existing) {
		return { status: "not_found", memoryId: input.memoryId };
	}
	if (existing.is_deleted === 1) {
		return {
			status: "already_deleted",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	if (input.ifVersion !== undefined && Number.isFinite(input.ifVersion) && existing.version !== input.ifVersion) {
		return {
			status: "version_conflict",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	if (existing.pinned === 1 && !input.force) {
		return {
			status: "pinned_requires_force",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	if (existing.pinned === 1 && input.force && input.ctx?.actorType === "pipeline") {
		return {
			status: "autonomous_force_denied",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}

	db.prepare(
		`UPDATE memories
		 SET is_deleted = 1,
		     deleted_at = ?,
		     updated_at = ?,
		     updated_by = ?,
		     version = version + 1
		 WHERE id = ?`,
	).run(input.changedAt, input.changedAt, input.changedBy, input.memoryId);
	db.prepare(
		`UPDATE memory_jobs
		 SET status = 'dead', result = ?, error = ?, failed_at = ?, updated_at = ?
		 WHERE memory_id = ?
		   AND job_type = 'extract'
		   AND status IN ('pending', 'leased')`,
	).run(
		JSON.stringify({ cancelled: "memory_forgotten" }),
		"Source memory forgotten",
		input.changedAt,
		input.changedAt,
		input.memoryId,
	);
	invalidateDerivedMemoriesForMemoryInTx(
		db,
		input.memoryId,
		existing.agent_id ?? "default",
		input.changedAt,
		input.preservePinnedDerived,
	);

	insertHistoryEvent(db, {
		memoryId: input.memoryId,
		event: "deleted",
		oldContent: existing.content,
		newContent: null,
		changedBy: input.changedBy,
		reason: input.reason,
		metadata: JSON.stringify({
			force: input.force,
			ifVersion: input.ifVersion ?? null,
		}),
		createdAt: input.changedAt,
		author: input.ctx?.author,
		agentId: existing.agent_id,
		passId: input.ctx?.passId,
		actorType: input.ctx?.actorType,
		sessionId: input.ctx?.sessionId,
		requestId: input.ctx?.requestId,
	});

	return {
		status: "deleted",
		memoryId: input.memoryId,
		currentVersion: existing.version,
		newVersion: existing.version + 1,
	};
}

function normalizeMemoryScope(row: {
	readonly agent_id: string | null;
	readonly project: string | null;
	readonly scope: string | null;
	readonly visibility: string | null;
}): { agentId: string; project: string | null; scope: string | null; visibility: string } {
	return {
		agentId: row.agent_id ?? "default",
		project: row.project ?? null,
		scope: row.scope ?? null,
		visibility: row.visibility ?? "global",
	};
}

export function txSupersedeMemory(db: WriteDb, input: SupersedeMemoryTxInput): SupersedeMemoryTxResult {
	const access = mutationReadPredicate(db, input.ctx.readScope, input.ctx.author);
	if (!access.sql && input.memoryId === input.supersededBy) {
		return { status: "self_supersede", memoryId: input.memoryId, supersededBy: input.supersededBy };
	}
	const existing = db
		.prepare(
			`SELECT id, content, version, is_deleted, superseded_by, agent_id, project, scope, visibility
			 FROM memories
			 WHERE id = ?${access.sql}`,
		)
		.get(input.memoryId, ...access.args) as
		| {
				id: string;
				content: string;
				version: number;
				is_deleted: number;
				superseded_by: string | null;
				agent_id: string | null;
				project: string | null;
				scope: string | null;
				visibility: string | null;
		  }
		| undefined;
	if (!existing) return { status: "not_found", memoryId: input.memoryId };
	const currentSupersededBy = detachNarrowingSupersedeLinkInTx(db, existing.id, "supersede");
	const selectTarget = () =>
		db
			.prepare(
				`SELECT id, is_deleted, agent_id, project, scope, visibility
			 FROM memories
			 WHERE id = ?${access.sql}`,
			)
			.get(input.supersededBy, ...access.args) as
			| {
					id: string;
					is_deleted: number;
					agent_id: string | null;
					project: string | null;
					scope: string | null;
					visibility: string | null;
			  }
			| undefined;
	const scopedTarget = access.sql ? selectTarget() : undefined;
	if (access.sql && !scopedTarget)
		return { status: "target_not_found", memoryId: input.memoryId, supersededBy: input.supersededBy };
	if (input.memoryId === input.supersededBy) {
		return { status: "self_supersede", memoryId: input.memoryId, supersededBy: input.supersededBy };
	}
	if (existing.is_deleted === 1) {
		return { status: "deleted", memoryId: input.memoryId, currentVersion: existing.version };
	}
	if (currentSupersededBy === input.supersededBy) {
		return {
			status: "already_superseded",
			memoryId: input.memoryId,
			supersededBy: input.supersededBy,
			currentVersion: existing.version,
			currentSupersededBy,
		};
	}
	if (currentSupersededBy !== null) {
		return {
			status: "already_superseded_by_other",
			memoryId: input.memoryId,
			supersededBy: currentSupersededBy,
			currentVersion: existing.version,
			currentSupersededBy,
		};
	}

	const target = scopedTarget ?? selectTarget();
	if (!target) return { status: "target_not_found", memoryId: input.memoryId, supersededBy: input.supersededBy };
	if (target.is_deleted === 1)
		return { status: "target_deleted", memoryId: input.memoryId, supersededBy: input.supersededBy };
	const existingScope = normalizeMemoryScope(existing);
	const targetScope = normalizeMemoryScope(target);
	if (
		existingScope.agentId !== targetScope.agentId ||
		existingScope.project !== targetScope.project ||
		existingScope.scope !== targetScope.scope ||
		existingScope.visibility !== targetScope.visibility
	) {
		return { status: "scope_mismatch", memoryId: input.memoryId, supersededBy: input.supersededBy };
	}
	if (!supersedeAudienceCoversInDb(db, input.memoryId, input.supersededBy))
		return { status: "supersede_narrows_audience", memoryId: input.memoryId, supersededBy: input.supersededBy };

	db.prepare(
		`UPDATE memories
		 SET superseded_by = ?,
		     superseded_at = ?,
		     superseded_reason = ?,
		     updated_at = ?,
		     updated_by = ?,
		     version = version + 1
		 WHERE id = ?`,
	).run(input.supersededBy, input.changedAt, input.reason, input.changedAt, input.changedBy, input.memoryId);
	invalidateDerivedMemoriesForMemoryInTx(db, input.memoryId, existing.agent_id ?? "default", input.changedAt);

	insertHistoryEvent(db, {
		memoryId: input.memoryId,
		event: "superseded",
		oldContent: existing.content,
		newContent: null,
		changedBy: input.changedBy,
		reason: input.reason ?? "superseded",
		metadata: JSON.stringify({
			supersededBy: input.supersededBy,
			previousSupersededBy: currentSupersededBy,
		}),
		createdAt: input.changedAt,
		author: input.ctx?.author,
		agentId: existing.agent_id,
		passId: input.ctx?.passId,
		actorType: input.ctx?.actorType,
		sessionId: input.ctx?.sessionId,
		requestId: input.ctx?.requestId,
	});

	return {
		status: "superseded",
		memoryId: input.memoryId,
		supersededBy: input.supersededBy,
		currentVersion: existing.version,
		newVersion: existing.version + 1,
		currentSupersededBy,
	};
}
export function txRecoverMemory(db: WriteDb, input: RecoverMemoryTxInput): RecoverMemoryTxResult {
	const access = mutationReadPredicate(db, input.ctx.readScope, input.ctx.author);
	const existing = prepareTypedStatement<{
		id: string;
		content: string;
		version: number;
		is_deleted: number;
		deleted_at: string | null;
		agent_id: string | null;
	}>(db, `SELECT id,content,version,is_deleted,deleted_at,agent_id FROM memories WHERE id = ?${access.sql}`).get(
		input.memoryId,
		...access.args,
	);

	if (!existing) {
		return { status: "not_found", memoryId: input.memoryId };
	}
	if (existing.is_deleted !== 1) {
		return {
			status: "not_deleted",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	if (input.ifVersion !== undefined && Number.isFinite(input.ifVersion) && existing.version !== input.ifVersion) {
		return {
			status: "version_conflict",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}
	if (!existing.deleted_at) {
		return {
			status: "retention_expired",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}

	const deletedAtMs = Date.parse(existing.deleted_at);
	const changedAtMs = Date.parse(input.changedAt);
	if (
		!Number.isFinite(deletedAtMs) ||
		!Number.isFinite(changedAtMs) ||
		changedAtMs - deletedAtMs > input.retentionWindowMs
	) {
		return {
			status: "retention_expired",
			memoryId: input.memoryId,
			currentVersion: existing.version,
		};
	}

	db.prepare(
		`UPDATE memories
		 SET is_deleted = 0,
		     deleted_at = NULL,
		     updated_at = ?,
		     updated_by = ?,
		     version = version + 1
		 WHERE id = ?`,
	).run(input.changedAt, input.changedBy, input.memoryId);

	insertHistoryEvent(db, {
		memoryId: input.memoryId,
		event: "recovered",
		oldContent: null,
		newContent: existing.content,
		changedBy: input.changedBy,
		reason: input.reason,
		metadata: JSON.stringify({
			ifVersion: input.ifVersion ?? null,
			retentionWindowMs: input.retentionWindowMs,
		}),
		createdAt: input.changedAt,
		author: input.ctx?.author,
		agentId: existing.agent_id,
		passId: input.ctx?.passId,
		actorType: input.ctx?.actorType,
		sessionId: input.ctx?.sessionId,
		requestId: input.ctx?.requestId,
	});

	return {
		status: "recovered",
		memoryId: input.memoryId,
		currentVersion: existing.version,
		newVersion: existing.version + 1,
	};
}
export function txFinalizeAccessAndHistory(db: WriteDb, updates: ReadonlyArray<AccessUpdate>): void {
	if (updates.length === 0) return;

	const stmt = db.prepare(
		`UPDATE memories
		 SET access_count = access_count + 1, last_accessed = ?
		 WHERE id = ?`,
	);

	for (const update of updates) {
		stmt.run(update.lastAccessed, update.id);
	}
}
