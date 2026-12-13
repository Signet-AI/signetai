import { open, type CoreHandle, type Connection } from "@signet/core-binding";
const handles = new WeakMap<Connection, CoreHandle>();
export function classificationFixtureCore(db: Connection): CoreHandle {
	const handle = handles.get(db);
	if (!handle) throw new Error("Missing classification core fixture");
	return handle;
}
import { repairVectorAdmissionStepInTx } from "@signet/core";

export function classificationFixture(path = ":memory:") {
	const handle = open(path, {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	const db = handle.connection();
	handles.set(db, handle);
	if (path !== ":memory:") db.exec("PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL");
	db.migrate({ now: new Date().toISOString(), targetVersion: 176 });
	db.exec(
		"INSERT INTO users(id,username,display_name,role) VALUES('alice','alice','Alice','member'),('bob','bob','Bob','member'),('carol','carol','Carol','member')",
	);
	db.migrate({ now: new Date().toISOString(), targetVersion: 177 });
	db.exec("DROP TABLE IF EXISTS vec_embeddings");
	db.exec(
		`INSERT INTO memories(id,type,content,agent_id,author_user_id,created_at,updated_at) VALUES('m','fact','private secret','default','alice','now','now'); INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('e','E','e','concept','default','now','now'); INSERT INTO evidence_citations VALUES('entity','e','default','memory','m');`,
	);
	return db;
}
export function currentClassificationFixture(db = classificationFixture()) {
	db.migrate({ now: new Date().toISOString() });
	for (const [base, store] of [
		["vec_embeddings", "embeddings"],
		["vec_embeddings_staging", "embeddings_staging"],
	] as const) {
		let phase = "pending";
		for (let turn = 0; turn < 10 && phase !== "ready" && phase !== "unavailable"; turn++)
			phase = db.transaction(() => repairVectorAdmissionStepInTx(db, base, store))().phase;
		if (phase !== "ready" && phase !== "unavailable")
			throw new Error("classification fixture vector projection not ready");
	}
	return db;
}
