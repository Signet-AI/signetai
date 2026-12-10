import { normalizeSchemaRows, createMigrationDb, migrationAt, runMigrations } from "./fixture.ts";
import type { Connection as Database } from "@signet/core-binding";
import { expect, test } from "bun:test";

const classifications = migrationAt(177);
const leases = migrationAt(179);
const authority = migrationAt(184);

for (const [version, seed] of [
	[
		177,
		"INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at,proposal_evidence) VALUES(? ,?,'project','default','now','now','[\"memory:evidence\"]')",
	],
	[
		179,
		"INSERT INTO memory_history(id,memory_id,event,changed_by,reason,created_at) VALUES(?,'evidence','created','test','test','now')",
	],
	[
		185,
		"INSERT INTO memory_artifacts(agent_id,source_id,source_kind,source_external_id,source_path,source_sha256,session_id,session_token,captured_at,updated_at) VALUES('default',?,'source_import_text',printf('%064d',1),?,'hash','unbound','unbound','now','now')",
	],
] as const) {
	test(`migration ${version} bounds materialized reads while retaining every backfilled row`, () => {
		const db = createMigrationDb(":memory:");
		try {
			db.migrate({ targetVersion: version - 1, now: new Date().toISOString() });
			db.exec(
				"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES('evidence','default','Evidence','now','now')",
			);
			const insert = db.prepare(seed);
			db.transaction(() => {
				for (let i = 0; i < 513; i++) {
					if (version === 179) insert.run(`row${i}`);
					else if (version === 177) insert.run(`row${i}`, `Row ${i}`);
					else insert.run(`source${i}`, `path${i}`);
				}
			})();
			const completed: number[] = [];
			const materialized: (number | undefined)[] = [];
			db.migrate({ targetVersion: version, now: new Date().toISOString() }, (event) => {
				if (event.phase === "complete") {
					completed.push(event.version);
					materialized.push(event.maxQueryRows);
				}
			});
			expect(completed).toContain(version);
			expect(materialized).toHaveLength(1);
			expect(materialized[0]).toBeGreaterThan(0);
			expect(materialized[0]).toBeLessThanOrEqual(256);
			const table =
				version === 177 ? "evidence_citations" : version === 179 ? "memory_history" : "import_content_registry";
			expect(db.query(`SELECT COUNT(*) n FROM ${table}`).get()).toEqual({ n: 513 });
		} finally {
			db.close();
		}
	});
}

test("alias creator backfills retain identity-specific labels across a populated corpus", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 178, now: new Date().toISOString() });
		db.exec(`INSERT INTO classifications(id,name) VALUES('cls_alias','Alias');
            INSERT INTO compartments(id,key) VALUES(17,'cls_alias');INSERT INTO compartment_members VALUES(17,'cls_alias');
            INSERT INTO memories(id,agent_id,content,compartment_id,created_at,updated_at) VALUES('alias-source','default','Evidence',17,'now','now');
            INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('parent','Parent','parent','project','default','now','now');
            WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<512)
            INSERT INTO ontology_proposals(id,agent_id,operation,payload,evidence,status,result,created_by,created_at,updated_at,compartment_id)
            SELECT 'creator'||i,'default','create_entity_alias','{}',json_array(json_object('source_ref','memory:alias-source','quote','Evidence')),'applied',json_object('aliasId','alias'||i),'dreaming','now','now',17 FROM n;
            WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<512)
            INSERT INTO entity_aliases(id,entity_id,alias,canonical_alias,agent_id,created_at,updated_at)
            SELECT 'alias'||i,'parent','Alias '||i,'alias '||i,'default','now','now' FROM n;`);
		leases(db);
		expect(
			db.query("SELECT COUNT(*) n FROM entity_aliases WHERE agent_id='default' AND compartment_id=17").get(),
		).toEqual({ n: 513 });
		expect(db.query("SELECT compartment_id FROM entities WHERE id='parent'").get()).toEqual({ compartment_id: null });
		expect(
			db
				.query(
					"SELECT COUNT(*) n FROM evidence_citations WHERE derived_kind='alias' AND evidence_kind='memory' AND evidence_id='alias-source'",
				)
				.get(),
		).toEqual({ n: 513 });
	} finally {
		db.close();
	}
});

test("credential ancestry backfills retain target and user boundaries in crowded audit history", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 183, now: new Date().toISOString() });
		db.exec(`INSERT INTO api_keys(id,prefix,name,key_hash,user_id,created_at,expires_at) VALUES('foreign','foreign','fixture','fixture','bob','now','2026-01-01');
            WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<512)
            INSERT INTO api_keys(id,prefix,name,key_hash,user_id,created_at,expires_at)
            SELECT 'parent'||i,'parent'||i,'fixture','fixture','alice','now','2026-12-10' FROM n;
            WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<512)
            INSERT INTO api_keys(id,prefix,name,key_hash,user_id,created_at,expires_at)
            SELECT 'child'||i,'child'||i,'fixture','fixture','alice','now','2027-01-01' FROM n;
            WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<512)
            INSERT INTO audit_events(id,at,actor_credential,action,target_id,outcome)
            SELECT 'foreign-event'||i,'2024-01-01','api_key:foreign','key.created','child'||i,'ok' FROM n;
            WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<512)
            INSERT INTO audit_events(id,at,actor_credential,action,target_id,outcome)
            SELECT 'own-event'||i,'2025-01-01','api_key:parent'||i,'key.created','child'||i,'ok' FROM n;`);
		authority(db);
		expect(
			db
				.query(
					"SELECT COUNT(*) n FROM api_keys c JOIN api_keys p ON p.id=c.parent_key_id WHERE c.id='child'||substr(p.id,7) AND c.user_id=p.user_id AND c.expires_at='2026-12-10'",
				)
				.get(),
		).toEqual({ n: 513 });
		expect(db.query("SELECT id FROM api_keys WHERE parent_key_id='foreign'").all()).toEqual([]);
	} finally {
		db.close();
	}
});

test("legacy artifact citations choose the latest same-agent reference without unrelated evidence", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 176, now: new Date().toISOString() });
		db.exec(`INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at,proposal_evidence) VALUES('lookup-entity','Lookup','project','default','now','now','[{"source_id":"lookup-ref"}]');
            INSERT INTO memory_artifacts(agent_id,source_path,source_kind,source_sha256,session_id,session_token,source_node_id,captured_at,updated_at)
            VALUES('default','lookup/old','file','hash','unbound','unbound','lookup-ref','2025-01-01','now'),('default','lookup/path','file','hash','unbound','unbound','lookup-ref','2026-01-01','now'),('other','foreign/path','file','hash','unbound','unbound','lookup-ref','2027-01-01','now');
            WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<512)
            INSERT INTO memory_artifacts(agent_id,source_path,source_kind,source_sha256,session_id,session_token,source_node_id,captured_at,updated_at)
            SELECT 'default','noise/'||i,'file','hash','unbound','unbound','noise'||i,'2028-01-01','now' FROM n;`);
		classifications(db);
		expect(
			db.query("SELECT evidence_kind,evidence_id FROM evidence_citations WHERE derived_id='lookup-entity'").all(),
		).toEqual([{ evidence_kind: "artifact", evidence_id: "lookup/path" }]);
	} finally {
		db.close();
	}
});

test("v175 upgrades match a fresh schema after repairing every unshipped migration", () => {
	const db = createMigrationDb(":memory:");
	const fresh = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 175, now: new Date().toISOString() });
		runMigrations(db);
		runMigrations(fresh);
		const schema = (db: Database) =>
			normalizeSchemaRows(
				db
					.query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
					.all(),
			);
		expect(schema(db)).toEqual(schema(fresh));
		for (let version = 176; version <= 186; version++) {
			db.prepare("DELETE FROM schema_migrations WHERE version=?").run(version);
			runMigrations(db);
			expect(schema(db)).toEqual(schema(fresh));
		}
	} finally {
		db.close();
		fresh.close();
	}
});
