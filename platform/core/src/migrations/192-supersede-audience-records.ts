import type { MigrationArtifacts, MigrationDb } from "./contract";

export const SUPERSEDE_DETACHED_PREDECESSOR_SQL =
	"CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.supersedes') END";

export const artifacts: MigrationArtifacts = {
	indexes: ["idx_memory_history_supersede_predecessor", "idx_memory_history_supersede_window"],
};

export function up(db: MigrationDb): void {
	if (!db.prepare("PRAGMA table_info(memory_history)").all().length) return;
	db.exec(
		`CREATE INDEX IF NOT EXISTS idx_memory_history_supersede_predecessor ON memory_history(${SUPERSEDE_DETACHED_PREDECESSOR_SQL}) WHERE event='supersede_detached'`,
	);
	db.exec(
		"CREATE INDEX IF NOT EXISTS idx_memory_history_supersede_window ON memory_history(created_at) WHERE event='supersede_detached'",
	);
}
