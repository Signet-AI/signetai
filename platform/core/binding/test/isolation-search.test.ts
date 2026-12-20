import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isolationCall,
	maintenanceCall,
	open,
	type CoreHandle,
	type IsolationPrincipal,
	type MemorySearchFilters,
	type ReaderInput,
	type SearchVectorResponse,
} from "@signet/core-binding";
import {
	FTS_BASES,
	ensureCompartmentShards,
	repairFtsAdmissionStepInTx,
	syncEmbeddingCompartment,
} from "../../src/compartment-shards";

const now = "2026-12-19T12:00:00.000Z";
const later = "2027-06-01T00:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "isolation-search-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Db = ReturnType<CoreHandle["connection"]>;
interface Fixture {
	readonly handle: CoreHandle;
	readonly db: Db;
}
interface WorkspaceOptions {
	readonly claimed: boolean;
	readonly vectors?: "admitted" | "physical" | "none";
}

function run(db: Db, sql: string, ...args: (string | number | null | Uint8Array)[]): void {
	db.prepare(sql).run(...args);
}

function vector(values: readonly number[]): Uint8Array {
	return new Uint8Array(new Float32Array(values).buffer);
}

function compartment(db: Db, label: string | null): number | null {
	if (label === null) return null;
	const row = db.prepare("SELECT id FROM compartments WHERE key=?").get(label);
	return typeof row?.id === "number" ? row.id : null;
}

function memory(
	db: Db,
	id: string,
	agent: string,
	content: string,
	label: string | null,
	embedding: readonly number[],
	vectors: WorkspaceOptions["vectors"],
): void {
	const c = compartment(db, label);
	run(
		db,
		"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,compartment_id,importance,pinned,tags,confidence) VALUES(?,?,?,'global','fact',?,?,?,0.5,0,'[\"t\"]',0.9)",
		id,
		content,
		agent,
		now,
		now,
		c,
	);
	run(
		db,
		"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at,compartment_id) VALUES(?,?,?,'memory',?,?,3,'',?,?)",
		`e-${id}`,
		`h-${id}`,
		id,
		agent,
		vector(embedding),
		now,
		c,
	);
	if (vectors === "physical") {
		const table = c === null ? "vec_embeddings" : `vec_embeddings__c${c}`;
		run(
			db,
			`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)`,
		);
		run(db, `INSERT INTO ${table}(id,embedding) VALUES(?,?)`, `e-${id}`, vector(embedding));
	}
	if (vectors === "admitted") syncEmbeddingCompartment(db, "embeddings", `e-${id}`);
}

function repairFts(db: Db): void {
	for (const base of FTS_BASES) {
		let ready = false;
		for (let turn = 0; turn < 20 && !ready; turn++) ready = repairFtsAdmissionStepInTx(db, base).phase === "ready";
		if (!ready) throw new Error("FTS fixture repair did not finish");
	}
}

function repairVectors(handle: CoreHandle): void {
	for (let turn = 0; turn < 50; turn++) {
		const step = maintenanceCall(handle, "index.admissionRepairStep", {
			requestId: crypto.randomUUID(),
			now,
			scope: {
				kind: "workspaceBackup",
				principal: { kind: "workspaceMaintenance", operatorId: "isolation-search-test", local: true },
			},
			projection: "vec_embeddings",
			store: "embeddings",
			budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
		});
		if (step.complete) return;
	}
	throw new Error("vector fixture repair did not finish");
}

const corpus: ReadonlyArray<readonly [string, string, string, string | null, readonly number[]]> = [
	["m-a1", "agent-a", "alpha notes", null, [1, 0.1, 0]],
	["m-a2", "agent-a", "alpha secret apikey=sk_live_0123456789abcdefABCD", "cls_l2", [1, 0, 0]],
	["m-a3", "agent-a", "alpha team", "cls_l1", [1, 0.3, 0]],
	["m-b1", "agent-b", "alpha bravo", null, [1, 0.05, 0]],
];

function workspace(options: WorkspaceOptions): Fixture {
	const vectors = options.vectors ?? "admitted";
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	const db = handle.connection();
	db.prepare("SELECT vec_version()").get();
	if (options.claimed)
		run(
			db,
			"UPDATE organization SET claimed_at=?,organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1",
			now,
		);
	for (const id of ["u1", "u2"])
		run(
			db,
			"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES(?,?,?,'member',0,'active')",
			id,
			id,
			id,
		);
	run(db, "INSERT INTO groups(id,name) VALUES('g1','g1'),('g2','g2')");
	run(db, "INSERT INTO group_members(group_id,user_id,role) VALUES('g1','u1','member'),('g2','u2','member')");
	for (const [id, owner] of [
		["agent-a", "u1"],
		["agent-b", "u2"],
	] as const)
		run(
			db,
			"INSERT OR REPLACE INTO agents(id,name,read_policy,created_at,updated_at,kind,owner_user_id) VALUES(?,?,'isolated',?,?,'personal',?)",
			id,
			id,
			now,
			now,
			owner,
		);
	run(
		db,
		"INSERT OR REPLACE INTO agents(id,name,read_policy,created_at,updated_at,kind) VALUES('org-agent','org','isolated',?,?,'organization')",
		now,
		now,
	);
	for (const [id, user] of [
		["s1", "u1"],
		["s2", "u2"],
	] as const)
		run(
			db,
			"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at) VALUES(?,?,'browser','h',?,NULL)",
			id,
			user,
			later,
		);
	run(db, "INSERT INTO classifications(id,name,created_at) VALUES('cls_l1','L1',?),('cls_l2','L2',?)", now, now);
	run(db, "INSERT INTO classification_audience VALUES('cls_l1','group','g1'),('cls_l2','user','u2')");
	run(db, "INSERT INTO compartments(key,created_at) VALUES('cls_l1',?),('cls_l2',?)", now, now);
	run(db, "INSERT INTO compartment_members SELECT id,key FROM compartments WHERE key IN ('cls_l1','cls_l2')");
	run(db, "DELETE FROM embedding_index_state");
	run(db, "DROP TABLE IF EXISTS vec_embeddings");
	if (vectors === "admitted")
		run(
			db,
			"CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
	if (vectors !== "admitted") run(db, "DROP TABLE IF EXISTS vector_shard_repairs");
	for (const label of ["cls_l1", "cls_l2"]) {
		const c = compartment(db, label);
		if (c !== null) ensureCompartmentShards(db, c, 0);
	}
	for (const [id, agent, content, label, embedding] of corpus)
		memory(db, id, agent, content, label, embedding, vectors);
	repairFts(db);
	if (vectors === "admitted") repairVectors(handle);
	return { handle, db };
}

const local: IsolationPrincipal = { kind: "local" };

function user(
	userId: string,
	session: string,
	extra: Partial<Extract<IsolationPrincipal, { kind: "user" }>> = {},
): IsolationPrincipal {
	return {
		kind: "user",
		userId,
		credential: { kind: "session", id: session },
		role: "member",
		permissions: ["remember", "recall", "modify", "forget", "recover", "documents"],
		compliance: false,
		sessionId: session,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
		...extra,
	};
}

function own(principal: IsolationPrincipal, agentId = "agent-a", extra: Partial<ReaderInput> = {}): ReaderInput {
	return { principal, requestedReach: { kind: "own", agentId }, projects: null, now, ...extra };
}

function code(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
	}
	return "ok";
}

const none: MemorySearchFilters = {};

function keyword(handle: CoreHandle, reader: ReaderInput, query = "alpha", filters = none) {
	return isolationCall(handle, "search.keyword", { reader, query, filters, limit: 10 });
}

function nearest(
	handle: CoreHandle,
	reader: ReaderInput,
	queryEmbedding: readonly number[] = [1, 0, 0],
	extra: Partial<{ filters: MemorySearchFilters; limit: number; maxScanRows: number; currentOnly: boolean }> = {},
): SearchVectorResponse {
	return isolationCall(handle, "search.vector", {
		reader,
		queryEmbedding: [...queryEmbedding],
		filters: extra.filters ?? none,
		currentOnly: extra.currentOnly ?? true,
		limit: extra.limit ?? 10,
		maxScanRows: extra.maxScanRows ?? 100,
	});
}

function ids(results: ReadonlyArray<{ readonly id: string }>): string[] {
	return results.map((row) => row.id).sort();
}

describe("search.keyword", () => {
	test("returns scored, redacted, hydrated rows for the reader's agent only", () => {
		const { handle } = workspace({ claimed: false });
		const response = keyword(handle, own(local));
		expect(response.completeness).toBe("complete");
		expect(ids(response.results)).toEqual(["m-a1", "m-a2", "m-a3"]);
		const secret = response.results.find((row) => row.id === "m-a2");
		expect(secret?.content).toBe("alpha secret apikey=[redacted credential]");
		expect(secret?.source).toBe("keyword");
		expect(secret?.tags).toEqual(["t"]);
		expect(secret?.confidence).toBe(0.9);
		for (const row of response.results) expect(row.score).toBeGreaterThan(0);
		expect(keyword(handle, own(local), "   ").results).toEqual([]);
	});

	test("applies memory filters before the limit", () => {
		const { handle, db } = workspace({ claimed: false });
		run(db, "UPDATE memories SET pinned=1,who='ops' WHERE id='m-a3'");
		expect(ids(keyword(handle, own(local), "alpha", { pinned: true }).results)).toEqual(["m-a3"]);
		expect(ids(keyword(handle, own(local), "alpha", { who: "ops" }).results)).toEqual(["m-a3"]);
		run(db, "UPDATE memories SET is_deleted=1 WHERE id='m-a1'");
		expect(ids(keyword(handle, own(local)).results)).toEqual(["m-a2", "m-a3"]);
	});
});

describe("search.vector", () => {
	for (const vectors of ["admitted", "physical", "none"] as const)
		test(`${vectors} vectors rank the reader's rows and hide classified and peer rows`, () => {
			const { handle } = workspace({ claimed: true, vectors });
			const localHits = nearest(handle, own(local));
			expect(localHits.completeness).toBe("complete");
			expect(ids(localHits.results)).toEqual(["m-a1", "m-a2", "m-a3"]);
			expect(localHits.results[0]?.id).toBe("m-a2");
			const member = nearest(handle, own(user("u1", "s1")));
			expect(ids(member.results)).toEqual(["m-a1", "m-a3"]);
			for (const row of member.results) expect(row.score).toBeGreaterThan(0);
		});

	test("rejects a non-finite or mismatched query vector before any read", () => {
		const { handle } = workspace({ claimed: false });
		expect(code(() => nearest(handle, own(local), [1, Number.NaN, 0]))).toBe("INVALID_REQUEST");
		expect(code(() => nearest(handle, own(local), [1, 0]))).toBe("INVALID_REQUEST");
		expect(code(() => nearest(handle, own(local), []))).toBe("INVALID_REQUEST");
		expect(nearest(handle, own(local), [1, 0, 0], { limit: 0 })).toEqual({ results: [], completeness: "complete" });
	});

	test("the cosine fallback reports a recent window only when an extra row proves truncation", () => {
		const { handle } = workspace({ claimed: false, vectors: "none" });
		const windowed = nearest(handle, own(local), [1, 0, 0], { maxScanRows: 2 });
		expect(windowed.completeness).toBe("recent-window");
		expect(windowed.searchedWindow).toBe(2);
		const full = nearest(handle, own(local), [1, 0, 0], { maxScanRows: 3 });
		expect(full.completeness).toBe("complete");
		expect(full.searchedWindow).toBeUndefined();
	});

	test("an admission partition awaiting repair is unavailable, never a widened fallback", () => {
		const { handle, db } = workspace({ claimed: true });
		run(db, "UPDATE vector_shard_repairs SET phase='copying',job_id=NULL");
		expect(nearest(handle, own(user("u1", "s1")))).toEqual({ results: [], completeness: "unavailable" });
	});

	test("the cosine fallback applies type and aggregate filters and skips a truncated blob", () => {
		const { handle, db } = workspace({ claimed: false, vectors: "none" });
		run(db, "UPDATE memories SET type='other' WHERE id='m-a3'");
		run(db, "UPDATE memories SET source_type='aggregate-recall' WHERE id='m-a2'");
		run(db, "UPDATE embeddings SET vector=? WHERE source_id='m-a1'", vector([1]));
		expect(nearest(handle, own(local), [1, 0, 0], { filters: { type: "other" } }).results.map((r) => r.id)).toEqual([
			"m-a3",
		]);
		const plain = nearest(handle, own(local), [1, 0, 0], { filters: { excludeAggregateRecall: true } });
		expect(ids(plain.results)).toEqual(["m-a3"]);
	});

	test("a building index with a projection rebuild joins the staged store", () => {
		const { handle, db } = workspace({ claimed: false, vectors: "physical" });
		run(db, "DELETE FROM vec_embeddings");
		run(
			db,
			"INSERT INTO embeddings_staging(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES('s-a1','h-s-a1','m-a1','memory','agent-a',?,3,'',?)",
			vector([0, 1, 0]),
			now,
		);
		run(db, "INSERT INTO vec_embeddings(id,embedding) VALUES('s-a1',?)", vector([0, 1, 0]));
		run(
			db,
			"INSERT INTO embedding_index_state(id,active_profile_json,staging_profile_json,state,created_at,updated_at) VALUES(1,?,?,'building',?,?)",
			JSON.stringify({ model: "m", dimensions: 3 }),
			JSON.stringify({ model: "m", dimensions: 3, projectionRebuild: true }),
			now,
			now,
		);
		expect(nearest(handle, own(local), [0, 1, 0]).results).toEqual([{ id: "m-a1", score: 1 }]);
		run(db, "UPDATE embedding_index_state SET active_profile_json='[]'");
		expect(nearest(handle, own(local), [0, 1, 0])).toEqual({ results: [], completeness: "unavailable" });
	});

	test("unpartitioned FTS and vector reads list only the reader's physical shards", () => {
		const { handle, db } = workspace({ claimed: false, vectors: "physical" });
		const tables = (reader: ReaderInput) => {
			const answer = isolationCall(handle, "content.read", {
				reader,
				read: {
					op: "source_vector_candidates",
					projection: "vec_embeddings",
					vector: [1, 0, 0],
					excludedSourceIds: [],
					limit: 5,
					bodyByteLimit: 1024,
					workUnitLimit: 100,
				},
			});
			if (answer.op !== "source_vector_candidates") throw new Error(`unexpected ${answer.op}`);
			return answer.result;
		};
		const l1 = compartment(db, "cls_l1");
		const l2 = compartment(db, "cls_l2");
		if (l1 === null || l2 === null) throw new Error("fixture compartments missing");
		run(db, `CREATE TABLE vec_embeddings__c0${l1}(id TEXT)`);
		run(db, `CREATE TABLE vec_embeddings__c${l1}_data(id TEXT)`);
		run(db, `CREATE TABLE memories_fts__c0${l2}(id TEXT)`);
		const fts = (reader: ReaderInput) => {
			const answer = isolationCall(handle, "content.read", { reader, read: { op: "shards", base: "memories_fts" } });
			if (answer.op !== "shards") throw new Error(`unexpected ${answer.op}`);
			return answer.result;
		};
		expect(fts(own(local))).toEqual(["memories_fts", `memories_fts__c${l1}`, `memories_fts__c${l2}`]);
		const restricted = own(local, "agent-a", { restrictions: { compartments: [l1] } });
		expect(fts(restricted)).toEqual(["memories_fts", `memories_fts__c${l1}`]);
		expect(tables(own(local))).toEqual({
			status: "unpartitioned",
			tables: ["vec_embeddings", `vec_embeddings__c${l1}`, `vec_embeddings__c${l2}`],
		});
		expect(tables(restricted)).toEqual({
			status: "unpartitioned",
			tables: ["vec_embeddings", `vec_embeddings__c${l1}`],
		});
	});

	test("shard selection orders numerically and honors empty, all and duplicate readable sets", () => {
		const { handle, db } = workspace({ claimed: false, vectors: "physical" });
		const l1 = compartment(db, "cls_l1");
		const l2 = compartment(db, "cls_l2");
		if (l1 === null || l2 === null) throw new Error("fixture compartments missing");
		for (const id of [2, 10]) {
			run(db, `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts__c${id} USING fts5(content)`);
			run(
				db,
				`CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings__c${id} USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)`,
			);
		}
		const selected = (restrictions: readonly number[] | null) => {
			const reader = own(
				local,
				"agent-a",
				restrictions === null ? {} : { restrictions: { compartments: [...restrictions] } },
			);
			const fts = isolationCall(handle, "content.read", { reader, read: { op: "shards", base: "memories_fts" } });
			if (fts.op !== "shards") throw new Error(`unexpected ${fts.op}`);
			const vectors = isolationCall(handle, "content.read", {
				reader,
				read: {
					op: "source_vector_candidates",
					projection: "vec_embeddings",
					vector: [1, 0, 0],
					excludedSourceIds: [],
					limit: 5,
					bodyByteLimit: 1024,
					workUnitLimit: 100,
				},
			});
			if (vectors.op !== "source_vector_candidates" || vectors.result.status !== "unpartitioned")
				throw new Error("unexpected vector candidates");
			return { fts: fts.result, vectors: vectors.result.tables };
		};
		const expected = (ids: readonly number[]) => {
			const sorted = [...new Set(ids)].sort((left, right) => left - right);
			return {
				fts: ["memories_fts", ...sorted.map((id) => `memories_fts__c${id}`)],
				vectors: ["vec_embeddings", ...sorted.map((id) => `vec_embeddings__c${id}`)],
			};
		};
		expect(selected(null)).toEqual(expected([l1, l2, 2, 10]));
		expect(selected([])).toEqual(expected([]));
		expect(selected([10, 2, 10, 2])).toEqual(expected([2, 10]));
		expect(selected([10, 99])).toEqual(expected([10]));
	});

	test("writes and search resolve the active slot from the same profile and fail together on corruption", () => {
		const { handle, db } = workspace({ claimed: false, vectors: "physical" });
		run(
			db,
			"CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
		run(
			db,
			"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,?,'ready',?,?)",
			JSON.stringify({ model: "m", dimensions: 3, projectionSlot: "staging" }),
			now,
			now,
		);
		memory(db, "m-a9", "agent-a", "alpha slot", null, [0, 0, 1], "none");
		syncEmbeddingCompartment(db, "embeddings", "e-m-a9");
		expect(db.prepare("SELECT id FROM vec_embeddings_staging").all()).toEqual([{ id: "e-m-a9" }]);
		expect(nearest(handle, own(local), [0, 0, 1]).results).toEqual([{ id: "m-a9", score: 1 }]);
		run(db, "UPDATE embedding_index_state SET active_profile_json='{'");
		memory(db, "m-a10", "agent-a", "alpha corrupt", null, [0, 0, 1], "none");
		expect(() => syncEmbeddingCompartment(db, "embeddings", "e-m-a10")).toThrow("Invalid embedding index profile");
		expect(db.prepare("SELECT id FROM vec_embeddings WHERE id='e-m-a10'").all()).toEqual([]);
		expect(db.prepare("SELECT id FROM vec_embeddings_staging WHERE id='e-m-a10'").all()).toEqual([]);
		expect(nearest(handle, own(local), [0, 0, 1])).toEqual({ results: [], completeness: "unavailable" });
	});

	test("selective indexed KNN stays exact when nearer rows belong to another agent", () => {
		const { handle, db } = workspace({ claimed: false, vectors: "physical" });
		for (let index = 0; index < 120; index++)
			memory(db, `m-peer-${index}`, "agent-b", `peer ${index}`, null, [1, index / 1000, 0], "physical");
		const hits = nearest(handle, own(local), [1, 0, 0], { limit: 1 });
		expect(hits.results.map((row) => row.id)).toEqual(["m-a2"]);
	});

	test("admitted partitions above the single-pass size rank through indexed KNN", () => {
		const { handle, db } = workspace({ claimed: true });
		for (let index = 0; index < 70; index++)
			memory(db, `m-fill-${index}`, "agent-a", `fill ${index}`, null, [0, 1, index / 100], "admitted");
		repairVectors(handle);
		expect(nearest(handle, own(local), [1, 0, 0], { limit: 3 }).results.map((row) => row.id)).toEqual([
			"m-a2",
			"m-a1",
			"m-a3",
		]);
		expect(nearest(handle, own(user("u1", "s1")), [1, 0, 0], { limit: 2 }).results.map((row) => row.id)).toEqual([
			"m-a1",
			"m-a3",
		]);
	});
});

describe("search.hybrid", () => {
	test("merges keyword and vector candidates with source labels and rounded scores", () => {
		const { handle } = workspace({ claimed: false });
		const response = isolationCall(handle, "search.hybrid", {
			reader: own(local),
			query: "notes",
			queryEmbedding: [1, 0.3, 0],
			filters: none,
			alpha: 0.7,
			minScore: 0.1,
			topK: 10,
			limit: 10,
		});
		expect(response.completeness).toBe("complete");
		const sources = new Map(response.results.map((row) => [row.id, row.source]));
		expect(sources.get("m-a1")).toBe("hybrid");
		expect(sources.get("m-a3")).toBe("vector");
		expect(sources.has("m-b1")).toBe(false);
		for (const row of response.results) expect(Math.round(row.score * 100) / 100).toBe(row.score);
		const keywordOnly = isolationCall(handle, "search.hybrid", {
			reader: own(local),
			query: "notes",
			queryEmbedding: null,
			filters: none,
			alpha: 0.7,
			minScore: 0.1,
			topK: 10,
			limit: 10,
		});
		expect(keywordOnly.results.map((row) => [row.id, row.source])).toEqual([["m-a1", "keyword"]]);
	});
});

describe("matrix A, U and X: agent identity", () => {
	test("a reader bound to agent A cannot search agent B and B's rows never appear", () => {
		const { handle } = workspace({ claimed: true });
		const bound = user("u1", "s1", { boundAgentId: "agent-a" });
		expect(code(() => keyword(handle, own(bound, "agent-b")))).toBe("agent_binding_conflict");
		expect(code(() => nearest(handle, own(bound, "agent-b")))).toBe("agent_binding_conflict");
		expect(ids(keyword(handle, own(bound)).results)).not.toContain("m-b1");
		expect(ids(nearest(handle, own(bound)).results)).not.toContain("m-b1");
	});

	test("a reader without an agent id is agent_required and a malformed principal is principal_required", () => {
		const { handle } = workspace({ claimed: false });
		expect(code(() => keyword(handle, own(local, "")))).toBe("agent_required");
		expect(code(() => nearest(handle, own(local, "")))).toBe("agent_required");
		expect(code(() => keyword(handle, own(user(" u1", "s1"))))).toBe("principal_required");
	});
});

describe("matrix C, I and V: classified rows, in-flight labels and hidden corpus", () => {
	test("hidden corpus mutations leave the authorized keyword scores, order and vector window unchanged", () => {
		const { handle, db } = workspace({ claimed: true });
		const member = own(user("u1", "s1"));
		const words = keyword(handle, member);
		const near = nearest(handle, member);
		expect(ids(words.results)).toEqual(["m-a1", "m-a3"]);
		memory(db, "m-hidden", "agent-a", "alpha alpha alpha alpha", "cls_l2", [1, 0.01, 0], "admitted");
		run(db, "UPDATE memories SET content='alpha alpha classified' WHERE id='m-a2'");
		repairFts(db);
		repairVectors(handle);
		expect(keyword(handle, member)).toEqual(words);
		expect(nearest(handle, member)).toEqual(near);
		expect(ids(keyword(handle, own(local)).results)).toContain("m-hidden");
	});

	test("a hidden embedding of a readable memory cannot change that memory's vector score", () => {
		const { handle, db } = workspace({ claimed: false, vectors: "none" });
		const scoped = own(local, "agent-a", { restrictions: { compartments: [] } });
		const before = nearest(handle, scoped, [0, 1, 0]);
		const l2 = compartment(db, "cls_l2");
		run(
			db,
			"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at,compartment_id) VALUES('e-hidden','h-hidden','m-a1','memory','agent-a',?,3,'',?,?)",
			vector([0, 1, 0]),
			now,
			l2,
		);
		expect(nearest(handle, scoped, [0, 1, 0])).toEqual(before);
	});

	test("a pending classification job hides its target before the job applies", () => {
		const { handle, db } = workspace({ claimed: true });
		const member = own(user("u1", "s1"));
		expect(ids(keyword(handle, member).results)).toContain("m-a1");
		run(
			db,
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('job-1','classify','pending',?,?)",
			JSON.stringify({ id: "cls_l2", target: { kind: "memory", agentId: "agent-a", id: "m-a1" } }),
			now,
		);
		expect(ids(keyword(handle, member).results)).not.toContain("m-a1");
		expect(ids(nearest(handle, member).results)).not.toContain("m-a1");
		expect(ids(keyword(handle, own(user("u2", "s2"), "agent-a")).results)).toContain("m-a1");
	});

	test("a revoked session is denied and a project restriction narrows results before the limit", () => {
		const { handle, db } = workspace({ claimed: true });
		run(db, "UPDATE memories SET project='p1' WHERE id='m-a3'");
		repairFts(db);
		repairVectors(handle);
		const scoped = own(user("u1", "s1"), "agent-a", { projects: ["p1"] });
		expect(ids(keyword(handle, scoped).results)).toEqual(["m-a3"]);
		expect(ids(nearest(handle, scoped).results)).toEqual(["m-a3"]);
		expect(ids(keyword(handle, own(user("u1", "s1"), "agent-a", { projects: [] })).results)).toEqual([]);
		run(db, "UPDATE auth_sessions SET revoked_at=? WHERE id='s1'", now);
		expect(code(() => keyword(handle, own(user("u1", "s1"))))).toBe("unauthorized");
		expect(code(() => nearest(handle, own(user("u1", "s1"))))).toBe("unauthorized");
	});
});
