import { initializeFtsPartitionRepairs, installFtsAdmissionTriggers } from "../../compartment-shards";
import { classificationJobTargetIndexSql } from "../../read-scope";
import type { MigrationDb } from "../contract";
import { organizationSchema } from "../organization-schema";

export function ftsFixture(db: MigrationDb): void {
	for (const type of ["table", "index", "trigger"])
		for (const object of organizationSchema) {
			if (object.type !== type || !object.tbl_name.startsWith("fts_")) continue;
			if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(object.name)) db.exec(object.sql);
		}
	for (const base of [
		"memories_fts",
		"memory_hints_fts",
		"session_transcripts_fts",
		"memory_artifacts_fts",
		"entities_fts",
	])
		db.prepare("INSERT OR IGNORE INTO fts_shard_repairs(base) VALUES(?)").run(base);
}

export function ftsPartitionFixture(db: MigrationDb): void {
	ftsFixture(db);
	initializeFtsPartitionRepairs(db);
}

export function ftsWritersFixture(db: MigrationDb): void {
	const columns = new Set(
		db
			.prepare("PRAGMA table_info(org_jobs)")
			.all()
			.map((row) => row.name),
	);
	if (columns.has("kind") && columns.has("params_json")) db.exec(classificationJobTargetIndexSql());
	installFtsAdmissionTriggers(db);
}
