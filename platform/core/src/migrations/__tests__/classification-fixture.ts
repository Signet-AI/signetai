import type { MigrationDb } from "../contract";
import { organizationSchema } from "../organization-schema";
import { COMPARTMENT_TABLES, installEvidencePurgeLifecycle, installWriteGuards } from "../../organization-guards";

export function classificationSchema(db: MigrationDb): void {
	const metadata = new Set([
		"classifications",
		"classification_audience",
		"classification_appliers",
		"classification_assignments",
		"classification_access_version",
		"compartments",
		"compartment_members",
		"evidence_citations",
	]);
	for (const type of ["table", "index"])
		for (const object of organizationSchema) {
			if (object.type !== type || !metadata.has(object.tbl_name)) continue;
			if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(object.name)) db.exec(object.sql);
		}
	for (const table of COMPARTMENT_TABLES) {
		const columns = db.prepare(`PRAGMA table_info(${table})`).all();
		if (!columns.length || columns.some((row) => row.name === "compartment_id")) continue;
		db.exec(`ALTER TABLE ${table} ADD COLUMN compartment_id INTEGER REFERENCES compartments(id)`);
	}
	installWriteGuards(db);
	installEvidencePurgeLifecycle(db);
}
