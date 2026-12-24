import {
	migrate,
	openConnection,
	initializeFtsPartitionRepairs as partitionRepair,
	type Connection as Database,
} from "@signet/core-binding";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import {
	admittedFtsShardTables,
	withFtsAdmissionWrites,
	beginFtsAdmissionRepairInTx,
	stepFtsAdmissionRepairInTx,
	publishFtsAdmissionRepairInTx,
	prepareFtsAdmissionFenceInTx,
	publishFtsAdmissionFenceInTx,
	repairFtsAdmissionStepInTx,
	hasPendingFtsAdmissionRepair,
	FTS_BASES,
	installCompartmentFts,
	cancelFtsAdmissionFenceInTx,
} from "../../src/compartment-shards";

import type { FtsBase } from "../../src/compartment-shards";
import type { ReadScope } from "../../src/read-scope";
import { keywordSearch } from "../../src/search";

let templateDirectory = "";
let templatePath = "";
const fixtureConnections: Database[] = [];
beforeAll(() => {
	templateDirectory = mkdtempSync(join(tmpdir(), "fts-prefix-"));
	templatePath = join(templateDirectory, "prefix.db");
	migrate(templatePath, { networkFilesystem: false, targetVersion: 190, now: new Date().toISOString() });
});
afterEach(() => {
	for (const connection of fixtureConnections.splice(0)) connection.close();
});
afterAll(() => rmSync(templateDirectory, { recursive: true, force: true }));

function fixture(path = ":memory:", drain = true) {
	if (path !== ":memory:" && !existsSync(path)) copyFileSync(templatePath, path);
	const raw = openConnection(path, {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	fixtureConnections.push(raw);
	if (path === ":memory:") raw.migrate({ targetVersion: 190, now: new Date().toISOString() });
	raw.exec(
		"DELETE FROM agents; INSERT INTO agents(id,created_at,updated_at) VALUES('alice','fixture','fixture'),('bob','fixture','fixture')",
	);
	installCompartmentFts(raw, "memories_fts", null);
	const db = withFtsAdmissionWrites(raw);
	for (const base of drain ? FTS_BASES : []) {
		let ready = false;
		for (let turn = 0; turn < 10 && !ready; turn++) ready = repairFtsAdmissionStepInTx(raw, base).phase === "ready";
		if (!ready) throw new Error("FTS fixture repair did not finish");
	}
	return { raw, db };
}
const scope: ReadScope = {
	organizationMode: true,
	reach: { kind: "own", agentId: "alice" },
	compartments: [],
	projects: null,
	inFlightUserId: "alice-user",
};

for (const base of FTS_BASES)
	test(`${base} keeps native BM25, snippets, and order independent of hidden agents`, () => {
		const { raw, db } = fixture();
		try {
			const insert = (id: string, body: string, agent: string) => {
				if (base === "memories_fts")
					db.prepare(
						"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,?,'global','2026-12-09','2026-12-09') ON CONFLICT(id) DO UPDATE SET content=excluded.content",
					).run(id, body, agent);
				if (base === "memory_hints_fts") {
					db.prepare(
						"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,'anchor',?,'global','2026-12-09','2026-12-09') ON CONFLICT(id) DO NOTHING",
					).run(`parent-${id}`, agent);
					db.prepare(
						"INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET hint=excluded.hint",
					).run(id, `parent-${id}`, agent, body);
				}
				if (base === "session_transcripts_fts")
					db.prepare(
						"INSERT INTO session_transcripts(session_key,agent_id,content,created_at) VALUES(?,?,?,'2026-12-09') ON CONFLICT(agent_id,session_key) DO UPDATE SET content=excluded.content",
					).run(id, agent, body);
				if (base === "memory_artifacts_fts")
					db.prepare(
						"INSERT INTO memory_artifacts(source_id,source_path,agent_id,content,source_sha256,source_kind,session_id,session_token,captured_at,updated_at) VALUES(?,?,?,?,'fixture-hash','transcript','fixture','fixture','2026-12-09','2026-12-09') ON CONFLICT(agent_id,source_path) DO UPDATE SET content=excluded.content",
					).run(id, id, agent, body);
				if (base === "entities_fts")
					db.prepare(
						"INSERT INTO entities(id,agent_id,name,canonical_name,entity_type,created_at,updated_at) VALUES(?,?,?,?,'person','2026-12-09','2026-12-09') ON CONFLICT(id) DO UPDATE SET name=excluded.name,canonical_name=excluded.canonical_name",
					).run(id, agent, body, body);
			};
			insert("V1", "temporary draft", "alice");
			insert("V1", "alpha alpha status report", "alice");
			insert("V2", "beta status report notes", "alice");
			const read = () =>
				admittedFtsShardTables(raw, base, scope).flatMap((table) =>
					raw
						.prepare<{ rowid: number; rank: number; excerpt: string }, []>(
							`SELECT rowid,bm25(${table}) rank,snippet(${table},0,'[',']','...',20) excerpt FROM ${table} WHERE ${table} MATCH 'alpha OR beta' ORDER BY rank,rowid`,
						)
						.all(),
				);
			const before = read();
			expect(before.map((row) => row.rowid)).toEqual([1, 2]);
			expect(before[0]?.excerpt).toContain("[alpha]");
			for (let i = 0; i < 300; i++) {
				insert(`H${i}`, `alpha private ${i}`, "bob");
				if (i === 2) expect(read()).toEqual(before);
			}
			expect(read()).toEqual(before);
			const source = base.slice(0, -4),
				key = base === "session_transcripts_fts" ? "session_key" : base === "memory_artifacts_fts" ? "source_id" : "id";
			const columns = raw
				.prepare<{ name: string }, []>(`PRAGMA table_info(${source})`)
				.all()
				.map((row) => row.name);
			const projectedColumns = columns
				.map((column) => {
					if (column === key || (source === "memory_artifacts" && column === "source_path")) return "'bulk-'||n.i";
					if (
						(source === "entities" && (column === "canonical_name" || column === "name")) ||
						(source === "memory_hints" && column === "hint")
					)
						return `r.${column}||' '||n.i`;
					return `r.${column}`;
				})
				.join(",");
			db.prepare(
				`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<151) INSERT INTO ${source}(${columns.join(",")}) SELECT ${projectedColumns} FROM ${source} r CROSS JOIN n WHERE r.${key}='H0'`,
			).run();
			const bodyColumn = base === "entities_fts" ? "name" : base === "memory_hints_fts" ? "hint" : "content";
			expect(
				raw
					.prepare(`SELECT count(*) n FROM ${source} WHERE ${key} LIKE 'bulk-%' AND ${bodyColumn} LIKE '%alpha%'`)
					.get(),
			).toEqual({ n: 151 });
			for (const operation of ["insert", "update", "delete"]) {
				if (operation === "update")
					db.prepare(
						`UPDATE ${source} SET ${base === "entities_fts" ? "name" : base === "memory_hints_fts" ? "hint" : "content"}=${base === "memory_hints_fts" || base === "entities_fts" ? "'beta hidden changed '||id" : "'beta hidden changed'"} WHERE ${key} LIKE 'bulk-%'`,
					).run();
				if (operation === "delete") db.prepare(`DELETE FROM ${source} WHERE ${key} LIKE 'bulk-%'`).run();
				expect(read()).toEqual(before);
				let ready = false;
				for (let turn = 0; turn < 200 && !ready; turn++) {
					const result = repairFtsAdmissionStepInTx(raw, base, 2);
					expect(result.updated).toBeLessThanOrEqual(2);
					expect(read()).toEqual(before);
					ready = result.phase === "ready";
				}
				expect(ready).toBe(true);
				expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
			}
			db.prepare(`DELETE FROM ${source} WHERE ${key}='H0'`).run();
			expect(read()).toEqual(before);
		} finally {
			raw.close();
		}
	});

function prepareAgentFence(raw: Database, job: string, agent: string): number[] {
	raw
		.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES(?,'classify-preparing','pending',?)")
		.run(job, JSON.stringify({ id: `cls-${job}`, target: { kind: "agent", id: agent, agentId: agent } }));
	const work: number[] = [];
	for (let turn = 0; turn < 100; turn++) {
		const result = prepareFtsAdmissionFenceInTx(raw, job, 100, performance.now() + 1000);
		work.push(result.updated);
		if (result.prepared) return work;
	}
	throw new Error("fence did not prepare");
}

function drainAdmission(raw: Database): void {
	for (const base of FTS_BASES) {
		let ready = false;
		for (let turn = 0; turn < 100 && !ready; turn++) ready = repairFtsAdmissionStepInTx(raw, base).phase === "ready";
		expect(ready).toBe(true);
	}
}

test("another agent's writes during a prepared fence retain unique keyword results", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A1','alpha one','alice','global','2026-12-09','2026-12-09'),('B1','alpha bob','bob','private','2026-12-09','2026-12-09')",
		).run();
		prepareAgentFence(raw, "bob-job", "bob");
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A2','alpha two','alice','global','2026-12-09','2026-12-09')",
		).run();
		db.prepare("UPDATE memories SET content='alpha one edited' WHERE id='A1'").run();
		publishFtsAdmissionFenceInTx(raw, "bob-job");
		for (const drained of [false, true]) {
			if (drained) drainAdmission(raw);
			expect(
				keywordSearch(raw, "alpha", 20, scope)
					.map((row) => row.id)
					.sort(),
			).toEqual(["A1", "A2"]);
			expect(keywordSearch(raw, "edited", 20, scope).map((row) => row.id)).toEqual(["A1"]);
			expect(
				keywordSearch(raw, "alpha", 20, { ...scope, reach: { kind: "own", agentId: "bob" } }).map((row) => row.id),
			).toEqual(["B1"]);
			expect(raw.query(duplicateMembers).all()).toEqual([]);
		}
	} finally {
		raw.close();
	}
});

test("startup duplicate scanning does not schedule work while a fence owns the base", () => {
	const { raw } = fixture();
	raw.exec("DELETE FROM fts_shard_repairs WHERE base='memories_fts:duplicate_scan'");
	const directory = mkdtempSync(join(tmpdir(), "native-fts-restart-"));
	const path = join(directory, "restart.db");
	raw.prepare("VACUUM INTO ?").run(path);
	raw.close();
	const restarted = openConnection(path, { networkFilesystem: false, repair: true, now: new Date().toISOString() });
	try {
		const db = withFtsAdmissionWrites(restarted);
		prepareAgentFence(db, "bob-job", "bob");
		expect(hasPendingFtsAdmissionRepair(db, "memories_fts")).toBe(false);
		publishFtsAdmissionFenceInTx(db, "bob-job");
		expect(hasPendingFtsAdmissionRepair(db, "memories_fts")).toBe(true);
		drainAdmission(db);
		expect(hasPendingFtsAdmissionRepair(db, "memories_fts")).toBe(false);
	} finally {
		restarted.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("opening a writer repairs duplicate live partitions persisted by an earlier owner", () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-duplicate-"));
	const path = join(dir, "index.db");
	const { raw, db } = fixture(path);
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A1','alpha alice','alice','global','2026-12-09','2026-12-09'),('B1','alpha bob','bob','private','2026-12-09','2026-12-09')",
		).run();
		const before = keywordSearch(raw, "alpha", 20, scope);
		raw.exec(
			"INSERT INTO fts_shard_keys(base,generation,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count) SELECT base,generation+1,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count FROM fts_shard_keys WHERE agent_id='alice';UPDATE fts_shard_repairs SET active_generation=active_generation+1,last_generation=last_generation+1 WHERE base='memories_fts';DELETE FROM fts_shard_repairs WHERE base='memories_fts:duplicate_scan'",
		);
		const key = raw.prepare<{ id: number }, []>("SELECT max(id) id FROM fts_shard_keys").get();
		if (!key) throw new Error("missing duplicate fixture key");
		raw.exec(
			`CREATE VIRTUAL TABLE memories_fts__admission_${key.id} USING fts5(content,tokenize='porter unicode61');INSERT INTO memories_fts__admission_${key.id}(rowid,content) SELECT rowid,content FROM memories WHERE agent_id='alice';INSERT INTO fts_shard_members SELECT base,generation,rowid,${key.id} FROM fts_shard_members WHERE partition_id IN (SELECT id FROM fts_shard_keys WHERE agent_id='alice' AND id!=${key.id})`.replace(
				"SELECT base,generation,rowid,",
				"SELECT base,generation+1,rowid,",
			),
		);
		expect(keywordSearch(raw, "alpha", 20, scope)).toHaveLength(2);
		raw.close();
		const reopened = openConnection(path, {
			networkFilesystem: false,
			repair: true,
			lock: "file",
			now: new Date().toISOString(),
		});
		try {
			const owner = withFtsAdmissionWrites(reopened);
			expect(hasPendingFtsAdmissionRepair(owner, "memories_fts")).toBe(true);
			owner.exec("BEGIN");
			expect(repairFtsAdmissionStepInTx(owner, "memories_fts", 1).updated).toBeLessThanOrEqual(1);
			owner.exec("ROLLBACK");
			drainAdmission(owner);
			expect(keywordSearch(reopened, "alpha", 20, scope)).toEqual(before);
			expect(
				reopened
					.query(
						"SELECT m.rowid FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE k.retired_generation IS NULL GROUP BY m.base,m.rowid HAVING count(*)>1",
					)
					.all(),
			).toEqual([]);
		} finally {
			reopened.close();
		}
	} finally {
		raw.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const wrapped of [false, true])
	test(`a hint written before its parent is indexed when the parent arrives with wrapped=${wrapped}`, () => {
		const { raw, db } = fixture();
		try {
			const writer = wrapped ? db : raw;
			writer
				.prepare("INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES('hint','late','alice','zebra')")
				.run();
			drainAdmission(raw);
			writer
				.prepare(
					"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('late','anchor','alice','global','2026-12-09','2026-12-09')",
				)
				.run();
			drainAdmission(raw);
			const matches = admittedFtsShardTables(raw, "memory_hints_fts", scope).flatMap((table) =>
				raw.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH 'zebra'`).all(),
			);
			expect(matches).toEqual([{ rowid: 1 }]);
		} finally {
			raw.close();
		}
	});

test("the core keyword entry point uses read-admission shards", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha alpha status report','alice','global','2026-12-09','2026-12-09'),('V2','alpha beta status report notes','alice','global','2026-12-09','2026-12-09')",
		).run();
		const before = keywordSearch(raw, "alpha", 20, scope);
		expect(before.map((row) => row.id)).toEqual(["V1", "V2"]);
		for (let i = 0; i < 3; i++)
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,'bob','private','2026-12-09','2026-12-09')",
			).run(`H${i}`, `alpha private ${i}`);
		expect(keywordSearch(raw, "alpha", 20, scope)).toEqual(before);
	} finally {
		raw.close();
	}
});

test("another agent's classification cannot split a subsequent visible keyword write", () => {
	const control = fixture(),
		changed = fixture();
	try {
		for (const { db } of [control, changed])
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha alpha status report','alice','global','2026-12-09','2026-12-09'),('V2','beta status report notes','alice','global','2026-12-09','2026-12-09'),('H','alpha private','bob','private','2026-12-09','2026-12-09')",
			).run();
		changed.raw
			.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','classify-preparing','pending',?)")
			.run(JSON.stringify({ id: "cls_hidden", target: { kind: "agent", id: "bob", agentId: "bob" } }));
		let prepared = false;
		for (let turn = 0; turn < 100 && !prepared; turn++)
			prepared = prepareFtsAdmissionFenceInTx(changed.raw, "job", 2, performance.now() + 100).prepared;
		expect(prepared).toBe(true);
		changed.raw.prepare("UPDATE org_jobs SET kind='classify' WHERE id='job'").run();
		publishFtsAdmissionFenceInTx(changed.raw, "job");
		const read = (raw: Database) =>
			admittedFtsShardTables(raw, "memories_fts", scope).flatMap((table) =>
				raw
					.prepare<{ id: string; rank: number }, []>(
						`SELECT m.id,bm25(${table}) rank FROM ${table} JOIN memories m ON m.rowid=${table}.rowid WHERE ${table} MATCH 'alpha OR beta' ORDER BY rank,m.id`,
					)
					.all(),
			);
		for (const { db } of [control, changed])
			db.prepare("UPDATE memories SET content='alpha alpha alpha alpha' WHERE id='V1'").run();
		expect(read(changed.raw)).toEqual(read(control.raw));
	} finally {
		control.raw.close();
		changed.raw.close();
	}
});

test("cancelling a prepared keyword fence removes its shadow shards and journals", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha','alice','global','2026-12-09','2026-12-09')",
		).run();
		const original = raw
			.query("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '*_fts__admission_[0-9]*' ORDER BY name")
			.all();
		raw
			.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','classify-preparing','pending',?)")
			.run(JSON.stringify({ id: "cls_hidden", target: { kind: "memory", id: "V1", agentId: "alice" } }));
		let prepared = false;
		for (let turn = 0; turn < 100 && !prepared; turn++)
			prepared = prepareFtsAdmissionFenceInTx(raw, "job", 2, performance.now() + 100).prepared;
		expect(prepared).toBe(true);
		let done = false;
		for (let turn = 0; turn < 100 && !done; turn++) done = cancelFtsAdmissionFenceInTx(raw, "job");
		expect(done).toBe(true);
		expect(
			raw
				.query(
					"SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '*_fts__admission_[0-9]*' ORDER BY name",
				)
				.all(),
		).toEqual(original);
		expect(raw.query("SELECT count(*) n FROM fts_shard_repair_partitions").get()).toEqual({ n: 0 });
		expect(admittedFtsShardTables(raw, "memories_fts", scope)).toHaveLength(1);
	} finally {
		raw.close();
	}
});

test("a resumable FTS rebuild keeps the old generation authoritative until verification", () => {
	const { raw, db } = fixture();
	try {
		const insert = db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,compartment_id,created_at,updated_at) VALUES(?,?,'alice','global',NULL,'2026-12-09','2026-12-09')",
		);
		for (let i = 0; i < 25; i++) insert.run(`row-${i}`, `alpha beta status ${i}`);
		const before = admittedFtsShardTables(raw, "memories_fts", scope);
		beginFtsAdmissionRepairInTx(raw, "memories_fts");
		let phase = "copying";
		for (let turn = 0; turn < 100 && phase !== "prepared"; turn++) {
			const result = stepFtsAdmissionRepairInTx(raw, "memories_fts", 2);
			expect(result.updated).toBeLessThanOrEqual(2);
			expect(admittedFtsShardTables(raw, "memories_fts", scope)).toEqual(before);
			phase = result.phase;
		}
		expect(phase).toBe("prepared");
		publishFtsAdmissionRepairInTx(raw, "memories_fts");
		const after = admittedFtsShardTables(raw, "memories_fts", scope);
		expect(after).not.toEqual(before);
		const matches = (tables: string[]) =>
			tables.flatMap((table) =>
				raw
					.prepare<{ rowid: number; rank: number }, []>(
						`SELECT rowid,bm25(${table}) rank FROM ${table} WHERE ${table} MATCH 'alpha OR beta' ORDER BY rank,rowid`,
					)
					.all(),
			);
		expect(matches(after)).toEqual(matches(before));
	} finally {
		raw.close();
	}
});

test("classification publishes keyword membership without a shared-statistics window", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,compartment_id,created_at,updated_at) VALUES('V1','alpha alpha status report','alice','global',NULL,'2026-12-09','2026-12-09'),('V2','beta status report notes','alice','global',NULL,'2026-12-09','2026-12-09')",
		).run();
		const read = () =>
			admittedFtsShardTables(raw, "memories_fts", scope).flatMap((table) =>
				raw
					.prepare<{ id: string; rank: number }, []>(
						`SELECT m.id,bm25(${table}) rank FROM ${table} JOIN memories m ON m.rowid=${table}.rowid WHERE ${table} MATCH 'alpha OR beta' ORDER BY rank,m.id`,
					)
					.all(),
			);
		const before = read();
		raw
			.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','classify-preparing','pending',?)")
			.run(JSON.stringify({ id: "cls_hidden", target: { kind: "memory", id: "V1", agentId: "alice" } }));
		let prepared = false;
		for (let turn = 0; turn < 100 && !prepared; turn++) {
			prepared = prepareFtsAdmissionFenceInTx(raw, "job", 2, performance.now() + 100).prepared;
			expect(read()).toEqual(before);
		}
		expect(prepared).toBe(true);
		raw.exec("BEGIN IMMEDIATE");
		raw.prepare("UPDATE org_jobs SET kind='classify' WHERE id='job'").run();
		publishFtsAdmissionFenceInTx(raw, "job");
		raw.exec("ROLLBACK");
		expect(read()).toEqual(before);
		raw.exec("BEGIN IMMEDIATE");
		raw.prepare("UPDATE org_jobs SET kind='classify' WHERE id='job'").run();
		publishFtsAdmissionFenceInTx(raw, "job");
		raw.exec("COMMIT");
		const after = read();
		expect(after.map((row) => row.id)).toEqual(["V2"]);
		db.prepare("UPDATE memories SET content='alpha alpha alpha secret beta' WHERE id='V1'").run();
		expect(read()).toEqual(after);
		const rowid = raw.prepare<{ rowid: number }, []>("SELECT rowid FROM memories WHERE id='V1'").get()?.rowid;
		if (typeof rowid !== "number") throw new Error("visible fixture row is missing");
		db.prepare("DELETE FROM memories WHERE id='V1'").run();
		expect(read()).toEqual(after);
		expect(raw.prepare("SELECT COUNT(*) n FROM fts_shard_members WHERE rowid=?").get(rowid)).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});

test("keyword BM25 and candidate order are independent of unreadable agents, projects, and compartments", () => {
	const { raw, db } = fixture();
	try {
		const insert = db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,project,compartment_id,created_at,updated_at) VALUES(?,?,?,'global',?,?,'2026-12-09','2026-12-09')",
		);
		insert.run("V1", "alpha alpha status report", "alice", "visible", null);
		insert.run("V2", "beta status report notes", "alice", "visible", null);
		const read = () =>
			admittedFtsShardTables(raw, "memories_fts", { ...scope, projects: ["visible"] }).flatMap((table) =>
				raw
					.prepare<{ id: string; rank: number }, []>(
						`SELECT m.id,bm25(${table}) rank FROM ${table} JOIN memories m ON m.rowid=${table}.rowid WHERE ${table} MATCH 'alpha OR beta OR gamma OR delta' ORDER BY rank,m.id`,
					)
					.all(),
			);
		const before = read();
		expect(before.map((row) => row.id)).toEqual(["V1", "V2"]);
		for (let i = 0; i < 300; i++) {
			insert.run(`bob-${i}`, `alpha private ${i}`, "bob", "visible", null);
			insert.run(`project-${i}`, `alpha hidden project ${i}`, "alice", "hidden", null);
			insert.run(`classified-${i}`, `alpha classified ${i}`, "alice", "visible", 1);
		}
		expect(read()).toEqual(before);
		db.prepare("UPDATE memories SET content='beta changed hidden' WHERE id='bob-0'").run();
		expect(read()).toEqual(before);
		db.prepare("DELETE FROM memories WHERE id='classified-0'").run();
		expect(read()).toEqual(before);
		db.prepare("UPDATE memories SET content='gamma hidden bulk' WHERE id NOT IN ('V1','V2')").run();
		expect(read()).toEqual(before);
		let ready = false;
		for (let turn = 0; turn < 200 && !ready; turn++) {
			const result = repairFtsAdmissionStepInTx(raw, "memories_fts", 10);
			expect(result.updated).toBeLessThanOrEqual(10);
			expect(read()).toEqual(before);
			ready = result.phase === "ready";
		}
		expect(ready).toBe(true);
		db.prepare("UPDATE memories SET content='alpha alpha alpha alpha' WHERE id='V2'").run();
		expect(read()).not.toEqual(before);
		expect(raw.query("SELECT count(*) n FROM fts_shard_dirty").get()).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});

test("deferred identity FTS survives rollback and restart", () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-deferred-")),
		path = join(dir, "index.db");
	const { raw, db } = fixture(path);
	let initialOpen = true;
	let reopened: Database | undefined;
	const step = (handle: Database) => handle.transaction(() => repairFtsAdmissionStepInTx(handle, "entities_fts", 10))();
	try {
		raw.exec("PRAGMA journal_mode=WAL");
		raw.exec(
			"CREATE TABLE principals(id TEXT PRIMARY KEY); CREATE TRIGGER authority_people AFTER INSERT ON principals BEGIN INSERT INTO entities(id,agent_id,name,canonical_name,entity_type,created_at,updated_at) WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<151) SELECT NEW.id||x,'alice','alpha person '||x,'alpha person '||x,'person','2026-12-09','2026-12-09' FROM n; END",
		);
		const before = raw.query("SELECT * FROM fts_shard_repairs ORDER BY base").all();
		raw.exec("BEGIN");
		db.prepare("INSERT INTO principals VALUES('rollback')").run();
		expect(() => admittedFtsShardTables(raw, "entities_fts", scope)).toThrow("fts_shard_repair_pending");
		raw.exec("ROLLBACK");
		expect(raw.query("SELECT * FROM fts_shard_repairs ORDER BY base").all()).toEqual(before);
		expect(raw.query("SELECT count(*) n FROM principals").get()).toEqual({ n: 0 });
		expect(raw.query("SELECT count(*) n FROM entities").get()).toEqual({ n: 0 });
		db.prepare("INSERT INTO principals VALUES('claim')").run();
		expect(raw.query("SELECT count(*) n FROM principals").get()).toEqual({ n: 1 });
		expect(raw.query("SELECT count(*) n FROM entities").get()).toEqual({ n: 151 });
		step(raw);
		step(raw);
		const progress = raw.query("SELECT * FROM fts_shard_repairs WHERE base='entities_fts'").get();
		raw.close();
		initialOpen = false;
		reopened = openConnection(path, {
			networkFilesystem: false,
			repair: true,
			lock: "file",
			now: new Date().toISOString(),
		});
		const resumed = withFtsAdmissionWrites(reopened);
		expect(reopened.query("SELECT * FROM fts_shard_repairs WHERE base='entities_fts'").get()).toEqual(progress);
		resumed.prepare("UPDATE entities SET name='beta revised',canonical_name='beta revised' WHERE id='claim1'").run();
		resumed.prepare("DELETE FROM entities WHERE id='claim2'").run();
		resumed
			.prepare(
				"INSERT INTO entities(id,agent_id,name,canonical_name,compartment_id,entity_type,created_at,updated_at) VALUES('new','alice','alpha added','alpha added',NULL,'person','2026-12-09','2026-12-09')",
			)
			.run();
		let ready = false;
		for (let page = 0; page < 100 && !ready; page++) {
			const result = step(reopened);
			expect(result.updated).toBeLessThanOrEqual(10);
			if (
				reopened
					.query<{ active_generation: number }, []>(
						"SELECT active_generation FROM fts_shard_repairs WHERE base='entities_fts'",
					)
					.get()?.active_generation === 0
			)
				expect(() => admittedFtsShardTables(resumed, "entities_fts", scope)).toThrow("fts_shard_repair_pending");
			ready = result.phase === "ready";
		}
		expect(ready).toBe(true);
		const complete = reopened;
		const actual = admittedFtsShardTables(complete, "entities_fts", scope)
			.flatMap((t) =>
				complete
					.query<{ name: string }, []>(`SELECT name FROM ${t} WHERE ${t} MATCH 'alpha'`)
					.all()
					.map((r) => r.name),
			)
			.sort();
		expect(actual).toEqual(
			complete
				.query<{ name: string }, []>(
					"SELECT name FROM entities WHERE agent_id='alice' AND name LIKE '%alpha%' ORDER BY name",
				)
				.all()
				.map((r) => r.name),
		);
		expect(
			admittedFtsShardTables(complete, "entities_fts", { ...scope, reach: { kind: "own", agentId: "bob" } }),
		).toEqual([]);
		expect(complete.query("SELECT count(*) n FROM fts_shard_dirty").get()).toEqual({ n: 0 });
	} finally {
		if (initialOpen) raw.close();
		reopened?.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
for (const hiddenJob of [false, true])
	test(`hidden bulk writes preserve reader responses during repair with fence=${hiddenJob}`, () => {
		const { raw, db } = fixture();
		try {
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha alpha','alice','global','2026-12-09','2026-12-09'),('B1','alpha','bob','private','2026-12-09','2026-12-09')",
			).run();
			const before = keywordSearch(raw, "alpha", 20, scope);
			if (hiddenJob) {
				raw
					.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','classify-preparing','pending',?)")
					.run(JSON.stringify({ id: "cls_hidden", target: { kind: "agent", id: "bob", agentId: "bob" } }));
				let prepared = false;
				for (let t = 0; t < 100 && !prepared; t++)
					prepared = prepareFtsAdmissionFenceInTx(raw, "job", 2, performance.now() + 100).prepared;
				expect(prepared).toBe(true);
			}
			db.prepare(
				"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<150) INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) SELECT 'H'||i,'alpha private','bob','private','2026-12-09','2026-12-09' FROM c",
			).run();
			expect(keywordSearch(raw, "alpha", 20, scope)).toEqual(before);
			for (let t = 0; t < 100; t++) {
				const result = repairFtsAdmissionStepInTx(raw, "memories_fts", 2);
				expect(result.updated).toBeLessThanOrEqual(2);
				expect(keywordSearch(raw, "alpha", 20, scope)).toEqual(before);
				if (result.phase === "ready" || result.phase === "busy") break;
			}
		} finally {
			raw.close();
		}
	});

test("a synchronized write keeps the change count of the statement it wraps", () => {
	const { raw, db } = fixture();
	try {
		raw.exec("CREATE TABLE unrelated_rows(id TEXT PRIMARY KEY)");
		db.prepare("INSERT INTO unrelated_rows(id) VALUES ('one'),('two')").run();
		expect(db.prepare("SELECT changes() n").get()).toEqual({ n: 2 });
		db.prepare("UPDATE agents SET policy_group='staff'").run();
		expect(db.prepare("SELECT changes() n").get()).toEqual({ n: 2 });
	} finally {
		raw.close();
	}
});
test("a converged keyword index reports no pending repair", () => {
	const { raw, db } = fixture();
	try {
		expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(raw, base))).toEqual([]);
		db.prepare(
			"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<150) INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) SELECT 'P'||i,'alpha pending','alice','global','2026-12-09','2026-12-09' FROM c",
		).run();
		expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(raw, base))).toEqual(["memories_fts"]);
	} finally {
		raw.close();
	}
});
test("a keyword fence drains a deferred bulk-write backlog before it publishes", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<150) INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) SELECT 'D'||i,'alpha backlog','alice','global','2026-12-09','2026-12-09' FROM c",
		).run();
		expect(raw.query("SELECT count(*) n FROM fts_shard_dirty WHERE base='memories_fts'").get()).toEqual({ n: 150 });
		raw
			.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','classify-preparing','pending',?)")
			.run(JSON.stringify({ id: "cls_hidden", target: { kind: "memory", id: "D1", agentId: "alice" } }));
		let prepared = false;
		for (let turn = 0; turn < 100 && !prepared; turn++)
			prepared = prepareFtsAdmissionFenceInTx(raw, "job", 100, performance.now() + 100).prepared;
		expect(prepared).toBe(true);
		expect(() => publishFtsAdmissionFenceInTx(raw, "job")).not.toThrow();
		expect(raw.query("SELECT count(*) n FROM fts_shard_dirty").get()).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});
test("hidden classification does not reject a visible bulk write", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('B1','alpha','bob','private','2026-12-09','2026-12-09')",
		).run();
		raw
			.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','classify-preparing','pending',?)")
			.run(JSON.stringify({ id: "cls_hidden", target: { kind: "agent", id: "bob", agentId: "bob" } }));
		let prepared = false;
		for (let t = 0; t < 100 && !prepared; t++)
			prepared = prepareFtsAdmissionFenceInTx(raw, "job", 2, performance.now() + 100).prepared;
		expect(prepared).toBe(true);
		expect(() =>
			db
				.prepare(
					"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<150) INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) SELECT 'A'||i,'alpha mine','alice','global','2026-12-09','2026-12-09' FROM c",
				)
				.run(),
		).not.toThrow();
	} finally {
		raw.close();
	}
});
test("migration 189 converts a legacy base marker with active shards", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha alpha','alice','global','2026-12-09','2026-12-09'),('H1','alpha hidden','bob','private','2026-12-09','2026-12-09')",
		).run();
		const before = keywordSearch(raw, "alpha", 20, scope);
		raw.exec("UPDATE fts_shard_repairs SET active_generation=0,phase='pending' WHERE base='memories_fts'");
		partitionRepair(raw);
		expect(() => keywordSearch(raw, "alpha", 20, scope)).toThrow("fts_shard_repair_pending");
		let ready = false;
		for (let i = 0; i < 50 && !ready; i++) ready = repairFtsAdmissionStepInTx(raw, "memories_fts", 1).phase === "ready";
		expect(ready).toBe(true);
		expect(keywordSearch(raw, "alpha", 20, scope)).toEqual(before);
		expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});
test("a fence does identical work regardless of another agent's retired partitions", () => {
	const now = performance.now;
	const frozen = now.call(performance);
	performance.now = () => frozen;
	const run = (bobJob: boolean) => {
		const { raw, db } = fixture();
		try {
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A1','alpha alice','alice','global','2026-12-09','2026-12-09')",
			).run();
			db.prepare(
				"WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<800) INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) SELECT 'B'||i,'alpha bob','bob','private','2026-12-09','2026-12-09' FROM n",
			).run();
			drainAdmission(raw);
			if (bobJob) {
				prepareAgentFence(raw, "bob-job", "bob");
				publishFtsAdmissionFenceInTx(raw, "bob-job");
				raw.exec("UPDATE org_jobs SET kind='classify-done',status='complete' WHERE id='bob-job'");
			}
			const plans: string[] = [];
			const observed = new Proxy(raw, {
				get(target, key) {
					if (key === "prepare")
						return (sql: string) => {
							if (sql.startsWith("SELECT id FROM fts_shard_keys WHERE base=? AND retired_generation")) {
								const statement = target.prepare<{ detail: string }, [string, string]>(`EXPLAIN QUERY PLAN ${sql}`);
								try {
									plans.push(...statement.all("memories_fts", "alice").map((row) => row.detail));
								} finally {
									statement.finalize();
								}
							}
							return target.prepare(sql);
						};
					const value = Reflect.get(target, key);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const work = prepareAgentFence(observed, "alice-job", "alice");
			expect(plans.length).toBeGreaterThan(0);
			expect(plans.every((detail) => detail.includes("base=? AND agent_id=?"))).toBe(true);
			expect(hasPendingFtsAdmissionRepair(raw, "memories_fts", "alice")).toBe(false);
			publishFtsAdmissionFenceInTx(raw, "alice-job");
			if (bobJob) expect(hasPendingFtsAdmissionRepair(raw, "memories_fts", "bob")).toBe(true);
			return work;
		} finally {
			raw.close();
		}
	};
	try {
		expect(run(true)).toEqual(run(false));
	} finally {
		performance.now = now;
	}
});

test("a keyword fence leaves another agent's deferred backlog to the repair worker", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<150) INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) SELECT 'B'||i,'alpha bob','bob','private','2026-12-09','2026-12-09' FROM c",
		).run();
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A1','alpha alice','alice','global','2026-12-09','2026-12-09')",
		).run();
		raw
			.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('job','classify-preparing','pending',?)")
			.run(JSON.stringify({ id: "cls_hidden", target: { kind: "memory", id: "A1", agentId: "alice" } }));
		let prepared = false;
		let updated = 0;
		for (let turn = 0; turn < 100 && !prepared; turn++) {
			const result = prepareFtsAdmissionFenceInTx(raw, "job", 100, performance.now() + 100);
			prepared = result.prepared;
			updated += result.updated;
		}
		expect(prepared).toBe(true);
		expect(updated).toBeLessThan(10);
		expect(() => publishFtsAdmissionFenceInTx(raw, "job")).not.toThrow();
		expect(raw.query("SELECT count(*) n FROM fts_shard_dirty WHERE base='memories_fts'").get()).toEqual({ n: 150 });
		const bob = { ...scope, reach: { kind: "own" as const, agentId: "bob" } };
		expect(() => keywordSearch(raw, "alpha", 200, bob)).toThrow("fts_shard_repair_pending");
		let ready = false;
		for (let turn = 0; turn < 10 && !ready; turn++)
			ready = repairFtsAdmissionStepInTx(raw, "memories_fts").phase === "ready";
		expect(ready).toBe(true);
		expect(keywordSearch(raw, "alpha", 200, bob)).toHaveLength(150);
	} finally {
		raw.close();
	}
});
test("rows written on an unwrapped connection stay pending for their partition until repair", () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-offline-"));
	const { raw, db } = fixture(join(dir, "index.db"));
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('B1','alpha bob','bob','private','2026-12-09','2026-12-09'),('V1','beta alice','alice','global','2026-12-09','2026-12-09')",
		).run();
		const bob = { ...scope, reach: { kind: "own" as const, agentId: "bob" } };
		const bobBefore = keywordSearch(raw, "alpha", 20, bob);
		expect(bobBefore.map((row) => row.id)).toEqual(["B1"]);
		externalExec(
			join(dir, "index.db"),
			`
            INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES
            ('offline-0','alpha offline 0','alice','global','2026-12-09','2026-12-09'),
            ('offline-1','alpha offline 1','alice','global','2026-12-09','2026-12-09'),
            ('offline-2','alpha offline 2','alice','global','2026-12-09','2026-12-09');
            UPDATE memories SET content='alpha beta alice' WHERE id='V1';
        `,
		);
		expect(raw.query("SELECT count(*) n FROM fts_shard_dirty WHERE base='memories_fts'").get()).toEqual({ n: 4 });
		expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(raw, base))).toEqual(["memories_fts"]);
		expect(() => keywordSearch(raw, "alpha", 20, scope)).toThrow("fts_shard_repair_pending");
		expect(keywordSearch(raw, "alpha", 20, bob)).toEqual(bobBefore);
		let ready = false;
		for (let turn = 0; turn < 10 && !ready; turn++)
			ready = raw.transaction(() => repairFtsAdmissionStepInTx(raw, "memories_fts", 2))().phase === "ready";
		expect(ready).toBe(true);
		expect(
			keywordSearch(raw, "alpha", 20, scope)
				.map((row) => row.id)
				.sort(),
		).toEqual(["V1", "offline-0", "offline-1", "offline-2"]);
		expect(keywordSearch(raw, "alpha", 20, bob)).toEqual(bobBefore);
		expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
	} finally {
		raw.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("a writer compiles keyword triggers after another connection adds a column", () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-schema-change-"));
	const path = join(dir, "index.db");
	const { raw } = fixture(path);
	raw.exec(
		"CREATE TABLE transcript_owners(session_key TEXT PRIMARY KEY);CREATE TABLE entity_deletions(n INTEGER);INSERT INTO entity_deletions VALUES(0);CREATE TRIGGER entities_deletion_count AFTER DELETE ON entities BEGIN UPDATE entity_deletions SET n=n+1; END;CREATE VIRTUAL TABLE deleted_entity_names USING fts5(name);CREATE TRIGGER entities_keyword_delete AFTER DELETE ON entities BEGIN INSERT INTO deleted_entity_names(name) VALUES(old.name); END;CREATE TRIGGER transcript_owner_purge AFTER DELETE ON transcript_owners BEGIN DELETE FROM entities WHERE agent_id=old.session_key; END",
	);
	raw.close();
	const writer = openConnection(path, {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	try {
		const db = withFtsAdmissionWrites(writer);
		db.prepare("INSERT INTO transcript_owners VALUES('alice')").run();
		db.prepare(
			"INSERT INTO entities(id,agent_id,name,canonical_name,compartment_id,entity_type,created_at,updated_at) VALUES('owned','alice','alpha owned','alpha owned',NULL,'person','2026-12-09','2026-12-09')",
		).run();
		externalExec(path, "ALTER TABLE memories ADD COLUMN fixture_added INTEGER");
		db.prepare("DELETE FROM transcript_owners WHERE session_key='alice'").run();
		expect(writer.query("SELECT count(*) n FROM transcript_owners").get()).toEqual({ n: 0 });
		expect(writer.query("SELECT n FROM entity_deletions").get()).toEqual({ n: 1 });
		expect(writer.query("SELECT count(*) n FROM entities").get()).toEqual({ n: 0 });
		expect(
			writer.query("SELECT name FROM deleted_entity_names WHERE deleted_entity_names MATCH 'owned'").all(),
		).toEqual([{ name: "alpha owned" }]);
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('after-upgrade','alpha after','alice','global','2026-12-09','2026-12-09')",
		).run();
		expect(writer.query("SELECT fixture_added FROM memories WHERE id='after-upgrade'").get()).toEqual({
			fixture_added: null,
		});
	} finally {
		writer.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
class ReturnedRow {}
const writeEntryPoints: Record<string, (db: Database, sql: string, id: string) => unknown> = {
	"database run": (db, sql, id) => db.run(sql, [id]),
	"database exec": (db, sql, id) => db.exec(sql, [id]),
	"statement values": (db, sql, id) => db.prepare(sql).values(id),
	"statement iterate": (db, sql, id) => Array.from(db.prepare(sql).iterate(id)),
	"cached query values": (db, sql, id) => db.query(sql).values(id),
	"statement as all": (db, sql, id) => db.prepare(sql).as(ReturnedRow).all(id),
};
for (const [entryPoint, write] of Object.entries(writeEntryPoints))
	test(`${entryPoint} compiles after another connection adds a column and admits its rows`, () => {
		const dir = mkdtempSync(join(tmpdir(), "fts-entry-point-"));
		const path = join(dir, "index.db");
		const { raw } = fixture(path);
		raw.exec(
			"CREATE TABLE transcript_owners(session_key TEXT PRIMARY KEY);CREATE TABLE entity_deletions(n INTEGER);INSERT INTO entity_deletions VALUES(0);CREATE TRIGGER entities_deletion_count AFTER DELETE ON entities BEGIN UPDATE entity_deletions SET n=n+1; END;CREATE VIRTUAL TABLE deleted_entity_names USING fts5(name);CREATE TRIGGER entities_keyword_delete AFTER DELETE ON entities BEGIN INSERT INTO deleted_entity_names(name) VALUES(old.name); END;CREATE TRIGGER transcript_owner_purge AFTER DELETE ON transcript_owners BEGIN DELETE FROM entities WHERE agent_id=old.session_key; END",
		);
		raw.close();
		const writer = openConnection(path, {
			networkFilesystem: false,
			repair: true,
			lock: "file",
			now: new Date().toISOString(),
		});
		try {
			const db = withFtsAdmissionWrites(writer);
			db.prepare("INSERT INTO transcript_owners VALUES('alice')").run();
			db.prepare(
				"INSERT INTO entities(id,agent_id,name,canonical_name,compartment_id,entity_type,created_at,updated_at) VALUES('owned','alice','alpha owned','alpha owned',NULL,'person','2026-12-09','2026-12-09')",
			).run();
			externalExec(path, "ALTER TABLE memories ADD COLUMN fixture_added INTEGER");
			write(db, "DELETE FROM transcript_owners WHERE session_key=? RETURNING session_key", "alice");
			expect(writer.query("SELECT count(*) n FROM transcript_owners").get()).toEqual({ n: 0 });
			expect(writer.query("SELECT n FROM entity_deletions").get()).toEqual({ n: 1 });
			expect(
				writer.query("SELECT name FROM deleted_entity_names WHERE deleted_entity_names MATCH 'owned'").all(),
			).toEqual([{ name: "alpha owned" }]);
			write(
				db,
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,'alpha entry','alice','global','2026-12-09','2026-12-09') RETURNING id",
				"entry",
			);
			expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(writer, base, "alice"))).toEqual([]);
			expect(keywordSearch(writer, "alpha", 20, scope).map((row) => row.id)).toEqual(["entry"]);
		} finally {
			writer.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

function externalExec(path: string, sql: string): void {
	const result = spawnSync(
		process.execPath,
		[
			"-e",
			'import {Database} from "bun:sqlite"; const db=new Database(process.argv[1]);try{db.exec(process.argv[2]);}finally{db.close();}',
			path,
			sql,
		],
		{ encoding: "utf8" },
	);
	if (result.status !== 0) throw new Error(result.stderr);
}

function countingDatabase(path: string) {
	const raw = openConnection(path, {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	const compiled: string[] = [];
	return new Proxy(Object.assign(raw, { compiled }), {
		get(target, key) {
			if (key === "prepare")
				return (...args: Parameters<Database["prepare"]>) => {
					compiled.push(args[0]);
					return target.prepare(...args);
				};
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
function countingWriter(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const path = join(dir, "index.db");
	fixture(path).raw.close();
	const writer = countingDatabase(path);
	return { dir, path, writer, db: withFtsAdmissionWrites(writer) };
}
test("a repeated keyword write compiles once per connection and admits every row", () => {
	const { dir, writer, db } = countingWriter("fts-write-cache-");
	const insert =
		"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,'alice','global','2026-12-09','2026-12-09')";
	try {
		for (const id of ["one", "two", "three"]) db.prepare(insert).run(id, `alpha ${id}`);
		db.query(insert).run("four", "alpha four");
		expect(writer.compiled.filter((sql) => sql === insert)).toHaveLength(1);
		expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(writer, base, "alice"))).toEqual([]);
		expect(
			keywordSearch(writer, "alpha", 20, scope)
				.map((row) => row.id)
				.sort(),
		).toEqual(["four", "one", "three", "two"]);
	} finally {
		writer.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("a reused keyword write runs against the schema another connection changed", () => {
	const { dir, path, writer, db } = countingWriter("fts-write-cache-schema-");
	externalExec(
		path,
		"CREATE TABLE transcript_owners(session_key TEXT PRIMARY KEY);CREATE TABLE entity_deletions(n INTEGER);INSERT INTO entity_deletions VALUES(0);CREATE TRIGGER entities_deletion_count AFTER DELETE ON entities BEGIN UPDATE entity_deletions SET n=n+1; END;CREATE VIRTUAL TABLE deleted_entity_names USING fts5(name);CREATE TRIGGER entities_keyword_delete AFTER DELETE ON entities BEGIN INSERT INTO deleted_entity_names(name) VALUES(old.name); END;CREATE TRIGGER transcript_owner_purge AFTER DELETE ON transcript_owners BEGIN DELETE FROM entities WHERE agent_id=old.session_key; END",
	);
	const purge = "DELETE FROM transcript_owners WHERE session_key=?";
	const insert =
		"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,'alpha cached','alice','global','2026-12-09','2026-12-09')";
	try {
		db.prepare(purge).run("nobody");
		db.prepare(insert).run("before");
		db.prepare("INSERT INTO transcript_owners VALUES('alice')").run();
		db.prepare(
			"INSERT INTO entities(id,agent_id,name,canonical_name,compartment_id,entity_type,created_at,updated_at) VALUES('owned','alice','alpha owned','alpha owned',NULL,'person','2026-12-09','2026-12-09')",
		).run();
		externalExec(path, "ALTER TABLE memories ADD COLUMN fixture_added INTEGER");
		db.prepare(purge).run("alice");
		db.prepare(insert).run("after");
		expect(writer.compiled.filter((sql) => sql === purge || sql === insert)).toHaveLength(2);
		expect(writer.query("SELECT n FROM entity_deletions").get()).toEqual({ n: 1 });
		expect(
			writer.query("SELECT name FROM deleted_entity_names WHERE deleted_entity_names MATCH 'owned'").all(),
		).toEqual([{ name: "alpha owned" }]);
		expect(writer.query("SELECT fixture_added FROM memories WHERE id='after'").get()).toEqual({ fixture_added: null });
		expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(writer, base, "alice"))).toEqual([]);
		expect(
			keywordSearch(writer, "cached", 20, scope)
				.map((row) => row.id)
				.sort(),
		).toEqual(["after", "before"]);
	} finally {
		writer.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("admitting rows reuses the admission statements its connection compiled", () => {
	const { dir, writer, db } = countingWriter("fts-admission-statements-");
	const member = "INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES(?,?,?,?)";
	try {
		for (const id of ["one", "two", "three"])
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,'alice','global','2026-12-09','2026-12-09')",
			).run(id, `alpha ${id}`);
		expect(writer.compiled.filter((sql) => sql === member)).toHaveLength(1);
		expect(writer.query("SELECT count(*) n FROM fts_shard_members WHERE base='memories_fts'").get()).toEqual({ n: 3 });
		expect(
			keywordSearch(writer, "alpha", 20, scope)
				.map((row) => row.id)
				.sort(),
		).toEqual(["one", "three", "two"]);
	} finally {
		writer.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("a reused write statement keeps per-call bindings and row shape", () => {
	const { dir, writer, db } = countingWriter("fts-write-cache-bindings-");
	try {
		writer.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY,v TEXT)");
		const insert = "INSERT INTO notes(v) VALUES(?) RETURNING v";
		expect(db.prepare(insert).get("first")).toEqual({ v: "first" });
		expect(db.prepare(insert).get()).toEqual({ v: null });
		expect(db.prepare(insert).as(ReturnedRow).get("typed")).toBeInstanceOf(ReturnedRow);
		const plain = db.prepare(insert).get("plain");
		expect(plain).toEqual({ v: "plain" });
		expect(plain).not.toBeInstanceOf(ReturnedRow);
		const finalized = db.prepare(insert);
		finalized.finalize();
		expect(() => finalized.get("gone")).toThrow();
		expect(db.prepare(insert).get("again")).toEqual({ v: "again" });
		expect(writer.query("SELECT v FROM notes ORDER BY id").values()).toEqual([
			["first"],
			[null],
			["typed"],
			["plain"],
			["again"],
		]);
	} finally {
		writer.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

const duplicateMembers =
	"SELECT m.rowid FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE k.retired_generation IS NULL GROUP BY m.base,m.rowid HAVING count(*)>1";
function scanTurn(handle: Database, base: FtsBase) {
	return handle.transaction(() => repairFtsAdmissionStepInTx(handle, base, 100))();
}
function seedDuplicateScanRows(db: Database, batches: number): void {
	const insert = db.prepare(
		"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,'alpha scanned','alice','global','2026-12-09','2026-12-09')",
	);
	for (let batch = 0; batch < batches; batch++) for (let row = 1; row <= 50; row++) insert.run(`M${batch}-${row}`);
	insert.finalize();
}
test("an interrupted duplicate scan resumes from its persisted cursor after a restart", () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-scan-resume-"));
	const path = join(dir, "index.db");
	const { raw, db } = fixture(path, false);
	try {
		seedDuplicateScanRows(db, 5);
		expect(raw.query("SELECT count(*) n FROM fts_shard_dirty").get()).toEqual({ n: 0 });
		expect(scanTurn(raw, "memories_fts")).toEqual({ phase: "copying", updated: 100 });
		raw.close();
		const reopened = openConnection(path, {
			networkFilesystem: false,
			repair: true,
			lock: "file",
			now: new Date().toISOString(),
		});
		try {
			const owner = withFtsAdmissionWrites(reopened);
			expect(hasPendingFtsAdmissionRepair(owner, "memories_fts")).toBe(true);
			let scanned = 0;
			for (let turn = 0; turn < 10; turn++) {
				const result = scanTurn(reopened, "memories_fts");
				scanned += result.updated;
				if (result.updated === 0) break;
			}
			expect(scanned).toBe(150);
			expect(hasPendingFtsAdmissionRepair(owner, "memories_fts")).toBe(false);
			expect(reopened.query(duplicateMembers).all()).toEqual([]);
		} finally {
			reopened.close();
		}
	} finally {
		raw.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a completed duplicate scan does not rerun when the owner restarts", () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-scan-complete-"));
	const path = join(dir, "index.db");
	const { raw, db } = fixture(path, false);
	try {
		seedDuplicateScanRows(db, 3);
		let scanned = 0;
		for (const base of FTS_BASES)
			for (let turn = 0; turn < 10; turn++) {
				const result = scanTurn(raw, base);
				scanned += result.updated;
				if (result.phase === "ready" && result.updated === 0) break;
			}
		expect(scanned).toBe(150);
		raw.close();
		for (let restart = 0; restart < 2; restart++) {
			const reopened = openConnection(path, {
				networkFilesystem: false,
				repair: true,
				lock: "file",
				now: new Date().toISOString(),
			});
			try {
				const owner = withFtsAdmissionWrites(reopened);
				expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(owner, base))).toEqual([]);
				for (const base of FTS_BASES) expect(scanTurn(reopened, base)).toEqual({ phase: "ready", updated: 0 });
			} finally {
				reopened.close();
			}
		}
	} finally {
		raw.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a write repairs a duplicate membership left after the scan completed", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A1','alpha alice','alice','global','2026-12-09','2026-12-09')",
		).run();
		const before = keywordSearch(raw, "alpha", 20, scope);
		raw.exec(
			"INSERT INTO fts_shard_keys(base,generation,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count) SELECT base,generation+1,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count FROM fts_shard_keys WHERE agent_id='alice';UPDATE fts_shard_repairs SET active_generation=active_generation+1,last_generation=last_generation+1 WHERE base='memories_fts'",
		);
		const key = raw.prepare<{ id: number }, []>("SELECT max(id) id FROM fts_shard_keys").get();
		if (!key) throw new Error("missing duplicate fixture key");
		raw.exec(
			`CREATE VIRTUAL TABLE memories_fts__admission_${key.id} USING fts5(content,tokenize='porter unicode61');INSERT INTO memories_fts__admission_${key.id}(rowid,content) SELECT rowid,content FROM memories WHERE agent_id='alice';INSERT INTO fts_shard_members SELECT base,generation+1,rowid,${key.id} FROM fts_shard_members WHERE partition_id IN (SELECT id FROM fts_shard_keys WHERE agent_id='alice' AND id!=${key.id})`,
		);
		expect(raw.query(duplicateMembers).all()).toHaveLength(1);
		db.prepare("UPDATE memories SET content='alpha alice' WHERE id='A1'").run();
		expect(raw.query(duplicateMembers).all()).toEqual([]);
		drainAdmission(raw);
		expect(keywordSearch(raw, "alpha", 20, scope)).toEqual(before);
	} finally {
		raw.close();
	}
});
for (const [conflict, sql] of [
	[
		"or rollback",
		"INSERT OR ROLLBACK INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('first','other','alice','global','2026-12-09','2026-12-09')",
	],
	["update or rollback", "UPDATE OR ROLLBACK memories SET id='first' WHERE id='second'"],
] as const)
	test(`a SQLite ${conflict} inside an explicit transaction surfaces its own error`, () => {
		const { raw, db } = fixture();
		db.run(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('first','alpha','alice','global','2026-12-09','2026-12-09')",
		);
		raw.exec("BEGIN");
		db.run(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('second','beta','alice','global','2026-12-09','2026-12-09')",
		);
		expect(() => db.prepare(sql).run()).toThrow("UNIQUE constraint failed: memories.id");
		expect(raw.inTransaction).toBe(false);
		expect(raw.query("SELECT id FROM memories ORDER BY id").all()).toEqual([{ id: "first" }]);
		db.run(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('third','gamma','alice','global','2026-12-09','2026-12-09')",
		);
		expect(raw.query("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'gamma'").all()).toHaveLength(1);
	});
test("core helper writes publish FTS admission within their savepoint and roll back with the caller", () => {
	const { raw, db } = fixture();
	try {
		raw.exec("BEGIN IMMEDIATE");
		raw
			.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('native','alpha native','alice','global','2026-12-09','2026-12-09')",
			)
			.run();
		expect(raw.prepare("SELECT 1 FROM fts_shard_dirty LIMIT 1").get()).not.toBeNull();
		db.core("compartments.compartment_for", { ids: [], now: "2026-12-09T00:00:00.000Z" });
		expect(raw.prepare("SELECT 1 FROM fts_shard_dirty LIMIT 1").get()).toBeNull();
		expect(keywordSearch(raw, "alpha", 20, scope).map((row) => row.id)).toEqual(["native"]);
		raw.exec("ROLLBACK");
		expect(keywordSearch(raw, "alpha", 20, scope)).toEqual([]);
		expect(raw.prepare("SELECT 1 FROM memories WHERE id='native'").get()).toBeNull();
	} finally {
		raw.close();
	}
});

test("a standalone write waits for another process to release the write lock", async () => {
	const directory = mkdtempSync(join(tmpdir(), "fts-write-lock-"));
	const path = join(directory, "owner.db");
	const raw = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
	try {
		const db = withFtsAdmissionWrites(raw);
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { Database } = require("bun:sqlite");
const db = new Database(${JSON.stringify(path)});
db.exec("BEGIN IMMEDIATE");
console.log("held");
setTimeout(() => db.exec("COMMIT"), 300);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		const exited = once(holder, "exit");
		await once(holder.stdout, "data");
		db.prepare("INSERT INTO agents(id,created_at,updated_at) VALUES('waited','fixture','fixture')").run();
		expect(raw.inTransaction).toBe(false);
		expect(raw.prepare("SELECT id FROM agents WHERE id='waited'").get()).toEqual({ id: "waited" });
		expect(await exited).toEqual([0, null]);
	} finally {
		raw.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
