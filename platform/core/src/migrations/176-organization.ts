import { initializeFtsPartitionRepairs, installFtsAdmissionTriggers } from "../compartment-shards";
import { backfillEvidenceCitations, installEvidencePurgeLifecycle, installWriteGuards } from "../organization-guards";
import type { MigrationDb } from "./contract";
import {
	backfillColdProvenance,
	backfillCredentialAuthority,
	backfillDreamingAliases,
	backfillDreamingChildren,
	backfillImportRegistry,
	backfillMessages,
	migrateMemoryHeadCitationKeys,
} from "./organization-backfill";
import { repairLegacyChildScope } from "./organization-child-scope";
import { installOrganizationHeadFences, installPersonIdentityOwner, seedEveryoneTeam } from "./organization-identity";
import { organizationSchema } from "./organization-schema";

export { artifacts } from "./organization-artifacts";

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const normalize = (sql: string): string => sql.replace(/\s+/g, " ").trim();

function installTables(db: MigrationDb): void {
	for (const object of organizationSchema) {
		if (object.type !== "table") continue;
		const existing = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(object.name)?.sql;
		if (typeof existing === "string" && normalize(existing) === object.sql) continue;
		if (typeof existing !== "string") {
			db.exec(object.sql);
			continue;
		}
		const columns = db
			.prepare(`PRAGMA table_info(${quote(object.name)})`)
			.all()
			.flatMap((row) => (typeof row.name === "string" ? [row.name] : []));
		const rowid = !/WITHOUT\s+ROWID/i.test(existing);
		db.exec(
			`CREATE TEMP TABLE organization_upgrade AS SELECT ${rowid ? "rowid AS __rowid__," : ""}* FROM ${quote(object.name)}; DROP TABLE ${quote(object.name)}`,
		);
		db.exec(object.sql);
		const target = new Set(
			db
				.prepare(`PRAGMA table_info(${quote(object.name)})`)
				.all()
				.map((row) => row.name),
		);
		const shared = columns.filter((column) => target.has(column));
		if (shared.length !== columns.length)
			throw new Error(`Organization upgrade cannot discard columns from ${object.name}`);
		const identity = object.name === "memory_head_entries" && !columns.includes("id");
		const extra = identity ? ",id" : "";
		const value = identity ? ",lower(hex(randomblob(16)))" : "";
		const fields = shared.map(quote).join(",");
		db.exec(
			`INSERT INTO ${quote(object.name)}(${rowid ? "rowid," : ""}${fields}${extra}) SELECT ${rowid ? "__rowid__," : ""}${fields}${value} FROM organization_upgrade; DROP TABLE organization_upgrade`,
		);
	}
}

function seed(db: MigrationDb): void {
	db.exec(
		"INSERT OR IGNORE INTO organization(id) VALUES(1); INSERT OR IGNORE INTO classification_access_version(id,version) VALUES(1,1)",
	);
	seedEveryoneTeam(db);
	db.exec(
		"UPDATE hook_transcript_heads SET ever_finalized=1 WHERE closed=1 OR EXISTS(SELECT 1 FROM session_transcripts t WHERE t.agent_id=hook_transcript_heads.agent_id AND t.session_key=hook_transcript_heads.session_key AND t.completed_at IS NOT NULL)",
	);
	for (const [projection, store] of [
		["vec_embeddings", "embeddings"],
		["vec_embeddings_staging", "embeddings_staging"],
	] as const) {
		const populated = db.prepare(`SELECT 1 FROM ${store} LIMIT 1`).get();
		db.prepare("INSERT OR IGNORE INTO vector_shard_repairs(projection,store,phase,source_root) VALUES(?,?,?,?)").run(
			projection,
			store,
			populated ? "pending" : "ready",
			db.prepare("SELECT rootpage FROM sqlite_master WHERE name=?").get(store)?.rootpage ?? null,
		);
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

function backfill(db: MigrationDb): void {
	db.exec(`UPDATE api_keys SET legacy=1;
		UPDATE session_checkpoints SET agent_id=(SELECT MIN(agent_id) FROM (SELECT session_key,agent_id FROM session_transcripts WHERE agent_id IS NOT NULL UNION SELECT session_key,agent_id FROM session_claims WHERE agent_id IS NOT NULL) owners WHERE owners.session_key=session_checkpoints.session_key HAVING COUNT(DISTINCT agent_id)=1);
		UPDATE memory_head_revisions SET is_current=CASE WHEN revision=(SELECT MAX(revision) FROM memory_head_revisions latest WHERE latest.agent_id=memory_head_revisions.agent_id AND latest.compartment_id IS memory_head_revisions.compartment_id) THEN 1 ELSE 0 END;
		UPDATE memory_head_revision_entries SET pass_id=(SELECT pass_id FROM memory_head_revisions r WHERE r.agent_id=memory_head_revision_entries.agent_id AND r.revision=memory_head_revision_entries.revision AND r.compartment_id IS memory_head_revision_entries.compartment_id),revision_id=(SELECT id FROM memory_head_revisions r WHERE r.agent_id=memory_head_revision_entries.agent_id AND r.revision=memory_head_revision_entries.revision AND r.compartment_id IS memory_head_revision_entries.compartment_id);
	`);
	backfillEvidenceCitations(db);
	backfillMessages(db);
	migrateMemoryHeadCitationKeys(db);
	backfillDreamingAliases(db);
	backfillDreamingChildren(db);
	repairLegacyChildScope(db);
	backfillCredentialAuthority(db);
	backfillImportRegistry(db);
	backfillColdProvenance(db);
}

function installObjects(db: MigrationDb, type: "index" | "view" | "trigger"): void {
	for (const object of organizationSchema) {
		if (object.type !== type) continue;
		const existing = db
			.prepare("SELECT sql FROM sqlite_master WHERE type=? AND name=?")
			.get(object.type, object.name)?.sql;
		if (typeof existing === "string" && normalize(existing) === object.sql) continue;
		if (existing) db.exec(`DROP ${object.type} ${quote(object.name)}`);
		db.exec(object.sql);
	}
}

export function up(db: MigrationDb): void {
	if (db.prepare("PRAGMA foreign_keys").get()?.foreign_keys === 1)
		throw new Error("Organization migration requires foreign keys disabled before its transaction");
	const upgrading = !db.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name='compartment_id'").get();
	const triggers = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all();
	const indexes = db
		.prepare(
			"SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL AND name<>'idx_embeddings_content_hash_unique'",
		)
		.all();
	for (const trigger of triggers) if (typeof trigger.name === "string") db.exec(`DROP TRIGGER ${quote(trigger.name)}`);
	installTables(db);
	installObjects(db, "index");
	for (const object of indexes)
		if (typeof object.sql === "string" && !db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(object.name))
			db.exec(object.sql);
	seed(db);
	if (upgrading) backfill(db);
	installObjects(db, "view");
	installObjects(db, "trigger");
	installPersonIdentityOwner(db);
	installOrganizationHeadFences(db);
	installWriteGuards(db);
	installEvidencePurgeLifecycle(db);
	installFtsAdmissionTriggers(db);
	initializeFtsPartitionRepairs(db);
	for (const object of triggers)
		if (typeof object.sql === "string" && !db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(object.name))
			db.exec(object.sql);
}
