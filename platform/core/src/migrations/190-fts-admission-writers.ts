import type { MigrationArtifacts, MigrationDb } from "./contract";
import { installFtsAdmissionTriggers } from "../compartment-shards";
import { CLASSIFICATION_JOB_TARGET_INDEX, classificationJobTargetIndexSql } from "../read-scope";

export const artifacts: MigrationArtifacts = {
	indexes: [CLASSIFICATION_JOB_TARGET_INDEX, "idx_fts_shard_pending_rows_agent"],
};
export function up(db: MigrationDb): void {
	const columns = new Set(
		db
			.prepare("PRAGMA table_info(org_jobs)")
			.all()
			.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
	);
	if (columns.has("kind") && columns.has("params_json")) db.exec(classificationJobTargetIndexSql());
	if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='fts_shard_pending_rows'").get())
		db.exec(
			"CREATE INDEX IF NOT EXISTS idx_fts_shard_pending_rows_agent ON fts_shard_pending_rows(base,agent_id,rowid)",
		);
	installFtsAdmissionTriggers(db);
}
