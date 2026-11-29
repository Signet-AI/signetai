import type { MigrationArtifacts, MigrationDb } from "./contract";
import { CLASSIFICATION_JOB_TARGET_INDEX, classificationJobTargetIndexSql } from "../read-scope";

export const artifacts: MigrationArtifacts = {
	indexes: [CLASSIFICATION_JOB_TARGET_INDEX],
};
export function up(db: MigrationDb): void {
	const columns = new Set(
		db
			.prepare("PRAGMA table_info(org_jobs)")
			.all()
			.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
	);
	if (columns.has("kind") && columns.has("params_json")) db.exec(classificationJobTargetIndexSql());
}
