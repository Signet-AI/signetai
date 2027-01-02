import { assertDreamingMutationLabel, dreamingPassPartition, type DreamingPartition } from "@signet/core-binding";
import { dreamingReadScope } from "../recall/scope/read-scope";
import { type WriteDb, prepareTypedStatement } from "../db/owner/accessor";
import { readScopeSql } from "../recall/scope/read-scope";

function required(value: string, field: string): string {
	const normalized = value.trim();
	if (!normalized) throw new Error(`Derived memory provenance ${field} is required`);
	return normalized;
}

export function markDerivedMemoriesStaleForSourceInTx(
	db: WriteDb,
	input: {
		readonly sourceKind: string;
		readonly sourceId: string;
		readonly agentId: string;
		readonly staleAt: string;
		readonly derivedMemoryId?: string;
		readonly preservePinned?: boolean;
		readonly partition?: DreamingPartition;
		readonly passId?: string;
	},
): readonly string[] {
	const sourceKind = required(input.sourceKind, "sourceKind");
	const sourceId = required(input.sourceId, "sourceId");
	const agentId = required(input.agentId, "agentId");
	const staleAt = required(input.staleAt, "staleAt");
	const partition = input.passId !== undefined ? dreamingPassPartition(db, input.passId, agentId) : input.partition;
	const sourceScope = partition
		? readScopeSql("dms", dreamingReadScope(db, agentId, partition.compartmentId), { visibility: null })
		: { sql: "", args: [] };
	const ids = prepareTypedStatement<{ id: string }>(
		db,
		`SELECT dms.derived_memory_id AS id
			 FROM derived_memory_sources dms
			 JOIN memories derived ON derived.id = dms.derived_memory_id
			 WHERE dms.agent_id = ?
			   AND dms.source_kind = ?
			   AND dms.source_id = ?
			   AND derived.agent_id = ?
			   AND derived.is_deleted = 0
			   AND derived.stale_at IS NULL ${sourceScope.sql}
			   ${input.derivedMemoryId ? "AND derived.id = ?" : ""}
			   ${input.preservePinned ? "AND derived.pinned = 0" : ""}`,
	).all(
		agentId,
		sourceKind,
		sourceId,
		agentId,
		...sourceScope.args,
		...(input.derivedMemoryId ? [input.derivedMemoryId] : []),
	);
	if (ids.length === 0) return [];
	if (partition) for (const row of ids) assertDreamingMutationLabel(db, "memories", row.id, partition);
	db.prepare(
		`UPDATE memories
		 SET stale_at = ?
		 WHERE agent_id = ?
		   AND stale_at IS NULL
		   AND id IN (${ids.map(() => "?").join(", ")})`,
	).run(staleAt, agentId, ...ids.map((row) => row.id));
	return ids.map((row) => row.id);
}
