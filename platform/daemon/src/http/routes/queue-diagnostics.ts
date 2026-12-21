import { resolveKnowledgeReadScope } from "./read-scope";
import type { Context, Hono } from "hono";
import { requirePermission } from "../../auth";
import type { DbAccessor } from "../../db/owner/accessor";
import { getDbAccessor } from "../../db/owner/accessor.js";
import {
	DEFAULT_QUEUE_THRESHOLDS,
	getQueueDiagnosticsSnapshotAsync,
	invalidateQueueDiagnosticsCache,
	type QueueThresholds,
} from "../../telemetry/diagnostics/queue.js";
import { loadMemoryConfig } from "../../config/memory-config.js";
import {
	cancelObsoleteJobs,
	createRateLimiter,
	pruneTerminalJobs,
	type JobFilterOptions,
	type RepairContext,
	type RepairResult,
	repairCompleted,
	requeueDeadJobs,
} from "../../db/maintenance/repair-actions.js";
import type { QueueRepairAction } from "@signet/core-binding";
import { respondRepair } from "../server/outcome";
import { decodeBody } from "../server/request-body";
import { nudgeTranscriptCaptureWorker } from "../../transcripts/capture/worker.js";
import { authConfig as daemonAuthConfig, repairLimiter } from "./state.js";
import { resolveOperationalActor } from "./utils";

function resolveAgentsDir(): string {
	return process.env.SIGNET_AGENTS_DIR ?? process.env.AGENTS_DIR ?? `${process.env.HOME ?? "/tmp"}/.agents`;
}

function loadThresholds(): QueueThresholds {
	try {
		const cfg = loadMemoryConfig(resolveAgentsDir());
		const block = (cfg.pipelineV2 as unknown as { health?: { queue?: Partial<QueueThresholds> } }).health?.queue;
		if (!block) return DEFAULT_QUEUE_THRESHOLDS;
		return { ...DEFAULT_QUEUE_THRESHOLDS, ...block };
	} catch {
		return DEFAULT_QUEUE_THRESHOLDS;
	}
}

function resolveRepairContext(c: Context): RepairContext {
	const reason = c.req.header("x-signet-reason") ?? "queue repair";
	const { actor, actorType } = resolveOperationalActor(c);
	const requestId = c.req.header("x-signet-request-id") ?? crypto.randomUUID();
	return { reason, actor, actorType, requestId };
}

export function registerQueueDiagnosticsRoutes(
	app: Hono,
	deps: {
		accessor?: DbAccessor;
		limiter?: ReturnType<typeof createRateLimiter>;
		authConfig?: Parameters<typeof requirePermission>[1];
	} = {},
): void {
	const adminGuard = requirePermission("admin", deps.authConfig ?? daemonAuthConfig);
	const limiter = deps.limiter ?? repairLimiter ?? createRateLimiter();

	function resolveAccessor(): DbAccessor {
		return deps.accessor ?? getDbAccessor();
	}

	app.get("/api/diagnostics/queue", adminGuard, async (c) => {
		const scope = await resolveKnowledgeReadScope(c, c.req.query("agent_id") ?? c.req.query("agentId"));
		try {
			const snapshot = await getQueueDiagnosticsSnapshotAsync(scope, deps.accessor);
			return c.json({
				timestamp: new Date().toISOString(),
				queues: { memory: snapshot.memory, summary: snapshot.summary },
				oldestDeadSummaryJob: snapshot.oldestDeadSummaryJob,
				oldestDeadMemoryJob: snapshot.oldestDeadMemoryJob,
				thresholds: loadThresholds(),
			});
		} catch (error) {
			return c.json({ error: error instanceof Error ? error.message : String(error) }, 503);
		}
	});

	app.post("/api/diagnostics/queue/repair", adminGuard, async (c) => {
		if (c.get("organization"))
			return c.json({ error: "Queue repair has no content read scope", reason: "org_policy" }, 403);
		const body = await decodeBody(c, "QueueRepairBody");
		const dryRun = body.dryRun !== false;
		const ctx = resolveRepairContext(c);
		const options: JobFilterOptions = {
			dryRun,
			ids: body.ids ?? undefined,
			tables: body.tables ?? undefined,
			olderThanMs: body.olderThanMs ?? undefined,
			errorPattern: body.errorPattern ?? undefined,
			retentionMs: body.retentionMs ?? undefined,
			maxBatch: body.maxBatch ?? undefined,
		};
		const result = await dispatchRepairWith(ctx, resolveAccessor(), limiter, body.action, options).catch(
			(error: unknown): RepairResult => {
				const message = error instanceof Error ? error.message : String(error);
				return {
					action: body.action,
					outcome: { status: "failed", code: "repair_failed", reason: message },
					affected: 0,
					message,
				};
			},
		);
		if (repairCompleted(result) && !dryRun) invalidateQueueDiagnosticsCache();
		if (repairCompleted(result) && !dryRun && body.action === "requeue")
			nudgeTranscriptCaptureWorker(resolveAccessor());
		return respondRepair(c, result);
	});
}

async function dispatchRepairWith(
	ctx: RepairContext,
	accessor: DbAccessor,
	limiter: ReturnType<typeof createRateLimiter>,
	action: QueueRepairAction,
	options: JobFilterOptions,
): Promise<RepairResult> {
	const cfg = loadMemoryConfig(resolveAgentsDir()).pipelineV2;
	if (action === "requeue") return await requeueDeadJobs(accessor, cfg, ctx, limiter, options);
	if (action === "cancel") return await cancelObsoleteJobs(accessor, cfg, ctx, limiter, options);
	return await pruneTerminalJobs(accessor, cfg, ctx, limiter, options);
}
