import type { PipelineV2Config } from "../../config/memory-config";
import {
	COMPLETED,
	type RateLimiter,
	type RepairContext,
	type RepairResult,
	checkRepairGate,
	refusal,
} from "../../db/maintenance/repair-actions";
import { backgroundRunSessions } from "../../db/maintenance/repair-selection";
import { backgroundRunDirectories } from "../../inference/router/background-run";
import { logger } from "../../runtime/logging/logger";
import { RetainedUnattributedTally } from "../store/lifecycle";
import { purgeSessionTranscript } from "../store/purge";

const ACTION = "purgeBackgroundSessions";
const PURGE_COOLDOWN_MS = 60_000;
const PURGE_HOURLY_BUDGET = 5;
const PURGE_DEADLINE_MS = 60_000;

export async function purgeBackgroundSessions(
	cfg: PipelineV2Config,
	ctx: RepairContext,
	limiter: RateLimiter,
	options: { readonly agentId: string; readonly batchSize: number; readonly dryRun: boolean },
): Promise<RepairResult> {
	const gate = checkRepairGate(cfg, ctx, limiter, ACTION, PURGE_COOLDOWN_MS, PURGE_HOURLY_BUDGET);
	if (!gate.allowed)
		return {
			action: ACTION,
			outcome: refusal(gate),
			affected: 0,
			message: gate.reason ?? "denied by policy gate",
		};
	const directories = await backgroundRunDirectories();
	const { sessions, total } = await backgroundRunSessions(options.agentId, directories, options.batchSize);
	if (options.dryRun)
		return {
			action: ACTION,
			outcome: COMPLETED,
			affected: 0,
			message: `dry-run: ${total} captured background session(s) for agent ${options.agentId}`,
			preview: sessions.map(({ sessionKey }) => sessionKey),
			totalMatching: total,
		};
	limiter.record(ACTION);
	const deadline = Date.now() + PURGE_DEADLINE_MS;
	const retained = new RetainedUnattributedTally();
	let affected = 0;
	for (const session of sessions) {
		const removed = await purgeSessionTranscript(
			{ agentId: options.agentId, ...session, changedBy: ctx.actor },
			deadline,
		);
		if (removed === null) continue;
		affected += 1;
		retained.record(options.agentId, removed.retainedUnattributedFiles);
	}
	const retainedUnattributed = retained.report();
	const kept =
		retainedUnattributed.bytes > 0 ? `; ${retainedUnattributed.bytes} transcript byte(s) without an owner kept` : "";
	const { total: remaining } = await backgroundRunSessions(options.agentId, directories, 1);
	const message = `purged ${affected} captured background session(s) for agent ${options.agentId}; ${remaining} remaining${kept}`;
	logger.info("transcripts", message, { actor: ctx.actor, reason: ctx.reason, requestId: ctx.requestId });
	return {
		action: ACTION,
		outcome: remaining === 0 ? COMPLETED : { status: "partial", reason: `${remaining} background session(s) remain` },
		affected,
		message,
		totalMatching: total,
		details: { retainedUnattributed },
	};
}
