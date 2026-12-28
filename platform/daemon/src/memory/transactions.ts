import { randomUUID } from "node:crypto";
import { readVisibilitySchema, scopeReader } from "../recall/scope/read-scope";
import {
	assertDreamingMutationLabel,
	domainParentCall,
	type DomainWriteHeader,
	type MemoryMutationResult,
	type ParentMutationAudit,
	type IsolationPrincipal,
	dreamingPassPartition,
	userVisibility,
} from "@signet/core-binding";
import { compartmentForWrite } from "@signet/core-binding";
import { auditAuthoredWriteInTx, requireWriteAuthor, type WriteAuthor } from "../auth/audit-owner";
import type { WriteDb } from "../db/owner/accessor";
import { readScopeSql, type ReadScope } from "@signet/core";
import {
	memoryWriteDedupeSql,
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
	principal?: IsolationPrincipal;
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
	readonly agentId?: string;
	readonly preservePinnedDerived?: boolean;
	memoryId: string;
	reason: string;
	changedBy: string;
	changedAt: string;
	force: boolean;
	ifVersion?: number;
	ctx: MutationContext;
}

export interface SupersedeMemoryTxInput {
	readonly agentId?: string;
	memoryId: string;
	supersededBy: string;
	reason: string | null;
	changedBy: string;
	changedAt: string;
	ctx: MutationContext;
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
		assertDreamingMutationLabel(db, "memories", args.memoryId, dreamingPassPartition(db, args.passId, args.agentId));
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
	const project = requireWriteProject(mem.project).value;
	return domainParentCall(
		db,
		"memory.insert",
		{
			requestId: randomUUID(),
			now: mem.createdAt,
			deadlineMs: 5_000,
			actor: { kind: "principal", principal: mem.principal ?? { kind: "local" } },
			target: {
				kind: "agent",
				scope: {
					agentId: mem.agentId,
					project,
					compartmentId: mem.parentCompartment ?? null,
					sessionKey: mem.sessionKey ?? null,
				},
			},
		},
		{
			id: mem.id,
			contentHash: mem.contentHash,
			author: requireWriteAuthor(mem.author),
			evidence: [...(mem.evidence ?? [])],
			normalizedContent: mem.normalizedContent ?? undefined,
			extractionStatus: mem.extractionStatus,
			embeddingModel: mem.embeddingModel ?? undefined,
			extractionModel: mem.extractionModel ?? undefined,
			updatedBy: mem.updatedBy,
			memoryKind: mem.memoryKind ?? undefined,
			evidenceMeta: mem.evidenceMeta ?? undefined,
			input: {
				content: mem.content,
				memoryType: mem.type,
				who: mem.who,
				why: mem.why,
				importance: mem.importance,
				tags: mem.tags ?? undefined,
				pinned: mem.pinned === 1,
				visibility: mem.visibility,
				createdAt: mem.createdAt,
				reviewAfter: mem.reviewAfter,
				sourceType: mem.sourceType,
				sourceId: mem.sourceId,
				sourcePath: mem.sourcePath,
				runtimePath: mem.runtimePath,
				idempotencyKey: mem.idempotencyKey,
				scope: mem.scope,
			},
		},
	).id;
}
function mutationReadPredicate(db: WriteDb, readScope: ReadScope | "internal", author?: WriteAuthor) {
	if (readScope === "internal") return { sql: "", args: [] };
	if (!readScope) throw new Error("Mutation read scope is required");
	const userId = author?.userId;
	const scope =
		readScope.organizationMode && userId
			? { ...readScope, ...readVisibilitySchema.parse(userVisibility(db, userId)) }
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
function resolveParentMemory(db: WriteDb, ctx: MutationContext, id: string, agentId?: string) {
	const access = mutationReadPredicate(db, ctx.readScope, ctx.author);
	return db
		.prepare(`SELECT agent_id FROM memories WHERE id=? AND (? IS NULL OR agent_id=?)${access.sql}`)
		.get(id, agentId ?? null, agentId ?? null, ...access.args);
}

function memoryParentHeader(ctx: MutationContext, now: string, agentId: string): DomainWriteHeader {
	return {
		requestId: ctx.requestId ?? randomUUID(),
		now,
		deadlineMs: 5_000,
		actor: {
			kind: "principal",
			principal: ctx.readScope === "internal" ? { kind: "local" } : scopeReader(ctx.readScope).principal,
		},
		target: { kind: "memory", agentId, project: null },
	};
}

function memoryParentAudit(ctx: MutationContext): ParentMutationAudit {
	return {
		actorType: ctx.actorType ?? null,
		author: ctx.author ?? null,
		passId: ctx.passId ?? null,
		sessionId: ctx.sessionId ?? null,
		requestId: ctx.requestId ?? null,
	};
}

export function txForgetMemory(db: WriteDb, input: ForgetMemoryTxInput): MemoryMutationResult {
	const row = resolveParentMemory(db, input.ctx, input.memoryId, input.agentId);
	if (typeof row?.agent_id !== "string" || !row.agent_id) return { status: "not_found", memoryId: input.memoryId };
	return domainParentCall(db, "memory.forget", memoryParentHeader(input.ctx, input.changedAt, row.agent_id), {
		mutation: {
			memory: { id: input.memoryId, version: input.ifVersion },
			changedBy: input.changedBy,
			reason: input.reason,
			force: input.force,
			preservePinnedDerived: input.preservePinnedDerived,
		},
		audit: memoryParentAudit(input.ctx),
	});
}

export function txSupersedeMemory(db: WriteDb, input: SupersedeMemoryTxInput): MemoryMutationResult {
	const row = resolveParentMemory(db, input.ctx, input.memoryId, input.agentId);
	if (typeof row?.agent_id !== "string" || !row.agent_id) return { status: "not_found", memoryId: input.memoryId };
	const target = resolveParentMemory(db, input.ctx, input.supersededBy);
	if (input.ctx.readScope !== "internal" && typeof target?.agent_id !== "string")
		return { status: "target_not_found", memoryId: input.memoryId, supersededBy: input.supersededBy };
	if (typeof target?.agent_id === "string" && target.agent_id !== row.agent_id)
		return { status: "scope_mismatch", memoryId: input.memoryId, supersededBy: input.supersededBy };
	return domainParentCall(db, "memory.supersede", memoryParentHeader(input.ctx, input.changedAt, row.agent_id), {
		mutation: {
			memoryId: input.memoryId,
			supersededBy: input.supersededBy,
			changedBy: input.changedBy,
			reason: input.reason,
		},
		audit: memoryParentAudit(input.ctx),
	});
}
