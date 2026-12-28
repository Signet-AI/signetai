import { randomUUID } from "node:crypto";
import { attemptAsync } from "@signet/core";
import type { DomainWriteHeader, PurgeProgress, PurgeStatus } from "@signet/core-binding";
import { getDbOwner } from "../../db/owner/runtime";
import { logger } from "../../runtime/logging/logger";
import { purgeSessionTranscript } from "../../transcripts/store/purge";
import { agentScope } from "./removal";

type NativePurgeCheckpoint = Pick<PurgeStatus, "jobId" | "generation" | "cursor"> & { readonly agentId: string };

export async function resumeAgentPurges(shouldStop: () => boolean): Promise<void> {
	const op = "recovery.agentPurgeCheckpoints";
	const checkpoints = await (await getDbOwner()).submit<readonly NativePurgeCheckpoint[]>(
		{
			kind: "startup_recovery",
			command: {
				op,
				payload: { principal: { kind: "workspaceMaintenance", operatorId: "daemon:agent-purge", local: true } },
			},
		},
		{ operation: op, lane: "read", deadlineMs: 5_000 },
	).result;
	await Promise.all(checkpoints.map((checkpoint) => resumeAgentPurge(checkpoint, shouldStop)));
}

function purgeWorkerHeader(agentId: string, deadlineMs: number): DomainWriteHeader {
	return {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		deadlineMs,
		actor: { kind: "scheduler" },
		target: { kind: "agent", scope: agentScope(agentId) },
	};
}

export async function resumeAgentPurge(checkpoint: NativePurgeCheckpoint, shouldStop: () => boolean): Promise<void> {
	const { agentId, jobId, generation } = checkpoint;
	let { cursor } = checkpoint;
	const deadline = Date.now() + 60_000;
	try {
		while (!shouldStop()) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error("Agent purge worker deadline exceeded");
			const op = "agent.purgeNext";
			const header = purgeWorkerHeader(agentId, Math.min(5_000, remaining));
			const { phase, cursor: advanced } = await (await getDbOwner()).submit<PurgeProgress>(
				{
					kind: "domain",
					ownerKind: "operator_job",
					command: { op, payload: { ...header, input: { jobId, generation, page: { limit: 16, cursor } } } },
				},
				{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
			).result;
			if (phase === "complete" || phase === "failed" || shouldStop()) return;
			cursor = advanced;
			if (phase === "transcripts" && cursor !== null) {
				const removed = await purgeSessionTranscript(
					{ agentId, sessionKey: cursor, changedBy: "daemon:agent-purge" },
					deadline,
				);
				if (!removed) throw new Error("Agent transcript cleanup incomplete");
			}
		}
	} catch (error) {
		if (shouldStop()) return;
		logger.warn("daemon", "Agent purge could not continue", { jobId, error: String(error) });
		const op = "agent.purgeFail";
		const header = purgeWorkerHeader(agentId, 5_000);
		const settled = await attemptAsync(
			async () =>
				(await getDbOwner()).submit<PurgeProgress>(
					{
						kind: "domain",
						ownerKind: "operator_job",
						command: { op, payload: { ...header, input: { jobId, generation, reason: "purge_cleanup_incomplete" } } },
					},
					{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
				).result,
		);
		if (!settled) logger.error("daemon", "Agent purge recovery settlement failed", undefined, { jobId });
	}
}
