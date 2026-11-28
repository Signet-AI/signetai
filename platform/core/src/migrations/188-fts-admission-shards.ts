import type { MigrationArtifacts, MigrationDb } from "./contract";

const tables = {
	fts_shard_keys:
		"id INTEGER PRIMARY KEY,base TEXT NOT NULL,generation INTEGER NOT NULL,fingerprint TEXT NOT NULL,agent_id TEXT NOT NULL,visibility TEXT NOT NULL,project TEXT,compartment_id INTEGER,embedding_compartment_id INTEGER,in_flight_jobs TEXT NOT NULL DEFAULT '[]',row_count INTEGER NOT NULL DEFAULT 0,retired_generation INTEGER,UNIQUE(base,generation,fingerprint)",
	fts_shard_members:
		"base TEXT NOT NULL,generation INTEGER NOT NULL,rowid INTEGER NOT NULL,partition_id INTEGER NOT NULL REFERENCES fts_shard_keys(id),PRIMARY KEY(base,generation,rowid)",
	fts_shard_dirty: "base TEXT NOT NULL,rowid INTEGER NOT NULL,PRIMARY KEY(base,rowid)",
	fts_shard_repair_partitions:
		"base TEXT NOT NULL,generation INTEGER NOT NULL,partition_id INTEGER NOT NULL,PRIMARY KEY(base,generation,partition_id)",
	fts_shard_repairs:
		"base TEXT PRIMARY KEY,phase TEXT NOT NULL DEFAULT 'pending',active_generation INTEGER NOT NULL DEFAULT 0,last_generation INTEGER NOT NULL DEFAULT 0,building_generation INTEGER,cursor INTEGER NOT NULL DEFAULT 0,partition_cursor INTEGER NOT NULL DEFAULT 0,job_id TEXT,source_root INTEGER",
};
export const artifacts: MigrationArtifacts = {
	tables: Object.keys(tables),
	indexes: [
		"idx_fts_shard_keys_admission",
		"idx_fts_shard_keys_agent",
		"idx_fts_shard_keys_fingerprint",
		"idx_fts_shard_keys_retired",
		"idx_fts_shard_members_partition",
		"idx_fts_shard_members_row",
	],
};
export function up(db: MigrationDb): void {
	for (const [name, definition] of Object.entries(tables)) db.exec(`CREATE TABLE IF NOT EXISTS ${name}(${definition})`);
	db.exec(
		"CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_admission ON fts_shard_keys(base,agent_id,compartment_id,embedding_compartment_id,retired_generation,generation,visibility,project,in_flight_jobs,row_count)",
	);
	db.exec("CREATE INDEX IF NOT EXISTS idx_fts_shard_members_partition ON fts_shard_members(partition_id,rowid)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_fts_shard_members_row ON fts_shard_members(base,rowid,generation)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_agent ON fts_shard_keys(base,agent_id,id)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_fingerprint ON fts_shard_keys(base,fingerprint,generation)");
	db.exec("CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_retired ON fts_shard_keys(base,retired_generation,id)");
	for (const base of [
		"memories_fts",
		"memory_hints_fts",
		"session_transcripts_fts",
		"memory_artifacts_fts",
		"entities_fts",
	])
		db.prepare("INSERT OR IGNORE INTO fts_shard_repairs(base) VALUES(?)").run(base);
}
