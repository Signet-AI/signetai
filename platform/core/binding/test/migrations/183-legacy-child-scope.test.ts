import { createMigrationDb, migrationArtifacts, migrationAt } from "./fixture.ts";
import { migrate, type Connection } from "@signet/core-binding";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const artifacts = migrationArtifacts(183);
const up = migrationAt(183);
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { repairFixture } from "./__tests__/legacy-child-scope-fixture";
import { expect, test } from "bun:test";

import { MIGRATIONS, runMigrations } from "./fixture.ts";

function allowLegacyRows(db: Connection, table: string): void {
	for (const trigger of db
		.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name=?")
		.all(table))
		db.exec(`DROP TRIGGER "${trigger.name.replaceAll('"', '""')}"`);
}

test("legacy embedding repair retains every unresolved row across bounded progress", () => {
	const db = repairFixture(512);
	const operations: number[] = [];
	try {
		db.migrate({ targetVersion: 183, now: new Date().toISOString() }, (event) => {
			if (event.version === 183) operations.push(event.completedOperations);
		});
		expect(operations.length).toBeGreaterThan(0);
		expect(
			db
				.query("SELECT examined,repaired,unresolved FROM legacy_child_scope_repairs WHERE table_name='embeddings'")
				.get(),
		).toEqual({ examined: 512, repaired: 0, unresolved: 512 });
		expect(
			db.query("SELECT count(*) n FROM embeddings WHERE agent_id IS NULL AND compartment_id IS NULL").get(),
		).toEqual({ n: 512 });
	} finally {
		db.close();
	}
});

test("doubling legacy embeddings costs at most 2.5 times the repair time", () => {
	const child = Bun.spawnSync({
		cmd: [process.execPath, fileURLToPath(new URL("./__tests__/legacy-child-scope-fixture.ts", import.meta.url))],
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(child.exitCode, child.stderr.toString()).toBe(0);
	const measured: unknown = JSON.parse(child.stdout.toString());
	assert(measured !== null && typeof measured === "object");
	assert("small" in measured && typeof measured.small === "number" && measured.small > 0);
	assert("large" in measured && typeof measured.large === "number" && measured.large > 0);
	expect(measured.large / measured.small).toBeLessThanOrEqual(2.5);
});

test("legacy vectors retain all parent-owned recall candidates after upgrade", () => {
	const root = mkdtempSync(join(tmpdir(), "legacy-vector-upgrade-"));
	const path = join(root, "fixture.db");
	let db = createMigrationDb(path);
	try {
		db.migrate({ targetVersion: 175, now: new Date().toISOString() });
		const memory = db.prepare(
			"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES(?,?,?,'now','now')",
		);
		const embedding = db.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at) VALUES(?,?,?,3,'memory',?,'fixture','now')",
		);
		db.exec("BEGIN");
		for (let index = 0; index < 6020; index++) {
			const id = `legacy-${index}`;
			memory.run(id, index % 2 === 0 ? "default" : "other", "Legacy evidence");
			embedding.run(id, id, new Float32Array([1, 0, 0]), id);
		}
		embedding.run("orphan", "orphan", new Float32Array([1, 0, 0]), "missing");
		db.exec("COMMIT");
		runMigrations(db);
		expect(
			db
				.query(
					"SELECT COUNT(*) AS n FROM embeddings e JOIN memories m ON m.id=e.source_id WHERE e.agent_id=m.agent_id AND e.compartment_id IS m.compartment_id",
				)
				.get(),
		).toEqual({ n: 6020 });
		expect(db.query("SELECT agent_id FROM embeddings WHERE id='orphan'").get()).toEqual({ agent_id: null });
		const migration = MIGRATIONS.find((entry) => entry.version === 183);
		if (!migration) throw new Error("Migration 183 missing");
		db.prepare("DELETE FROM schema_migrations WHERE version=?").run(migration.version);
		db.close();
		migrate(path, { networkFilesystem: false, targetVersion: migration.version, now: new Date().toISOString() });
		db = createMigrationDb(path, { readonly: true });
		expect(db.query("SELECT unresolved FROM legacy_child_scope_repairs WHERE table_name='embeddings'").get()).toEqual({
			unresolved: 1,
		});
		expect(db.query("SELECT COUNT(*) AS n FROM embeddings WHERE agent_id IS NOT NULL").get()).toEqual({ n: 6020 });
	} finally {
		db.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("partial checkpoint upgrades require one authoritative session owner", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 182, now: new Date().toISOString() });
		allowLegacyRows(db, "session_checkpoints");

		db.exec(`INSERT INTO session_transcripts(session_key,agent_id,compartment_id,content,created_at) VALUES('one','owner',NULL,'one','now'),('mixed','owner',NULL,'mixed','now');
            INSERT INTO session_claims(session_key,agent_id,claimed_at,expires_at) VALUES('one','owner','now','later'),('mixed','other','now','later');
            INSERT INTO session_checkpoints(id,session_key,harness,trigger,digest,prompt_count,created_at,agent_id,compartment_id) VALUES('valid','one','test','test','valid',0,'now',NULL,NULL),('ambiguous','mixed','test','test','mixed',0,'now',NULL,NULL),('orphan','absent','test','test','orphan',0,'now',NULL,NULL);`);
		up(db);
		expect(db.query("SELECT id,agent_id FROM session_checkpoints ORDER BY id").all()).toEqual([
			{ id: "ambiguous", agent_id: null },
			{ id: "orphan", agent_id: null },
			{ id: "valid", agent_id: "owner" },
		]);
		expect(
			db.query("SELECT unresolved FROM legacy_child_scope_repairs WHERE table_name='session_checkpoints'").get(),
		).toEqual({ unresolved: 2 });
	} finally {
		db.close();
	}
});

test("phantom membership repair precedes legacy child scope repair", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 182, now: new Date().toISOString() });
		db.exec(`INSERT INTO classifications(id,name) VALUES('cls_private','Private');
            INSERT INTO compartments(id,key) VALUES(7,'cls_private');INSERT INTO compartment_members(compartment_id,classification_id) VALUES(7,'cls_private');
            INSERT INTO memories(id,content,created_at,updated_at,agent_id,compartment_id) VALUES('private','private','now','now','owner',7);
            INSERT INTO memory_history(id,memory_id,event,changed_by,agent_id,compartment_id,created_at) VALUES('history','private','created','fixture',NULL,NULL,'now');
            DROP TABLE compartment_members;`);
		expect(() => up(db)).not.toThrow();
		expect(db.query("SELECT compartment_id,classification_id FROM compartment_members").all()).toEqual([]);
		expect(db.query("SELECT agent_id,compartment_id FROM memories WHERE id='private'").get()).toEqual({
			agent_id: "owner",
			compartment_id: 7,
		});
		expect(db.query("SELECT agent_id,compartment_id FROM memory_history").get()).toEqual({
			agent_id: "owner",
			compartment_id: null,
		});
		expect(
			db
				.query("SELECT examined,repaired,unresolved FROM legacy_child_scope_repairs WHERE table_name='memory_history'")
				.get(),
		).toEqual({ examined: 1, repaired: 1, unresolved: 0 });
	} finally {
		db.close();
	}
});

test("empty and partial legacy schemas are restart safe", () => {
	const db = createMigrationDb(":memory:");
	try {
		up(db);
		up(db);
		for (const table of artifacts.tables ?? [])
			expect(db.query("SELECT name FROM sqlite_master WHERE name=?").get(table)).toEqual({ name: table });
		const partial = createMigrationDb(":memory:");
		try {
			partial.migrate({ targetVersion: 175, now: new Date().toISOString() });
			up(partial);
			up(partial);
			expect(
				partial
					.query(
						"SELECT COALESCE(SUM(examined),0) AS examined,COALESCE(SUM(unresolved),0) AS unresolved FROM legacy_child_scope_repairs",
					)
					.get(),
			).toEqual({ examined: 0, unresolved: 0 });
		} finally {
			partial.close();
		}
	} finally {
		db.close();
	}
});

test("child repairs union parent labels and leave missing or conflicting ownership unresolved", () => {
	const db = createMigrationDb(":memory:");
	try {
		db.migrate({ targetVersion: 182, now: new Date().toISOString() });
		allowLegacyRows(db, "memory_entity_mentions");
		allowLegacyRows(db, "embeddings");

		db.exec(`INSERT INTO classifications(id,name) VALUES('cls_private','Private');
            INSERT INTO compartments(id,key,created_at) VALUES(7,'cls_private','now'); INSERT INTO compartment_members(compartment_id,classification_id) VALUES(7,'cls_private');
            INSERT INTO memories(id,content,created_at,updated_at,agent_id,compartment_id) VALUES('private','Private','now','now','owner',7),('public','Public','now','now','owner',NULL);
            INSERT INTO entities(id,name,entity_type,created_at,updated_at,agent_id,compartment_id) VALUES('same','Same','concept','now','now','owner',NULL),('foreign','Foreign','concept','now','now','other',NULL);
            INSERT INTO memory_entity_mentions(memory_id,entity_id,agent_id,compartment_id) VALUES('private','same',NULL,NULL),('public','foreign',NULL,NULL),('missing','same',NULL,NULL);
            INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,compartment_id,vector,dimensions,projection_compartment_id,chunk_text,created_at) VALUES('vector','vector','private','memory',NULL,NULL,zeroblob(12),3,NULL,'fixture','now');
            DROP TABLE vec_embeddings; CREATE TABLE vec_embeddings(id TEXT PRIMARY KEY,embedding BLOB); INSERT INTO vec_embeddings VALUES('vector',zeroblob(12));`);
		up(db);
		up(db);
		expect(db.query("SELECT agent_id,compartment_id FROM memory_entity_mentions ORDER BY rowid").all()).toEqual([
			{ agent_id: "owner", compartment_id: 7 },
			{ agent_id: null, compartment_id: null },
			{ agent_id: null, compartment_id: null },
		]);
		expect(
			db
				.query("SELECT unresolved,repaired FROM legacy_child_scope_repairs WHERE table_name='memory_entity_mentions'")
				.get(),
		).toEqual({ unresolved: 2, repaired: 1 });
		expect(db.query("SELECT agent_id,compartment_id,projection_compartment_id FROM embeddings").get()).toEqual({
			agent_id: "owner",
			compartment_id: 7,
			projection_compartment_id: 7,
		});
		expect(db.query("SELECT COUNT(*) AS n FROM vec_embeddings").get()).toEqual({ n: 0 });
		expect(db.query("SELECT id FROM vec_embeddings__c7").all()).toEqual([{ id: "vector" }]);
	} finally {
		db.close();
	}
});
