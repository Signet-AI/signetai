import { domainParentCall } from "@signet/core-binding";
import { prepareTypedStatement, type WriteDb } from "../../db/owner/accessor";
export function purgeAttributeMemoryProjectionsInTx(
	db: WriteDb,
	input: {
		readonly sourceId: string;
		readonly agentId?: string;
		readonly sourcePath?: string;
		readonly sourceRoot?: string;
		readonly keepDreaming?: boolean;
	},
): number {
	const filters = ["source_id = ?", "memory_id IS NOT NULL"];
	const args: string[] = [input.sourceId];
	if (input.agentId) {
		filters.push("agent_id = ?");
		args.push(input.agentId);
	}
	if (input.sourcePath) {
		filters.push("source_path = ?");
		args.push(input.sourcePath);
	}
	if (input.sourceRoot) {
		filters.push("source_root = ?");
		args.push(input.sourceRoot);
	}
	if (input.keepDreaming) filters.push("source_root NOT IN ('dreaming', 'dreaming_attention')");
	const rows = prepareTypedStatement<{
		readonly memory_id: string;
		readonly attribute_agent_id: string;
		readonly memory_agent_id: string | null;
	}>(
		db,
		`SELECT DISTINCT attr.memory_id, attr.agent_id AS attribute_agent_id, mem.agent_id AS memory_agent_id
		 FROM entity_attributes attr
		 LEFT JOIN memories mem ON mem.id = attr.memory_id
		 WHERE ${filters.map((filter) => `attr.${filter}`).join(" AND ")}`,
	).all(...args);
	const changedAt = new Date().toISOString();
	let purged = 0;
	for (const row of rows) {
		if (row.memory_agent_id === null) continue;
		if (row.memory_agent_id !== row.attribute_agent_id) {
			throw new Error("Refusing to purge a semantic memory projection across agent scopes");
		}
		const result = domainParentCall(
			db,
			"memory.forget",
			{
				requestId: crypto.randomUUID(),
				now: changedAt,
				deadlineMs: 5_000,
				actor: { kind: "principal", principal: { kind: "local" } },
				target: { kind: "memory", agentId: row.attribute_agent_id, project: null },
			},
			{
				mutation: {
					memory: { id: row.memory_id },
					reason: "Source disconnected",
					changedBy: "source-purge",
					force: true,
				},
				audit: { actorType: null, author: null, passId: null, sessionId: null, requestId: null },
			},
		);
		if (result.status === "deleted") purged++;
		if (result.status !== "deleted" && result.status !== "already_deleted" && result.status !== "not_found") {
			throw new Error(`Could not purge semantic memory projection: ${result.status}`);
		}
	}
	return purged;
}
