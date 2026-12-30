import {
	isolationCall,
	maintenanceCall,
	migrate,
	open,
	openConnection,
	coreCall,
	initializeFtsPartitionRepairs as partitionRepair,
	type ClassificationJobProgress,
	type ClassificationTarget,
	type ContentRead,
	type Connection as Database,
	type CoreHandle,
	type IsolationPrincipal,
	type ReaderInput,
} from "@signet/core-binding";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import {
	withFtsAdmissionWrites,
	flushFtsAdmissionWrites,
	repairFtsAdmissionStepInTx,
	hasPendingFtsAdmissionRepair,
	FTS_BASES,
	installCompartmentFts,
} from "../../src/compartment-shards";

import type { FtsBase } from "../../src/compartment-shards";

let templateDirectory = "";
let templatePath = "";
const fixtureConnections: Database[] = [];
beforeAll(() => {
	templateDirectory = mkdtempSync(join(tmpdir(), "fts-prefix-"));
	templatePath = join(templateDirectory, "prefix.db");
	migrate(templatePath, { networkFilesystem: false, now: new Date().toISOString() });
});
afterEach(() => {
	for (const connection of fixtureConnections.splice(0)) connection.close();
});
afterAll(() => rmSync(templateDirectory, { recursive: true, force: true }));

const handles = new WeakMap<object, CoreHandle>();
function connect(path: string, repairWrite = false): Database {
	const handle = open(path, {
		networkFilesystem: false,
		repair: true,
		repairWrite,
		lock: "file",
		now: new Date().toISOString(),
	});
	const raw = handle.connection();
	handles.set(raw, handle);
	return raw;
}
function coreHandle(db: object): CoreHandle {
	const handle = handles.get(db);
	if (!handle) throw new Error("fixture core handle missing");
	return handle;
}
function admissionWrites<T extends Database>(raw: T): T {
	const db = withFtsAdmissionWrites(raw);
	handles.set(db, coreHandle(raw));
	return db;
}
function fixture(path = ":memory:", drain = true) {
	if (path !== ":memory:" && !existsSync(path)) copyFileSync(templatePath, path);
	const raw = connect(path);
	fixtureConnections.push(raw);
	if (path === ":memory:") raw.migrate({ now: new Date().toISOString() });
	raw.exec(
		"DELETE FROM agents WHERE 1; INSERT INTO users(id,username,display_name,role,status) VALUES('alice-user','alice','alice','member','active'); INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('alice-session','alice-user','browser','h','2099-01-01T00:00:00.000Z'); INSERT INTO agents(id,created_at,updated_at) VALUES('alice','fixture','fixture'),('bob','fixture','fixture'),('org-agent','fixture','fixture'); UPDATE organization SET claimed_at='2020-01-01T00:00:00.000Z',organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1",
	);
	installCompartmentFts(raw, "memories_fts", null);
	const db = admissionWrites(raw);
	for (const base of drain ? FTS_BASES : []) {
		let ready = false;
		for (let turn = 0; turn < 10 && !ready; turn++) ready = repairFtsAdmissionStepInTx(raw, base).phase === "ready";
		if (!ready) throw new Error("FTS fixture repair did not finish");
	}
	return { raw, db };
}
function reader(agentId = "alice", projects: string[] | null = null): ReaderInput {
	return {
		principal: {
			kind: "user",
			userId: "alice-user",
			credential: { kind: "session", id: "alice-session" },
			role: "member",
			permissions: ["recall"],
			compliance: false,
			sessionId: "alice-session",
			sourceKeyId: null,
			boundAgentId: null,
			allowedProjects: null,
		},
		requestedReach: { kind: "own", agentId },
		projects,
		now: new Date().toISOString(),
	};
}
function admittedFtsShardTables(db: object, base: FtsBase, agentId = "alice", projects: string[] | null = null) {
	const answer = isolationCall(coreHandle(db), "content.read", {
		reader: reader(agentId, projects),
		read: { op: "shards", base },
	});
	if (answer.op !== "shards") throw new Error(`content.read answered ${answer.op}`);
	return answer.result;
}
function keywordSearch(db: object, query: string, limit: number, agentId = "alice") {
	return isolationCall(coreHandle(db), "search.keyword", {
		reader: reader(agentId),
		query,
		filters: {},
		limit,
	}).results.map(({ id, score }) => ({ id, score }));
}
const officer: IsolationPrincipal = {
	kind: "user",
	userId: "officer-user",
	credential: { kind: "session", id: "officer-session" },
	role: "admin",
	permissions: ["remember", "recall", "modify", "forget", "recover", "admin", "classify", "audit"],
	compliance: true,
	sessionId: "officer-session",
	sourceKeyId: null,
	boundAgentId: null,
	allowedProjects: null,
};
const seedShared =
	"INSERT OR IGNORE INTO users(id,username,display_name,role,compliance,status) VALUES('officer-user','officer','officer','admin',1,'active'); INSERT OR IGNORE INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('officer-session','officer-user','browser','h','2099-01-01T00:00:00.000Z'); INSERT OR IGNORE INTO classifications(id,name) VALUES('cls_hidden','Hidden'),('cls_shared','Shared'); INSERT OR IGNORE INTO classification_audience VALUES('cls_shared','user','alice-user')";
function stageClassification(db: Database, id: "cls_hidden" | "cls_shared", target: ClassificationTarget): string {
	db.exec(seedShared);
	for (const [projection, store] of [
		["vec_embeddings", "embeddings"],
		["vec_embeddings_staging", "embeddings_staging"],
	] as const) {
		let phase = "";
		for (let turn = 0; turn < 20 && phase !== "ready" && phase !== "unavailable"; turn++)
			phase = maintenanceCall(coreHandle(db), "index.admissionRepairStep", {
				requestId: crypto.randomUUID(),
				now: new Date().toISOString(),
				scope: {
					kind: "workspaceBackup",
					principal: { kind: "workspaceMaintenance", operatorId: "fts-admission-test", local: true },
				},
				projection,
				store,
				budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
			}).phase;
		expect(["ready", "unavailable"]).toContain(phase);
	}
	return enqueueClassification(db, id, target);
}
function enqueueClassification(db: Database, id: string, target: ClassificationTarget): string {
	const queued = isolationCall(coreHandle(db), "classification.mutate", {
		op: "enqueue",
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		principal: officer,
		id,
		target,
		remove: false,
	});
	if (queued.op !== "enqueue") throw new Error(`classification.mutate answered ${queued.op}`);
	return queued.result.jobId;
}
function executeTurn(db: object, jobId: string, agentId: string): ClassificationJobProgress {
	const turn = isolationCall(coreHandle(db), "classification.mutate", {
		op: "execute",
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		principal: { kind: "systemJob", jobId, agentId },
		jobId,
	});
	if (turn.op !== "execute") throw new Error(`classification.mutate answered ${turn.op}`);
	return turn.result;
}
function preparing(raw: Database, jobId: string): boolean {
	return (
		raw.query<{ kind: string }, [string]>("SELECT kind FROM org_jobs WHERE id=?").get(jobId)?.kind ===
		"classify-preparing"
	);
}
function fence(raw: Database, jobId: string): string | undefined {
	return raw
		.query<{ phase: string }, [string]>("SELECT phase FROM fts_shard_repairs WHERE base='memories_fts' AND job_id=?")
		.get(jobId)?.phase;
}
function runJob(raw: Database, jobId: string, agentId: string, between: () => void = () => {}): number {
	for (let turn = 1; turn <= 5000; turn++) {
		const progress = executeTurn(raw, jobId, agentId);
		if (progress.status === "complete") return turn;
		if (progress.status !== "running" && progress.status !== "pending")
			throw new Error(`classification job ended ${progress.status}`);
		between();
	}
	throw new Error("classification job did not finish");
}

for (const base of FTS_BASES.filter((base) => base !== "session_transcript_turns_fts"))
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
				admittedFtsShardTables(raw, base).flatMap((table) =>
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

function bulk(db: Database, prefix: string, agent: string, count = 150): void {
	db.prepare(
		"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<?) INSERT INTO memories(id,content,agent_id,visibility,project,created_at,updated_at) SELECT ?||i,'filler note',?,'private',NULL,'2026-12-09','2026-12-09' FROM c",
	).run(count, prefix, agent);
}

function drainAdmission(raw: Database): void {
	for (const base of FTS_BASES) {
		let ready = false;
		for (let turn = 0; turn < 100 && !ready; turn++) ready = repairFtsAdmissionStepInTx(raw, base).phase === "ready";
		expect(ready).toBe(true);
	}
}

test("another agent's writes during fence preparation retain unique keyword results", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A1','alpha one','alice','global','2026-12-09','2026-12-09'),('B1','alpha bob','bob','private','2026-12-09','2026-12-09')",
		).run();
		bulk(db, "BF", "bob");
		drainAdmission(raw);
		const jobId = stageClassification(raw, "cls_shared", { kind: "agent", id: "bob", agentId: "bob" });
		let wrote = false;
		runJob(raw, jobId, "bob", () => {
			if (wrote || fence(raw, jobId) !== "prepared") return;
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A2','alpha two','alice','global','2026-12-09','2026-12-09')",
			).run();
			db.prepare("UPDATE memories SET content='alpha one edited' WHERE id='A1'").run();
			wrote = true;
		});
		expect(wrote).toBe(true);
		expect(raw.query(duplicateMembers).all()).toEqual([]);
		drainAdmission(raw);
		expect(
			keywordSearch(raw, "alpha", 20)
				.map((row) => row.id)
				.sort(),
		).toEqual(["A1", "A2"]);
		expect(keywordSearch(raw, "edited", 20).map((row) => row.id)).toEqual(["A1"]);
		expect(keywordSearch(raw, "alpha", 20, "bob").map((row) => row.id)).toEqual(["B1"]);
		expect(raw.query(duplicateMembers).all()).toEqual([]);
	} finally {
		raw.close();
	}
});

test("startup duplicate scanning does not schedule work while a fence owns the base", () => {
	const { raw, db: writer } = fixture();
	bulk(writer, "BF", "bob");
	drainAdmission(raw);
	raw.exec("DELETE FROM fts_shard_repairs WHERE base='memories_fts:duplicate_scan'");
	const directory = mkdtempSync(join(tmpdir(), "native-fts-restart-"));
	const path = join(directory, "restart.db");
	raw.prepare("VACUUM INTO ?").run(path);
	raw.close();
	const restarted = connect(path, true);
	try {
		const db = admissionWrites(restarted);
		const jobId = stageClassification(db, "cls_shared", { kind: "agent", id: "bob", agentId: "bob" });
		let owned = 0;
		runJob(restarted, jobId, "bob", () => {
			if (fence(restarted, jobId) === undefined) return;
			expect(hasPendingFtsAdmissionRepair(db, "memories_fts")).toBe(false);
			owned++;
		});
		expect(owned).toBeGreaterThan(0);
		expect(hasPendingFtsAdmissionRepair(db, "memories_fts")).toBe(true);
		drainAdmission(db);
		expect(hasPendingFtsAdmissionRepair(db, "memories_fts")).toBe(false);
	} finally {
		restarted.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("background repair commits progress on expired turns and resumes on the next owner", () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-deadline-"));
	const path = join(dir, "index.db");
	const { raw } = fixture(path);
	const turn = (owner: Database) => {
		owner.exec("BEGIN IMMEDIATE");
		const result = repairFtsAdmissionStepInTx(owner, "memories_fts", 100, performance.now() - 1);
		owner.exec("COMMIT");
		return result;
	};
	const admitted = (owner: Database) =>
		owner.prepare("SELECT count(*) n FROM fts_shard_members WHERE base='memories_fts'").get()?.n;
	try {
		bulk(raw, "deadline-", "alice", 100);
		const partial = turn(raw);
		expect(partial).toEqual({ phase: "copying", updated: 1 });
		expect(admitted(raw)).toBe(partial.updated);
		raw.close();
		const restarted = connect(path);
		try {
			expect(admitted(restarted)).toBe(partial.updated);
			let resumed = turn(restarted);
			expect(resumed.updated).toBe(1);
			for (let turns = 0; turns < 100 && resumed.phase !== "ready"; turns++) resumed = turn(restarted);
			expect(resumed.phase).toBe("ready");
			expect(hasPendingFtsAdmissionRepair(restarted, "memories_fts")).toBe(false);
			expect(admitted(restarted)).toBe(100);
			expect(keywordSearch(restarted, "filler", 100)).toHaveLength(100);
		} finally {
			restarted.close();
		}
	} finally {
		raw.close();
		rmSync(dir, { recursive: true, force: true });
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
		const before = keywordSearch(raw, "alpha", 20);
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
		expect(keywordSearch(raw, "alpha", 20)).toHaveLength(2);
		raw.close();
		const reopened = connect(path);
		try {
			const owner = admissionWrites(reopened);
			expect(hasPendingFtsAdmissionRepair(owner, "memories_fts")).toBe(true);
			owner.exec("BEGIN");
			const expired = repairFtsAdmissionStepInTx(owner, "memories_fts", 1, performance.now() - 1);
			expect(expired.updated).toBe(1);
			expect(hasPendingFtsAdmissionRepair(owner, "memories_fts")).toBe(true);
			expect(repairFtsAdmissionStepInTx(owner, "memories_fts", 1).updated).toBeLessThanOrEqual(1);
			owner.exec("ROLLBACK");
			drainAdmission(owner);
			expect(keywordSearch(reopened, "alpha", 20)).toEqual(before);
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
			const matches = admittedFtsShardTables(raw, "memory_hints_fts").flatMap((table) =>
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
		const before = keywordSearch(raw, "alpha", 20);
		expect(before.map((row) => row.id)).toEqual(["V1", "V2"]);
		for (let i = 0; i < 3; i++)
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,'bob','private','2026-12-09','2026-12-09')",
			).run(`H${i}`, `alpha private ${i}`);
		expect(keywordSearch(raw, "alpha", 20)).toEqual(before);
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
		runJob(
			changed.raw,
			stageClassification(changed.raw, "cls_hidden", { kind: "agent", id: "bob", agentId: "bob" }),
			"bob",
		);
		const read = (raw: Database) =>
			admittedFtsShardTables(raw, "memories_fts").flatMap((table) =>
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
		const jobId = stageClassification(raw, "cls_hidden", { kind: "memory", id: "V1", agentId: "alice" });
		for (let turn = 0; turn < 100 && fence(raw, jobId) !== "prepared"; turn++)
			expect(executeTurn(raw, jobId, "alice").phase).toBe("preparing-shards");
		expect(fence(raw, jobId)).toBe("prepared");
		const cancelled = isolationCall(coreHandle(raw), "classification.mutate", {
			op: "cancel",
			requestId: crypto.randomUUID(),
			now: new Date().toISOString(),
			principal: officer,
			jobId,
		});
		expect(cancelled.op).toBe("cancel");
		let status = "";
		for (let turn = 0; turn < 100 && status !== "cancelled"; turn++) status = executeTurn(raw, jobId, "alice").status;
		expect(status).toBe("cancelled");
		expect(
			raw
				.query(
					"SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '*_fts__admission_[0-9]*' ORDER BY name",
				)
				.all(),
		).toEqual(original);
		expect(raw.query("SELECT count(*) n FROM fts_shard_repair_partitions").get()).toEqual({ n: 0 });
		expect(admittedFtsShardTables(raw, "memories_fts")).toHaveLength(1);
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
		const before = admittedFtsShardTables(raw, "memories_fts");
		const budget = { maxRows: 2, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 };
		let result = isolationCall(coreHandle(raw), "fts.partition", {
			requestId: "rebuild-0",
			now: new Date().toISOString(),
			principal: { kind: "local" },
			action: "rebuild",
			base: "memories_fts",
			budget,
		});
		let pages = 1;
		for (; pages < 100 && !result.complete; pages++) {
			expect(admittedFtsShardTables(raw, "memories_fts")).toEqual(before);
			result = isolationCall(coreHandle(raw), "fts.partition", {
				requestId: `rebuild-${pages}`,
				now: new Date().toISOString(),
				principal: { kind: "local" },
				action: "rebuild",
				base: "memories_fts",
				budget,
				...(result.cursor ? { cursor: result.cursor } : {}),
			});
		}
		expect(result.phase).toBe("ready");
		expect(pages).toBeGreaterThanOrEqual(25);
		const after = admittedFtsShardTables(raw, "memories_fts");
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
			admittedFtsShardTables(raw, "memories_fts").flatMap((table) =>
				raw
					.prepare<{ id: string; rank: number }, []>(
						`SELECT m.id,bm25(${table}) rank FROM ${table} JOIN memories m ON m.rowid=${table}.rowid WHERE ${table} MATCH 'alpha OR beta' ORDER BY rank,m.id`,
					)
					.all(),
			);
		const before = read();
		const jobId = stageClassification(raw, "cls_hidden", { kind: "memory", id: "V1", agentId: "alice" });
		raw.exec(
			"CREATE TRIGGER fail_apply BEFORE INSERT ON classification_assignments BEGIN SELECT RAISE(ABORT,'apply_failed'); END",
		);
		let turns = 0;
		let failure = "";
		for (; turns < 100 && failure === ""; turns++) {
			try {
				expect(executeTurn(raw, jobId, "alice").phase).toBe("preparing-shards");
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
			}
			expect(read()).toEqual(before);
			expect(preparing(raw, jobId)).toBe(true);
		}
		expect(turns).toBeGreaterThan(1);
		expect(failure).toContain("apply_failed");
		raw.exec("DROP TRIGGER fail_apply");
		runJob(raw, jobId, "alice");
		drainAdmission(raw);
		const after = read();
		expect(after.map((row) => row.id)).toEqual(["V2"]);
		db.prepare("UPDATE memories SET content='alpha alpha alpha secret beta' WHERE id='V1'").run();
		expect(read()).toEqual(after);
		const rowid = raw.prepare<{ rowid: number }, []>("SELECT rowid FROM memories WHERE id='V1'").get()?.rowid;
		if (typeof rowid !== "number") throw new Error("visible fixture row is missing");
		db.prepare("DELETE FROM memories WHERE id='V1'").run();
		expect(read()).toEqual(after);
		expect(
			raw.prepare("SELECT COUNT(*) n FROM fts_shard_members WHERE base='memories_fts' AND rowid=?").get(rowid),
		).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});

test("a slow publication commits with its label in the same turn", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha status','alice','global','2026-12-09','2026-12-09')",
		).run();
		const jobId = stageClassification(raw, "cls_hidden", { kind: "memory", id: "V1", agentId: "alice" });
		raw.exec(
			"CREATE TEMP TRIGGER slow_publish AFTER UPDATE OF active_generation ON fts_shard_repairs WHEN old.job_id IS NOT NULL BEGIN SELECT (WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000000) SELECT max(i) FROM n); END",
		);
		const published = () =>
			raw.query("SELECT active_generation FROM fts_shard_repairs WHERE base='memories_fts'").get();
		const before = published();
		let turn = executeTurn(raw, jobId, "alice");
		for (let turns = 1; turns < 100 && turn.status !== "complete"; turns++) {
			expect(turn.phase).toBe("preparing-shards");
			expect(published()).toEqual(before);
			turn = executeTurn(raw, jobId, "alice");
		}
		expect(turn.status).toBe("complete");
		expect(published()).not.toEqual(before);
		drainAdmission(raw);
		expect(keywordSearch(raw, "alpha", 10)).toEqual([]);
	} finally {
		raw.close();
	}
});

test("a keyword fence does not publish a job queued behind a running one", () => {
	const { raw, db } = fixture();
	try {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha status','alice','global','2026-12-09','2026-12-09')",
		).run();
		const first = stageClassification(raw, "cls_shared", { kind: "agent", id: "alice", agentId: "alice" });
		const second = stageClassification(raw, "cls_hidden", { kind: "memory", id: "V1", agentId: "alice" });
		raw.prepare("UPDATE org_jobs SET kind='classify',status='running' WHERE id=?").run(first);
		const published = () =>
			raw.query("SELECT active_generation FROM fts_shard_repairs WHERE base='memories_fts'").get();
		const before = published();
		for (let turn = 0; turn < 30; turn++) {
			executeTurn(raw, second, "alice");
			expect(published()).toEqual(before);
		}
		expect(executeTurn(raw, second, "alice").status).toBe("pending");
		raw.prepare("UPDATE org_jobs SET status='complete' WHERE id=?").run(first);
		runJob(raw, second, "alice");
		expect(published()).not.toEqual(before);
		drainAdmission(raw);
		expect(keywordSearch(raw, "alpha", 10)).toEqual([]);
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
			admittedFtsShardTables(raw, "memories_fts", "alice", ["visible"]).flatMap((table) =>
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
		expect(hasPendingFtsAdmissionRepair(raw, "entities_fts", "alice")).toBe(true);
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
		reopened = connect(path);
		const resumed = admissionWrites(reopened);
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
				expect(() => admittedFtsShardTables(resumed, "entities_fts")).toThrow("fts_shard_repair_pending");
			ready = result.phase === "ready";
		}
		expect(ready).toBe(true);
		const complete = reopened;
		const actual = admittedFtsShardTables(complete, "entities_fts")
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
		expect(admittedFtsShardTables(complete, "entities_fts", "bob")).toEqual([]);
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
			const before = keywordSearch(raw, "alpha", 20);
			if (hiddenJob) {
				const jobId = stageClassification(raw, "cls_hidden", { kind: "agent", id: "bob", agentId: "bob" });
				for (let t = 0; t < 100 && fence(raw, jobId) !== "prepared"; t++)
					expect(executeTurn(raw, jobId, "bob").phase).toBe("preparing-shards");
				expect(fence(raw, jobId)).toBe("prepared");
			}
			db.prepare(
				"WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<150) INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) SELECT 'H'||i,'alpha private','bob','private','2026-12-09','2026-12-09' FROM c",
			).run();
			expect(keywordSearch(raw, "alpha", 20)).toEqual(before);
			for (let t = 0; t < 100; t++) {
				const result = repairFtsAdmissionStepInTx(raw, "memories_fts", 2);
				expect(result.updated).toBeLessThanOrEqual(2);
				expect(keywordSearch(raw, "alpha", 20)).toEqual(before);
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
		db.prepare("UPDATE agents SET policy_group='staff' WHERE id IN ('alice','bob')").run();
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
		const jobId = stageClassification(raw, "cls_hidden", { kind: "memory", id: "D1", agentId: "alice" });
		runJob(raw, jobId, "alice");
		expect(
			raw
				.query(
					"SELECT count(*) n FROM fts_shard_dirty d JOIN memories m ON m.rowid=d.rowid WHERE d.base='memories_fts' AND m.id<>'D1'",
				)
				.get(),
		).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});
test("an expired fence turn leaves a prepared keyword base unpublished while rows are dirty", () => {
	const { raw, db } = fixture();
	try {
		raw.exec(
			"DELETE FROM embedding_index_state; DROP TABLE IF EXISTS vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('V1','alpha status','alice','global','2026-12-09','2026-12-09')",
		).run();
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES('E1','E1','V1','memory','alice',?,3,'','2026-12-09')",
		).run(Buffer.from(new Float32Array([1, 0, 0]).buffer));
		drainAdmission(raw);
		const jobId = stageClassification(raw, "cls_hidden", { kind: "memory", id: "V1", agentId: "alice" });
		const repairState = () =>
			raw
				.query(
					"SELECT phase,job_id,(SELECT count(*) FROM fts_shard_dirty WHERE base='memories_fts') dirty FROM fts_shard_repairs WHERE base='memories_fts'",
				)
				.get();
		const prepared = { phase: "prepared", job_id: null, dirty: 0 };
		const vectorState = () =>
			raw.query("SELECT phase FROM vector_shard_repairs WHERE projection='vec_embeddings'").get();
		raw.exec("UPDATE fts_shard_repairs SET phase='prepared',job_id='held' WHERE base='memories_fts'");
		for (let turn = 0; turn < 20 && vectorState()?.phase !== "prepared"; turn++)
			expect(executeTurn(raw, jobId, "alice").phase).toBe("preparing-shards");
		raw.exec("UPDATE fts_shard_repairs SET phase='pending',job_id=NULL WHERE base='memories_fts'");
		for (let turn = 0; turn < 10 && !Bun.deepEquals(repairState(), prepared); turn++)
			repairFtsAdmissionStepInTx(raw, "memories_fts");
		expect(repairState()).toEqual(prepared);
		raw.exec("UPDATE memories SET content='fresh words' WHERE id='V1'");
		raw.exec(
			"CREATE TEMP VIEW fts_shard_pending_rows AS SELECT * FROM main.fts_shard_pending_rows WHERE (WITH RECURSIVE n(i) AS (VALUES(length(base)) UNION ALL SELECT i+1 FROM n WHERE i<1000000) SELECT max(i) FROM n)>0",
		);
		for (let turn = 0; turn === 0 || (turn < 20 && vectorState()?.phase !== "prepared"); turn++) {
			raw.exec("UPDATE vector_shard_repairs SET phase='verify',cursor='' WHERE projection='vec_embeddings'");
			expect(executeTurn(raw, jobId, "alice").phase).toBe("preparing-shards");
			expect(repairState()).toEqual({ ...prepared, dirty: 1 });
		}
		expect(vectorState()?.phase).toBe("prepared");
		raw.exec("DROP VIEW temp.fts_shard_pending_rows");
		runJob(raw, jobId, "alice");
		expect(
			raw
				.query(
					"SELECT count(*) n FROM fts_shard_dirty d JOIN memories m ON m.rowid=d.rowid WHERE d.base='memories_fts' AND m.id<>'V1'",
				)
				.get(),
		).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});

test("a keyword fence drains rows dirtied in a base it already owns before it publishes", () => {
	const { raw } = fixture();
	try {
		bulk(raw, "O", "alice", 250);
		drainAdmission(raw);
		const jobId = stageClassification(raw, "cls_hidden", { kind: "memory", id: "O1", agentId: "alice" });
		for (let turn = 0; turn < 20 && fence(raw, jobId) === undefined; turn++) executeTurn(raw, jobId, "alice");
		expect(fence(raw, jobId)).toBeDefined();
		expect(preparing(raw, jobId)).toBe(true);
		raw.exec("UPDATE memories SET content='fresh words' WHERE id='O2'");
		runJob(raw, jobId, "alice");
		expect(
			raw
				.query(
					"SELECT count(*) n FROM fts_shard_dirty d JOIN memories m ON m.rowid=d.rowid WHERE d.base='memories_fts' AND m.id<>'O1'",
				)
				.get(),
		).toEqual({ n: 0 });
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
		const jobId = stageClassification(raw, "cls_hidden", { kind: "agent", id: "bob", agentId: "bob" });
		for (let t = 0; t < 100 && fence(raw, jobId) !== "prepared"; t++)
			expect(executeTurn(raw, jobId, "bob").phase).toBe("preparing-shards");
		expect(fence(raw, jobId)).toBe("prepared");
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
		const before = keywordSearch(raw, "alpha", 20);
		raw.exec("UPDATE fts_shard_repairs SET active_generation=0,phase='pending' WHERE base='memories_fts'");
		partitionRepair(raw);
		expect(() => keywordSearch(raw, "alpha", 20)).toThrow("fts_shard_repair_pending");
		let ready = false;
		for (let i = 0; i < 50 && !ready; i++) ready = repairFtsAdmissionStepInTx(raw, "memories_fts", 1).phase === "ready";
		expect(ready).toBe(true);
		expect(keywordSearch(raw, "alpha", 20)).toEqual(before);
		expect(raw.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
	} finally {
		raw.close();
	}
});
test("a fence does identical work regardless of another agent's retired partitions", () => {
	const run = (bobJob: boolean) => {
		const { raw, db } = fixture();
		try {
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('A1','alpha alice','alice','global','2026-12-09','2026-12-09')",
			).run();
			bulk(raw, "alice-", "alice", 120);
			bulk(raw, "bob-", "bob", 800);
			drainAdmission(raw);
			if (bobJob)
				runJob(raw, stageClassification(raw, "cls_shared", { kind: "agent", id: "bob", agentId: "bob" }), "bob");
			const bobMembers = raw.query(`SELECT k.id,k.retired_generation,m.rowid FROM fts_shard_keys k
				 JOIN fts_shard_members m ON m.partition_id=k.id WHERE k.base='memories_fts' AND k.agent_id='bob'
				 ORDER BY k.id,m.rowid`);
			const bobBefore = bobMembers.all();
			expect(bobBefore.filter((row) => row.retired_generation !== null)).toHaveLength(bobJob ? 800 : 0);
			const jobId = stageClassification(raw, "cls_shared", { kind: "agent", id: "alice", agentId: "alice" });
			raw.exec(`CREATE TEMP TABLE fence_work(operation TEXT, base TEXT, unit INTEGER);
				 CREATE TEMP TRIGGER fence_phase AFTER UPDATE ON fts_shard_repairs
				 WHEN (old.job_id IS NOT NULL OR new.job_id IS NOT NULL) AND old.phase IS NOT new.phase
				 BEGIN INSERT INTO fence_work VALUES(new.phase,new.base,0); END;
				 CREATE TEMP TRIGGER fence_verify AFTER UPDATE OF cursor,partition_cursor ON fts_shard_repairs
				 WHEN old.job_id IS NOT NULL AND old.phase='verify' AND new.phase='verify' AND
				 (new.cursor IS NOT old.cursor OR new.partition_cursor IS NOT old.partition_cursor)
				 BEGIN INSERT INTO fence_work
				 SELECT 'verified',new.base,m.rowid FROM fts_shard_members m
				 WHERE m.partition_id=CASE WHEN new.cursor=0 THEN new.partition_cursor-1 ELSE new.partition_cursor END
				 AND m.rowid>CASE WHEN m.partition_id=old.partition_cursor THEN old.cursor ELSE 0 END
				 AND (new.cursor=0 OR m.rowid<=new.cursor) ORDER BY m.rowid; END;
				 CREATE TEMP TRIGGER fence_insert AFTER INSERT ON fts_shard_members
				 BEGIN INSERT INTO fence_work VALUES(CASE WHEN EXISTS(
				 SELECT 1 FROM fts_shard_repairs WHERE base=new.base AND building_generation=new.generation AND job_id IS NOT NULL
				 ) THEN 'copy' ELSE 'insert' END,new.base,new.rowid); END;
				 CREATE TEMP TRIGGER fence_delete AFTER DELETE ON fts_shard_members
				 BEGIN INSERT INTO fence_work VALUES('delete',old.base,old.rowid); END;`);
			runJob(raw, jobId, "alice");
			const work = raw
				.query<{ operation: string; base: string; unit: number }, []>(
					"SELECT operation,base,unit FROM fence_work ORDER BY rowid",
				)
				.all();
			const memoryWork = work.filter((row) => row.base === "memories_fts");
			expect(memoryWork.filter((row) => row.operation === "copy")).toHaveLength(121);
			expect(memoryWork.filter((row) => row.operation === "verified")).toHaveLength(121);
			expect(memoryWork.filter((row) => row.operation === "prepared")).toHaveLength(1);
			expect(bobMembers.all()).toEqual(bobBefore);
			expect(hasPendingFtsAdmissionRepair(raw, "memories_fts", "bob")).toBe(bobJob);
			const members = raw
				.query(`SELECT m.id,k.visibility,k.project FROM fts_shard_members f
				 JOIN fts_shard_keys k ON k.id=f.partition_id JOIN memories m ON m.rowid=f.rowid
				 WHERE f.base='memories_fts' AND k.agent_id='alice' AND k.retired_generation IS NULL ORDER BY m.id`)
				.all();
			expect(members).toEqual(
				raw.query("SELECT id,visibility,project FROM memories WHERE agent_id='alice' ORDER BY id").all(),
			);
			const plans = raw
				.prepare<{ detail: string }, [string, string]>(
					"EXPLAIN QUERY PLAN SELECT id FROM fts_shard_keys WHERE base=? AND retired_generation IS NOT NULL AND agent_id=? ORDER BY id LIMIT 1",
				)
				.all("memories_fts", "alice")
				.map((row) => row.detail);
			expect(plans.length).toBeGreaterThan(0);
			expect(plans.every((detail) => detail.includes("base=? AND agent_id=?"))).toBe(true);
			return { work, members };
		} finally {
			raw.close();
		}
	};
	expect(run(true)).toEqual(run(false));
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
		const jobId = stageClassification(raw, "cls_hidden", { kind: "memory", id: "A1", agentId: "alice" });
		runJob(raw, jobId, "alice", () => {
			if (fence(raw, jobId) !== undefined)
				expect(
					raw
						.query(
							"SELECT count(*) n FROM fts_shard_dirty d JOIN memories m ON m.rowid=d.rowid WHERE d.base='memories_fts' AND m.agent_id='bob'",
						)
						.get(),
				).toEqual({ n: 150 });
		});
		expect(
			raw
				.query(
					"SELECT count(*) n FROM fts_shard_dirty d JOIN memories m ON m.rowid=d.rowid WHERE d.base='memories_fts' AND m.agent_id='bob'",
				)
				.get(),
		).toEqual({ n: 150 });
		const bob = "bob";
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
		const bob = "bob";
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
		expect(() => keywordSearch(raw, "alpha", 20)).toThrow("fts_shard_repair_pending");
		expect(keywordSearch(raw, "alpha", 20, bob)).toEqual(bobBefore);
		let ready = false;
		for (let turn = 0; turn < 10 && !ready; turn++)
			ready = raw.transaction(() => repairFtsAdmissionStepInTx(raw, "memories_fts", 2))().phase === "ready";
		expect(ready).toBe(true);
		expect(
			keywordSearch(raw, "alpha", 20)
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
	const writer = connect(path);
	try {
		const db = admissionWrites(writer);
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
test("a wrapped write waits for another process's write lock instead of failing busy", async () => {
	const dir = mkdtempSync(join(tmpdir(), "fts-write-lock-"));
	const path = join(dir, "index.db");
	const { raw, db } = fixture(path);
	raw.exec("CREATE TABLE unrelated_rows(id TEXT PRIMARY KEY)");
	const holder = Bun.spawn(
		[
			process.execPath,
			"-e",
			'import {Database} from "bun:sqlite"; const db=new Database(process.argv[1]); db.exec("BEGIN IMMEDIATE"); db.exec("INSERT INTO unrelated_rows VALUES(\'theirs\')"); console.log("locked"); Bun.sleepSync(500); db.exec("COMMIT"); db.close();',
			path,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	try {
		const reader = holder.stdout.getReader();
		let output = "";
		while (!output.includes("locked")) {
			const chunk = await reader.read();
			if (chunk.done) throw new Error(`lock holder exited: ${await new Response(holder.stderr).text()}`);
			output += new TextDecoder().decode(chunk.value);
		}
		db.prepare("INSERT INTO unrelated_rows(id) VALUES ('mine')").run();
		expect(await holder.exited).toBe(0);
		expect(raw.query("SELECT id FROM unrelated_rows ORDER BY id").all()).toEqual([{ id: "mine" }, { id: "theirs" }]);
	} finally {
		holder.kill();
		raw.close();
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
		const writer = connect(path);
		try {
			const db = admissionWrites(writer);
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
			expect(keywordSearch(writer, "alpha", 20).map((row) => row.id)).toEqual(["entry"]);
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
	const raw = connect(path);
	const compiled: string[] = [];
	const counting = new Proxy(Object.assign(raw, { compiled }), {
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
	handles.set(counting, coreHandle(raw));
	return counting;
}
function countingWriter(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const path = join(dir, "index.db");
	fixture(path).raw.close();
	const writer = countingDatabase(path);
	return { dir, path, writer, db: admissionWrites(writer) };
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
			keywordSearch(writer, "alpha", 20)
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
			keywordSearch(writer, "cached", 20)
				.map((row) => row.id)
				.sort(),
		).toEqual(["after", "before"]);
	} finally {
		writer.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
test("admitting rows runs the admission statements in the native connection, not the JS writer", () => {
	const { dir, writer, db } = countingWriter("fts-admission-statements-");
	const member = "INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES(?,?,?,?)";
	try {
		for (const id of ["one", "two", "three"])
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,'alice','global','2026-12-09','2026-12-09')",
			).run(id, `alpha ${id}`);
		expect(writer.compiled.filter((sql) => sql === member)).toHaveLength(0);
		expect(writer.query("SELECT count(*) n FROM fts_shard_members WHERE base='memories_fts'").get()).toEqual({ n: 3 });
		expect(
			keywordSearch(writer, "alpha", 20)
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
		const reopened = connect(path);
		try {
			const owner = admissionWrites(reopened);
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
			const reopened = connect(path);
			try {
				const owner = admissionWrites(reopened);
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
		const before = keywordSearch(raw, "alpha", 20);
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
		expect(keywordSearch(raw, "alpha", 20)).toEqual(before);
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
		expect(
			raw
				.query(
					"SELECT m.id FROM fts_shard_members f JOIN fts_shard_keys k ON k.id=f.partition_id JOIN memories m ON m.rowid=f.rowid WHERE f.base='memories_fts' AND k.retired_generation IS NULL",
				)
				.all(),
		).toEqual([{ id: "native" }]);
		raw.exec("ROLLBACK");
		expect(keywordSearch(raw, "alpha", 20)).toEqual([]);
		expect(raw.prepare("SELECT 1 FROM memories WHERE id='native'").get()).toBeNull();
	} finally {
		raw.close();
	}
});

test("a clean FTS flush does not need a writable connection", () => {
	const { raw, db } = fixture();
	try {
		raw.exec("PRAGMA query_only = ON");
		flushFtsAdmissionWrites(db);
		expect(raw.prepare("SELECT 1 FROM fts_shard_dirty LIMIT 1").get()).toBeNull();
	} finally {
		raw.close();
	}
});

test("a flush publishes FTS admission an unwrapped statement on the writer left pending", () => {
	const { raw, db } = fixture();
	try {
		flushFtsAdmissionWrites(db);
		expect(raw.prepare("SELECT 1 FROM fts_shard_dirty LIMIT 1").get()).toBeNull();
		raw
			.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('native','alpha native','alice','global','2026-12-09','2026-12-09')",
			)
			.run();
		expect(raw.prepare("SELECT 1 FROM fts_shard_dirty LIMIT 1").get()).not.toBeNull();
		flushFtsAdmissionWrites(db);
		expect(raw.prepare("SELECT 1 FROM fts_shard_dirty LIMIT 1").get()).toBeNull();
		expect(
			raw
				.query(
					"SELECT m.id FROM fts_shard_members f JOIN fts_shard_keys k ON k.id=f.partition_id JOIN memories m ON m.rowid=f.rowid WHERE f.base='memories_fts' AND k.retired_generation IS NULL",
				)
				.all(),
		).toEqual([{ id: "native" }]);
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

const slowLabelRow =
	"CREATE TEMP TRIGGER slow_label AFTER UPDATE OF compartment_id ON memories BEGIN SELECT (WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000000) SELECT max(i) FROM n); END";

function labeled(raw: Database): number {
	return (
		raw.query<{ n: number }, []>("SELECT count(*) n FROM memories WHERE compartment_id IS NOT NULL").get()?.n ?? -1
	);
}

function stageRemoval(db: Database, target: ClassificationTarget, id = "cls_hidden"): string {
	const queued = isolationCall(coreHandle(db), "classification.mutate", {
		op: "enqueue",
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		principal: officer,
		id,
		target,
		remove: true,
	});
	if (queued.op !== "enqueue") throw new Error(`classification.mutate answered ${queued.op}`);
	return queued.result.jobId;
}

test("an expired label turn commits exactly one row and resumes after it", () => {
	const { raw } = fixture();
	try {
		bulk(raw, "D", "alice", 6);
		drainAdmission(raw);
		const target: ClassificationTarget = { kind: "agent", id: "alice", agentId: "alice" };
		const apply = stageClassification(raw, "cls_hidden", target);
		raw.exec(slowLabelRow);
		const steps = (jobId: string) => {
			const counts = [labeled(raw)];
			for (let turn = 0; turn < 100; turn++) {
				const progress = executeTurn(raw, jobId, "alice");
				const count = labeled(raw);
				if (count !== counts.at(-1)) counts.push(count);
				if (progress.status === "complete") return counts;
			}
			throw new Error("classification job did not finish");
		};
		expect(steps(apply)).toEqual([0, 1, 2, 3, 4, 5, 6]);
		expect(steps(stageRemoval(raw, target))).toEqual([6, 5, 4, 3, 2, 1, 0]);
	} finally {
		raw.close();
	}
});

const agentTarget: ClassificationTarget = { kind: "agent", id: "alice", agentId: "alice" };

function outcome(work: () => unknown): string {
	try {
		work();
		return "served";
	} catch (error) {
		return error instanceof Error && "code" in error ? String(error.code) : String(error);
	}
}

function readPaths(db: object, agentId = "alice"): Record<string, string> {
	const as = () => reader(agentId);
	const content = (read: ContentRead) => outcome(() => contentRead(db, as(), read));
	return {
		keyword: outcome(() => keywordSearch(db, "filler", 10, agentId)),
		vector: outcome(() =>
			isolationCall(coreHandle(db), "search.vector", {
				reader: as(),
				queryEmbedding: Array.from({ length: 768 }, () => 1),
				filters: {},
				currentOnly: true,
				limit: 5,
				maxScanRows: 1000,
			}),
		),
		hybrid: outcome(() =>
			isolationCall(coreHandle(db), "search.hybrid", {
				reader: as(),
				query: "filler",
				queryEmbedding: Array.from({ length: 768 }, () => 1),
				filters: {},
				alpha: 0.5,
				minScore: 0,
				topK: 5,
				limit: 5,
			}),
		),
		list: content({
			op: "memory_list",
			limit: 10,
			offset: 0,
			type: null,
			author: null,
			team: null,
			classification: null,
		}),
		continuity: content({ op: "continuity", latest: false, project: null, limit: 5 }),
		timeline: content({ op: "timeline", tzOffsetMin: 0, now: new Date().toISOString() }),
		projection: content({ op: "projection_rows", query: {} }),
		settled: outcome(() =>
			isolationCall(coreHandle(db), "classification.read", {
				reader: as(),
				read: { op: "settled", memoryId: null, messages: false },
			}),
		),
	};
}

function contentRead(db: object, as: ReaderInput, read: ContentRead) {
	return isolationCall(coreHandle(db), "content.read", { reader: as, read });
}

const readPathNames = [
	"keyword",
	"vector",
	"hybrid",
	"list",
	"continuity",
	"timeline",
	"projection",
	"settled",
] as const;
const everyPath = (answer: string) => Object.fromEntries(readPathNames.map((path) => [path, answer]));

function relabelFixture(path = ":memory:") {
	const opened = fixture(path);
	bulk(opened.db, "R", "alice", 3);
	drainAdmission(opened.raw);
	return opened;
}

function officerJob(db: object, jobId: string, op: "cancel" | "record-error"): void {
	const stamp = { requestId: crypto.randomUUID(), now: new Date().toISOString() };
	isolationCall(
		coreHandle(db),
		"classification.mutate",
		op === "cancel"
			? { op, ...stamp, principal: officer, jobId }
			: { op, ...stamp, principal: { kind: "systemJob", jobId, agentId: "alice" }, jobId, error: "label_failed" },
	);
}

function status(raw: Database, jobId: string): string | undefined {
	return raw.query<{ status: string }, [string]>("SELECT status FROM org_jobs WHERE id=?").get(jobId)?.status;
}

test("every read path answers classification_pending until the last relabel commits", () => {
	const { raw } = relabelFixture();
	try {
		const apply = stageClassification(raw, "cls_shared", agentTarget);
		raw.exec(slowLabelRow);
		admit(raw, apply);
		const untilComplete = (jobId: string) => {
			let observed = 0;
			for (let turn = 0; turn < 100 && status(raw, jobId) !== "complete"; turn++) {
				executeTurn(raw, jobId, "alice");
				if (status(raw, jobId) === "complete") break;
				expect(readPaths(raw)).toEqual(everyPath("classification_pending"));
				expect(readPaths(raw, "bob")).toEqual(everyPath("served"));
				observed++;
			}
			drainAdmission(raw);
			expect(readPaths(raw)).toEqual(everyPath("served"));
			return observed;
		};
		expect(untilComplete(apply)).toBeGreaterThan(0);
		const removal = stageRemoval(raw, agentTarget, "cls_shared");
		expect(untilComplete(removal)).toBeGreaterThan(0);
	} finally {
		raw.close();
	}
});

test("a reader outside the audience sees no sign of the running job", () => {
	const { raw } = relabelFixture();
	try {
		const jobId = stageClassification(raw, "cls_hidden", agentTarget);
		raw.exec(slowLabelRow);
		admit(raw, jobId);
		expect(Object.values(readPaths(raw))).not.toContain("classification_pending");
		expect(readPaths(raw).list).toBe("not_found");
		expect(readPaths(raw, "bob")).toEqual(everyPath("served"));
	} finally {
		raw.close();
	}
});

function durable(path: string): Database {
	const handle = open(path, {
		networkFilesystem: false,
		repair: true,
		lock: "external",
		now: new Date().toISOString(),
	});
	const raw = handle.connection();
	handles.set(raw, handle);
	coreCall(raw, "shards.bind_vector_writers", {});
	fixtureConnections.push(raw);
	return raw;
}

test("the relabel barrier survives a restart and clears when the resumed job completes", () => {
	const root = mkdtempSync(join(tmpdir(), "relabel-restart-"));
	const path = join(root, "memories.db");
	try {
		relabelFixture(path).raw.close();
		const first = durable(path);
		const jobId = stageClassification(first, "cls_shared", agentTarget);
		first.exec(slowLabelRow);
		admit(first, jobId);
		expect(status(first, jobId)).toBe("running");
		first.close();
		const resumed = durable(path);
		expect(readPaths(resumed)).toEqual(everyPath("classification_pending"));
		runJob(resumed, jobId, "alice");
		drainAdmission(resumed);
		expect(readPaths(resumed)).toEqual(everyPath("served"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a failed job keeps the barrier until another job settles the same label", () => {
	const { raw } = relabelFixture();
	try {
		const jobId = stageClassification(raw, "cls_shared", agentTarget);
		raw.exec(
			`${slowLabelRow}; CREATE TEMP TRIGGER fail_label BEFORE UPDATE OF compartment_id ON memories WHEN old.id='R2' BEGIN SELECT RAISE(ABORT,'label_failed'); END`,
		);
		admit(raw, jobId);
		for (let failure = 0; failure < 5; failure++) {
			expect(() => executeTurn(raw, jobId, "alice")).toThrow("label_failed");
			officerJob(raw, jobId, "record-error");
		}
		expect(status(raw, jobId)).toBe("failed");
		expect(readPaths(raw)).toEqual(everyPath("classification_failed"));
		raw.exec("DROP TRIGGER fail_label");
		runJob(raw, stageClassification(raw, "cls_shared", agentTarget), "alice");
		drainAdmission(raw);
		expect(readPaths(raw)).toEqual(everyPath("served"));
	} finally {
		raw.close();
	}
});

test("a job that rolls back before admission leaves no barrier", () => {
	const { raw } = relabelFixture();
	try {
		const jobId = stageClassification(raw, "cls_shared", agentTarget);
		raw.exec(
			"CREATE TEMP TRIGGER fail_label BEFORE UPDATE OF compartment_id ON memories BEGIN SELECT RAISE(ABORT,'label_failed'); END",
		);
		let failures = 0;
		for (let turn = 0; turn < 30 && status(raw, jobId) !== "failed"; turn++) {
			if (outcome(() => executeTurn(raw, jobId, "alice")) === "served") continue;
			officerJob(raw, jobId, "record-error");
			failures++;
		}
		expect(failures).toBe(5);
		expect(status(raw, jobId)).toBe("failed");
		expect(Object.values(readPaths(raw))).not.toContain("classification_pending");
		expect(Object.values(readPaths(raw))).not.toContain("classification_failed");
	} finally {
		raw.close();
	}
});

test("cancelling a running job keeps the barrier until the reversal commits", () => {
	const { raw } = relabelFixture();
	try {
		const jobId = stageClassification(raw, "cls_shared", agentTarget);
		raw.exec(slowLabelRow);
		admit(raw, jobId);
		officerJob(raw, jobId, "cancel");
		for (let turn = 0; turn < 100 && status(raw, jobId) !== "cancelled"; turn++) {
			expect(readPaths(raw)).toEqual(everyPath("classification_pending"));
			executeTurn(raw, jobId, "alice");
		}
		expect(status(raw, jobId)).toBe("cancelled");
		expect(labeled(raw)).toBe(0);
		drainAdmission(raw);
		expect(readPaths(raw)).toEqual(everyPath("served"));
	} finally {
		raw.close();
	}
});

function admit(raw: Database, jobId: string): void {
	for (let turn = 0; turn < 100 && preparing(raw, jobId); turn++) executeTurn(raw, jobId, "alice");
	expect(preparing(raw, jobId)).toBe(false);
}

const matrixNow = "2026-12-10T00:00:00.000Z";
const sessionTarget: ClassificationTarget = { kind: "session", id: "sess", agentId: "alice" };

function answers(db: object, as: ReaderInput): Record<string, unknown> {
	const attempt = (work: () => unknown): unknown => {
		try {
			return work();
		} catch (error) {
			return error instanceof Error && "code" in error ? `error ${String(error.code)}` : String(error);
		}
	};
	const content = (read: ContentRead) => attempt(() => contentRead(db, { ...as, now: matrixNow }, read));
	return {
		keyword: attempt(() =>
			isolationCall(coreHandle(db), "search.keyword", { reader: as, query: "filler", filters: {}, limit: 20 }),
		),
		list: content({
			op: "memory_list",
			limit: 20,
			offset: 0,
			type: null,
			author: null,
			team: null,
			classification: null,
		}),
		page: content({
			op: "memory_list",
			limit: 2,
			offset: 2,
			type: null,
			author: null,
			team: null,
			classification: null,
		}),
		continuity: content({ op: "continuity", latest: false, project: null, limit: 5 }),
		timeline: content({ op: "timeline", tzOffsetMin: 0, now: matrixNow }),
		settled: attempt(() => {
			const answer = isolationCall(coreHandle(db), "classification.read", {
				reader: as,
				read: { op: "settled", memoryId: null, messages: false, since: "0" },
			});
			return answer.op === "settled" ? answer.result.changed : answer.op;
		}),
	};
}

function sessionFixture() {
	const opened = fixture();
	opened.db
		.prepare(
			"INSERT INTO session_transcripts(session_key,content,agent_id,created_at) VALUES('sess','filler evidence','alice','2026-12-09')",
		)
		.run();
	for (const [id, source] of [
		["S1", "sess"],
		["N1", null],
		["S2", "sess"],
		["N2", null],
		["S3", "sess"],
	] as const)
		opened.db
			.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,source_id,created_at,updated_at) VALUES(?,?,'alice','private',?,'2026-12-09','2026-12-09')",
			)
			.run(id, `filler note ${id}`, source);
	opened.db
		.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('B1','filler bob','bob','private','2026-12-09','2026-12-09')",
		)
		.run();
	drainAdmission(opened.raw);
	return opened;
}

function during(raw: Database, jobId: string, done: string, observe: () => void): number {
	let observed = 0;
	for (let turn = 0; turn < 200 && status(raw, jobId) !== done; turn++) {
		executeTurn(raw, jobId, "alice");
		if (status(raw, jobId) === done) break;
		observe();
		observed++;
	}
	expect(status(raw, jobId)).toBe(done);
	return observed;
}

function settledView(raw: Database, as: ReaderInput): Record<string, unknown> {
	drainAdmission(raw);
	return answers(raw, as);
}

test("an outsider's answers never change while a label is applied, reversed or removed", () => {
	const { raw } = sessionFixture();
	try {
		const outsider = reader("alice");
		const bob = reader("bob");
		const original = answers(raw, outsider);
		const unrelated = answers(raw, bob);
		expect(JSON.stringify(original)).toContain("S1");
		raw.exec(seedShared);
		const cancelled = stageClassification(raw, "cls_hidden", sessionTarget);
		raw.exec(slowLabelRow);
		admit(raw, cancelled);
		const hidden = answers(raw, outsider);
		expect(JSON.stringify(hidden.list)).not.toContain("S1");
		expect(answers(raw, bob)).toEqual(unrelated);
		officerJob(raw, cancelled, "cancel");
		expect(
			during(raw, cancelled, "cancelled", () => {
				expect(answers(raw, outsider)).toEqual(hidden);
				expect(answers(raw, bob)).toEqual(unrelated);
			}),
		).toBeGreaterThan(1);
		expect(settledView(raw, outsider)).toEqual(original);
		const apply = stageClassification(raw, "cls_hidden", sessionTarget);
		for (let turn = 0; turn < 100 && preparing(raw, apply); turn++) {
			expect([original, hidden]).toContainEqual(answers(raw, outsider));
			executeTurn(raw, apply, "alice");
		}
		during(raw, apply, "complete", () => expect(answers(raw, outsider)).toEqual(hidden));
		expect(settledView(raw, outsider)).toEqual(hidden);
		const removal = stageRemoval(raw, sessionTarget);
		expect(
			during(raw, removal, "complete", () => {
				expect(answers(raw, outsider)).toEqual(hidden);
				expect(answers(raw, bob)).toEqual(unrelated);
			}),
		).toBeGreaterThan(1);
		expect(settledView(raw, outsider)).toEqual(original);
	} finally {
		raw.close();
	}
});

test("an entitled reader waits only for reads that can touch the job's target", () => {
	const { raw } = sessionFixture();
	try {
		const insider = reader("alice");
		const point = (memoryId: string) =>
			outcome(() =>
				isolationCall(coreHandle(raw), "classification.read", {
					reader: insider,
					read: { op: "settled", memoryId, messages: false },
				}),
			);
		const jobId = stageClassification(raw, "cls_shared", sessionTarget);
		raw.exec(slowLabelRow);
		admit(raw, jobId);
		expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("classification_pending");
		expect(point("S3")).toBe("classification_pending");
		expect(point("N1")).toBe("served");
		expect(outcome(() => keywordSearch(raw, "filler", 5, "bob"))).toBe("served");
		expect(
			outcome(() =>
				contentRead(raw, reader("alice", ["elsewhere"]), {
					op: "memory_list",
					limit: 5,
					offset: 0,
					type: null,
					author: null,
					team: null,
					classification: null,
				}),
			),
		).toBe("served");
	} finally {
		raw.close();
	}
});

function settledLook(raw: Database, agentId: string, memoryId: string | null, since: string | null = null) {
	const answer = isolationCall(coreHandle(raw), "classification.read", {
		reader: reader(agentId),
		read: { op: "settled", memoryId, messages: false, since },
	});
	if (answer.op !== "settled") throw new Error(answer.op);
	return answer.result;
}

test("the relabel marker reports a job that starts and finishes between two looks", () => {
	const { raw } = sessionFixture();
	try {
		raw.exec(seedShared);
		const before = settledLook(raw, "alice", null).marker;
		const unrelated = settledLook(raw, "bob", null).marker;
		expect(settledLook(raw, "alice", null, before).changed).toBe(false);
		runJob(raw, stageClassification(raw, "cls_shared", sessionTarget), "alice");
		drainAdmission(raw);
		expect(settledLook(raw, "alice", null, before).changed).toBe(true);
		expect(settledLook(raw, "bob", null, unrelated).changed).toBe(false);
		const applied = settledLook(raw, "alice", null).marker;
		expect(settledLook(raw, "alice", null, applied).changed).toBe(false);
		runJob(raw, stageClassification(raw, "cls_hidden", sessionTarget), "alice");
		drainAdmission(raw);
		expect(settledLook(raw, "alice", null, applied).changed).toBe(false);
	} finally {
		raw.close();
	}
});

test("paged recompute and supersede repair count as relabeling for entitled readers only", () => {
	const { raw } = sessionFixture();
	try {
		raw.exec(`${seedShared}; DELETE FROM classification_audience WHERE principal_id='alice-user'`);
		const job = raw.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES(?,?,'running',?,'2026-12-09','2026-12-09')",
		);
		for (const [id, kind, params] of [
			["job_recompute", "recompute", '{"agentId":"alice"}'],
			["job_repair", "supersede-audience-repair", "{}"],
			["job_restore", "supersede-restore", '{"target":{"kind":"agent","id":"alice","agentId":"alice"}}'],
		] as const) {
			const outsider = answers(raw, reader("alice"));
			job.run(id, kind, params);
			expect(answers(raw, reader("alice"))).toEqual(outsider);
			raw.exec("INSERT OR IGNORE INTO classification_audience VALUES('cls_shared','user','alice-user')");
			expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("classification_pending");
			raw.prepare("UPDATE org_jobs SET status='failed' WHERE id=?").run(id);
			expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("classification_failed");
			raw.prepare("UPDATE org_jobs SET status='complete' WHERE id=?").run(id);
			expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("served");
			raw.exec("DELETE FROM classification_audience WHERE principal_id='alice-user'");
		}
	} finally {
		raw.close();
	}
});

function failMidJob(raw: Database, jobId: string): void {
	raw.exec(
		`${slowLabelRow.replace("slow_label", "IF NOT EXISTS slow_label")}; CREATE TEMP TRIGGER fail_label BEFORE UPDATE OF compartment_id ON memories WHEN old.id='S2' BEGIN SELECT RAISE(ABORT,'label_failed'); END`,
	);
	admit(raw, jobId);
	for (let turn = 0; turn < 40 && status(raw, jobId) !== "failed"; turn++)
		if (outcome(() => executeTurn(raw, jobId, "alice")) !== "served") officerJob(raw, jobId, "record-error");
	expect(status(raw, jobId)).toBe("failed");
	raw.exec("DROP TRIGGER fail_label");
}

function recover(raw: Database, jobId: string, done: string): void {
	officerJob(raw, jobId, "cancel");
	for (let turn = 0; turn < 200 && status(raw, jobId) !== done; turn++) executeTurn(raw, jobId, "alice");
	expect(status(raw, jobId)).toBe(done);
	drainAdmission(raw);
}

function assignments(raw: Database): unknown {
	return raw.query("SELECT target_id,classification_id FROM classification_assignments").all();
}

test("cancel is a way out of every failed label job", () => {
	const { raw } = sessionFixture();
	try {
		const search = () => outcome(() => keywordSearch(raw, "filler", 5));
		const apply = stageClassification(raw, "cls_shared", sessionTarget);
		failMidJob(raw, apply);
		expect(search()).toBe("classification_failed");
		recover(raw, apply, "cancelled");
		expect(search()).toBe("served");
		expect(assignments(raw)).toEqual([]);
		expect(labeled(raw)).toBe(0);
		runJob(raw, stageClassification(raw, "cls_shared", sessionTarget), "alice");
		drainAdmission(raw);
		const removal = stageRemoval(raw, sessionTarget, "cls_shared");
		failMidJob(raw, removal);
		expect(search()).toBe("classification_failed");
		recover(raw, removal, "complete");
		expect(search()).toBe("served");
		expect(labeled(raw)).toBe(0);
	} finally {
		raw.close();
	}
});

test("a failed job whose target was purged cancels without a fence", () => {
	const { raw } = sessionFixture();
	try {
		const jobs = [stageClassification(raw, "cls_shared", sessionTarget)];
		failMidJob(raw, jobs[0]);
		raw.exec("DELETE FROM memories WHERE source_id='sess'; DELETE FROM session_transcripts WHERE session_key='sess'");
		drainAdmission(raw);
		expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("served");
		recover(raw, jobs[0], "cancelled");
		expect(assignments(raw)).toEqual([]);
	} finally {
		raw.close();
	}
});

test("cancel retries a failed recompute", () => {
	const { raw } = sessionFixture();
	try {
		raw.exec(seedShared);
		raw.exec(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('job_recompute','recompute','failed','{\"agentId\":\"alice\"}','2026-12-09')",
		);
		expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("classification_failed");
		officerJob(raw, "job_recompute", "cancel");
		expect(status(raw, "job_recompute")).toBe("running");
		expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("classification_pending");
		executeTurn(raw, "job_recompute", "alice");
		expect(status(raw, "job_recompute")).toBe("complete");
	} finally {
		raw.close();
	}
});

test("a failed repair is settled only by a later job of the same scope", () => {
	const { raw } = sessionFixture();
	try {
		raw.exec(seedShared);
		const job = raw.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES(?,?,?,?,'2026-12-09','2026-12-09')",
		);
		const search = () => outcome(() => keywordSearch(raw, "filler", 5));
		for (const [kind, own, other] of [
			["recompute", '{"agentId":"alice"}', '{"agentId":"bob"}'],
			[
				"supersede-restore",
				'{"since":"a","target":{"kind":"agent","id":"alice","agentId":"alice"}}',
				'{"since":"b","target":{"kind":"agent","id":"alice","agentId":"alice"}}',
			],
		] as const) {
			job.run(`${kind}_failed`, kind, "failed", own);
			job.run(`${kind}_other`, kind, "complete", other);
			expect(search()).toBe("classification_failed");
			job.run(`${kind}_again`, kind, "complete", own);
			expect(search()).toBe("served");
		}
	} finally {
		raw.close();
	}
});

test("a job on another target does not change a point read", () => {
	const { raw } = sessionFixture();
	try {
		raw.exec(seedShared);
		const unrelated = settledLook(raw, "alice", "N1").marker;
		const target = settledLook(raw, "alice", "S3").marker;
		runJob(raw, stageClassification(raw, "cls_shared", sessionTarget), "alice");
		drainAdmission(raw);
		expect(settledLook(raw, "alice", "N1", unrelated).changed).toBe(false);
		expect(settledLook(raw, "alice", "S3", target).changed).toBe(true);
	} finally {
		raw.close();
	}
});

const restoreParams =
	'{"since":"2026-12-01","until":"2026-12-09","cause":"classification_failed","target":{"kind":"agent","id":"alice","agentId":"alice"}}';

function seedStartedRepair(raw: Database, id: string, kind: string, params: string, progress: string): void {
	raw
		.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_at,started_at,finished_at) VALUES(?,?,'failed',?,?,'2026-12-09','2026-12-09','2026-12-09')",
		)
		.run(id, kind, params, progress);
}

test("a retried supersede repair stays fenced until it completes", () => {
	for (const [id, kind, params, progress] of [
		["job_restore", "supersede-restore", restoreParams, '{"cursor":null}'],
		["job_supersede_audience_repair", "supersede-audience-repair", "{}", '{"rowid":0}'],
	] as const) {
		const { raw } = sessionFixture();
		try {
			raw.exec(seedShared);
			const search = () => outcome(() => keywordSearch(raw, "filler", 5));
			seedStartedRepair(raw, id, kind, params, progress);
			expect(search()).toBe("classification_failed");
			officerJob(raw, id, "cancel");
			expect(search()).toBe("classification_pending");
			for (let turn = 0; turn < 50 && status(raw, id) !== "complete"; turn++)
				isolationCall(coreHandle(raw), "classification.mutate", {
					op: "execute",
					requestId: crypto.randomUUID(),
					now: new Date().toISOString(),
					principal:
						kind === "supersede-restore" ? { kind: "systemJob", jobId: id, agentId: "alice" } : { kind: "local" },
					jobId: id,
				});
			expect(status(raw, id)).toBe("complete");
			expect(search()).toBe("served");
		} finally {
			raw.close();
		}
	}
});

test("a failed label job that rearms an unfinished audience repair keeps it fenced", () => {
	const { raw } = sessionFixture();
	try {
		raw.exec(seedShared);
		const repair = "job_supersede_audience_repair";
		seedStartedRepair(raw, repair, "supersede-audience-repair", "{}", '{"rowid":1}');
		const apply = stageClassification(raw, "cls_shared", sessionTarget);
		failMidJob(raw, apply);
		recover(raw, apply, "cancelled");
		expect(outcome(() => keywordSearch(raw, "filler", 5))).toBe("classification_pending");
	} finally {
		raw.close();
	}
});

test("every retried label job stays fenced before its next turn", () => {
	const { raw } = sessionFixture();
	try {
		const search = () => outcome(() => keywordSearch(raw, "filler", 5));
		const retriedBeforeAnyTurn = (jobId: string) => {
			expect(search()).toBe("classification_failed");
			officerJob(raw, jobId, "cancel");
			expect(search()).toBe("classification_pending");
		};
		const failAgain = (jobId: string) => {
			for (let turn = 0; turn < 10 && status(raw, jobId) !== "failed"; turn++) officerJob(raw, jobId, "record-error");
		};
		const finish = (jobId: string, done: string) => {
			for (let turn = 0; turn < 200 && status(raw, jobId) !== done; turn++) executeTurn(raw, jobId, "alice");
			expect(status(raw, jobId)).toBe(done);
			drainAdmission(raw);
		};
		const apply = stageClassification(raw, "cls_shared", sessionTarget);
		failMidJob(raw, apply);
		retriedBeforeAnyTurn(apply);
		failAgain(apply);
		retriedBeforeAnyTurn(apply);
		finish(apply, "cancelled");
		runJob(raw, stageClassification(raw, "cls_shared", sessionTarget), "alice");
		drainAdmission(raw);
		const removal = stageRemoval(raw, sessionTarget, "cls_shared");
		failMidJob(raw, removal);
		retriedBeforeAnyTurn(removal);
		finish(removal, "complete");
		expect(search()).toBe("served");
	} finally {
		raw.close();
	}
});

const failLabelAt = (id: string) =>
	`CREATE TEMP TRIGGER fail_at BEFORE UPDATE OF compartment_id ON memories WHEN old.id='${id}' BEGIN SELECT RAISE(ABORT,'label_failed'); END`;

function rearmLocally(db: object, jobId: string): void {
	isolationCall(coreHandle(db), "classification.mutate", {
		op: "rearm",
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		principal: { kind: "local" },
		jobId,
	});
}

test("a re-armed failed removal keeps its rows hidden from outsiders until it completes", () => {
	const { raw } = sessionFixture();
	try {
		const outsider = reader("alice");
		const original = answers(raw, outsider);
		raw.exec(seedShared);
		const apply = stageClassification(raw, "cls_hidden", sessionTarget);
		runJob(raw, apply, "alice");
		drainAdmission(raw);
		const hidden = settledView(raw, outsider);
		const removal = stageRemoval(raw, sessionTarget);
		raw.exec(slowLabelRow);
		raw.exec(failLabelAt("S2"));
		admit(raw, removal);
		for (let turn = 0; turn < 40 && status(raw, removal) !== "failed"; turn++)
			if (outcome(() => executeTurn(raw, removal, "alice")) !== "served") officerJob(raw, removal, "record-error");
		expect(status(raw, removal)).toBe("failed");
		raw.exec("DROP TRIGGER fail_at");
		expect(answers(raw, outsider)).toEqual(hidden);
		rearmLocally(raw, removal);
		expect(status(raw, removal)).toBe("running");
		expect(during(raw, removal, "complete", () => expect(answers(raw, outsider)).toEqual(hidden))).toBeGreaterThan(0);
		expect(settledView(raw, outsider)).toEqual(original);
	} finally {
		raw.close();
	}
});

const boundOfficer = (agentId: string): IsolationPrincipal => ({ ...officer, boundAgentId: agentId });

test("an agent-bound compliance principal retries every failed job of its agent and no other", () => {
	const { raw } = sessionFixture();
	try {
		raw.exec(seedShared);
		const target = '"target":{"kind":"agent","id":"alice","agentId":"alice"}';
		const request = (remove: boolean) =>
			`{"op":"enqueue","id":"cls_shared",${target},"previousAssignment":false,"remove":${remove},"actor":{"userId":"officer-user","groupIds":[],"local":false,"compliance":true,"boundAgentId":null,"allowedProjects":null,"credential":"session:officer-session"}}`;
		const jobs = [
			["classify", request(false), null],
			["classify-preparing", request(false), null],
			["classify-cancelling", request(false), '{"cancelling":true,"reversal":null}'],
			["unclassify", request(true), null],
			["recompute", '{"agentId":"alice"}', null],
			[
				"supersede-restore",
				`{"since":"2026-12-01","until":"2026-12-09","cause":"classification_failed",${target}}`,
				'{"cursor":null}',
			],
		] as const;
		const cancel = (jobId: string, agentId: string) =>
			outcome(() =>
				isolationCall(coreHandle(raw), "classification.mutate", {
					op: "cancel",
					requestId: crypto.randomUUID(),
					now: new Date().toISOString(),
					principal: boundOfficer(agentId),
					jobId,
				}),
			);
		const seed = raw.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_at,started_at,finished_at) VALUES(?,?,'failed',?,?,'2026-12-09','2026-12-09','2026-12-09')",
		);
		for (const [kind, params, progress] of jobs) {
			const id = `job_bound_${kind}`;
			seed.run(id, kind, params, progress);
			expect([kind, cancel(id, "bob")]).toEqual([kind, "not_found"]);
			expect(status(raw, id)).toBe("failed");
			expect([kind, cancel(id, "alice")]).toEqual([kind, "served"]);
			expect([kind, status(raw, id)]).not.toEqual([kind, "failed"]);
			raw.prepare("UPDATE org_jobs SET status='complete' WHERE id=?").run(id);
		}
		seed.run("job_supersede_audience_repair", "supersede-audience-repair", "{}", '{"rowid":0}');
		expect(cancel("job_supersede_audience_repair", "alice")).toBe("not_found");
		officerJob(raw, "job_supersede_audience_repair", "cancel");
		expect(status(raw, "job_supersede_audience_repair")).toBe("running");
	} finally {
		raw.close();
	}
});
