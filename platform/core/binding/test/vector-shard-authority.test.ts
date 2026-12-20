import {
	coreCall,
	isolationCall,
	open,
	openConnection,
	maintenanceCall,
	type CoreHandle,
	type MemorySearchFilters,
	type ReaderInput,
	type Connection as Database,
} from "@signet/core-binding";
import type { SQLQueryBindings } from "bun:sqlite";
import { expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compartmentFor,
	deleteCompartmentVectors,
	syncEmbeddingCompartment,
	repairFtsAdmissionStepInTx,
	withFtsAdmissionWrites,
} from "../../src/compartment-shards";
import { getLoadablePath as findSqliteVecExtension } from "sqlite-vec";
import { runMigrations } from "@signet/core-binding";
import { readScopeSql, type ReadScope } from "../../src/read-scope";

const fixtureDirectory = mkdtempSync(join(tmpdir(), "native-vector-fixtures-"));
let fixtureSequence = 0;
const handles = new WeakMap<Database, CoreHandle>();
function repair(db: Database) {
	const handle = handles.get(db);
	if (!handle) throw new Error("fixture core handle missing");
	return maintenanceCall(handle, "index.admissionRepairStep", {
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		scope: {
			kind: "workspaceBackup",
			principal: { kind: "workspaceMaintenance", operatorId: "vector-authority-test", local: true },
		},
		projection: "vec_embeddings",
		store: "embeddings",
		budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
	});
}
afterAll(() => rmSync(fixtureDirectory, { recursive: true, force: true }));
function beginVectorAdmissionRepairInTx(db: Database, projection: string, store: string, jobId: string): void {
	coreCall(db, "shards.vector_begin", { projection, store, jobId });
}
function stepVectorAdmissionRepairInTx(db: Database, projection: string, limit = 100) {
	return coreCall<{ phase: string; updated: number }>(db, "shards.vector_step", { projection, limit });
}
function publishVectorAdmissionRepairInTx(db: Database, projection: string, jobId: string): void {
	coreCall(db, "shards.vector_publish", { projection, jobId });
}
let fixtureImage: Uint8Array | undefined;
beforeAll(() => {
	const path = join(fixtureDirectory, "schema.db");
	const db = migratedFixture(path);
	db.close();
	fixtureImage = readFileSync(path);
});
function fixture(path = ":memory:"): Database {
	if (!fixtureImage) throw new Error("fixture schema was not initialized");
	const target = path === ":memory:" ? join(fixtureDirectory, `fixture-${fixtureSequence++}.db`) : path;
	writeFileSync(target, fixtureImage);
	const handle = open(target, {
		networkFilesystem: false,
		repair: true,
		repairWrite: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	const db = handle.connection();
	handles.set(db, handle);
	const extension = findSqliteVecExtension();
	if (!extension) throw new Error("sqlite-vec required");
	db.prepare("SELECT vec_version()").get();
	if (path !== ":memory:") db.exec("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL");
	else db.exec("PRAGMA journal_mode=MEMORY;PRAGMA synchronous=OFF");
	repair(db);
	return db;
}
function migratedFixture(path: string): Database {
	const db = openConnection(path, {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	const extension = findSqliteVecExtension();
	if (!extension) throw new Error("sqlite-vec required");
	db.prepare("SELECT vec_version()").get();
	db.exec("PRAGMA journal_mode=MEMORY;PRAGMA synchronous=OFF");
	runMigrations(db);
	db.exec(`DELETE FROM embedding_index_state;
		DROP TABLE IF EXISTS vec_embeddings;
		CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);
		INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES('other','Other','legacy','2020','2020'),('third','Third','legacy','2020','2020');
		INSERT INTO classifications(id,name) VALUES('cls_hidden_a','Hidden A'),('cls_hidden_b','Hidden B');
		UPDATE organization SET claimed_at='2020-01-01T00:00:00.000Z' WHERE id=1;
		INSERT INTO users(id,username,display_name,role,status) VALUES('reader','reader','reader','member','active');
		INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('reader-session','reader','browser','h','2099-01-01T00:00:00.000Z')`);
	return db;
}
function keywordFixture(db: Database): Database {
	const synchronized = withFtsAdmissionWrites(db);
	let ready = false;
	for (let turn = 0; turn < 100 && !ready; turn++)
		ready = repairFtsAdmissionStepInTx(db, "memories_fts").phase === "ready";
	if (!ready) throw new Error("keyword fixture repair did not finish");
	const handle = handles.get(db);
	if (handle) handles.set(synchronized, handle);
	return synchronized;
}
function add(db: Database, id: string, agent: string, offset: number, kind = "memory"): void {
	if (kind === "memory")
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at) VALUES(?,? ,?,'global','fact','2020','2020')",
		).run(id, id, agent);
	db.prepare(
		"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES(?,?,?,?,?,?,3,'','2020')",
	).run(id, id, id, kind, agent, new Float32Array([1, offset, 0]));
	syncEmbeddingCompartment(db, "embeddings", id);
}
function bindings(values: readonly unknown[]): SQLQueryBindings[] {
	return values.map((value): SQLQueryBindings => {
		if (value === null) return null;
		if (
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean" ||
			typeof value === "bigint" ||
			value instanceof Uint8Array ||
			value instanceof Float32Array
		)
			return value;
		throw new Error("Unsupported binding");
	});
}
test("single-row vector writes never scan admission payloads", () => {
	const db = fixture();
	try {
		add(db, "write-target", "default", 0);
		add(db, "unrelated", "other", 1);
		const keyRoots = new Set(
			db
				.prepare<{ rootpage: number }, []>("SELECT rootpage FROM sqlite_master WHERE tbl_name='vector_shard_keys'")
				.all()
				.map((row) => row.rootpage),
		);
		for (const sql of [
			"UPDATE embeddings SET vector=vector WHERE id='write-target'",
			"DELETE FROM embeddings WHERE id='write-target'",
		]) {
			const statement = db.prepare<Record<string, unknown>, []>(`EXPLAIN ${sql}`);
			try {
				const bytecode = statement.all();
				expect(bytecode.filter((row) => row.opcode === "VFilter" && row.p4 === "1")).toEqual([]);
				const programs: Record<string, unknown>[][] = [];
				for (const row of bytecode) {
					if (row.addr === 0) programs.push([]);
					programs.at(-1)?.push(row);
				}
				for (const program of programs) {
					const cursors = new Set(
						program
							.filter((row) => row.opcode === "OpenRead" && typeof row.p2 === "number" && keyRoots.has(row.p2))
							.map((row) => row.p1),
					);
					expect(
						program.filter(
							(row) => ["Next", "Prev", "Rewind", "Last"].includes(String(row.opcode)) && cursors.has(row.p1),
						),
					).toEqual([]);
				}
			} finally {
				statement.finalize();
			}
		}
		db.exec("BEGIN IMMEDIATE;UPDATE embeddings SET vector=vector WHERE id='write-target';ROLLBACK");
		expect(recall(db).response.results.map((row) => row.id)).toEqual(["write-target"]);
		db.prepare("DELETE FROM embeddings WHERE id=?").run("write-target");
		expect(recall(db).response.results).toEqual([]);
		expect(
			recall(db, { ...own, reach: { kind: "own", agentId: "other" } }).response.results.map((row) => row.id),
		).toEqual(["unrelated"]);
	} finally {
		db.close();
	}
});

const own: ReadScope = {
	organizationMode: true,
	reach: { kind: "own", agentId: "default" },
	projects: null,
	compartments: [],
	inFlightUserId: "reader",
};
function userReader(scope: ReadScope): ReaderInput {
	return {
		principal: {
			kind: "user",
			userId: "reader",
			credential: { kind: "session", id: "reader-session" },
			role: "member",
			permissions: ["recall"],
			compliance: false,
			sessionId: "reader-session",
			sourceKeyId: null,
			boundAgentId: null,
			allowedProjects: null,
		},
		requestedReach: scope.reach,
		projects: scope.projects === null ? null : [...scope.projects],
		now: new Date().toISOString(),
	};
}
function legacyReader(scope: ReadScope): ReaderInput {
	return {
		principal: {
			kind: "legacy",
			credential: { kind: "token", id: "fanout" },
			role: "member",
			permissions: ["recall"],
			boundAgentId: null,
			allowedProjects: null,
		},
		requestedReach: scope.reach,
		projects: scope.projects === null ? null : [...scope.projects],
		now: new Date().toISOString(),
	};
}
function nativeVectorSearch(
	db: Database,
	scope: ReadScope,
	limit: number,
	filters: MemorySearchFilters = {},
	reader: ReaderInput = userReader(scope),
	queryEmbedding: readonly number[] = [1, 0, 0],
) {
	const handle = handles.get(db);
	if (!handle) throw new Error("fixture core handle missing");
	return isolationCall(handle, "search.vector", {
		reader,
		queryEmbedding: [...queryEmbedding],
		filters,
		currentOnly: true,
		limit,
		maxScanRows: 10_000,
	});
}
function keywordSearch(db: Database, query: string, limit: number, reader: ReaderInput) {
	const handle = handles.get(db);
	if (!handle) throw new Error("fixture core handle missing");
	return isolationCall(handle, "search.keyword", { reader, query, filters: {}, limit }).results.map(
		({ id, score }) => ({
			id,
			score,
		}),
	);
}
function recall(db: Database, scope: ReadScope = own, filters: MemorySearchFilters = {}, reader = userReader(scope)) {
	const { results, completeness } = nativeVectorSearch(db, scope, 2, filters, reader);
	return { response: { results, completeness } };
}

function uncachedRecall(db: Database, scope: ReadScope = own, reader = userReader(scope)) {
	const kept = db.query<Record<string, unknown>, []>("SELECT * FROM vector_shard_singletons").all();
	db.exec("DELETE FROM vector_shard_singletons");
	try {
		return recall(db, scope, {}, reader);
	} finally {
		for (const row of kept) {
			const columns = Object.keys(row);
			db.prepare<Record<string, unknown>, SQLQueryBindings[]>(
				`INSERT INTO vector_shard_singletons(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
			).run(...bindings(Object.values(row)));
		}
	}
}

test("singleton distances match native payload overrides through mutation and purge", () => {
	const db = fixture();
	try {
		add(db, "a", "default", 0.6);
		add(db, "b", "default", 0.2);
		db.exec("UPDATE memories SET project=id WHERE id IN ('a','b')");
		syncEmbeddingCompartment(db, "embeddings", "a", undefined, new Float32Array([9, 1, 0.05, 0, 8]).subarray(1, 4));
		expect(db.query("SELECT COUNT(*) n FROM vector_shard_singletons").get()).toEqual({ n: 2 });
		expect(recall(db).response.results.map((r) => r.id)).toEqual(["a", "b"]);
		expect(recall(db)).toEqual(uncachedRecall(db));
		add(db, "second-a", "default", 0.4);
		db.exec("UPDATE memories SET project='a' WHERE id='second-a'");
		expect(recall(db)).toEqual(uncachedRecall(db));
		db.exec("DELETE FROM embeddings WHERE id='second-a'");
		expect(recall(db)).toEqual(uncachedRecall(db));
		db.exec("UPDATE memories SET is_deleted=1 WHERE id='a'");
		expect(recall(db)).toEqual(uncachedRecall(db));
		db.exec("DELETE FROM memories;DELETE FROM embeddings");
		expect(db.query("SELECT COUNT(*) n FROM vector_shard_singletons").get()).toEqual({ n: 0 });
	} finally {
		db.close();
	}
});

test("admitted eligibility keeps nearest memory hits beyond non-memory vectors", () => {
	const db = fixture();
	try {
		add(db, "chunk-a", "default", 0, "source_chunk");
		add(db, "chunk-b", "default", 0.01, "source_chunk");
		for (let i = 0; i < 10; i++) add(db, `memory-${i}`, "default", 0.2 + i / 100);
		const result = recall(db);
		expect(result.response.completeness).toBe("complete");
		expect(result.response.results.map((row) => row.id)).toEqual(["memory-0", "memory-1"]);
		deleteCompartmentVectors(db, ["chunk-a", "chunk-b"]);
		expect(recall(db).response.results.map((row) => row.id)).toEqual(["memory-0", "memory-1"]);
	} finally {
		db.close();
	}
});

test("shard sync keeps recall eligibility counts through parent and vector mutations", () => {
	const db = fixture();
	try {
		add(db, "count-a", "default", 0);
		add(db, "count-b", "default", 0.1);
		add(db, "count-chunk", "default", 0.2, "source_chunk");
		const counts = () =>
			db
				.query(
					"SELECT SUM(row_count) rows,SUM(recall_indexed_count) indexed_rows,SUM(recall_eligible_count) eligible FROM vector_shard_keys WHERE row_count>0",
				)
				.get();
		expect(counts()).toEqual({ rows: 3, indexed_rows: 3, eligible: 2 });
		db.exec("UPDATE memories SET stale_at='2020' WHERE id='count-a'");
		expect(counts()).toEqual({ rows: 3, indexed_rows: 3, eligible: 1 });
		db.exec("UPDATE memories SET scope='session' WHERE id='count-b'");
		expect(counts()).toEqual({ rows: 3, indexed_rows: 3, eligible: 0 });
		db.exec("UPDATE memories SET stale_at=NULL,scope=NULL");
		expect(counts()).toEqual({ rows: 3, indexed_rows: 3, eligible: 2 });
		db.exec("DELETE FROM embeddings WHERE id='count-a'");
		expect(counts()).toEqual({ rows: 2, indexed_rows: 2, eligible: 1 });
	} finally {
		db.close();
	}
});

test("memory and non-memory vectors use separate admitted KNN shards", () => {
	const db = fixture();
	try {
		db.exec("BEGIN");
		for (let i = 0; i < 128; i++) {
			add(db, `separate-memory-${i}`, "default", 0.2 + i / 1000);
			add(db, `separate-chunk-${i}`, "default", i / 1000, "source_chunk");
		}
		db.exec("COMMIT");
		const result = recall(db);
		expect(result.response.results.map((row) => row.id)).toEqual(["separate-memory-0", "separate-memory-1"]);
		expect(db.query("SELECT COUNT(*) n FROM vector_shard_keys WHERE row_count>0").get()).toEqual({ n: 2 });
	} finally {
		db.close();
	}
});

test("dense admitted shards stay inside SQLite through hidden mutations", () => {
	const db = fixture();
	try {
		db.exec("BEGIN");
		for (let i = 0; i < 128; i++) add(db, `dense-${i}`, "default", i / 1000);
		db.exec("UPDATE memories SET stale_at='2020' WHERE id LIKE 'dense-%' AND CAST(substr(id,7) AS INTEGER)<100;COMMIT");
		const before = recall(db);
		expect(before.response.completeness).toBe("complete");
		expect(before.response.results.map((row) => row.id)).toEqual(["dense-100", "dense-101"]);
		for (const limit of [1, 5, 20, 64]) expect(nativeVectorSearch(db, own, limit).completeness).toBe("complete");
		db.exec("BEGIN");
		for (let i = 0; i < 256; i++) add(db, `hidden-dense-${i}`, "other", 0);
		db.exec("COMMIT");
		expect(recall(db)).toEqual(before);
		db.exec("BEGIN");
		for (let i = 0; i < 16; i++)
			db.prepare(
				"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES(?,?,'dense-100','memory','default',?,3,'','2020')",
			).run(`duplicate-${i}`, `duplicate-${i}`, new Float32Array([1, i / 1000, 0]));
		db.exec("COMMIT");
		expect(recall(db).response.results.map((row) => row.id)).toEqual(["dense-100", "dense-101"]);
		db.exec("DELETE FROM embeddings WHERE id LIKE 'duplicate-%'");
		db.exec("UPDATE memories SET stale_at=NULL,scope='session' WHERE id='dense-0'");
		expect(recall(db).response.results).toEqual(before.response.results);
		db.exec("UPDATE memories SET scope=NULL WHERE id='dense-0'");
		expect(recall(db).response.results.map((row) => row.id)).toEqual(["dense-0", "dense-100"]);
	} finally {
		db.close();
	}
});

test("current filtering resolves a fourfold cohort in one native pass", () => {
	const db = fixture();
	try {
		for (let i = 0; i < 6; i++) add(db, `stale-${i}`, "default", i / 100);
		add(db, "current-a", "default", 0.2);
		add(db, "current-b", "default", 0.3);
		db.exec("UPDATE memories SET stale_at='2020' WHERE id LIKE 'stale-%'");
		const result = recall(db);
		expect(result.response.results.map((row) => row.id)).toEqual(["current-a", "current-b"]);
		expect(result.response.completeness).toBe("complete");
	} finally {
		db.close();
	}
});

test.each([
	{ tags: "selected" },
	{ who: "selected" },
	{ pinned: true },
	{ importanceMin: 0.8 },
	{ since: "2021" },
	{ until: "2019" },
	{ project: "selected" },
])("metadata eligibility applies before the single native heap: %j", (filter) => {
	const db = fixture();
	try {
		add(db, "nearest-ineligible", "default", 0);
		add(db, "eligible-a", "default", 0.2);
		add(db, "eligible-b", "default", 0.3);
		db.exec(
			"UPDATE memories SET tags='selected',who='selected',pinned=1,importance=0.9,created_at='2022' WHERE id LIKE 'eligible-%'",
		);
		if ("until" in filter) db.exec("UPDATE memories SET created_at='2018' WHERE id LIKE 'eligible-%'");
		if ("project" in filter) db.exec("UPDATE memories SET project='selected' WHERE id LIKE 'eligible-%'");
		const result = recall(db, own, filter);
		expect(result.response.results.map((row) => row.id)).toEqual(["eligible-a", "eligible-b"]);
	} finally {
		db.close();
	}
});

test("admitted fan-out batches 192 physical shards without losing the nearest hits", () => {
	const db = fixture();
	try {
		db.exec("BEGIN IMMEDIATE");
		for (let i = 0; i < 192; i++) {
			const agent = `fanout-${i}`;
			db.prepare("INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES(?,?,'legacy','2020','2020')").run(
				agent,
				agent,
			);
			add(db, `admitted-${i}`, agent, i / 1000);
		}
		db.exec("COMMIT");
		db.exec("UPDATE organization SET claimed_at=NULL WHERE id=1");
		const scope: ReadScope = { ...own, reach: { kind: "shared", agentId: "default" }, compartments: [] };
		const reader = legacyReader(scope);
		const result = recall(db, scope, {}, reader);
		expect(result.response.results.map((r) => r.id)).toEqual(["admitted-0", "admitted-1"]);
		for (let i = 0; i < 12; i++) {
			db.exec("BEGIN");
			add(db, `private-${i}`, "other", 0);
			db.prepare("UPDATE memories SET visibility='private' WHERE id=?").run(`private-${i}`);
			db.exec("COMMIT");
			expect(recall(db, scope, {}, reader)).toEqual(result);
			expect(uncachedRecall(db, scope, reader)).toEqual(result);
		}
	} finally {
		db.close();
	}
});

test("a single admitted cohort cannot exceed the native candidate budget", () => {
	const db = fixture();
	try {
		for (const row of db
			.query<{ name: string }, []>(
				"SELECT name FROM temp.sqlite_master WHERE type='trigger' AND name GLOB 'vec_embeddings_admission_*'",
			)
			.all())
			db.exec(`DROP TRIGGER temp.${row.name}`);
		const memory = db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at) VALUES(?,'fixture','default','global','fact','2020','2020')",
		);
		const embedding = db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES(?,?,?,'memory','default',?,3,'','2020')",
		);
		const key = db.prepare(
			"INSERT INTO vector_shard_keys(id,projection,generation,fingerprint,agent_id,visibility,in_flight_jobs,recall_kind) VALUES(?,'vec_embeddings',?,?,'default','global','[]',1)",
		);
		const recallRow = db.prepare("INSERT INTO vector_shard_recall_rows VALUES(?,?,?,NULL,1,0)");
		const vector = db.prepare("INSERT INTO vec_embeddings__admission_0(id,admission,embedding) VALUES(?,?,?)");
		const member = db.prepare("INSERT INTO vector_shard_members VALUES('vec_embeddings',?,?,?)");
		db.exec("BEGIN IMMEDIATE");
		for (let i = 0; i < 2050; i++) {
			const generation = i + 2,
				partition = i + 1;
			key.run(partition, generation, JSON.stringify(["default", "global", null, null, null, [], 1]));
			for (let j = 0; j < 2; j++) {
				const id = `budget-${i}-${j}`;
				memory.run(id);
				embedding.run(id, id, id, new Float32Array([1, 0, 0]));
				vector.run(JSON.stringify([id, generation]), partition, new Float32Array([1, 0, 0]));
				member.run(generation, id, partition);
				recallRow.run(partition, id, id);
			}
		}
		db.prepare(
			"UPDATE vector_shard_repairs SET active_generation=2051,last_generation=2051 WHERE projection='vec_embeddings'",
		).run();
		db.exec("COMMIT");
		expect(recall(db)).toEqual({ response: { results: [], completeness: "unavailable" } });
		expect(nativeVectorSearch(db, own, 1).results).toHaveLength(1);
	} finally {
		db.close();
	}
});

test("hidden memory id collisions cannot turn source chunks into candidate work", () => {
	const db = fixture();
	try {
		add(db, "chunk-a", "default", 0, "source_chunk");
		add(db, "chunk-b", "default", 0.01, "source_chunk");
		add(db, "visible-a", "default", 0.2);
		add(db, "visible-b", "default", 0.3);
		const before = recall(db);
		expect(before.response.results.map((row) => row.id)).toEqual(["visible-a", "visible-b"]);
		for (const id of ["chunk-a", "chunk-b"])
			db.prepare(
				"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at) VALUES(?,'hidden','other','private','fact','2020','2020')",
			).run(id);
		expect(recall(db)).toEqual(before);
	} finally {
		db.close();
	}
});

test("hidden agent vectors cannot change a fully admitted shard's visible results", () => {
	const db = fixture();
	try {
		add(db, "chunk-a", "default", 0, "source_chunk");
		add(db, "chunk-b", "default", 0.01, "source_chunk");
		add(db, "visible-a", "default", 0.2);
		add(db, "visible-b", "default", 0.3);
		const before = recall(db);
		add(db, "hidden", "other", 10);
		expect(recall(db).response).toEqual(before.response);
	} finally {
		db.close();
	}
});

test.each(
	[4097, 65537, 104729, 271828].flatMap((initialSeed) => [0, 63, 64].map((padding) => ({ initialSeed, padding }))),
)(
	"seeded hidden insertions deletions and reclassifications preserve ids order and windows: %j",
	({ initialSeed, padding }) => {
		let db = fixture();
		try {
			add(db, "visible-a", "default", 0.2);
			add(db, "visible-b", "default", 0.3);
			db.exec("UPDATE memories SET project=id WHERE id IN ('visible-a','visible-b');BEGIN");
			for (let i = 0; i < padding; i++) {
				add(db, `padding-${i}`, "default", 2 + i / 1000);
				db.prepare("UPDATE memories SET project='visible-a' WHERE id=?").run(`padding-${i}`);
			}
			db.exec("COMMIT");
			const compartments = [compartmentFor(db, ["cls_hidden_a"]), compartmentFor(db, ["cls_hidden_b"])];
			db.prepare(
				"UPDATE memories SET content=CASE id WHEN 'visible-a' THEN 'alpha alpha status report' ELSE 'alpha beta status report notes' END WHERE id IN ('visible-a','visible-b')",
			).run();
			db = keywordFixture(db);
			const keywordBefore = keywordSearch(db, "alpha", 20, userReader(own));
			expect(keywordBefore.map((row) => row.id).sort()).toEqual(["visible-a", "visible-b"]);
			const before = recall(db);
			const states: ReturnType<typeof recall>[] = [];
			const hidden: string[] = [];
			expect(before.response.results.map((row) => row.id)).toEqual(["visible-a", "visible-b"]);
			const counts = { insertions: 0, deletions: 0, reclassifications: 0 };
			let seed = initialSeed;
			const random = () => {
				seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
				return seed;
			};
			for (let step = 0; step < 96; step++) {
				const action = step % 3;
				if (action === 0 || hidden.length === 0) {
					counts.insertions++;
					const id = `hidden-${step}`;
					hidden.push(id);
					add(db, id, "other", (random() % 100) / 10000);
					db.prepare("UPDATE memories SET content='alpha private' WHERE id=?").run(id);
				} else {
					const index = random() % hidden.length;
					const id = hidden[index];
					if (!id) throw new Error("fixture id missing");
					if (action === 1) {
						counts.deletions++;
						deleteCompartmentVectors(db, [id]);
						db.prepare("DELETE FROM embeddings WHERE id=?").run(id);
						db.prepare("DELETE FROM memories WHERE id=?").run(id);
						hidden.splice(index, 1);
					} else {
						counts.reclassifications++;
						db.prepare("UPDATE memories SET compartment_id=?,visibility=? WHERE id=?").run(
							compartments[random() % 2] ?? null,
							random() % 2 ? "global" : "private",
							id,
						);
						syncEmbeddingCompartment(db, "embeddings", id);
					}
				}
				expect(keywordSearch(db, "alpha", 20, userReader(own))).toEqual(keywordBefore);
				const state = recall(db);
				states.push(state);
				expect(state).toEqual(uncachedRecall(db));
			}
			expect(Object.values(counts).every((count) => count > 0)).toBe(true);
			for (const state of states) expect(state).toEqual(before);
		} finally {
			db.close();
		}
	},
);

test("project and pending-target restrictions distinguish otherwise identical admission tuples", () => {
	const db = fixture();
	try {
		add(db, "visible-a", "default", 0.2);
		add(db, "visible-b", "default", 0.3);
		db.exec(
			"UPDATE memories SET project='alpha' WHERE id='visible-a';UPDATE memories SET project='beta' WHERE id='visible-b'",
		);
		expect(
			db.query("SELECT DISTINCT agent_id,visibility,compartment_id FROM memories ORDER BY agent_id").all(),
		).toEqual([{ agent_id: "default", visibility: "global", compartment_id: null }]);
		expect(recall(db, { ...own, projects: ["alpha"] }).response.results.map((row) => row.id)).toEqual(["visible-a"]);
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('pending','classify','pending',?,'2020')",
		).run(JSON.stringify({ id: "cls_hidden_a", target: { kind: "memory", id: "visible-a", agentId: "default" } }));
		expect(recall(db).response.results.map((row) => row.id)).toEqual(["visible-b"]);
	} finally {
		db.close();
	}
});

const predicateReaches = [
	{ kind: "own", agentId: "default" },
	{ kind: "own", agentId: "other" },
	{ kind: "all" },
	{ kind: "shared", agentId: "default" },
	{ kind: "group", agentId: "default", group: "team" },
] as const;
function sessionReader(
	user: string,
	reach: ReaderInput["requestedReach"],
	projects: readonly string[] | null,
): ReaderInput {
	return {
		principal: {
			kind: "user",
			userId: user,
			credential: { kind: "session", id: `${user}-session` },
			role: "member",
			permissions: ["recall"],
			compliance: false,
			sessionId: `${user}-session`,
			sourceKeyId: null,
			boundAgentId: null,
			allowedProjects: null,
		},
		requestedReach: reach,
		projects: projects === null ? null : [...projects],
		now: new Date().toISOString(),
	};
}
function deniedCode(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
	}
	return "allowed";
}
test.each(
	["reader-a", "reader-b", "reader-none"].flatMap((user) =>
		[null, ["alpha"], ["beta"]].flatMap((projects) => predicateReaches.map((reach) => ({ user, projects, reach }))),
	),
)("randomized row predicates and native admission agree for %j", ({ user, projects, reach }) => {
	let db = fixture();
	try {
		db.exec(
			"UPDATE agents SET policy_group='team' WHERE id='other';INSERT INTO classification_audience VALUES('cls_hidden_a','user','reader-a'),('cls_hidden_b','user','reader-b')",
		);
		for (const id of ["reader-a", "reader-b", "reader-none"]) {
			db.prepare("INSERT INTO users(id,username,display_name,role,status) VALUES(?,?,?,'member','active')").run(
				id,
				id,
				id,
			);
			db.prepare(
				"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES(?,?,'browser','h','2099-01-01T00:00:00.000Z')",
			).run(`${id}-session`, id);
		}
		const jobs = [
			{ id: "cls_hidden_a", target: { kind: "agent", id: "third", agentId: "third" } },
			{ id: "cls_hidden_b", target: { kind: "session", id: "run-1", agentId: "other" } },
			{ id: "cls_hidden_a", target: { kind: "source", id: "vault", agentId: "default" } },
			{ id: "cls_hidden_b", target: { kind: "memory", id: "row-0", agentId: "default" } },
		];
		for (const [i, job] of jobs.entries())
			db.prepare(
				"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES(?,'classify','pending',?,'2020')",
			).run(`job-${i}`, JSON.stringify(job));
		const compartments = [
			null,
			compartmentFor(db, ["cls_hidden_a"]),
			compartmentFor(db, ["cls_hidden_b"]),
			compartmentFor(db, ["cls_hidden_a", "cls_hidden_b"]),
		];
		let seed = 271828;
		const random = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed >>> 8;
		};
		for (let i = 0; i < 72; i++) {
			const agent = i === 0 ? "default" : (["default", "other", "third"][random() % 3] ?? "default");
			add(db, `row-${i}`, agent, (i + 1) / 100);
			db.prepare("UPDATE memories SET project=?,visibility=?,compartment_id=?,source_id=? WHERE id=?").run(
				[null, "alpha", "beta"][random() % 3] ?? null,
				[null, "private", "global", "archived"][random() % 4] ?? null,
				compartments[random() % 4] ?? null,
				i % 2 ? `session:run-${i % 3}` : `vault:doc-${i}`,
				`row-${i}`,
			);
			syncEmbeddingCompartment(db, "embeddings", `row-${i}`);
		}
		add(db, "anchor", reach.kind === "own" ? reach.agentId : "default", 0.555);
		db.prepare("UPDATE memories SET project=? WHERE id='anchor'").run(projects?.[0] ?? null);
		syncEmbeddingCompartment(db, "embeddings", "anchor");
		db.prepare("UPDATE memories SET content='alpha status'").run();
		db = keywordFixture(db);
		const readable = { "reader-a": [compartments[1]], "reader-b": [compartments[2]], "reader-none": [] }[user] ?? [];
		const scope: ReadScope = {
			organizationMode: true,
			reach,
			projects,
			compartments: readable.flatMap((c) => (c === null || c === undefined ? [] : [c])),
			inFlightUserId: user,
		};
		const reader = sessionReader(user, reach, projects);
		let members = db
			.query<{ embedding_id: string; partition_id: number }, []>(
				"SELECT embedding_id,partition_id FROM vector_shard_members WHERE projection='vec_embeddings'",
			)
			.all();
		expect(members.length).toBe(73);
		const check = () => {
			if (reach.kind === "shared" || reach.kind === "group") {
				expect(deniedCode(() => keywordSearch(db, "alpha", 100, reader))).toBe("org_policy");
				expect(deniedCode(() => nativeVectorSearch(db, scope, 100, {}, reader))).toBe("org_policy");
				return;
			}
			const parent = readScopeSql("m", scope);
			const child = readScopeSql(
				"e",
				{ ...scope, projects: null, reach: scope.reach.kind === "own" ? scope.reach : { kind: "all" } },
				{ visibility: null, memory: "source_id", source: "source_id", session: null },
			);
			const predicate = db
				.prepare<{ id: string }, SQLQueryBindings[]>(
					`SELECT e.id FROM embeddings e JOIN memories m ON m.id=e.source_id WHERE 1=1${parent.sql}${child.sql} ORDER BY e.id`,
				)
				.all(...bindings([...parent.args, ...child.args]))
				.map((r) => r.id);
			const keywordPredicate = db
				.prepare<{ id: string }, SQLQueryBindings[]>(`SELECT m.id FROM memories m WHERE 1=1${parent.sql} ORDER BY m.id`)
				.all(...bindings(parent.args))
				.map((row) => row.id);
			expect(
				keywordSearch(db, "alpha", 100, reader)
					.map((row) => row.id)
					.sort(),
			).toEqual(keywordPredicate);
			const vector = nativeVectorSearch(db, scope, 100, {}, reader);
			expect(vector.completeness).toBe("complete");
			expect(vector.results.map((row) => row.id).sort()).toEqual(predicate);
			expect(predicate.length).toBeGreaterThan(0);
			for (const queryEmbedding of [
				[1, 0, 0],
				[0, 1, 0],
			]) {
				const exact = nativeVectorSearch(db, scope, predicate.length, {}, reader, queryEmbedding);
				expect(exact.completeness).toBe("complete");
				expect(exact.results.map((row) => row.id).sort()).toEqual(predicate);
			}
			const handle = handles.get(db);
			if (!handle) throw new Error("fixture core handle missing");
			const shards = isolationCall(handle, "content.read", { reader, read: { op: "shards", base: "memories_fts" } });
			if (shards.op !== "shards") throw new Error(`unexpected ${shards.op}`);
			const admittedFts = new Set(shards.result);
			const visible = new Set(keywordPredicate);
			for (const row of db
				.query<{ id: string; partition_id: number }, []>(
					"SELECT m.id,f.partition_id FROM fts_shard_members f JOIN fts_shard_keys k ON k.id=f.partition_id JOIN memories m ON m.rowid=f.rowid WHERE f.base='memories_fts' AND k.retired_generation IS NULL",
				)
				.all())
				expect({ id: row.id, admitted: admittedFts.has(`memories_fts__admission_${row.partition_id}`) }).toEqual({
					id: row.id,
					admitted: visible.has(row.id),
				});
			expect(members.every((row) => typeof row.partition_id === "number")).toBe(true);
		};
		check();
		for (const status of ["running", "complete", "failed"]) {
			db.prepare("UPDATE org_jobs SET status=? WHERE ?!='running' OR id='job-0'").run(status, status);
			check();
		}
		add(db, "late-failed-row", "third", 0.9);
		db.prepare("UPDATE memories SET content='alpha status' WHERE id='late-failed-row'").run();
		members = db
			.query<{ embedding_id: string; partition_id: number }, []>(
				"SELECT embedding_id,partition_id FROM vector_shard_members WHERE projection='vec_embeddings'",
			)
			.all();
		expect(members.length).toBe(74);
		check();
		db.exec("INSERT INTO classification_assignments VALUES('agent','third','third','cls_hidden_a',NULL,'2020')");
		check();
	} finally {
		db.close();
	}
});

test.each(["copying", "verify", "dirty"] as const)(
	"vector preparation bounds an expensive %s row and preserves old admission",
	(phase) => {
		const db = fixture();
		try {
			for (let i = 0; i < 12; i++) add(db, `turn-${i}`, "default", i / 100);
			while (repair(db).phase !== "ready") {}
			const before = recall(db);
			db.prepare(
				"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('turn-job','classify-preparing','pending',?,'2020')",
			).run(JSON.stringify({ id: "cls_hidden_a", target: { kind: "agent", id: "default", agentId: "default" } }));
			beginVectorAdmissionRepairInTx(db, "vec_embeddings", "embeddings", "turn-job");
			while (
				db
					.query<{ phase: string }, []>("SELECT phase FROM vector_shard_repairs WHERE projection='vec_embeddings'")
					.get()?.phase === "pending"
			)
				stepVectorAdmissionRepairInTx(db, "vec_embeddings");
			if (phase !== "copying") {
				while (
					db
						.query<{ phase: string }, []>("SELECT phase FROM vector_shard_repairs WHERE projection='vec_embeddings'")
						.get()?.phase !== "verify"
				)
					stepVectorAdmissionRepairInTx(db, "vec_embeddings");
			}
			if (phase === "dirty")
				db.exec(
					"INSERT OR IGNORE INTO vector_shard_dirty SELECT 'vec_embeddings',r.building_generation,e.id FROM vector_shard_repairs r CROSS JOIN embeddings e WHERE r.projection='vec_embeddings'",
				);
			const result = stepVectorAdmissionRepairInTx(db, "vec_embeddings", 1);
			expect(result.updated).toBe(1);
			expect(JSON.stringify(db.query("SELECT progress_json FROM org_jobs WHERE id='turn-job'").get())).not.toContain(
				"turn-",
			);
			expect(result.phase).toBe(phase === "copying" ? "copying" : "verify");
			expect(
				db
					.query(
						"SELECT CASE WHEN cursor='' THEN '' ELSE json_extract(cursor,'$.id') END cursor FROM vector_shard_repairs WHERE projection='vec_embeddings'",
					)
					.get(),
			).toEqual({
				cursor: phase === "dirty" ? "" : "turn-0",
			});
			if (phase === "dirty") expect(db.query("SELECT count(*) n FROM vector_shard_dirty").get()).toEqual({ n: 11 });
			expect(recall(db)).toEqual(before);
		} finally {
			db.close();
		}
	},
);

test("starting vector preparation leaves discovery to bounded owner slices", () => {
	const db = fixture();
	try {
		for (let i = 0; i < 12; i++) add(db, `discovery-${i}`, "default", i / 100);
		while (repair(db).phase !== "ready") {}
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('discover','classify-preparing','pending',?,'2020')",
		).run(JSON.stringify({ id: "cls_hidden_a", target: { kind: "agent", id: "default", agentId: "default" } }));
		beginVectorAdmissionRepairInTx(db, "vec_embeddings", "embeddings", "discover");
		expect(db.query("SELECT count(*) n FROM vector_shard_repair_partitions").get()).toEqual({ n: 0 });
		expect(db.query("SELECT phase,cursor FROM vector_shard_repairs WHERE projection='vec_embeddings'").get()).toEqual({
			phase: "pending",
			cursor: "",
		});
	} finally {
		db.close();
	}
});

test("vector preparation pages use an ordered range instead of a cohort sort", () => {
	const db = fixture();
	try {
		for (let i = 0; i < 12; i++) add(db, `ordered-${i}`, "default", i / 100);
		while (repair(db).phase !== "ready") {}
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('ordered','classify-preparing','pending',?,'2020')",
		).run(JSON.stringify({ id: "cls_hidden_a", target: { kind: "agent", id: "default", agentId: "default" } }));
		beginVectorAdmissionRepairInTx(db, "vec_embeddings", "embeddings", "ordered");
		while (
			db.query<{ phase: string }, []>("SELECT phase FROM vector_shard_repairs WHERE projection='vec_embeddings'").get()
				?.phase === "pending"
		)
			stepVectorAdmissionRepairInTx(db, "vec_embeddings");
		expect(stepVectorAdmissionRepairInTx(db, "vec_embeddings", 1).updated).toBe(1);
		const plans = db
			.prepare<{ detail: string }, [number, string, number]>(
				"EXPLAIN QUERY PLAN SELECT m.embedding_id id FROM vector_shard_members m INDEXED BY idx_vector_shard_members_partition JOIN vector_shard_keys k ON k.id=m.partition_id JOIN embeddings e ON e.id=m.embedding_id WHERE m.partition_id=? AND m.embedding_id>? AND k.retired_generation IS NULL ORDER BY m.embedding_id LIMIT ?",
			)
			.all(1, "", 1)
			.map((row) => row.detail);
		expect(plans.length).toBeGreaterThan(0);
		expect(plans.filter((detail) => detail.includes("TEMP B-TREE"))).toEqual([]);
	} finally {
		db.close();
	}
});

test("classification preparation preserves old admission until verified atomic publication", () => {
	const db = fixture();
	try {
		add(db, "visible-a", "default", 0.2);
		add(db, "visible-b", "default", 0.3);
		const before = recall(db);
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('prepare','classify-preparing','pending',?,'2020')",
		).run(JSON.stringify({ id: "cls_hidden_a", target: { kind: "memory", id: "visible-a", agentId: "default" } }));
		db.exec("BEGIN IMMEDIATE");
		beginVectorAdmissionRepairInTx(db, "vec_embeddings", "embeddings", "prepare");
		db.exec("COMMIT");
		expect(recall(db)).toEqual(before);
		let phase = "copying";
		for (let i = 0; i < 20 && phase !== "prepared"; i++) {
			db.exec("BEGIN IMMEDIATE");
			phase = stepVectorAdmissionRepairInTx(db, "vec_embeddings", 1).phase;
			db.exec("COMMIT");
			expect(recall(db)).toEqual(before);
		}
		expect(phase).toBe("prepared");
		db.exec("BEGIN IMMEDIATE");
		publishVectorAdmissionRepairInTx(db, "vec_embeddings", "prepare");
		db.exec("ROLLBACK");
		expect(recall(db)).toEqual(before);
		expect(db.query("SELECT kind FROM org_jobs WHERE id='prepare'").get()).toEqual({ kind: "classify-preparing" });
		db.exec("BEGIN IMMEDIATE");
		publishVectorAdmissionRepairInTx(db, "vec_embeddings", "prepare");
		db.exec("COMMIT");
		expect(recall(db).response.results.map((r) => r.id)).toEqual(["visible-b"]);
		expect(db.query("SELECT kind FROM org_jobs WHERE id='prepare'").get()).toEqual({ kind: "classify" });
	} finally {
		db.close();
	}
});

test("restarted connections preserve admission across preparation and publication crashes", () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-vector-crash-"));
	const path = join(directory, "fixture.db");
	const extension = findSqliteVecExtension();
	if (!extension) throw new Error("sqlite-vec required");
	try {
		const db = fixture(path);
		db.exec("BEGIN IMMEDIATE");
		for (const [id, agent, offset] of [
			["a", "default", 0.1],
			["b", "default", 0.2],
			["c", "default", 0.3],
			["other-row", "other", 0.05],
		] as const) {
			add(db, id, agent, offset);
			db.prepare("UPDATE memories SET project='alpha' WHERE id=?").run(id);
		}
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('restart-job','classify-preparing','pending',?,'2020')",
		).run(JSON.stringify({ id: "cls_hidden_a", target: { kind: "memory", id: "a", agentId: "default" } }));
		db.exec("COMMIT");
		db.close();
		const crash = (action: string, commit = true) => {
			const script = `import{openConnection,coreCall}from${JSON.stringify(import.meta.resolve("@signet/core-binding"))};const beginVectorAdmissionRepairInTx=(db,projection,store,jobId)=>coreCall(db,'shards.vector_begin',{projection,store,jobId});const stepVectorAdmissionRepairInTx=(db,projection,limit=100)=>coreCall(db,'shards.vector_step',{projection,limit});const publishVectorAdmissionRepairInTx=(db,projection,jobId)=>coreCall(db,'shards.vector_publish',{projection,jobId});const db=openConnection(${JSON.stringify(path)},{networkFilesystem:false,repair:true,lock:"external",now:new Date().toISOString()});db.prepare("SELECT vec_version()").get();db.exec('PRAGMA synchronous=FULL');coreCall(db,'shards.bind_vector_writers',{selection:null,initialize:true});db.exec('BEGIN IMMEDIATE');${action};${commit ? "db.exec('COMMIT');" : ""}process.kill(process.pid,'SIGKILL');`;
			const result = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
			expect({ signal: result.signalCode, error: new TextDecoder().decode(result.stderr) }).toEqual({
				signal: "SIGKILL",
				error: "",
			});
		};
		const inspect = (expected: readonly string[]) => {
			const readerHandle = open(path, {
				networkFilesystem: false,
				repair: true,
				lock: "file",
				now: new Date().toISOString(),
				...{ readonly: true },
			});
			const reader = readerHandle.connection();
			handles.set(reader, readerHandle);
			reader.prepare("SELECT vec_version()").get();
			try {
				expect(recall(reader, { ...own, projects: ["alpha"] }).response.results.map((r) => r.id)).toEqual([
					...expected,
				]);
				expect(
					recall(reader, { ...own, reach: { kind: "own", agentId: "other" } }).response.results.map((r) => r.id),
				).toEqual(["other-row"]);
				return reader
					.query<{ phase: string }, []>("SELECT phase FROM vector_shard_repairs WHERE projection='vec_embeddings'")
					.get()?.phase;
			} finally {
				reader.close();
			}
		};
		crash("beginVectorAdmissionRepairInTx(db,'vec_embeddings','embeddings','restart-job')");
		expect(inspect(["a", "b"])).toBe("pending");
		crash("stepVectorAdmissionRepairInTx(db,'vec_embeddings',1)");
		expect(inspect(["a", "b"])).toBe("pending");
		crash("db.prepare(\"UPDATE memories SET project='beta' WHERE id='b'\").run()");
		let phase = inspect(["a", "c"]);
		for (let i = 0; i < 10 && phase !== "prepared"; i++) {
			crash("stepVectorAdmissionRepairInTx(db,'vec_embeddings')");
			phase = inspect(["a", "c"]);
		}
		expect(phase).toBe("prepared");
		crash("publishVectorAdmissionRepairInTx(db,'vec_embeddings','restart-job')", false);
		expect(inspect(["a", "c"])).toBe("prepared");
		crash("publishVectorAdmissionRepairInTx(db,'vec_embeddings','restart-job')");
		expect(inspect(["c"])).toBe("ready");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
