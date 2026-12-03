import {
	buildAgentMessageRow,
	type CreateAgentMessageInput,
	publishAgentMessage,
} from "../../agents/cross-agent/messages";
import { AgentMessageCapacityError, agentMessageWriteStatements } from "../../agents/cross-agent/message-owner";
import { closeDbAccessor } from "../../db/owner/accessor";
import { dbOwnerTransaction, ownerStatement } from "../../db/owner/runtime";
export async function closeCrossAgentFixture() {
	await (await import("../../db/owner/runtime")).closeDbOwner();
	await closeDbAccessor();
}
export async function createAgentMessage(input: CreateAgentMessageInput) {
	const row = buildAgentMessageRow({ sessionTargets: "any", ...input });
	const agents = [row.from_agent_id, row.to_agent_id, row.to_session_agent_id].flatMap((agentId) =>
		agentId
			? [
					ownerStatement(
						"INSERT OR IGNORE INTO agents(id,name,created_at,updated_at) VALUES(?,?,datetime('now'),datetime('now'))",
						[agentId, agentId],
						"run",
					),
				]
			: [],
	);
	try {
		await dbOwnerTransaction([...agents, ...agentMessageWriteStatements(row, input.author)], {
			operation: "test.cross-agent-fixture.message",
			lane: "write",
			deadlineMs: 5000,
		});
	} catch (error) {
		if (error instanceof Error && error.message === "DB owner transaction precondition changed zero rows")
			throw new AgentMessageCapacityError();
		throw error;
	}
	return publishAgentMessage(row);
}
