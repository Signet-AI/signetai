import { createHash } from "node:crypto";
import type { MigrationDb } from "./contract";

const projections =
	/^(?:memories_fts|memory_hints_fts|session_transcripts_fts|memory_artifacts_fts|entities_fts)(?:__c[1-9][0-9]*|__admission_[1-9][0-9]*)(?:_(?:data|idx|content|docsize|config|ai|ad|au))?$/;

function runtimeProjection(row: Record<string, unknown>): boolean {
	if (typeof row.tbl_name !== "string" || typeof row.name !== "string") return false;
	if (row.type === "trigger")
		return (
			projections.test(row.name) &&
			/_(?:ai|ad|au)$/.test(row.name) &&
			row.tbl_name === row.name.split("__")[0]?.replace(/_fts$/, "")
		);
	if (row.type !== "table" && row.type !== "index") return false;
	return projections.test(row.tbl_name) || /^vec_embeddings(?:_staging)?(?:$|_)/.test(row.tbl_name);
}

export function organizationSchemaMatches(db: MigrationDb): boolean {
	const rows = db
		.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name,tbl_name")
		.all()
		.filter((row) => !runtimeProjection(row))
		.map((row) => ({ ...row, sql: typeof row.sql === "string" ? row.sql.replace(/\s+/g, " ").trim() : row.sql }));
	return (
		createHash("sha256").update(JSON.stringify(rows)).digest("hex") ===
		"5c9eca8e6e2b8cc1b0bb95fb807e9f71f55f485a8b72eb2221fb897d8284372d"
	);
}
