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
import { logger } from "../../runtime/logging/logger";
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
	const sessions = await backgroundRunSessions(options.agentId);
	const batch = sessions.slice(0, options.batchSize);
	if (options.dryRun)
		return {
			action: ACTION,
			outcome: COMPLETED,
			affected: 0,
			message: `dry-run: ${sessions.length} captured background session(s) for agent ${options.agentId}`,
			preview: batch,
			totalMatching: sessions.length,
		};
	limiter.record(ACTION);
	const deadline = Date.now() + PURGE_DEADLINE_MS;
	let affected = 0;
	for (const sessionKey of batch) {
		if (await purgeSessionTranscript({ agentId: options.agentId, sessionKey, changedBy: ctx.actor }, deadline))
			affected += 1;
	}
	const remaining = sessions.length - affected;
	const message = `purged ${affected} captured background session(s) for agent ${options.agentId}; ${remaining} remaining`;
	logger.info("transcripts", message, { actor: ctx.actor, reason: ctx.reason, requestId: ctx.requestId });
	return {
		action: ACTION,
		outcome: remaining === 0 ? COMPLETED : { status: "partial", reason: `${remaining} background session(s) remain` },
		affected,
		message,
		totalMatching: sessions.length,
	};
}
