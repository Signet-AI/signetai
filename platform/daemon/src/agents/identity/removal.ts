import { randomUUID } from "node:crypto";
import type { AgentRemovalResult as NativeRemovalResult, DomainWriteHeader } from "@signet/core-binding";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import { getDbOwner } from "../../db/owner/runtime";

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
	const header = agentLifecycleHeader(p, agentId);
	return await (await getDbOwner()).submit<NativeRemovalResult>(
		{
			kind: "domain",
			ownerKind: "agent_remove",
			command: { op, payload: { ...header, input: { changedBy: "agents-api" } } },
		},
		{ operation: op, lane: "write", deadlineMs: header.deadlineMs },
	).result;
}
