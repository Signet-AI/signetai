import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	admittedFtsShardTables,
	withFtsAdmissionWrites,
	beginFtsAdmissionRepairInTx,
	stepFtsAdmissionRepairInTx,
	publishFtsAdmissionRepairInTx,
	prepareFtsAdmissionFenceInTx,
	publishFtsAdmissionFenceInTx,
	repairFtsAdmissionStepInTx,
	FTS_BASES,
	installCompartmentFts,
	cancelFtsAdmissionFenceInTx,
} from "./compartment-shards";
import { up } from "./migrations/188-fts-admission-shards";
import type { ReadScope } from "./read-scope";
import { keywordSearch } from "./search";

function fixture() {
	const raw = new Database(":memory:");
	raw.exec(
		"CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT,agent_id TEXT,visibility TEXT,project TEXT,compartment_id INTEGER,source_id TEXT);CREATE VIRTUAL TABLE memories_fts USING fts5(content,content='memories',content_rowid='rowid',tokenize='porter unicode61');CREATE TABLE agents(id TEXT PRIMARY KEY,archived_at TEXT,policy_group TEXT);INSERT INTO agents(id) VALUES('alice'),('bob');CREATE TABLE org_jobs(id TEXT PRIMARY KEY,kind TEXT,status TEXT,params_json TEXT);CREATE TABLE classification_assignments(target_kind TEXT,target_id TEXT,agent_id TEXT,classification_id TEXT);CREATE TABLE classification_audience(classification_id TEXT,principal_kind TEXT,principal_id TEXT);CREATE TABLE group_members(group_id TEXT,user_id TEXT)",
	);
	raw.exec(
		"CREATE TABLE memory_hints(id TEXT PRIMARY KEY,memory_id TEXT,agent_id TEXT,hint TEXT,compartment_id INTEGER);CREATE INDEX hints_parent ON memory_hints(memory_id,agent_id);CREATE VIRTUAL TABLE memory_hints_fts USING fts5(hint,content='memory_hints',content_rowid='rowid');CREATE TABLE session_transcripts(session_key TEXT PRIMARY KEY,source_id TEXT,agent_id TEXT,content TEXT,project TEXT,compartment_id INTEGER);CREATE VIRTUAL TABLE session_transcripts_fts USING fts5(content,content='session_transcripts',content_rowid='rowid');CREATE TABLE memory_artifacts(source_id TEXT PRIMARY KEY,source_path TEXT,agent_id TEXT,content TEXT,project TEXT,compartment_id INTEGER);CREATE VIRTUAL TABLE memory_artifacts_fts USING fts5(content,source_path,content='memory_artifacts',content_rowid='rowid');CREATE TABLE entities(id TEXT PRIMARY KEY,agent_id TEXT,name TEXT,canonical_name TEXT,compartment_id INTEGER);CREATE VIRTUAL TABLE entities_fts USING fts5(name,canonical_name,content='entities',content_rowid='rowid')",
	);
	up(raw);
	installCompartmentFts(raw, "memories_fts", null);
	const db = withFtsAdmissionWrites(raw);
	for (const base of FTS_BASES) {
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
						"INSERT INTO memories(id,content,agent_id,visibility) VALUES(?,?,?,'global') ON CONFLICT(id) DO UPDATE SET content=excluded.content",
					).run(id, body, agent);
				if (base === "memory_hints_fts") {
					db.prepare(
						"INSERT INTO memories(id,content,agent_id,visibility) VALUES(?,'anchor',?,'global') ON CONFLICT(id) DO NOTHING",
					).run(`parent-${id}`, agent);
					db.prepare(
						"INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET hint=excluded.hint",
					).run(id, `parent-${id}`, agent, body);
				}
				if (base === "session_transcripts_fts")
					db.prepare(
						"INSERT INTO session_transcripts(session_key,agent_id,content) VALUES(?,?,?) ON CONFLICT(session_key) DO UPDATE SET content=excluded.content",
					).run(id, agent, body);
				if (base === "memory_artifacts_fts")
					db.prepare(
						"INSERT INTO memory_artifacts(source_id,source_path,agent_id,content) VALUES(?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET content=excluded.content",
					).run(id, id, agent, body);
				if (base === "entities_fts")
					db.prepare(
						"INSERT INTO entities(id,agent_id,name,canonical_name) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,canonical_name=excluded.canonical_name",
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
			db.prepare(`DELETE FROM ${source} WHERE ${key}='H0'`).run();
			expect(read()).toEqual(before);
		} finally {
			raw.close();
		}
	});

test("the core keyword entry point uses read-admission shards", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility) VALUES('V1','alpha alpha status report','alice','global'),('V2','alpha beta status report notes','alice','global')",
		).run();
		const before = keywordSearch(raw, "alpha", 20, scope);
		expect(before.map((row) => row.id)).toEqual(["V1", "V2"]);
		for (let i = 0; i < 3; i++)
			db.prepare("INSERT INTO memories(id,content,agent_id,visibility) VALUES(?,?,'bob','private')").run(
				`H${i}`,
				`alpha private ${i}`,
			);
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
				"INSERT INTO memories(id,content,agent_id,visibility) VALUES('V1','alpha alpha status report','alice','global'),('V2','beta status report notes','alice','global'),('H','alpha private','bob','private')",
			).run();
		changed.raw
			.prepare("INSERT INTO org_jobs VALUES('job','classify-preparing','pending',?)")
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
		db.prepare("INSERT INTO memories(id,content,agent_id,visibility) VALUES('V1','alpha','alice','global')").run();
		const original = raw
			.query("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '*_fts__admission_[0-9]*' ORDER BY name")
			.all();
		raw
			.prepare("INSERT INTO org_jobs VALUES('job','classify-preparing','pending',?)")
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
			"INSERT INTO memories(id,content,agent_id,visibility,compartment_id) VALUES(?,?,'alice','global',NULL)",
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
			"INSERT INTO memories(id,content,agent_id,visibility,compartment_id) VALUES('V1','alpha alpha status report','alice','global',NULL),('V2','beta status report notes','alice','global',NULL)",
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
			.prepare("INSERT INTO org_jobs VALUES('job','classify-preparing','pending',?)")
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
			"INSERT INTO memories(id,content,agent_id,visibility,project,compartment_id) VALUES(?,?,?,'global',?,?)",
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
		db.prepare("UPDATE memories SET content='alpha alpha alpha alpha' WHERE id='V2'").run();
		expect(read()).not.toEqual(before);
		expect(raw.query("SELECT count(*) n FROM fts_shard_dirty").get()).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});
