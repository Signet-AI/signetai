import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { attemptAsync } from "@signet/core";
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
import { backgroundRunDirectories, claudeProjectFolder } from "../../inference/router/background-run";
import { logger } from "../../runtime/logging/logger";
import { purgeSessionTranscript } from "../store/purge";
import { defaultRoots } from "./transcript-recovery-worker";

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
	const { claudeCode } = defaultRoots();
	const root = (await attemptAsync(() => realpath(claudeCode))) ?? claudeCode;
	const prefixes = directories.map((directory) => join(root, claudeProjectFolder(directory), sep));
	const { sessions, total } = await backgroundRunSessions(options.agentId, directories, prefixes, options.batchSize);
	if (options.dryRun)
		return {
			action: ACTION,
			outcome: COMPLETED,
			affected: 0,
			message: `dry-run: ${total} captured background session(s) for agent ${options.agentId}`,
			preview: sessions,
			totalMatching: total,
		};
	limiter.record(ACTION);
	const deadline = Date.now() + PURGE_DEADLINE_MS;
	let affected = 0;
	for (const sessionKey of sessions) {
		if (await purgeSessionTranscript({ agentId: options.agentId, sessionKey, changedBy: ctx.actor }, deadline))
			affected += 1;
	}
	const remaining = total - affected;
	const message = `purged ${affected} captured background session(s) for agent ${options.agentId}; ${remaining} remaining`;
	logger.info("transcripts", message, { actor: ctx.actor, reason: ctx.reason, requestId: ctx.requestId });
	return {
		action: ACTION,
		outcome: remaining === 0 ? COMPLETED : { status: "partial", reason: `${remaining} background session(s) remain` },
		affected,
		message,
		totalMatching: total,
	};
}
