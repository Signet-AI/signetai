import { spawnHidden } from "@signet/core";
import type { Context, Hono } from "hono";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";
import { type AuthConfig, requirePermission } from "../../auth";
import type { ReadDb, WriteDb } from "../../db/owner/accessor";
import { type DbAccessor, getDbAccessor } from "../../db/owner/accessor.js";
import { fetchEmbedding } from "../../inference/embeddings/fetch.js";
import { linkMemoryToEntities, previewMemoryEntityLinks } from "../../recall/graph/inline-entity-linker.js";
import { loadMemoryConfig } from "../../config/memory-config.js";
import { clusterEntities } from "../../ontology/graph/community-detection.js";
import { getRetentionWorker } from "../../workers/index.js";
import {
	checkFtsConsistency,
	cleanOrphanedEmbeddings,
	deduplicateMemories,
	findDeadMemories,
	forgetDeadMemories,
	type GenericEntityCursor,
	getDedupStats,
	getEmbeddingGapStats,
	integrityCheck,
	pruneChunkGroupEntities,
	pruneGenericEntities,
	pruneSingletonExtractedEntities,
	type RepairContext,
	type RepairResult,
	rebuildDerivedIndexes,
	reembedMissingMemories,
	reembedModelMigration,
	releaseStaleLeases,
	requeueDeadJobs,
	resyncVectorIndex,
} from "../../db/maintenance/repair-actions.js";
import { jsonBody } from "../server/request-body";
import { resolveScopedAgent } from "../server/request-scope";
import { openBoundedSse } from "../server/sse-stream.js";
import { which } from "../../runtime/service/which.js";
import { AGENTS_DIR, authConfig, repairLimiter } from "./state.js";
import { resolveOperationalActor } from "./utils";

function resolveRepairContext(c: Context): RepairContext {
	const reason = c.req.header("x-signet-reason") ?? "manual repair";
	const { actor, actorType } = resolveOperationalActor(c);
	const requestId = c.req.header("x-signet-request-id") ?? crypto.randomUUID();
	return { reason, actor, actorType, requestId };
}

function repairHttpStatus(result: RepairResult): 200 | 400 | 429 | 500 {
	if (result.success) return 200;
	if (result.details?.status === "running") return 200;
	if (result.details?.invalidInput === true) return 400;
	if (
		/cooldown active|hourly budget exhausted|retry backoff|denied by policy gate|autonomous\.|agents cannot trigger repairs|already in progress|owner (?:admission|job).*?(?:deadline|queue)|global vector reconciliation|cancelled|time budget|byte budget/i.test(
			result.message,
		)
	) {
		return 429;
	}
	return 500;
}

type VectorRepairOptions = {
	batchSize?: number;
	maxVectorBytes?: number;
	maxBatches?: number;
	runBudgetMs?: number;
	signal?: AbortSignal;
};

function readPositiveNumber(body: Readonly<Record<string, unknown>>, key: string): number | undefined {
	const value = body[key];
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function vectorRepairOptions(
	body: Readonly<Record<string, unknown>>,
	signal: AbortSignal | undefined,
): VectorRepairOptions {
	const options: VectorRepairOptions = {};
	for (const key of ["batchSize", "maxVectorBytes", "maxBatches", "runBudgetMs"] as const) {
		const value = readPositiveNumber(body, key);
		if (value !== undefined) options[key] = value;
	}
	if (signal !== undefined) options.signal = signal;
	return options;
}

function rejectGlobalVectorRepair(body: Readonly<Record<string, unknown>>): Response | null {
	if (body.allAgents !== true && readString(body, "scope") !== "all") return null;
	return Response.json(
		{ error: "global vector reconciliation is not exposed; provide one resolved agentId" },
		{ status: 403 },
	);
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

function readString(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
	const value = record[key];
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

export function registerRepairRoutes(
	app: Hono,
	deps: {
		readonly authConfig?: AuthConfig;
		readonly getDbAccessor?: () => DbAccessor;
		readonly loadMemoryConfig?: typeof loadMemoryConfig;
		readonly resolveExecutable?: typeof which;
		readonly spawnCommand?: typeof spawnHidden;
	} = {},
): void {
	const effectiveAuthConfig = deps.authConfig ?? authConfig;
	const resolveMemoryConfig = deps.loadMemoryConfig ?? loadMemoryConfig;
	const resolveExecutable = deps.resolveExecutable ?? which;
	const spawnCommand = deps.spawnCommand ?? spawnHidden;
	app.use("/api/repair/*", async (c, next) => {
		if (c.get("organization"))
			return c.json({ error: "Use a tracked organization operator job", reason: "tracked_job_required" }, 409);
		return requirePermission("admin", effectiveAuthConfig)(c, next);
	});
	app.use("/api/troubleshoot/*", async (c, next) => {
		if (c.get("organization"))
			return c.json({ error: "Use a tracked organization operator job", reason: "tracked_job_required" }, 409);
		return requirePermission("admin", effectiveAuthConfig)(c, next);
	});

	app.post("/api/repair/requeue-dead", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		const result = await requeueDeadJobs(getDbAccessor(), cfg.pipelineV2, ctx, repairLimiter);
		return c.json(result, result.success ? 200 : 429);
	});

	app.post("/api/repair/release-leases", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		const result = await releaseStaleLeases(getDbAccessor(), cfg.pipelineV2, ctx, repairLimiter);
		return c.json(result, result.success ? 200 : 429);
	});

	app.post("/api/repair/check-fts", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		let repair = false;
		try {
			const body = await jsonBody(c)();
			repair = body?.repair === true;
		} catch {}
		const result = await checkFtsConsistency(getDbAccessor(), cfg.pipelineV2, ctx, repairLimiter, repair);
		return c.json(result, result.success ? 200 : 429);
	});

	app.post("/api/repair/retention-sweep", async (c) => {
		const worker = getRetentionWorker();
		if (!worker) return c.json({ error: "retention worker unavailable" }, 503);
		const details = await worker.sweep();
		const affected =
			details.graphLinksPurged +
			details.embeddingsPurged +
			details.tombstonesPurged +
			details.historyPurged +
			details.completedJobsPurged +
			details.deadJobsPurged +
			details.sessionRecallEventsPurged;
		return c.json({
			action: "retention_sweep",
			success: true,
			affected,
			message: `retention sweep completed; ${affected} row(s) purged`,
			details,
		});
	});

	app.get("/api/repair/embedding-gaps", async (c) => {
		const accessor = deps.getDbAccessor?.() ?? getDbAccessor();
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			c.req.query("agentId") ?? c.req.query("agent_id") ?? c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const stats = await getEmbeddingGapStats(accessor, scoped.agentId);
		return c.json(stats);
	});

	app.post("/api/repair/re-embed", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const accessor = deps.getDbAccessor?.() ?? getDbAccessor();
		const ctx = resolveRepairContext(c);
		let batchSize = 20;
		let dryRun = false;
		let fullSweep = false;
		let operationId: string | undefined;
		let invalidBatchSize = false;

		let body: Record<string, unknown> = {};
		try {
			body = asRecord(await jsonBody(c)());
			if (typeof body.dryRun === "boolean") dryRun = body.dryRun;
			if (typeof body.fullSweep === "boolean") fullSweep = body.fullSweep;
			operationId = readString(body, "operationId") ?? readString(body, "operation_id");
		} catch {}
		const options = vectorRepairOptions(body, c.req.raw.signal);
		if ("batchSize" in body) {
			if (options.batchSize === undefined || !Number.isInteger(options.batchSize)) {
				invalidBatchSize = true;
			} else {
				batchSize = options.batchSize;
			}
		}
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			readString(body, "agentId") ??
				readString(body, "agent_id") ??
				c.req.query("agentId") ??
				c.req.query("agent_id") ??
				c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		if (invalidBatchSize) return c.json({ error: "batchSize must be a positive integer" }, 400);

		const result = await reembedMissingMemories(
			accessor,
			cfg.pipelineV2,
			ctx,
			repairLimiter,
			fetchEmbedding,
			cfg.embedding,
			scoped.agentId,
			batchSize,
			dryRun,
			fullSweep,
			operationId ?? c.req.query("operationId") ?? c.req.query("operation_id") ?? undefined,
			undefined,
			options,
		);

		return c.json(result, repairHttpStatus(result));
	});

	app.post("/api/repair/re-embed-migration", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const body = asRecord(await jsonBody(c)().catch((): Record<string, unknown> => ({})));
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			readString(body, "agentId") ??
				readString(body, "agent_id") ??
				c.req.query("agentId") ??
				c.req.query("agent_id") ??
				c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const result = await reembedModelMigration(
			getDbAccessor(),
			cfg.pipelineV2,
			resolveRepairContext(c),
			repairLimiter,
			fetchEmbedding,
			cfg.embedding,
			scoped.agentId,
			typeof body.batchSize === "number" ? body.batchSize : 50,
			body.dryRun === true,
			body.all === true,
		);
		return c.json(result, repairHttpStatus(result));
	});

	app.post("/api/repair/resync-vec", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = asRecord(await jsonBody(c)().catch((): Record<string, unknown> => ({})));
		const ctx = resolveRepairContext(c);
		const globalRejection = rejectGlobalVectorRepair(body);
		if (globalRejection !== null) return globalRejection;
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			readString(body, "agentId") ??
				readString(body, "agent_id") ??
				c.req.query("agentId") ??
				c.req.query("agent_id") ??
				c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const result = await resyncVectorIndex(
			deps.getDbAccessor?.() ?? getDbAccessor(),
			cfg.pipelineV2,
			ctx,
			repairLimiter,
			scoped.agentId,
			vectorRepairOptions(body, c.req.raw.signal),
		);
		return c.json(result, repairHttpStatus(result));
	});

	app.post("/api/repair/clean-orphans", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = asRecord(await jsonBody(c)().catch((): Record<string, unknown> => ({})));
		const ctx = resolveRepairContext(c);
		const globalRejection = rejectGlobalVectorRepair(body);
		if (globalRejection !== null) return globalRejection;
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			readString(body, "agentId") ??
				readString(body, "agent_id") ??
				c.req.query("agentId") ??
				c.req.query("agent_id") ??
				c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const options = vectorRepairOptions(body, c.req.raw.signal);
		const result = await cleanOrphanedEmbeddings(
			deps.getDbAccessor?.() ?? getDbAccessor(),
			cfg.pipelineV2,
			ctx,
			repairLimiter,
			options.batchSize ?? Number.MAX_SAFE_INTEGER,
			scoped.agentId,
			{
				maxVectorBytes: options.maxVectorBytes,
				maxBatches: options.maxBatches,
				runBudgetMs: options.runBudgetMs,
				signal: options.signal,
				throwOnFailure: false,
			},
		);
		return c.json(result, repairHttpStatus(result));
	});

	app.get("/api/repair/dedup-stats", async (c) => {
		const stats = await getDedupStats(getDbAccessor());
		return c.json(stats);
	});

	app.post("/api/repair/deduplicate", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		const options: {
			batchSize?: number;
			dryRun?: boolean;
			semanticThreshold?: number;
			semanticEnabled?: boolean;
		} = {};
		try {
			const body = await jsonBody(c)();
			if (typeof body?.batchSize === "number") options.batchSize = body.batchSize;
			if (typeof body?.dryRun === "boolean") options.dryRun = body.dryRun;
			if (typeof body?.semanticThreshold === "number") options.semanticThreshold = body.semanticThreshold;
			if (typeof body?.semanticEnabled === "boolean") options.semanticEnabled = body.semanticEnabled;
		} catch {}
		const result = await deduplicateMemories(getDbAccessor(), cfg.pipelineV2, ctx, repairLimiter, options);
		return c.json(result, repairHttpStatus(result));
	});

	app.post("/api/repair/backfill-skipped", (c) =>
		c.json(
			{
				error:
					"backfill-skipped is retired; session transcripts are completed at session end and consumed directly by Dreaming",
			},
			410,
		),
	);

	app.post("/api/repair/prune-chunk-groups", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		let batchSize = 500;
		let dryRun = false;
		try {
			const body = await jsonBody(c)();
			if (typeof body?.batchSize === "number") batchSize = body.batchSize;
			if (typeof body?.dryRun === "boolean") dryRun = body.dryRun;
		} catch {}
		const result = await pruneChunkGroupEntities(getDbAccessor(), cfg.pipelineV2, ctx, repairLimiter, {
			batchSize,
			dryRun,
		});
		return c.json(result, repairHttpStatus(result));
	});

	app.post("/api/repair/prune-singleton-entities", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		let batchSize = 200;
		let dryRun = false;
		let maxMentions = 1;
		try {
			const body = await jsonBody(c)();
			if (typeof body?.batchSize === "number") batchSize = body.batchSize;
			if (typeof body?.dryRun === "boolean") dryRun = body.dryRun;
			if (typeof body?.maxMentions === "number") maxMentions = body.maxMentions;
		} catch {}
		const result = await pruneSingletonExtractedEntities(getDbAccessor(), cfg.pipelineV2, ctx, repairLimiter, {
			batchSize,
			dryRun,
			maxMentions,
		});
		return c.json(result, repairHttpStatus(result));
	});

	app.post("/api/repair/prune-generic-entities", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		let batchSize = 100;
		let candidateLimit: number | undefined;
		let inspectionLimit: number | undefined;
		let cursor: GenericEntityCursor | undefined;
		let dryRun = true;
		let body: Record<string, unknown> = {};
		try {
			body = asRecord(await jsonBody(c)());
			if (typeof body?.batchSize === "number") batchSize = body.batchSize;
			if (typeof body?.candidateLimit === "number") candidateLimit = body.candidateLimit;
			if (typeof body?.inspectionLimit === "number") inspectionLimit = body.inspectionLimit;
			if (body.cursor !== undefined) cursor = body.cursor as GenericEntityCursor;
			if (typeof body?.dryRun === "boolean") dryRun = body.dryRun;
		} catch {}
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			readString(body, "agentId") ??
				readString(body, "agent_id") ??
				c.req.query("agentId") ??
				c.req.query("agent_id") ??
				c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const accessor = deps.getDbAccessor?.() ?? getDbAccessor();
		const result = await pruneGenericEntities(accessor, cfg.pipelineV2, ctx, repairLimiter, {
			batchSize,
			candidateLimit,
			inspectionLimit,
			dryRun,
			agentId: scoped.agentId,
			cursor,
			signal: c.req.raw.signal,
		});
		return c.json(result, repairHttpStatus(result));
	});

	app.get("/api/repair/cold-stats", (c) => {
		const accessor = getDbAccessor();
		return c.json(
			// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
			accessor.withReadDb((db: ReadDb) => {
				const tableExists = db
					.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_cold'`)
					.get();

				if (!tableExists) {
					return { count: 0, message: "Cold tier not yet initialized (migration pending)" };
				}

				const stats = db
					.prepare(`
			SELECT
				COUNT(*) as total,
				MIN(archived_at) as oldest,
				MAX(archived_at) as newest,
				SUM(LENGTH(CAST(content AS BLOB)) + LENGTH(CAST(COALESCE(original_row_json, '') AS BLOB))) as total_bytes
			FROM memories_cold
		`)
					.get() as
					| { total: number; oldest: string | null; newest: string | null; total_bytes: number | null }
					| undefined;

				const byReason = db
					.prepare(`
			SELECT archived_reason, COUNT(*) as count
			FROM memories_cold
			GROUP BY archived_reason
		`)
					.all() as Array<{ archived_reason: string | null; count: number }>;

				return {
					count: stats?.total ?? 0,
					oldest: stats?.oldest ?? null,
					newest: stats?.newest ?? null,
					totalBytes: stats?.total_bytes ?? 0,
					byReason: Object.fromEntries(byReason.map((r) => [r.archived_reason ?? "unknown", r.count])),
				};
			}, "db:repair.cold-stats.read"),
		);
	});

	app.post("/api/repair/cluster-entities", (c) => {
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			c.req.query("agentId") ?? c.req.query("agent_id") ?? c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
		const result = getDbAccessor().withWriteTx(
			(db: WriteDb) => clusterEntities(db, scoped.agentId),
			"db:repair.cluster-entities.write",
		);
		return c.json(result);
	});

	app.post("/api/repair/relink-entities", async (c) => {
		let batchSize = 500;
		let dryRun = false;
		let body: Record<string, unknown> = {};
		try {
			body = asRecord(await jsonBody(c)());
			if (typeof body.batchSize === "number" && Number.isFinite(body.batchSize) && body.batchSize > 0) {
				batchSize = Math.min(Math.floor(body.batchSize), 500);
			}
			if (typeof body.dryRun === "boolean") dryRun = body.dryRun;
		} catch {}
		const scoped = resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			readString(body, "agentId") ??
				readString(body, "agent_id") ??
				c.req.query("agentId") ??
				c.req.query("agent_id") ??
				c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const accessor = deps.getDbAccessor?.() ?? getDbAccessor();

		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		const unlinked = accessor.withReadDb(
			(db: ReadDb) =>
				db
					.prepare(
						`SELECT id, content FROM memories
			 WHERE is_deleted = 0
			   AND COALESCE(NULLIF(agent_id, ''), 'default') = ?
			   AND id NOT IN (SELECT DISTINCT memory_id FROM memory_entity_mentions)
			 LIMIT ?`,
					)
					.all(scoped.agentId, batchSize) as Array<{ id: string; content: string }>,
			"db:repair.relink-entities.select",
		);

		if (unlinked.length === 0) {
			return c.json({
				action: "relink-entities",
				dryRun,
				processed: 0,
				linked: 0,
				entities: 0,
				aspects: 0,
				attributes: 0,
				remaining: 0,
				...(dryRun ? { projectedRemaining: 0 } : {}),
				message: "all memories linked",
			});
		}

		if (dryRun) {
			// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
			const preview = accessor.withReadDb((db: ReadDb) => {
				let linked = 0;
				let entities = 0;
				let aspects = 0;
				let attributes = 0;
				let linkedMemories = 0;

				for (const mem of unlinked) {
					const result = previewMemoryEntityLinks(db, mem.id, mem.content, scoped.agentId);
					linked += result.linked;
					entities += result.entityIds.length;
					aspects += result.aspects;
					attributes += result.attributes;
					if (result.linked > 0) linkedMemories++;
				}

				const remaining = (
					db
						.prepare(
							`SELECT COUNT(*) as cnt FROM memories
			 WHERE is_deleted = 0
			   AND COALESCE(NULLIF(agent_id, ''), 'default') = ?
			   AND id NOT IN (SELECT DISTINCT memory_id FROM memory_entity_mentions)`,
						)
						.get(scoped.agentId) as { cnt: number }
				).cnt;

				return { linked, entities, aspects, attributes, linkedMemories, remaining };
			}, "db:repair.relink-entities.preview");
			const projectedRemaining = Math.max(0, preview.remaining - preview.linkedMemories);
			return c.json({
				action: "relink-entities",
				dryRun: true,
				processed: unlinked.length,
				linked: preview.linked,
				entities: preview.entities,
				aspects: preview.aspects,
				attributes: preview.attributes,
				remaining: preview.remaining,
				projectedRemaining,
				message: `dry run: ${preview.linked} link(s) would be added across ${preview.linkedMemories} memories; ${projectedRemaining} would remain unlinked`,
			});
		}

		let linked = 0;
		let entities = 0;
		let aspects = 0;
		let attributes = 0;

		for (const mem of unlinked) {
			// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
			const result = accessor.withWriteTx(
				(db: WriteDb) => linkMemoryToEntities(db, mem.id, mem.content, scoped.agentId),
				"db:repair.relink-entities.write",
			);
			linked += result.linked;
			entities += result.entityIds.length;
			aspects += result.aspects;
			attributes += result.attributes;
		}

		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		const remaining = accessor.withReadDb(
			(db: ReadDb) =>
				(
					db
						.prepare(
							`SELECT COUNT(*) as cnt FROM memories
			 WHERE is_deleted = 0
			   AND COALESCE(NULLIF(agent_id, ''), 'default') = ?
			   AND id NOT IN (SELECT DISTINCT memory_id FROM memory_entity_mentions)`,
						)
						.get(scoped.agentId) as { cnt: number }
				).cnt,
			"db:repair.relink-entities.remaining",
		);

		return c.json({
			action: "relink-entities",
			dryRun: false,
			processed: unlinked.length,
			linked,
			entities,
			aspects,
			attributes,
			remaining,
			message: remaining > 0 ? `${remaining} memories still need linking — call again` : "all memories linked",
		});
	});

	app.post("/api/repair/backfill-hints", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		if (!cfg.pipelineV2.hints?.enabled) {
			return c.json({ error: "Hints disabled in pipeline config" }, 400);
		}

		let batchSize = 50;
		try {
			const body = await jsonBody(c)();
			if (typeof body?.batchSize === "number") batchSize = Math.min(body.batchSize, 200);
		} catch {}

		const accessor = getDbAccessor();
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		const unhinted = accessor.withReadDb(
			(db: ReadDb) =>
				db
					.prepare(
						`SELECT m.id, m.content FROM memories m
			 WHERE m.is_deleted = 0 AND m.scope IS NULL
			   AND m.id NOT IN (SELECT DISTINCT memory_id FROM memory_hints)
			 ORDER BY m.created_at DESC
			 LIMIT ?`,
					)
					.all(batchSize) as Array<{ id: string; content: string }>,
			"db:repair.backfill-hints.select",
		);

		if (unhinted.length === 0) {
			return c.json({
				action: "backfill-hints",
				enqueued: 0,
				remaining: 0,
				message: "all unscoped memories have hints",
			});
		}

		const { enqueueHintsJob: enqueue } = await import("../../workers/prospective-index.js");
		let enqueued = 0;
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
		accessor.withWriteTx((db: WriteDb) => {
			for (const mem of unhinted) {
				enqueue(db, mem.id, mem.content);
				enqueued++;
			}
		}, "db:repair.backfill-hints.enqueue");

		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		const remaining = accessor.withReadDb(
			(db: ReadDb) =>
				(
					db
						.prepare(
							`SELECT COUNT(*) as cnt FROM memories
			 WHERE is_deleted = 0 AND scope IS NULL
			   AND id NOT IN (SELECT DISTINCT memory_id FROM memory_hints)`,
						)
						.get() as { cnt: number }
				).cnt,
			"db:repair.backfill-hints.remaining",
		);

		return c.json({
			action: "backfill-hints",
			enqueued,
			remaining,
			message:
				remaining > 0
					? `${remaining} unscoped memories still need hints — call again`
					: "all unscoped memories have hints",
		});
	});

	app.get("/api/repair/dead-memories", (c) => {
		const maxConfidence = Number(c.req.query("maxConfidence") ?? "0.1");
		const maxAccessDays = Number(c.req.query("maxAccessDays") ?? "90");
		const limit = Math.min(Number(c.req.query("limit") ?? "200"), 500);
		if (
			!Number.isFinite(maxConfidence) ||
			!Number.isFinite(maxAccessDays) ||
			!Number.isFinite(limit) ||
			maxConfidence < 0 ||
			maxConfidence > 1 ||
			maxAccessDays < 0 ||
			limit < 0
		) {
			return c.json({ error: "maxConfidence must be 0–1, maxAccessDays and limit must be non-negative" }, 400);
		}
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		const dead = getDbAccessor().withReadDb(
			(db: ReadDb) => findDeadMemories(db, { maxConfidence, maxAccessDays, limit }),
			"db:repair.dead-memories.read",
		);
		return c.json({ count: dead.length, memories: dead });
	});

	app.post("/api/repair/dead-memories/forget", async (c) => {
		let ids: unknown;
		try {
			const body = await jsonBody(c)();
			ids = body?.ids;
		} catch {
			return c.json({ error: "Request body must be JSON with an ids array" }, 400);
		}
		if (!Array.isArray(ids) || ids.length === 0) {
			return c.json({ error: "ids must be a non-empty array" }, 400);
		}
		if (ids.length > 500) {
			return c.json({ error: "Maximum 500 ids per batch" }, 400);
		}
		const validIds = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
		if (validIds.length !== ids.length) {
			return c.json({ error: "All ids must be non-empty strings" }, 400);
		}
		const forgotten = forgetDeadMemories(getDbAccessor(), validIds);
		return c.json({ forgotten });
	});

	const TROUBLESHOOT_COMMANDS: Record<string, readonly [string, ReadonlyArray<string>]> = {
		status: ["signet", ["status"]],
		"daemon-status": ["signet", ["daemon", "status"]],
		"daemon-logs": ["signet", ["daemon", "logs", "--lines", "50"]],
		"embed-audit": ["signet", ["embed", "audit"]],
		"embed-backfill": ["signet", ["embed", "backfill"]],
		sync: ["signet", ["sync"]],
		"recall-test": ["signet", ["recall", "test query"]],
		"skill-list": ["signet", ["skill", "list"]],
		"secret-list": ["signet", ["secret", "list"]],
		"daemon-stop": ["signet", ["daemon", "stop"]],
		"daemon-restart": ["signet", ["daemon", "restart"]],
		update: ["signet", ["update", "install"]],
	};

	app.get("/api/repair/integrity-check", (c) => {
		const result = integrityCheck(getDbAccessor());
		return c.json(result);
	});

	app.post("/api/repair/rebuild-indexes", async (c) => {
		const cfg = loadMemoryConfig(AGENTS_DIR);
		const ctx = resolveRepairContext(c);
		const result = await rebuildDerivedIndexes(
			getDbAccessor(),
			cfg.pipelineV2,
			ctx,
			repairLimiter,
			fetchEmbedding,
			cfg.embedding,
		);
		return c.json(result);
	});

	app.get("/api/troubleshoot/commands", (c) => {
		return c.json({
			commands: Object.entries(TROUBLESHOOT_COMMANDS).map(([key, [bin, args]]) => ({
				key,
				display: `${bin} ${args.join(" ")}`,
			})),
		});
	});

	app.post("/api/troubleshoot/exec", async (c) => {
		const body = await jsonBody(c)().catch(() => null);
		const key = typeof body === "object" && body !== null && "key" in body ? String(body.key) : "";

		const cmd = TROUBLESHOOT_COMMANDS[key];
		if (!cmd) {
			return c.json({ error: `Unknown command: ${key}` }, 400);
		}

		const [bin, args] = cmd;
		const resolved = resolveExecutable(bin);
		if (!resolved) {
			return c.json({ error: `Binary not found: ${bin}` }, 500);
		}

		const { CLAUDECODE: _cc, SIGNET_NO_HOOKS: _, ...baseEnv } = process.env;
		if (key === "daemon-stop" || key === "daemon-restart") {
			const action = key === "daemon-stop" ? "stop" : "restart";
			const lifecycle = openBoundedSse({
				requestSignal: c.req.raw.signal,
				onStart(producer) {
					if (producer.signal.aborted) return;
					const write = (event: unknown): void => {
						producer.write(event);
					};

					write({ type: "started", key, command: `signet daemon ${action}` });
					write({ type: "stdout", data: `Daemon ${action} initiated (PID ${process.pid})\n` });
					if (key === "daemon-stop") {
						write({ type: "stdout", data: "Dashboard will lose connection.\n" });
					}
					write({ type: "exit", code: 0 });
					producer.close();

					setTimeout(async () => {
						if (key === "daemon-restart") {
							setTimeout(() => {
								const child = spawnHidden(resolved, ["daemon", "start"], {
									detached: true,
									stdio: "ignore",
									env: { ...baseEnv, SIGNET_NO_HOOKS: "1" } as NodeJS.ProcessEnv,
								});
								child.unref();
							}, 1000);
						}
						process.kill(process.pid, "SIGTERM");
					}, 1000);
				},
			});

			return lifecycle.response;
		}

		const stream = openBoundedSse({
			requestSignal: c.req.raw.signal,
			highWaterMarkBytes: 512 * 1024,
			maxFrameBytes: 256 * 1024,
			onStart(producer) {
				if (producer.signal.aborted) return;
				const child = spawnCommand(resolved, args as string[], {
					stdio: "pipe",
					env: { ...baseEnv, SIGNET_NO_HOOKS: "1", FORCE_COLOR: "0" } as NodeJS.ProcessEnv,
				});
				let killTimer: ReturnType<typeof setTimeout> | undefined;
				let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
				let childFinished = false;
				let outputPaused = false;
				let flushingOutput = false;
				let terminalEvent:
					| { readonly type: "exit"; readonly code: number }
					| { readonly type: "error"; readonly message: string }
					| undefined;
				const outputFrameChars = 32 * 1024;
				const outputPauseBytes = 128 * 1024;
				const outputResumeBytes = 64 * 1024;
				const pendingOutput: { readonly type: "stdout" | "stderr"; readonly data: string; offset: number }[] = [];

				const clearTimers = (): void => {
					if (killTimer) clearTimeout(killTimer);
					if (forceKillTimer) clearTimeout(forceKillTimer);
					killTimer = undefined;
					forceKillTimer = undefined;
				};
				const terminateChild = (): void => {
					if (killTimer) clearTimeout(killTimer);
					killTimer = undefined;
					child.stdout?.pause();
					child.stderr?.pause();
					if (childFinished || child.pid === undefined || child.exitCode !== null || child.killed) return;
					try {
						child.kill("SIGTERM");
					} catch {}
					forceKillTimer = setTimeout(() => {
						if (childFinished || child.exitCode !== null) return;
						try {
							child.kill("SIGKILL");
						} catch {}
					}, 5_000);
					forceKillTimer.unref?.();
				};
				producer.addDisposer(terminateChild);
				producer.addDisposer(clearTimers);

				const pauseOutput = (): void => {
					if (outputPaused || producer.isClosed) return;
					outputPaused = true;
					child.stdout?.pause();
					child.stderr?.pause();
				};
				const finishOutput = (): void => {
					if (
						!childFinished ||
						pendingOutput.length > 0 ||
						outputPaused ||
						terminalEvent === undefined ||
						producer.isClosed
					)
						return;
					producer.write(terminalEvent);
					producer.close();
				};
				const resumeOutput = (): void => {
					if (outputPaused || pendingOutput.length > 0 || producer.isClosed) return;
					child.stdout?.resume();
					child.stderr?.resume();
				};
				const flushOutput = (): void => {
					if (flushingOutput || outputPaused || producer.isClosed) return;
					flushingOutput = true;
					try {
						while (pendingOutput.length > 0 && !outputPaused && !producer.isClosed) {
							const next = pendingOutput[0];
							if (!next) break;
							if (next.offset >= next.data.length) {
								pendingOutput.shift();
								continue;
							}
							let end = Math.min(next.offset + outputFrameChars, next.data.length);
							if (end < next.data.length) {
								const before = next.data.charCodeAt(end - 1);
								const after = next.data.charCodeAt(end);
								if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
							}
							const status = producer.write({ type: next.type, data: next.data.slice(next.offset, end) });
							if (status === "closed" || status === "overflow") break;
							next.offset = end;
							if (next.offset >= next.data.length) pendingOutput.shift();
							if (producer.queuedBytes >= outputPauseBytes) pauseOutput();
						}
					} finally {
						flushingOutput = false;
					}
					finishOutput();
					resumeOutput();
				};
				producer.addDrainListener((queuedBytes) => {
					if (outputPaused && queuedBytes <= outputResumeBytes && !producer.isClosed) {
						outputPaused = false;
						flushOutput();
					}
				});

				const writeOutput = (type: "stdout" | "stderr", chunk: Buffer): void => {
					if (producer.isClosed) return;
					pendingOutput.push({ type, data: chunk.toString("utf-8"), offset: 0 });
					flushOutput();
				};

				child.stdout?.on("data", (chunk: Buffer) => writeOutput("stdout", chunk));
				child.stderr?.on("data", (chunk: Buffer) => writeOutput("stderr", chunk));
				producer.write({ type: "started", key, command: `${bin} ${args.join(" ")}` });

				killTimer = setTimeout(() => {
					terminateChild();
				}, 60_000);
				killTimer.unref?.();

				const finishChild = (event: NonNullable<typeof terminalEvent>): void => {
					if (childFinished) return;
					childFinished = true;
					terminalEvent = event;
					clearTimers();
					flushOutput();
				};

				child.on("close", (code) => finishChild({ type: "exit", code: code ?? 1 }));
				child.on("error", (error) => finishChild({ type: "error", message: error.message }));
			},
		});

		return stream.response;
	});
}
