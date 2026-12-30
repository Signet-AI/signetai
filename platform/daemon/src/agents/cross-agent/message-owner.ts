import { readScopeSql, type ReadScope } from "../../recall/scope/read-scope";
import { authoredAuditStatements, type WriteAuthor } from "../../auth/audit-owner";
import type { CrossAgentMessageRow } from "./messages";
import type { DbOwnerStatement } from "../../db/owner/protocol";
import type { WriteDb } from "../../db/owner/accessor";
import { dbOwnerTransaction } from "../../db/owner/runtime";
export class AgentMessageCapacityError extends Error {
	constructor() {
		super("Cross-agent message capacity reached; wait for retention cleanup before retrying");
		this.name = "AgentMessageCapacityError";
	}
}
const columns = [
	"id",
	"from_agent_id",
	"from_session_key",
	"to_agent_id",
	"to_session_key",
	"to_session_agent_id",
	"broadcast",
	"message_type",
	"content",
	"delivery_path",
	"delivery_status",
	"delivery_state",
	"delivery_attempt_id",
	"delivery_attempts",
	"delivery_lease_token",
	"delivery_lease_expires_at",
	"delivery_attempt_started_at",
	"delivery_updated_at",
	"delivery_error",
	"delivery_receipt_json",
	"acp_base_url",
	"acp_target_agent_name",
	"acp_timeout_ms",
	"acp_metadata_json",
	"created_at",
	"expires_at",
] as const;
export function agentMessageWriteStatements(
	row: CrossAgentMessageRow,
	author: WriteAuthor | undefined,
): readonly DbOwnerStatement[] {
	return [
		{
			sql: "DELETE FROM cross_agent_message_wakes WHERE message_id IN (SELECT id FROM cross_agent_messages WHERE expires_at <= ?)",
			params: [row.created_at],
			result: "run",
		},
		{ sql: "DELETE FROM cross_agent_messages WHERE expires_at <= ?", params: [row.created_at], result: "run" },
		{
			sql: `INSERT INTO cross_agent_messages (${columns.join(",")},author_user_id,compartment_id) SELECT ${columns.map(() => "?").join(",")},?,? WHERE (SELECT COUNT(*) FROM cross_agent_messages) < 10000`,
			params: [
				...columns.map((name) => row[name]),
				author?.userId ?? null,
				{ type: "compartment", scope: { agentId: row.from_agent_id, sessionKey: row.from_session_key } },
			],
			result: "run",
			requireChanges: true,
		},

		...authoredAuditStatements(author, "message.created", "message", row.id, row.from_agent_id),
	];
}
export async function persistAgentMessage(row: CrossAgentMessageRow, author: WriteAuthor | undefined): Promise<void> {
	try {
		await dbOwnerTransaction(agentMessageWriteStatements(row, author), {
			operation: "cross-agent.message.create",
			lane: "write",
			deadlineMs: 5000,
		});
	} catch (error) {
		if (error instanceof Error && error.message === "DB owner transaction precondition changed zero rows")
			throw new AgentMessageCapacityError();
		throw error;
	}
}

export async function readdressAgentMessages(input: {
	readonly agentId: string;
	readonly from: string;
	readonly to: string;
	readonly now: string;
}): Promise<void> {
	await dbOwnerTransaction(
		[
			{
				sql: `UPDATE cross_agent_messages SET to_session_key = ?
				 WHERE to_session_key = ? AND to_session_agent_id = ? AND delivery_path = 'local' AND expires_at > ?
				   AND NOT EXISTS (
					SELECT 1 FROM cross_agent_message_receipts r
					WHERE r.message_id = cross_agent_messages.id AND r.agent_id = cross_agent_messages.to_session_agent_id
				   )`,
				params: [input.to, input.from, input.agentId, input.now],
				result: "run",
			},
		],
		{ operation: "cross-agent.message.readdress", lane: "write", deadlineMs: 5000 },
	);
}

export function agentMessageReadPredicate(scope: ReadScope, alias = "m"): { sql: string; args: (string | number)[] } {
	const clause = readScopeSql(
		alias,
		{
			...scope,
			reach:
				scope.reach.kind === "shared" || scope.reach.kind === "group"
					? { kind: "own", agentId: scope.reach.agentId }
					: scope.reach,
			projects: null,
		},
		{ agent: "from_agent_id", visibility: null, memory: null, session: "from_session_key", source: null },
	);
	return { ...clause, sql: clause.sql + (scope.projects === null ? "" : " AND 0") };
}

const ACP_FENCED = `EXISTS (SELECT 1 FROM agent_write_fence f
 WHERE f.agent_id IN (m.from_agent_id,m.to_agent_id,m.to_session_agent_id))`;

export function assertWritableDelivery(db: WriteDb, messageId: string): void {
	if (db.prepare(`SELECT 1 FROM cross_agent_messages m WHERE m.id=? AND ${ACP_FENCED}`).get(messageId)) {
		throw new Error("agent_write_fenced");
	}
}

export const reconcileAcpDeliveriesSql = `UPDATE cross_agent_messages AS m
		 SET delivery_state = 'indeterminate', delivery_status = 'queued',
		     delivery_error = CASE
		       WHEN delivery_state = 'in_flight' THEN 'ACP relay interrupted; remote outcome is unknown'
		       ELSE 'ACP relay was queued but never started'
		     END,
		     delivery_lease_token = NULL, delivery_lease_expires_at = NULL,
		     delivery_updated_at = ?
		 WHERE delivery_path = 'acp'
		   AND NOT ${ACP_FENCED}
		   AND ((delivery_state = 'in_flight' AND delivery_lease_expires_at <= ?)
		     OR (delivery_state = 'pending' AND delivery_updated_at <= ?))`;
