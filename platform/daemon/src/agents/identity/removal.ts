import { randomUUID } from "node:crypto";
import { purgeFtsAgentPartitionsInTx } from "@signet/core";
import type { AgentRemovalResult as NativeRemovalResult, DomainWriteHeader } from "@signet/core-binding";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import { getDbOwner } from "../../db/owner/runtime";
import { prepareTypedStatement, type WriteDb } from "../../db/owner/accessor";
import { syncVecDeleteByEmbeddingIds } from "../../db/owner/helpers";
import { txDecrementEntityMentions } from "../../ontology/graph/transactions";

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

export type AgentRemovalMode = "archive" | "purge";

export interface AgentRemovalInput {
	readonly agentId: string;
	readonly mode: AgentRemovalMode;
	readonly changedBy: string;
	readonly changedAt: string;
}

export type AgentRemovalResult =
	| { readonly status: "not_found" }
	| { readonly status: "removed"; readonly mode: AgentRemovalMode; readonly rows: Readonly<Record<string, number>> };

const AGENT_MEMORIES = "SELECT id FROM memories WHERE agent_id = ?";
const AGENT_ENTITIES = "SELECT id FROM entities WHERE agent_id = ?";
const AGENT_SUMMARIES = "SELECT id FROM session_summaries WHERE agent_id = ?";

const MEMORY_REFERENCES: ReadonlyArray<readonly [table: string, column: string]> = [
	["memory_history", "memory_id"],
	["memory_jobs", "memory_id"],
	["memory_hints", "memory_id"],
	["document_memories", "memory_id"],
	["session_memories", "memory_id"],
	["session_summary_memories", "memory_id"],
	["path_feedback_events", "memory_id"],
	["legacy_markdown_chunks", "memory_id"],
	["aggregate_memory_sources", "aggregate_memory_id"],
	["aggregate_memory_sources", "source_memory_id"],
	["aggregate_evidence_sources", "aggregate_memory_id"],
	["derived_memory_sources", "derived_memory_id"],
];

const MAX_SWEEP_PASSES = 4;

type Rows = Record<string, number>;

export function removeAgentInTx(db: WriteDb, input: AgentRemovalInput): AgentRemovalResult {
	const agent = prepareTypedStatement<{ fenced: number }>(
		db,
		"SELECT EXISTS (SELECT 1 FROM agent_purge_progress WHERE agent_id=a.id) AS fenced FROM agents a WHERE a.id=?",
	).get(input.agentId);
	if (!agent) return { status: "not_found" };
	if (agent.fenced) throw new Error("Agent has a durable offboarding fence");
	const rows: Rows = {};
	if (input.mode !== "purge") throw new Error("Legacy owner request accepts only hard purge");
	purgeAgentRowsInTx(db, input, rows);
	deleteCounted(db, rows, "classification_assignments", "agent_id = ?", [input.agentId]);
	deleteCounted(db, rows, "agents", "id = ?", [input.agentId]);
	return { status: "removed", mode: input.mode, rows };
}

function countWhere(db: WriteDb, table: string, where: string, params: readonly unknown[]): number {
	const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`).get(...params) as { n: number };
	return row.n;
}

function record(rows: Rows, key: string, count: number): void {
	if (count > 0) rows[key] = (rows[key] ?? 0) + count;
}

function deleteCounted(db: WriteDb, rows: Rows, table: string, where: string, params: readonly unknown[]): number {
	const count = countWhere(db, table, where, params);
	if (count > 0) db.prepare(`DELETE FROM "${table}" WHERE ${where}`).run(...params);
	record(rows, table, count);
	return count;
}

function recordHistoryInTx(
	db: WriteDb,
	rows: Rows,
	input: AgentRemovalInput,
	event: "archived" | "purged",
	memoryFilter: string,
): void {
	const params = [input.agentId];
	const count = countWhere(db, "memories", memoryFilter, params);
	if (count === 0) return;
	db.prepare(
		`INSERT INTO memory_history (id, memory_id, event, old_content, new_content, changed_by, reason, metadata, created_at, actor_type)
		 SELECT lower(hex(randomblob(16))), id, ?, NULL, NULL, ?, ?, ?, ?, 'operator'
		 FROM memories WHERE ${memoryFilter}`,
	).run(
		event,
		input.changedBy,
		`agent ${input.agentId} ${event}`,
		JSON.stringify({ agentId: input.agentId, mode: input.mode }),
		input.changedAt,
		...params,
	);
	record(rows, `memory_history.${event}`, count);
}

function purgeAgentRowsInTx(db: WriteDb, input: AgentRemovalInput, rows: Rows): void {
	const agentId = input.agentId;
	const agentEmbeddings = `agent_id = ? OR (source_type = 'memory' AND source_id IN (${AGENT_MEMORIES}))`;
	const embeddingIds = (
		db.prepare(`SELECT id FROM embeddings WHERE ${agentEmbeddings}`).all(agentId, agentId) as Array<{ id: string }>
	).map((row) => row.id);
	if (!syncVecDeleteByEmbeddingIds(db, embeddingIds)) {
		throw new Error("failed to reconcile vec_embeddings before agent purge");
	}
	deleteCounted(db, rows, "embeddings", agentEmbeddings, [agentId, agentId]);

	const foreignEntityIds = (
		db
			.prepare(
				`SELECT entity_id FROM memory_entity_mentions
				 WHERE memory_id IN (${AGENT_MEMORIES}) AND entity_id NOT IN (${AGENT_ENTITIES})`,
			)
			.all(agentId, agentId) as Array<{ entity_id: string }>
	).map((row) => row.entity_id);
	deleteCounted(
		db,
		rows,
		"memory_entity_mentions",
		`memory_id IN (${AGENT_MEMORIES}) OR entity_id IN (${AGENT_ENTITIES})`,
		[agentId, agentId],
	);
	txDecrementEntityMentions(db, { entityIds: foreignEntityIds });
	deleteCounted(
		db,
		rows,
		"relations",
		`source_entity_id IN (${AGENT_ENTITIES}) OR target_entity_id IN (${AGENT_ENTITIES})`,
		[agentId, agentId],
	);
	deleteCounted(
		db,
		rows,
		"session_summary_children",
		`parent_id IN (${AGENT_SUMMARIES}) OR child_id IN (${AGENT_SUMMARIES})`,
		[agentId, agentId],
	);
	deleteCounted(db, rows, "session_summary_memories", `summary_id IN (${AGENT_SUMMARIES})`, [agentId]);
	deleteCounted(db, rows, "document_memories", "document_id IN (SELECT id FROM documents WHERE agent_id = ?)", [
		agentId,
	]);
	for (const [table, column] of MEMORY_REFERENCES) {
		deleteCounted(db, rows, table, `${column} IN (${AGENT_MEMORIES})`, [agentId]);
	}
	const detached = countWhere(db, "entity_attributes", `memory_id IN (${AGENT_MEMORIES})`, [agentId]);
	db.prepare(`UPDATE entity_attributes SET memory_id = NULL WHERE memory_id IN (${AGENT_MEMORIES})`).run(agentId);
	record(rows, "entity_attributes.memory_detached", detached);

	recordHistoryInTx(db, rows, input, "purged", "agent_id = ?");

	const tables = agentScopedTables(db);
	const swept = tables.filter((table) => table !== "fts_shard_keys");
	for (let pass = 0; pass < MAX_SWEEP_PASSES; pass++) {
		let changed = 0;
		for (const table of swept) changed += deleteCounted(db, rows, table, "agent_id = ?", [agentId]);
		if (changed === 0) break;
	}
	record(rows, "fts_shard_keys", purgeFtsAgentPartitionsInTx(db, agentId));
	const remaining = tables.filter((table) => countWhere(db, table, "agent_id = ?", [agentId]) > 0);
	if (remaining.length > 0) {
		throw new Error(`agent purge left rows in: ${remaining.join(", ")}`);
	}
}

function agentScopedTables(db: WriteDb): string[] {
	const tables = db
		.prepare(
			`SELECT name FROM sqlite_master
			 WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'
			 ORDER BY name`,
		)
		.all() as Array<{ name: string }>;
	return tables
		.map((row) => row.name)
		.filter((name) => name !== "audit_events")
		.filter((name) =>
			(db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).some(
				(column) => column.name === "agent_id",
			),
		);
}
