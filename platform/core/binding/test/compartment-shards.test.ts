import { withWritePrincipal, classifiedDestinationDenied, ClassifiedDestinationError } from "@signet/core-binding";
import { openConnection } from "@signet/core-binding";
import { expect, test } from "bun:test";
import { getLoadablePath as findSqliteVecExtension } from "sqlite-vec";

import { classificationsForWrite } from "../../src/compartment-shards";
import {
	compartmentFor,
	deleteCompartmentVectors,
	missingCompartmentVectorSql,
	ensureCompartmentShards,
	ftsShardTables,
	rebuildBaseCompartmentFts,
	syncEmbeddingCompartment,
	vecShardTables,
} from "../../src/compartment-shards";

test("write classification lookups stay bounded by their indexed targets", () => {
	const schema = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
	let indexes: readonly { sql: string }[];
	try {
		indexes = schema
			.prepare<{ sql: string }, []>(
				"SELECT sql FROM sqlite_schema WHERE name IN ('idx_pending_classification_write_scope','idx_classification_assignments_write_scope') ORDER BY name",
			)
			.all();
	} finally {
		schema.close();
	}
	expect(indexes).toHaveLength(2);
	const db = openConnection(":memory:", {
		networkFilesystem: false,
		repair: true,
		now: new Date().toISOString(),
	});
	db.exec(
		"CREATE TABLE classification_assignments(target_kind TEXT,target_id TEXT,agent_id TEXT,classification_id TEXT,PRIMARY KEY(target_kind,target_id,agent_id,classification_id)); CREATE TABLE org_jobs(id TEXT PRIMARY KEY,kind TEXT,status TEXT,params_json TEXT)",
	);
	for (const index of indexes) db.exec(index.sql);
	db.exec(
		"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent','default','default','cls_agent'),('session','session:thread','default','cls_session'),('source','vault','default','cls_source'); INSERT INTO org_jobs(id,kind,status,params_json) VALUES('pending','classify','running','{\"id\":\"cls_job\",\"target\":{\"kind\":\"session\",\"id\":\"thread\",\"agentId\":\"default\"}}')",
	);
	const input = { agentId: "default", sessionKey: "thread", sourceId: "vault:child" };
	const expected = ["cls_agent", "cls_job", "cls_session", "cls_source"];
	const populate = (start: number, end: number) => {
		db.prepare(`WITH RECURSIVE n(x) AS(SELECT ? UNION ALL SELECT x+1 FROM n WHERE x<?)
			INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) SELECT CASE WHEN x%2=0 THEN 'agent' ELSE 'session' END,'other-'||x,CASE WHEN x%2=0 THEN 'other-'||x ELSE 'default' END,'irrelevant' FROM n`).run(
			start,
			end,
		);
		db.prepare(`WITH RECURSIVE n(x) AS(SELECT ? UNION ALL SELECT x+1 FROM n WHERE x<?)
			INSERT INTO org_jobs(id,kind,status,params_json) SELECT 'other-'||x,'classify','running',json_object('id','irrelevant','target',json_object('kind','session','id','other-'||x,'agentId','default')) FROM n`).run(
			start,
			end,
		);
	};
	const cost = () => {
		for (let i = 0; i < 30; i++) classificationsForWrite(db, input);
		const before = process.cpuUsage();
		for (let i = 0; i < 300; i++) classificationsForWrite(db, input);
		const elapsed = process.cpuUsage(before);
		return elapsed.user + elapsed.system;
	};
	populate(1, 2500);
	expect(classificationsForWrite(db, input)).toEqual(expected);
	const before = cost();
	populate(2501, 100000);
	expect(classificationsForWrite(db, input)).toEqual(expected);
	expect(cost() / before).toBeLessThan(6);
	db.close();
});

test("warm vector writes touch only the previous shard without catalog work", () => {
	const db = openConnection(":memory:", {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	const extension = findSqliteVecExtension();
	if (!extension) throw new Error("sqlite-vec required");
	db.prepare("SELECT vec_version()").get();
	db.exec(
		"CREATE TABLE embeddings(id TEXT PRIMARY KEY,vector BLOB,dimensions INTEGER,compartment_id INTEGER,projection_compartment_id INTEGER);CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
	);
	for (let c = 1; c <= 12; c++)
		db.exec(
			`CREATE VIRTUAL TABLE vec_embeddings__c${c} USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)`,
		);
	db.prepare("INSERT INTO embeddings(id,vector,dimensions,compartment_id) VALUES('hot',?,3,1)").run(
		new Float32Array([1, 0, 0]),
	);
	for (let c = 3; c <= 12; c++)
		db.prepare(`INSERT INTO vec_embeddings__c${c}(id,embedding) VALUES('hot',?)`).run(new Float32Array([0, 1, 0]));
	syncEmbeddingCompartment(db, "embeddings", "hot");
	const move = db.prepare("UPDATE embeddings SET compartment_id=? WHERE id='hot'");
	const cost = () => {
		for (let i = 0; i < 20; i++) {
			move.run((i % 2) + 1);
			syncEmbeddingCompartment(db, "embeddings", "hot");
		}
		const before = process.cpuUsage();
		for (let i = 0; i < 300; i++) {
			move.run((i % 2) + 1);
			syncEmbeddingCompartment(db, "embeddings", "hot");
		}
		const elapsed = process.cpuUsage(before);
		return elapsed.user + elapsed.system;
	};
	const before = cost();
	for (let c = 13; c <= 1200; c++)
		db.exec(
			`CREATE TABLE vec_embeddings__c${c}(id TEXT PRIMARY KEY,embedding BLOB);INSERT INTO vec_embeddings__c${c} VALUES('hot',zeroblob(12))`,
		);
	const schemaVersion = db.prepare("PRAGMA schema_version").get();
	expect(cost() / before).toBeLessThan(6);
	expect(db.prepare("PRAGMA schema_version").get()).toEqual(schemaVersion);
	expect(db.prepare("SELECT id FROM vec_embeddings__c1").all()).toEqual([]);
	expect(db.prepare("SELECT id FROM vec_embeddings__c2").all()).toEqual([{ id: "hot" }]);
	for (let c = 3; c <= 1200; c++)
		expect(db.prepare(`SELECT id FROM vec_embeddings__c${c}`).all()).toEqual([{ id: "hot" }]);
	db.close();
});

test("shard admission intersects physical tables with the readable compartments", () => {
	const db = openConnection(":memory:", {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	db.exec(
		"CREATE TABLE memories_fts(content TEXT);CREATE TABLE memories_fts__c1(content TEXT);CREATE TABLE memories_fts__c2(content TEXT);CREATE TABLE vec_embeddings(id TEXT);CREATE TABLE vec_embeddings__c1(id TEXT);CREATE TABLE vec_embeddings__c2(id TEXT)",
	);
	expect(ftsShardTables("memories_fts", { reach: { kind: "all" }, compartments: [1, 3], projects: null }, db)).toEqual([
		"memories_fts",
		"memories_fts__c1",
	]);
	expect(vecShardTables([1, 3], db)).toEqual(["vec_embeddings", "vec_embeddings__c1"]);
	db.close();
});

test("hidden FTS and vec rows cannot change base scores, order, counts or top-k and moves roll back atomically", () => {
	const db = openConnection(":memory:", {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	const extension = findSqliteVecExtension();
	expect(extension).not.toBeNull();
	if (!extension) throw new Error("sqlite-vec required");
	db.prepare("SELECT vec_version()").get();
	db.exec(
		`CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT,compartment_id INTEGER); CREATE VIRTUAL TABLE memories_fts USING fts5(content,content='memories',content_rowid='rowid',tokenize='porter unicode61'); CREATE TABLE embeddings(id TEXT PRIMARY KEY,vector BLOB,dimensions INTEGER,compartment_id INTEGER,projection_compartment_id INTEGER); CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine); CREATE TABLE compartments(id INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT UNIQUE,created_at TEXT);CREATE TABLE compartment_members(compartment_id INTEGER,classification_id TEXT,PRIMARY KEY(compartment_id,classification_id));`,
	);
	rebuildBaseCompartmentFts(db);
	const c = compartmentFor(db, ["cls_hr"]);
	if (c === null) throw new Error("missing compartment");
	ensureCompartmentShards(db, c, 3);
	const add = (id: string, content: string, comp: number | null, vector: number[]) => {
		db.prepare("INSERT INTO memories VALUES(?,?,?)").run(id, content, comp);
		db.prepare("INSERT INTO embeddings(id,vector,dimensions,compartment_id) VALUES(?,?,3,?)").run(
			id,
			new Float32Array(vector),
			comp,
		);
		syncEmbeddingCompartment(db, "embeddings", id);
	};
	add("a", "apple apple banana", null, [1, 0, 0]);
	add("b", "apple banana", null, [0.8, 0.2, 0]);
	const fts = () =>
		JSON.stringify(
			db
				.prepare(
					"SELECT m.id,bm25(memories_fts) score FROM memories_fts JOIN memories m ON m.rowid=memories_fts.rowid WHERE memories_fts MATCH 'apple' ORDER BY score,m.id",
				)
				.all(),
		);
	const vec = () =>
		JSON.stringify(
			db
				.prepare("SELECT id,distance FROM vec_embeddings WHERE embedding MATCH ? AND k=2 ORDER BY distance")
				.all(new Float32Array([1, 0, 0])),
		);
	const counts = () =>
		JSON.stringify(
			db
				.prepare("SELECT (SELECT count(*) FROM memories_fts_docsize) fts,(SELECT count(*) FROM vec_embeddings) vec")
				.get(),
		);
	const before = [fts(), vec(), counts()];
	for (let i = 0; i < 50; i++) add(`hidden${i}`, "apple secret secret", c, [1, 0, 0]);
	db.prepare("UPDATE memories SET content='apple secret updated' WHERE id='hidden1'").run();
	expect(db.prepare(`SELECT count(*) n FROM memories_fts__c${c}_docsize`).get()).toEqual({ n: 50 });
	expect([fts(), vec(), counts()]).toEqual(before);
	expect(
		db.prepare(`SELECT count(*) n FROM memories_fts__c${c} WHERE memories_fts__c${c} MATCH 'secret'`).get(),
	).toEqual({ n: 50 });
	expect(ftsShardTables("memories_fts", { reach: { kind: "all" }, compartments: [c, c], projects: null }, db)).toEqual([
		"memories_fts",
		`memories_fts__c${c}`,
	]);
	expect(vecShardTables([c], db)).toEqual(["vec_embeddings", `vec_embeddings__c${c}`]);
	const combined = [
		...db
			.prepare("SELECT id,distance FROM vec_embeddings WHERE embedding MATCH ? AND k=1")
			.all(new Float32Array([1, 0, 0])),
		...db
			.prepare(`SELECT id,distance FROM vec_embeddings__c${c} WHERE embedding MATCH ? AND k=1`)
			.all(new Float32Array([1, 0, 0])),
	];
	expect(
		combined.some(
			(row) =>
				typeof row === "object" &&
				row !== null &&
				"id" in row &&
				typeof row.id === "string" &&
				row.id.startsWith("hidden"),
		),
	).toBe(true);
	expect(
		db
			.prepare(`SELECT count(*) n FROM embeddings e WHERE ${missingCompartmentVectorSql(db, "vec_embeddings", "e")}`)
			.get(),
	).toEqual({ n: 0 });
	db.transaction(() => {
		add("reclassified", "apple secret", null, [1, 0, 0]);
		db.prepare("UPDATE memories SET compartment_id=? WHERE id=?").run(c, "reclassified");
		db.prepare("UPDATE embeddings SET compartment_id=? WHERE id=?").run(c, "reclassified");
		syncEmbeddingCompartment(db, "embeddings", "reclassified");
	})();
	expect([fts(), vec(), counts()]).toEqual(before);
	expect(() =>
		db.transaction(() => {
			db.prepare("UPDATE memories SET compartment_id=NULL WHERE id=?").run("hidden0");
			db.prepare("UPDATE embeddings SET compartment_id=NULL WHERE id=?").run("hidden0");
			syncEmbeddingCompartment(db, "embeddings", "hidden0");
			throw new Error("crash");
		})(),
	).toThrow("crash");
	expect([fts(), vec(), counts()]).toEqual(before);
	db.transaction(() => {
		db.prepare("UPDATE memories SET compartment_id=NULL WHERE id=?").run("hidden0");
		db.prepare("UPDATE embeddings SET compartment_id=NULL WHERE id=?").run("hidden0");
		syncEmbeddingCompartment(db, "embeddings", "hidden0");
	})();
	expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'secret'").get()).toEqual({ n: 1 });
	expect(db.prepare(`SELECT count(*) n FROM vec_embeddings__c${c} WHERE id='hidden0'`).get()).toEqual({ n: 0 });
	const removed = [...Array.from({ length: 49 }, (_, i) => `hidden${i + 1}`), "reclassified"];
	deleteCompartmentVectors(db, removed);
	db.prepare("DELETE FROM memories WHERE compartment_id=?").run(c);
	db.prepare("DELETE FROM embeddings WHERE compartment_id=?").run(c);
	expect(db.prepare(`SELECT count(*) n FROM memories_fts__c${c}_docsize`).get()).toEqual({ n: 0 });
	expect(db.prepare(`SELECT count(*) n FROM vec_embeddings__c${c}`).get()).toEqual({ n: 0 });
	db.close();
});
test("native classification lookups preserve absent, anonymous and authenticated principals across packages", () => {
	const db = openConnection(":memory:", { networkFilesystem: false, repair: true, now: new Date().toISOString() });
	try {
		db.exec(
			"CREATE TABLE classification_assignments(target_kind TEXT,target_id TEXT,agent_id TEXT,classification_id TEXT); CREATE TABLE classification_audience(classification_id TEXT,principal_kind TEXT,principal_id TEXT); CREATE TABLE group_members(group_id TEXT,user_id TEXT); INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent','alice','alice','cls_secret'); INSERT INTO classification_audience VALUES('cls_secret','user','alice')",
		);
		const lookup = () => classificationsForWrite(db, { agentId: "alice", sourceId: undefined, memoryId: undefined });
		expect(withWritePrincipal(undefined, lookup)).toEqual(["cls_secret"]);
		for (const userId of [null, "bob"])
			withWritePrincipal({ userId }, () => {
				expect(lookup).toThrow(ClassifiedDestinationError);
				expect(classifiedDestinationDenied()).toBe(true);
			});
		withWritePrincipal({ userId: "alice" }, () => {
			expect(lookup()).toEqual(["cls_secret"]);
			expect(classifiedDestinationDenied()).toBe(false);
		});
	} finally {
		db.close();
	}
});
