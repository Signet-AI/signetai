import { randomUUID } from "node:crypto";
import type { PurgeProgress, PurgeStatus } from "@signet/core-binding";
import { reconcileAgentSources } from "../../auth/agent-access";
import { IdentityError } from "../../auth/organization-store";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import { coreOperation } from "../../db/maintenance/core-operation";
import { DbOwnerError, isDbOwnerUnavailable } from "../../db/owner/client";
import { getDbOwner } from "../../db/owner/runtime";
import { resumeAgentPurge } from "./purge-recovery";
import { agentLifecycleHeader, agentScope } from "./removal";

function purgeError(error: unknown): unknown {
	if (isDbOwnerUnavailable(error)) return new IdentityError(503, "busy");
	if (error instanceof DbOwnerError) {
		switch (error.code) {
			case "LIMIT_EXCEEDED":
				return new IdentityError(429, "capacity");
			case "permission":
				return new IdentityError(403, "permission");
			case "not_found":
				return new IdentityError(404, "not_found");
			case "AUTHORITY_CHANGED":
				return new IdentityError(409, "purge_retry_conflict");
			case "CONFLICT":
				if (error.message.startsWith("Agent purge blocked:"))
					return new IdentityError(409, "purge_precondition", error.message);
				for (const reason of ["protected_agent", "purge_requires_archive", "purge_already_admitted"]) {
					if (error.message.includes(reason)) return new IdentityError(409, reason);
				}
				return new IdentityError(409, "purge_retry_conflict");
		}
	}
	return error;
}

async function admitAgentPurge(p: Principal, agentId: string): Promise<PurgeProgress> {
	try {
		const owner = await getDbOwner();
		const prior = await coreOperation(
			owner,
			{
				op: "recovery.agentPurgeRetryPlan",
				payload: { agentId, now: new Date().toISOString(), principal: isolationPrincipal(p) },
			},
			{ lane: "read", deadlineMs: 5_000 },
		);
		if (prior && prior.phase !== "failed") throw new IdentityError(409, "purge_already_admitted");
		const op = "agent.purgeBegin";
		const header = agentLifecycleHeader(p, agentId);
		return await owner.submit<PurgeProgress>(
			{
				kind: "domain",
				ownerKind: "operator_job",
				command: {
					op,
					payload: {
						...header,
						input: {
							jobId: prior?.jobId ?? `job_${randomUUID().replaceAll("-", "")}`,
							removeRoster: prior?.removeRoster ?? true,
						},
					},
				},
			},
			{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
		).result;
	} catch (error) {
		throw purgeError(error);
	}
}

export async function startAgentPurge(
	p: Principal,
	agentId: string,
	headerAgent?: string,
): Promise<{ readonly jobId: string }> {
	const reconciled = reconcileAgentSources([agentId, headerAgent]);
	if (!reconciled.ok) throw new IdentityError(reconciled.error.status, reconciled.error.reason);
	if (p.kind !== "user") throw new IdentityError(403, "permission");
	return scheduleAgentPurge(p, agentId);
}

export async function scheduleAgentPurge(p: Principal, agentId: string): Promise<{ readonly jobId: string }> {
	const checkpoint = await admitAgentPurge(p, agentId);
	void resumeAgentPurge({ ...checkpoint, agentId }, () => false);
	return { jobId: checkpoint.jobId };
}

export async function readAgentPurge(p: Principal, agentId: string, jobId: string): Promise<PurgeStatus | null> {
	const op = "agent.purgeStatus";
	return (await getDbOwner()).submit<PurgeStatus | null>(
		{
			kind: "domain",
			ownerKind: "operator_job",
			command: {
				op,
				payload: {
					reader: {
						now: new Date().toISOString(),
						principal: isolationPrincipal(p),
						requestedReach: { kind: "all" },
						projects: null,
					},
					target: agentScope(agentId),
					input: { jobId },
				},
			},
		},
		{ operation: op, lane: "read", deadlineMs: 5_000 },
	).result;
}

export async function purgeAndRemoveAgent(p: Principal, agentId: string) {
	const checkpoint = await admitAgentPurge(p, agentId);
	await resumeAgentPurge({ ...checkpoint, agentId }, () => false);
	const status = await readAgentPurge(p, agentId, checkpoint.jobId);
	if (status?.phase !== "complete" || !status.rows)
		throw new IdentityError(503, "purge_incomplete", `Agent purge ${checkpoint.jobId} did not complete`);
	return { status: "removed", mode: "purge", rows: status.rows } as const;
}
