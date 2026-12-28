import type { WriteDb } from "../../db/owner/accessor";

export interface MemoryTemporalEdgeInput {
	readonly facet: "source" | "observed" | "occurred" | "valid";
	readonly startAt: string;
	readonly endAt: string | null;
	readonly provenance: string;
	readonly metadata?: Readonly<Record<string, unknown>>;
}

export function txDeleteMemoryTemporalEdges(db: WriteDb, memoryIds: readonly string[]): void {
	if (memoryIds.length === 0) return;
	const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='temporal_edges'").get();
	if (!table) return;
	db.prepare(
		`DELETE FROM temporal_edges
		 WHERE subject_type = 'memory' AND subject_id IN (${memoryIds.map(() => "?").join(", ")})`,
	).run(...memoryIds);
}
