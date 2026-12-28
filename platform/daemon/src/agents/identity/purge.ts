import { attemptAsync } from "@signet/core";
import type { PurgeProgress } from "@signet/core-binding";
import { operatorActor, operatorRequest } from "../../runtime/operator/jobs";
import { invalidateAgentScopeCache } from "./agent-id";
import { IdentityError } from "../../auth/organization-store";
import type { Principal } from "../../auth/principal";
import type { OperatorActor } from "../../runtime/operator/job-contract";
import { purgeSessionTranscript } from "../../transcripts/store/purge";
import { logger } from "../../runtime/logging/logger";
import { reconcileAgentSources } from "../../auth/agent-access";
import { dbOwnerQuery, getDbOwner } from "../../db/owner/runtime";
import { DbOwnerError, isDbOwnerUnavailable } from "../../db/owner/client";
import { agentLifecycleHeader } from "./removal";
import { resumeAgentPurge } from "./purge-recovery";
const active = new Set<string>();
export async function startAgentPurge(p: Principal, agentId: string, headerAgent?: string) {
	const reconciled = reconcileAgentSources([agentId, headerAgent]);
	if (!reconciled.ok) throw new IdentityError(reconciled.error.status, reconciled.error.reason);
	const actor = operatorActor(p);
	const admitted = await dbOwnerQuery<NativePurgeRetry | undefined>(
		{
			sql: `SELECT p.job_id AS jobId,p.phase,j.created_by AS createdBy,json_extract(j.params_json,'$.removeRoster') AS removeRoster
			      FROM agent_purge_progress p JOIN org_jobs j ON j.id=p.job_id
			      WHERE p.agent_id=? AND j.kind='agent_purge' AND json_extract(j.params_json,'$.agentId')=p.agent_id`,
			params: [agentId],
			result: "get",
		},
		{ operation: "agents.purge.retry_lookup", lane: "read", deadlineMs: 5_000 },
	);
	if (admitted) {
		await operatorRequest({ op: "authorize-global", actor });
		return await retryAgentPurge(p, agentId, admitted);
	}
	if (active.size >= 2) throw new IdentityError(429, "capacity");
	const { jobId } = await operatorRequest<{ jobId: string }>({
		op: "agent-purge",
		stage: "create",
		actor,
		agentId,
		runtimeId: "",
	});
	active.add(jobId);
	void run(actor, jobId, agentId).finally(() => active.delete(jobId));
	return { jobId };
}

type NativePurgeRetry = {
	readonly jobId: string;
	readonly phase: string;
	readonly createdBy: string;
	readonly removeRoster: number | null;
};

async function retryAgentPurge(p: Principal, agentId: string, plan: NativePurgeRetry) {
	if (p.userId !== plan.createdBy) throw new IdentityError(403, "permission");
	if (plan.phase !== "failed") throw new IdentityError(409, "purge_already_admitted");
	if (plan.removeRoster !== 0 && plan.removeRoster !== 1) throw new IdentityError(409, "purge_retry_conflict");
	const op = "agent.purgeBegin";
	const header = agentLifecycleHeader(p, agentId);
	const resumed = await (await getDbOwner())
		.submit<PurgeProgress>(
			{
				kind: "domain",
				ownerKind: "operator_job",
				command: { op, payload: { ...header, input: { jobId: plan.jobId, removeRoster: plan.removeRoster === 1 } } },
			},
			{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
		)
		.result.catch((error: unknown) => {
			if (isDbOwnerUnavailable(error)) throw new IdentityError(503, "busy");
			if (error instanceof DbOwnerError) {
				if (error.code === "LIMIT_EXCEEDED") throw new IdentityError(429, "capacity");
				if (error.code === "CONFLICT" || error.code === "AUTHORITY_CHANGED")
					throw new IdentityError(409, "purge_retry_conflict");
			}
			throw error;
		});
	void (async () => {
		const dispatched = await attemptAsync(async () => {
			await resumeAgentPurge({ ...resumed, agentId }, () => false);
			return true;
		});
		if (!dispatched)
			logger.error("daemon", "Agent purge retry could not be dispatched; checkpoint remains durable", undefined, {
				jobId: plan.jobId,
			});
	})();
	return { jobId: resumed.jobId };
}
async function run(actor: OperatorActor, jobId: string, agentId: string) {
	const deadline = Date.now() + 60_000;
	const completed = await attemptAsync(async () => {
		for (;;) {
			if (Date.now() >= deadline) throw new Error("deadline_exceeded");
			const next = await operatorRequest<{ more: boolean; sessionKey?: string; agentId: string }>({
				op: "agent-purge",
				stage: "next",
				actor,
				jobId,
				runtimeId: "",
			});
			if (next.more) continue;
			if (!next.sessionKey) break;
			const complete = await purgeSessionTranscript(
				{ agentId, sessionKey: next.sessionKey, changedBy: `user:${actor.userId}` },
				deadline,
			);
			if (!complete) throw new Error("transcript_purge_incomplete");
		}
		await operatorRequest({ op: "agent-purge", stage: "finish", actor, jobId, runtimeId: "" });
		invalidateAgentScopeCache(agentId);
		return true;
	});
	if (!completed) {
		const settled = await attemptAsync(() =>
			operatorRequest({ op: "agent-purge", stage: "fail", actor, jobId, runtimeId: "" }),
		);
		if (!settled) logger.error("daemon", "Agent purge settlement failed", undefined, { jobId });
	}
}
