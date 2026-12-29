import { randomUUID } from "node:crypto";
import {
	type Connection,
	domainCall,
	domainParentCall,
	type DomainWriteHeader,
	type IsolationPrincipal,
	type MemoryInsert,
	type MemoryMutationResult,
	type MemoryPatch,
	type ParentMutationAudit,
} from "@signet/core-binding";
import type { ReadScope } from "@signet/core";
import { requireWriteAuthor, type WriteAuthor } from "../src/auth/audit-owner";
import type { EmbeddingConfig } from "../src/config/memory-config";
import { ensureEmbeddingIndexState, resolveActiveEmbeddingConfig } from "../src/embeddings/index/state";
import { embeddingProfileFingerprint } from "../src/embeddings/index/profile";
import { fixtureCore, openVectorFixtureConnection } from "../src/embeddings/vectors/test-support/vector-fixture.test";
import { scopeReader } from "../src/recall/scope/read-scope";
import type { ReadDb, WriteDb } from "../src/db/owner/accessor";
import { requireWriteProject, type WriteProject } from "../src/memory/write-project";

interface FixtureMemory {
	readonly principal?: IsolationPrincipal;
	readonly author: WriteAuthor;
	readonly id: string;
	readonly content: string;
	readonly normalizedContent?: string | null;
	readonly contentHash: string;
	readonly who: string;
	readonly why: string | null;
	readonly project: WriteProject;
	readonly importance: number;
	readonly type: string;
	readonly tags: string | null;
	readonly pinned: number;
	readonly extractionStatus?: string;
	readonly embeddingModel?: string | null;
	readonly extractionModel?: string | null;
	readonly updatedBy?: string;
	readonly memoryKind?: string | null;
	readonly evidenceMeta?: string | null;
	readonly sourceType: string;
	readonly sourceId: string | null;
	readonly sourcePath?: string | null;
	readonly runtimePath?: string | null;
	readonly idempotencyKey?: string | null;
	readonly scope?: string | null;
	readonly agentId?: string;
	readonly visibility?: "global" | "private" | "archived";
	readonly reviewAfter?: string | null;
	readonly createdAt: string;
	readonly sessionKey?: string | null;
	readonly parentCompartment?: number | null;
	readonly evidence?: readonly MemoryInsert["evidence"][number][];
}

type FixtureCtx = {
	readonly readScope: ReadScope | "internal";
	readonly principal?: IsolationPrincipal;
	readonly author?: WriteAuthor;
	readonly passId?: string;
	readonly actorType?: string;
	readonly sessionId?: string;
	readonly requestId?: string;
};
type FixtureMutation = {
	readonly agentId?: string;
	readonly memoryId: string;
	readonly changedBy: string;
	readonly changedAt: string;
	readonly ifVersion?: number;
	readonly ctx: FixtureCtx;
};

export function memoryFixtureDb(): Connection {
	return openVectorFixtureConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
}

export function memoryFixtureSession(
	db: Connection,
	userId: string,
	sessionId: string,
	role: "admin" | "member" = "admin",
): IsolationPrincipal {
	db.prepare("UPDATE organization SET claimed_at='2020-01-01T00:00:00.000Z' WHERE id=1").run();
	db.prepare("INSERT INTO users(id,username,display_name,role,status) VALUES(?,?,?,?,'active')").run(
		userId,
		userId,
		userId,
		role,
	);
	db.prepare(
		"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES(?,?,'browser',?,'2099-01-01T00:00:00.000Z')",
	).run(sessionId, userId, randomUUID());
	return {
		kind: "user",
		userId,
		credential: { kind: "session", id: sessionId },
		role,
		permissions: ["remember", "modify", "forget", "recall"],
		compliance: false,
		sessionId,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
	};
}

export function txIngestEnvelope(db: object, mem: FixtureMemory): string {
	if (!mem.agentId) throw new Error("agent_required");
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
					project: requireWriteProject(mem.project).value,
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

function mutationHeader(input: FixtureMutation): DomainWriteHeader {
	const scope = input.ctx.readScope;
	if (!scope) throw new Error("Mutation read scope is required");
	const principal: IsolationPrincipal =
		input.ctx.principal ?? (scope === "internal" ? { kind: "local" } : scopeReader(scope).principal);
	return {
		requestId: input.ctx.requestId ?? randomUUID(),
		now: input.changedAt === "now" ? new Date().toISOString() : input.changedAt,
		deadlineMs: 5_000,
		actor: { kind: "principal", principal },
		target: { kind: "memory", agentId: input.agentId ?? null, project: null },
	};
}

function audit(ctx: FixtureCtx): ParentMutationAudit {
	return {
		actorType: ctx.actorType ?? null,
		author: ctx.author ?? null,
		passId: ctx.passId ?? null,
		sessionId: ctx.sessionId ?? null,
		requestId: ctx.requestId ?? null,
	};
}

function mutationResult(id: string, run: () => MemoryMutationResult): MemoryMutationResult {
	try {
		return run();
	} catch (error) {
		if (error instanceof Error && Reflect.get(error, "code") === "not_found")
			return { status: "not_found", memoryId: id };
		throw error;
	}
}

export function txForgetMemory(
	db: object,
	input: FixtureMutation & {
		readonly reason: string;
		readonly force: boolean;
		readonly preservePinnedDerived?: boolean;
	},
): MemoryMutationResult {
	const header = mutationHeader(input);
	return mutationResult(input.memoryId, () =>
		domainParentCall(db, "memory.forget", header, {
			mutation: {
				memory: { id: input.memoryId, version: input.ifVersion },
				reason: input.reason,
				changedBy: input.changedBy,
				force: input.force,
				preservePinnedDerived: input.preservePinnedDerived,
			},
			audit: audit(input.ctx),
		}),
	);
}

export function txSupersedeMemory(
	db: object,
	input: FixtureMutation & { readonly reason: string | null; readonly supersededBy: string },
): MemoryMutationResult {
	const header = mutationHeader(input);
	return mutationResult(input.memoryId, () =>
		domainParentCall(db, "memory.supersede", header, {
			mutation: {
				memoryId: input.memoryId,
				supersededBy: input.supersededBy,
				reason: input.reason,
				changedBy: input.changedBy,
			},
			audit: audit(input.ctx),
		}),
	);
}

export function txModifyMemory(
	db: Connection,
	input: FixtureMutation & {
		readonly patch: Omit<MemoryPatch, "pinned"> & { readonly pinned?: number };
		readonly reason: string;
		readonly extractionStatusOnContentChange?: string;
		readonly extractionModelOnContentChange?: string | null;
		readonly embeddingModelOnContentChange?: string | null;
		readonly embeddingVector?: readonly number[] | null;
		readonly embeddingConfig?: EmbeddingConfig;
	},
): MemoryMutationResult {
	requireWriteAuthor(input.ctx.author);
	const header = mutationHeader(input);
	let embeddingConfig: { model: string; dimensions: number; profile: string } | undefined;
	if (input.embeddingVector) {
		const configured = input.embeddingConfig ?? {
			provider: "ollama",
			model: input.embeddingModelOnContentChange ?? "fixture",
			dimensions: input.embeddingVector.length,
			base_url: "http://127.0.0.1:9",
		};
		const fixture = {
			prepare: db.prepare.bind(db),
		};
		ensureEmbeddingIndexState(db as unknown as WriteDb, configured);
		const current = resolveActiveEmbeddingConfig(fixture as ReadDb, configured);
		const table = db.prepare("SELECT sql FROM sqlite_master WHERE name='vec_embeddings'").get();
		if (typeof table?.sql === "string" && !table.sql.includes("id TEXT PRIMARY KEY")) {
			db.exec(
				`DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[${current.dimensions}] distance_metric=cosine)`,
			);
		}
		embeddingConfig = {
			model: current.model,
			dimensions: current.dimensions,
			profile: embeddingProfileFingerprint(current),
		};
	}
	return mutationResult(input.memoryId, () =>
		domainCall(fixtureCore(db), "memory.modify", {
			...header,
			input: {
				memory: { id: input.memoryId, version: input.ifVersion },
				patch: input.patch,
				reason: input.reason,
				changedBy: input.changedBy,
				extractionStatusOnContentChange: input.extractionStatusOnContentChange,
				extractionModelOnContentChange: input.extractionModelOnContentChange,
				embeddingVector: input.embeddingVector ? [...input.embeddingVector] : undefined,
				embeddingConfig,
			},
		}),
	);
}
