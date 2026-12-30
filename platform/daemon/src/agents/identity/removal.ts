import { randomUUID } from "node:crypto";
import type { AgentRemovalResult as NativeRemovalResult, DomainWriteHeader } from "@signet/core-binding";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import type { ReadDb } from "../../db/owner/accessor";
import { dbOwnerQuery, getDbOwner } from "../../db/owner/runtime";

export async function retiredAgentPurgeTarget(agentId: string): Promise<boolean> {
	const row = await dbOwnerQuery<{ readonly id: string } | null>(
		{
			sql: `SELECT p.agent_id AS id FROM agent_purge_progress p LEFT JOIN org_jobs j ON j.id=p.job_id
			 WHERE p.agent_id=?1 AND p.phase<>'complete' AND (p.job_id='legacy-archive:'||?1
			 OR (j.kind='agent_purge' AND json_extract(j.params_json,'$.agentId')=?1 AND json_extract(j.params_json,'$.rosterAlreadyRemoved')=1))`,
			params: [agentId],
			result: "get",
		},
		{ operation: "agent.retiredPurgeTarget", lane: "read", deadlineMs: 5_000 },
	);
	return Boolean(row);
}

const agentWriteFence = "SELECT agent_id FROM agent_write_fence WHERE agent_id=? LIMIT 1";

export function isAgentWriteFencedInTx(db: Pick<ReadDb, "prepare">, agentId: string): boolean {
	return !agentId || Boolean(db.prepare(agentWriteFence).get(agentId));
}

export async function isAgentWriteFenced(agentId: string): Promise<boolean> {
	if (!agentId) return true;
	const row = await dbOwnerQuery<{ readonly agent_id: string } | null>(
		{ sql: agentWriteFence, params: [agentId], result: "get" },
		{ operation: "agent.writeFence", lane: "read", deadlineMs: 5_000 },
	);
	return Boolean(row);
}

export function isAgentWriteFenceError(error: unknown): boolean {
	return error instanceof Error && error.message.includes("agent_write_fenced");
}

export function agentScope(agentId: string) {
	return { agentId, project: null, compartmentId: null, sessionKey: null };
}

export function agentLifecycleHeader(p: Principal, agentId: string, deadlineMs = 5_000): DomainWriteHeader {
	return {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		deadlineMs,
		actor: { kind: "principal", principal: isolationPrincipal(p) },
		target: { kind: "agent", scope: agentScope(agentId) },
	};
}

export async function archiveAndRemoveAgent(p: Principal, agentId: string): Promise<NativeRemovalResult> {
	const op = "agent.archiveAndRemove";
	const owner = await getDbOwner();
	for (;;) {
		const header = agentLifecycleHeader(p, agentId);
		const result = await owner.submit<NativeRemovalResult>(
			{
				kind: "domain",
				ownerKind: "agent_remove",
				command: { op, payload: { ...header, input: { changedBy: "agents-api" } } },
			},
			{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
		).result;
		if (result.status !== "in_progress") return result;
	}
}
