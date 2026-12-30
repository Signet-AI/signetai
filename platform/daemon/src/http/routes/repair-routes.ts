import { spawnHidden } from "@signet/core";
import type { Context, Hono } from "hono";
import { requestDaemonLifecycle } from "../../runtime/shutdown/lifecycle";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";
import {
	MAX_REVERIFY_REASON_BYTES,
	ParkedMigrationReverifyRefused,
	parkedReverifyOutcome,
	parkedReverifyRefusal,
	reverifyParkedMigration,
	runOperatorIntegrityCheck,
} from "../../db/integrity/migration-verify";
import { getDbOwnerMaintenance } from "../../db/maintenance/maintenance";
import { getDreamingWorkerAgentIds } from "../../dreaming/passes/worker";
import { type AuthConfig, requirePermission } from "../../auth";
import type { ReadDb, WriteDb } from "../../db/owner/accessor";
import { type DbAccessor, getDbAccessor } from "../../db/owner/accessor.js";
import { DbOwnerError, isDbOwnerUnavailable } from "../../db/owner/client";
import { fetchEmbedding } from "../../inference/embeddings/fetch.js";
import { loadMemoryConfig } from "../../config/memory-config.js";
import { clusterEntities } from "../../ontology/graph/community-detection.js";
import { getRetentionWorker } from "../../workers/index.js";
import { retentionPurged } from "../../workers/retention.js";
import {
	checkFtsConsistency,
	cleanOrphanedEmbeddings,
	repairAgents,
	deduplicateMemories,
	findDeadMemories,
	forgetDeadMemories,
	getDedupStats,
	getEmbeddingGapStats,
	backfillHintBatch,
	pruneChunkGroupEntities,
	pruneGenericEntities,
	pruneSingletonExtractedEntities,
	type RepairContext,
	type RepairResult,
	rebuildDerivedIndexes,
	relinkEntityBatch,
	reembedMissingMemories,
	reembedModelMigration,
	releaseStaleLeases,
	requeueDeadJobs,
	resyncVectorIndex,
} from "../../db/maintenance/repair-actions.js";
import {
	ALL_AGENTS_SCOPE,
	decodeRepairCursor,
	encodeRepairCursor,
	type RepairCursorKey,
	type RepairCursorKind,
} from "../../db/maintenance/repair-cursor";
import { decodeBody } from "../server/request-body";
import { json, respondInvalid, respondRepair } from "../server/outcome";
import { resolveScopedAgent } from "../server/request-scope";
import { isolationPrincipal } from "../../auth/principal";
import { openBoundedSse } from "../server/sse-stream.js";
import { which } from "../../runtime/service/which.js";
import { purgeBackgroundSessions } from "../../transcripts/recovery/background-run-repair";
import { AGENTS_DIR, authConfig, repairLimiter } from "./state.js";
import { resolveOperationalActor } from "./utils";

function resolveRepairContext(c: Context): RepairContext {
	const reason = c.req.header("x-signet-reason") ?? "manual repair";
	const { actor, actorType } = resolveOperationalActor(c);
	const requestId = c.req.header("x-signet-request-id") ?? crypto.randomUUID();
	const resolved = c.get("principal");
	return { reason, actor, actorType, requestId, principal: resolved ? isolationPrincipal(resolved) : undefined };
}

function workspaceRepairRefusal(c: Context, action: string): Response | undefined {
	const principal = c.get("principal");
	if (principal && principal.boundAgentId === null && principal.allowedProjects === null) return undefined;
	return respondRepair(c, {
		action,
		affected: 0,
		message: "Repair requires workspace-wide authority",
		outcome: { status: "refused", kind: "policy", reason: "permission" },
	});
}

const INCOMPLETE_CHECK_CODES: ReadonlySet<string> = new Set(["DB_OWNER_DEADLINE", "DEADLINE", "LIMIT_EXCEEDED"]);

function manualVerificationFailure(c: Context, error: unknown): Response {
	if (
		isDbOwnerUnavailable(error) ||
		(error instanceof DbOwnerError && INCOMPLETE_CHECK_CODES.has(String(error.code))) ||
		(error instanceof ParkedMigrationReverifyRefused && error.reason === "unavailable")
	)
		return respondRepair(c, {
			error: error.message,
			reason: "unavailable",
			outcome: { status: "unavailable", reason: error.message, retryAfterMs: 1000 },
		});
	if (!(error instanceof ParkedMigrationReverifyRefused)) throw error;
	return respondRepair(c, parkedReverifyRefusal(error), error.reason === "no_backup" ? 404 : undefined);
}

function deadMemoryThresholds(c: Context): { maxConfidence: number; maxAccessDays: number } | null {
	const maxConfidence = Number(c.req.query("maxConfidence")?.trim() || "0.1");
	const maxAccessDays = Number(c.req.query("maxAccessDays")?.trim() || "90");
	if (!Number.isFinite(maxConfidence) || !Number.isFinite(maxAccessDays)) return null;
	if (maxConfidence < 0 || maxConfidence > 1 || maxAccessDays < 0) return null;
	return { maxConfidence, maxAccessDays };
}

interface AgentBody {
	readonly agentId?: string | null;
	readonly agent_id?: string | null;
}

interface VectorBody extends AgentBody {
	readonly batchSize?: number | null;
	readonly maxVectorBytes?: number | null;
	readonly maxBatches?: number | null;
	readonly runBudgetMs?: number | null;
}

function vectorRepairOptions(body: VectorBody, signal: AbortSignal) {
	return {
		batchSize: body.batchSize ?? undefined,
		maxVectorBytes: body.maxVectorBytes ?? undefined,
		maxBatches: body.maxBatches ?? undefined,
		runBudgetMs: body.runBudgetMs ?? undefined,
		signal,
	};
}

function rejectGlobalVectorRepair(body: { readonly allAgents?: boolean | null; readonly scope?: string | null }) {
	if (body.allAgents !== true && body.scope !== "all") return null;
	return Response.json(
		{ error: "global vector reconciliation is not exposed; provide one resolved agentId" },
		{ status: 403 },
	);
}

function readString(value: string | null | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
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
	const accessor = (): DbAccessor => deps.getDbAccessor?.() ?? getDbAccessor();
	const scopedAgent = (c: Context, body: AgentBody) =>
		resolveScopedAgent(
			c.get("auth")?.claims ?? null,
			effectiveAuthConfig.mode,
			readString(body.agentId) ??
				readString(body.agent_id) ??
				c.req.query("agentId") ??
				c.req.query("agent_id") ??
				c.req.header("x-signet-agent-id"),
			resolveDaemonAgentId(),
		);
	const targetAgents = async (
		c: Context,
		body: AgentBody & { readonly scope?: string | null },
	): Promise<readonly string[] | Response> => {
		if (body.scope === "all") {
			if (readString(body.agentId) ?? readString(body.agent_id))
				return respondInvalid(c, "scope", "scope all cannot be combined with agentId");
			return await getDreamingWorkerAgentIds(accessor(), resolveDaemonAgentId(), getDbOwnerMaintenance() ?? undefined);
		}
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		return [scoped.agentId];
	};
	const readCursor = <K extends RepairCursorKind>(
		c: Context,
		kind: K,
		scope: string,
		cursor: string | null | undefined,
	): { readonly key: RepairCursorKey<K> | undefined } | Response => {
		if (cursor === undefined || cursor === null) return { key: undefined };
		const decoded = decodeRepairCursor(kind, scope, cursor);
		return decoded.ok ? { key: decoded.key } : respondInvalid(c, "cursor", decoded.reason);
	};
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
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		return respondRepair(c, await requeueDeadJobs(accessor(), cfg.pipelineV2, resolveRepairContext(c), repairLimiter));
	});

	app.post("/api/repair/release-leases", async (c) => {
		const denied = workspaceRepairRefusal(c, "releaseStaleLeases");
		if (denied) return denied;
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		return respondRepair(
			c,
			await releaseStaleLeases(accessor(), cfg.pipelineV2, resolveRepairContext(c), repairLimiter),
		);
	});

	app.post("/api/repair/check-fts", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "CheckFtsBody");
		return respondRepair(
			c,
			await checkFtsConsistency(
				accessor(),
				cfg.pipelineV2,
				resolveRepairContext(c),
				repairLimiter,
				body.repair === true,
			),
		);
	});

	app.post("/api/repair/retention-sweep", async (c) => {
		const denied = workspaceRepairRefusal(c, "retention_sweep");
		if (denied) return denied;
		const worker = getRetentionWorker();
		if (!worker) return c.json({ error: "retention worker unavailable" }, 503);
		const details = await worker.sweep();
		const affected = retentionPurged(details);
		return respondRepair(c, {
			action: "retention_sweep",
			outcome: { status: "completed" },
			affected,
			message: `retention sweep completed; ${affected} row(s) purged`,
			details,
		});
	});

	app.get("/api/repair/embedding-gaps", async (c) => {
		const scoped = scopedAgent(c, {});
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		return json(c, await getEmbeddingGapStats(accessor(), scoped.agentId));
	});

	app.post("/api/repair/re-embed", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "ReembedBody");
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const result = await reembedMissingMemories(
			accessor(),
			cfg.pipelineV2,
			resolveRepairContext(c),
			repairLimiter,
			fetchEmbedding,
			cfg.embedding,
			scoped.agentId,
			body.batchSize ?? 20,
			body.dryRun === true,
			body.fullSweep === true,
			readString(body.operationId) ??
				readString(body.operation_id) ??
				c.req.query("operationId") ??
				c.req.query("operation_id") ??
				undefined,
			undefined,
			vectorRepairOptions(body, c.req.raw.signal),
		);
		return respondRepair(c, result);
	});

	app.post("/api/repair/re-embed-migration", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "ReembedMigrationBody");
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const cursor = readCursor(c, "re-embed-migration", scoped.agentId, body.cursor);
		if (cursor instanceof Response) return cursor;
		const result = await reembedModelMigration(
			accessor(),
			cfg.pipelineV2,
			resolveRepairContext(c),
			repairLimiter,
			fetchEmbedding,
			cfg.embedding,
			scoped.agentId,
			body.batchSize ?? 50,
			body.dryRun === true,
			{ all: body.all === true, cursor: cursor.key },
		);
		const next = result.details?.cursor;
		return respondRepair(c, {
			...result,
			details: {
				...result.details,
				cursor:
					typeof next === "string" && next.length > 0
						? encodeRepairCursor("re-embed-migration", scoped.agentId, next)
						: null,
			},
		});
	});

	app.post("/api/repair/resync-vec", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "VectorRepairBody");
		const globalRejection = rejectGlobalVectorRepair(body);
		if (globalRejection !== null) return globalRejection;
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const result = await resyncVectorIndex(
			accessor(),
			cfg.pipelineV2,
			resolveRepairContext(c),
			repairLimiter,
			scoped.agentId,
			vectorRepairOptions(body, c.req.raw.signal),
		);
		return respondRepair(c, result);
	});

	app.post("/api/repair/clean-orphans", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "VectorRepairBody");
		const globalRejection = rejectGlobalVectorRepair(body);
		if (globalRejection !== null) return globalRejection;
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const options = vectorRepairOptions(body, c.req.raw.signal);
		const result = await cleanOrphanedEmbeddings(
			accessor(),
			cfg.pipelineV2,
			resolveRepairContext(c),
			repairLimiter,
			options.batchSize,
			scoped.agentId,
			{ ...options, throwOnFailure: false },
		);
		return respondRepair(c, result);
	});

	app.get("/api/repair/dedup-stats", async (c) => {
		const scoped = scopedAgent(c, {});
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		return json(c, await getDedupStats(accessor(), scoped.agentId));
	});

	app.post("/api/repair/deduplicate", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "DeduplicateBody");
		const agents = await targetAgents(c, body);
		if (agents instanceof Response) return agents;
		if (body.cursor && (body.semanticEnabled !== true || agents.length !== 1))
			return respondInvalid(c, "cursor", "needs semanticEnabled and one agent");
		const decoded = readCursor(c, "deduplicate-semantic", agents[0] ?? "", body.cursor);
		if (decoded instanceof Response) return decoded;
		const principal = c.get("principal");
		if (!principal) return c.json({ error: "Deduplication requires explicit repair authority" }, 401);
		const ctx: RepairContext = {
			...resolveRepairContext(c),
			dedupActor: { kind: "principal", principal: isolationPrincipal(principal) },
		};
		const cursors: Record<string, string> = {};
		let searchStoppedEarly = false;
		const run = async (agentId: string): Promise<RepairResult> => {
			const result = await deduplicateMemories(accessor(), cfg.pipelineV2, ctx, repairLimiter, {
				agentId,
				batchSize: body.batchSize ?? undefined,
				dryRun: body.dryRun ?? undefined,
				semanticThreshold: body.semanticThreshold ?? undefined,
				semanticEnabled: body.semanticEnabled ?? undefined,
				cursor: decoded.key,
			});
			searchStoppedEarly ||= result.details?.semanticStoppedEarly === true;
			const next: unknown = result.details?.cursor;
			if (typeof next !== "object" || next === null || !("createdAt" in next) || !("id" in next)) return result;
			const cursor = encodeRepairCursor("deduplicate-semantic", agentId, {
				createdAt: String(next.createdAt),
				id: String(next.id),
			});
			cursors[agentId] = cursor;
			return { ...result, details: { ...result.details, cursor } };
		};
		const combined = await repairAgents("deduplicateMemories", body.scope === "all", agents, run);
		const oneAgentFinished = agents.length === 1 && combined.details?.failedAgent === undefined;
		if (oneAgentFinished || body.semanticEnabled !== true) return respondRepair(c, combined);
		const semanticStoppedEarly = searchStoppedEarly || combined.details?.failedAgent !== undefined;
		return respondRepair(c, { ...combined, details: { ...combined.details, semanticStoppedEarly, cursors } });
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
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "PruneChunkGroupsBody");
		const agents = await targetAgents(c, body);
		if (agents instanceof Response) return agents;
		const ctx = resolveRepairContext(c);
		return respondRepair(
			c,
			await repairAgents("pruneChunkGroupEntities", body.scope === "all", agents, (agentId) =>
				pruneChunkGroupEntities(accessor(), cfg.pipelineV2, ctx, repairLimiter, {
					agentId,
					batchSize: body.batchSize ?? undefined,
					dryRun: body.dryRun === true,
				}),
			),
		);
	});

	app.post("/api/repair/prune-singleton-entities", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "PruneEntitiesBody");
		const agents = await targetAgents(c, body);
		if (agents instanceof Response) return agents;
		const ctx = resolveRepairContext(c);
		return respondRepair(
			c,
			await repairAgents("pruneSingletonExtractedEntities", body.scope === "all", agents, (agentId) =>
				pruneSingletonExtractedEntities(accessor(), cfg.pipelineV2, ctx, repairLimiter, {
					agentId,
					batchSize: body.batchSize ?? undefined,
					dryRun: body.dryRun === true,
					maxMentions: body.maxMentions ?? undefined,
				}),
			),
		);
	});

	app.post("/api/repair/prune-generic-entities", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		const body = await decodeBody(c, "PruneGenericEntitiesBody");
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const cursor = readCursor(c, "prune-generic-entities", scoped.agentId, body.cursor);
		if (cursor instanceof Response) return cursor;
		const result = await pruneGenericEntities(accessor(), cfg.pipelineV2, resolveRepairContext(c), repairLimiter, {
			batchSize: body.batchSize ?? undefined,
			candidateLimit: body.candidateLimit ?? undefined,
			inspectionLimit: body.inspectionLimit ?? undefined,
			dryRun: body.dryRun ?? true,
			agentId: scoped.agentId,
			cursor: cursor.key === undefined ? undefined : { ...cursor.key, agentId: scoped.agentId },
			signal: c.req.raw.signal,
		});
		const next: unknown = result.details?.cursor;
		const key =
			typeof next === "object" && next !== null && "updatedAt" in next && "id" in next && "scanGeneration" in next
				? { updatedAt: String(next.updatedAt), id: String(next.id), scanGeneration: Number(next.scanGeneration) }
				: null;
		return respondRepair(c, {
			...result,
			details: {
				...result.details,
				cursor: key === null ? null : encodeRepairCursor("prune-generic-entities", scoped.agentId, key),
			},
		});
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
		const scoped = scopedAgent(c, {});
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
		const result = getDbAccessor().withWriteTx(
			(db: WriteDb) => clusterEntities(db, scoped.agentId),
			"db:repair.cluster-entities.write",
		);
		return c.json(result);
	});

	app.post("/api/repair/relink-entities", async (c) => {
		const body = await decodeBody(c, "KeysetRepairBody");
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const agentId = scoped.agentId;
		const batchSize = body.batchSize ?? 500;
		const decoded = readCursor(c, "relink-entities", agentId, body.cursor);
		if (decoded instanceof Response) return decoded;
		const cursor = decoded.key ?? "";
		const batch = await relinkEntityBatch(accessor(), { agentId, batchSize, cursor, dryRun: body.dryRun === true });
		const next = batch.cursor ? encodeRepairCursor("relink-entities", agentId, batch.cursor) : null;
		const counts = {
			processed: batch.processed,
			linked: batch.linked,
			entities: batch.entities,
			aspects: batch.aspects,
			attributes: batch.attributes,
		};
		if (body.dryRun === true) {
			const projectedRemaining = Math.max(0, batch.remaining - batch.memories);
			return json(c, {
				action: "relink-entities",
				dryRun: true,
				...counts,
				remaining: batch.remaining,
				projectedRemaining,
				cursor: next,
				affected: 0,
				complete: batch.processed < batchSize,
				message: `dry run: ${batch.linked} link(s) would be added across ${batch.memories} memories; ${projectedRemaining} would remain unlinked`,
			});
		}
		return json(c, {
			action: "relink-entities",
			dryRun: false,
			...counts,
			remaining: batch.remaining,
			cursor: next,
			affected: batch.memories,
			complete: batch.remaining === 0,
			message:
				batch.remaining > 0
					? `${batch.remaining} memories still need linking — call again with cursor`
					: "all memories visited",
		});
	});

	app.post("/api/repair/background-sessions", async (c) => {
		const body = await decodeBody(c, "KeysetRepairBody");
		if (body.cursor) return respondInvalid(c, "cursor", "background-sessions does not page; repeat the request");
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		return respondRepair(
			c,
			await purgeBackgroundSessions(
				resolveMemoryConfig(AGENTS_DIR).pipelineV2,
				resolveRepairContext(c),
				repairLimiter,
				{ agentId: scoped.agentId, batchSize: body.batchSize ?? 50, dryRun: body.dryRun !== false },
			),
		);
	});

	app.post("/api/repair/backfill-hints", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		if (!cfg.pipelineV2.hints?.enabled) return c.json({ error: "Hints disabled in pipeline config" }, 400);
		const body = await decodeBody(c, "BackfillHintsBody");
		const decoded = readCursor(c, "backfill-hints", ALL_AGENTS_SCOPE, body.cursor);
		if (decoded instanceof Response) return decoded;
		const batch = await backfillHintBatch(accessor(), { batchSize: body.batchSize ?? 50, cursor: decoded.key ?? "" });
		const remaining = batch.remaining;
		return json(c, {
			action: "backfill-hints",
			enqueued: batch.enqueued,
			processed: batch.processed,
			affected: batch.enqueued,
			remaining,
			cursor: batch.cursor ? encodeRepairCursor("backfill-hints", ALL_AGENTS_SCOPE, batch.cursor) : null,
			complete: remaining === 0,
			message:
				remaining > 0
					? `${remaining} unscoped memories still need hints — call again with cursor`
					: "all unscoped memories have hints or queued hint jobs",
		});
	});

	app.get("/api/repair/dead-memories", (c) => {
		const thresholds = deadMemoryThresholds(c);
		const limit = Number(c.req.query("limit") ?? "200");
		if (!thresholds || !Number.isInteger(limit) || limit < 1 || limit > 500) {
			return c.json({ error: "maxConfidence must be 0–1, maxAccessDays non-negative, limit 1–500" }, 400);
		}
		const scoped = scopedAgent(c, {});
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		const dead: ReturnType<typeof findDeadMemories> = accessor().withReadDb(
			(db: ReadDb) => findDeadMemories(db, scoped.agentId, { ...thresholds, limit }),
			"db:repair.dead-memories.read",
		);
		return c.json({ count: dead.length, memories: dead });
	});

	app.post("/api/repair/dead-memories/forget", async (c) => {
		const body = await decodeBody(c, "IdSelectionBody");
		const scoped = scopedAgent(c, body);
		if (scoped.error) return c.json({ error: scoped.error }, 403);
		const ids = [...new Set(body.ids)];
		const thresholds = deadMemoryThresholds(c);
		if (!thresholds) return c.json({ error: "maxConfidence must be 0–1, maxAccessDays non-negative" }, 400);
		const forgotten = await forgetDeadMemories(accessor(), scoped.agentId, ids, resolveRepairContext(c), thresholds);
		return json(c, { forgotten, requested: ids.length, skipped: ids.length - forgotten });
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

	app.post("/api/repair/migration-verify", async (c) => {
		const body = await decodeBody(c, "MigrationVerifyBody");
		const context = resolveRepairContext(c);
		const reason = body.reason ?? context.reason;
		if (Buffer.byteLength(reason) > MAX_REVERIFY_REASON_BYTES)
			return respondInvalid(c, "reason", "Must be at most 2000 UTF-8 bytes");
		try {
			const result = await reverifyParkedMigration({ actor: context.actor, reason });
			return respondRepair(
				c,
				{ ...result, outcome: parkedReverifyOutcome(result) },
				result.status === "failed" ? 422 : undefined,
			);
		} catch (error) {
			return manualVerificationFailure(c, error);
		}
	});

	app.post("/api/repair/integrity-check", async (c) => {
		try {
			return json(c, await runOperatorIntegrityCheck(resolveRepairContext(c)));
		} catch (error) {
			return manualVerificationFailure(c, error);
		}
	});

	app.post("/api/repair/rebuild-indexes", async (c) => {
		const cfg = resolveMemoryConfig(AGENTS_DIR);
		let integrity: Awaited<ReturnType<typeof runOperatorIntegrityCheck>>;
		try {
			integrity = await runOperatorIntegrityCheck(resolveRepairContext(c));
		} catch (error) {
			return manualVerificationFailure(c, error);
		}
		const result = await rebuildDerivedIndexes(
			accessor(),
			cfg.pipelineV2,
			resolveRepairContext(c),
			repairLimiter,
			fetchEmbedding,
			cfg.embedding,
			integrity,
		);
		return json(c, result);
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
		const { key } = await decodeBody(c, "TroubleshootExecBody");

		const cmd = TROUBLESHOOT_COMMANDS[key];
		if (!cmd) {
			return c.json({ error: `Unknown command: ${key}` }, 400);
		}

		if (key === "daemon-stop" || key === "daemon-restart") {
			const action = key === "daemon-stop" ? "stop" : "restart";
			const lifecycle = openBoundedSse({
				requestSignal: c.req.raw.signal,
				onStart(producer) {
					if (producer.signal.aborted) return;
					producer.write({ type: "started", key, command: `signet daemon ${action}` });
					void requestDaemonLifecycle(action, `troubleshoot:${action}`)
						.then(({ mode }) => {
							producer.write({ type: "accepted", action, mode, pid: process.pid });
							if (action === "stop")
								producer.write({
									type: "stdout",
									data: "Stop accepted. The daemon is shutting down and the dashboard will lose connection.\n",
								});
						})
						.catch((error: unknown) => {
							producer.write({ type: "error", message: error instanceof Error ? error.message : String(error) });
						})
						.finally(() => producer.close());
				},
			});

			return lifecycle.response;
		}

		const [bin, args] = cmd;
		const resolved = resolveExecutable(bin);
		if (!resolved) {
			return c.json({ error: `Binary not found: ${bin}` }, 500);
		}

		const { CLAUDECODE: _cc, SIGNET_NO_HOOKS: _, ...baseEnv } = process.env;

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
