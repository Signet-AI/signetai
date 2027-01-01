import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isolationCall,
	maintenanceCall,
	open,
	redactUnreferencedJson,
	type ContentRead,
	type ContentReadResponse,
	type CoreHandle,
	type IsolationPrincipal,
	type JsonValue,
	type MaintenanceScope,
	type ReaderInput,
} from "@signet/core-binding";
import { FTS_BASES, repairFtsAdmissionStepInTx } from "../../src/compartment-shards";

const now = "2026-12-19T12:00:00.000Z";
const later = "2027-06-01T00:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "isolation-content-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Db = ReturnType<CoreHandle["connection"]>;
type Fixture = { readonly handle: CoreHandle; readonly db: Db };

function run(db: Db, sql: string, ...args: (string | number | null | Uint8Array)[]): void {
	db.prepare(sql).run(...args);
}

function vector(values: readonly number[]): Uint8Array {
	return new Uint8Array(new Float32Array(values).buffer);
}

function workspace(options: { readonly claimed: boolean }): Fixture {
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	const db = handle.connection();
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
	memory(db, "m-a1", "agent-a", "alpha notes", null);
	memory(db, "m-a2", "agent-a", "alpha secret", "cls_l2");
	memory(db, "m-a3", "agent-a", "alpha team", "cls_l1");
	memory(db, "m-b1", "agent-b", "bravo notes", null);
	for (const base of FTS_BASES) {
		let ready = false;
		for (let turn = 0; turn < 10 && !ready; turn++) ready = repairFtsAdmissionStepInTx(db, base).phase === "ready";
		if (!ready) throw new Error("FTS fixture repair did not finish");
	}
	return { handle, db };
}

function compartment(db: Db, label: string | null): number | null {
	if (label === null) return null;
	const row = db.prepare("SELECT id FROM compartments WHERE key=?").get(label);
	return typeof row?.id === "number" ? row.id : null;
}

function memory(db: Db, id: string, agent: string, content: string, label: string | null): void {
	const c = compartment(db, label);
	run(
		db,
		"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,compartment_id,importance,pinned) VALUES(?,?,?,'global','fact',?,?,?,0.5,0)",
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
		vector([id.length, 1, 0]),
		now,
		c,
	);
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

function read(handle: CoreHandle, reader: ReaderInput, request: ContentRead): ContentReadResponse {
	return isolationCall(handle, "content.read", { reader, read: request });
}

function code(fn: () => unknown): string {
	try {
		fn();
	} catch (error) {
		return typeof error === "object" && error !== null && "code" in error ? String(error.code) : String(error);
	}
	return "ok";
}

type ReadResult<K extends ContentReadResponse["op"]> = Extract<ContentReadResponse, { op: K }>;

function matches<K extends ContentReadResponse["op"]>(response: ContentReadResponse, op: K): response is ReadResult<K> {
	return response.op === op;
}

function answer<K extends ContentReadResponse["op"]>(response: ContentReadResponse, op: K): ReadResult<K> {
	if (!matches(response, op)) throw new Error(`expected ${op}, got ${response.op}`);
	return response;
}

function memoryIds(handle: CoreHandle, reader: ReaderInput): string[] {
	const list = answer(
		read(handle, reader, {
			op: "memory_list",
			limit: 50,
			offset: 0,
			type: null,
			author: null,
			team: null,
			classification: null,
		}),
		"memory_list",
	).result;
	return list.memories.map((m) => m.id).sort();
}

const emptyFilters = {};

const every: readonly ContentRead[] = [
	{ op: "fts_candidates", family: "combined", includeHints: true, match: "alpha", limit: 10, filters: emptyFilters },
	{
		op: "source_vector_candidates",
		projection: "vec_embeddings",
		vector: [1, 0, 0],
		excludedSourceIds: [],
		limit: 5,
		bodyByteLimit: 1024,
		workUnitLimit: 100,
	},
	{ op: "result_attribution", authors: ["u1"], agents: ["agent-a"], memories: ["m-a1"], artifactPaths: ["/x"] },
	{ op: "dream_pass_review", ids: ["p1"] },
	{ op: "memory_list", limit: 10, offset: 0, type: null, author: null, team: null, classification: null },
	{
		op: "readable_pointers",
		references: [
			{ kind: "memory", id: "m-a1" },
			{ kind: "session", id: "s-x" },
			{ kind: "memory_value", id: "zz" },
			{ kind: "summary", id: "x" },
			{ kind: "artifact", id: "x" },
			{ kind: "document", id: "x" },
		],
	},
	{ op: "continuity", latest: true, project: null, limit: 5 },
	{ op: "continuity", latest: false, project: "p", limit: 5 },
	{
		op: "forget_candidates",
		legacy: true,
		query: {
			query: "alpha",
			type: "",
			tags: "x",
			who: "",
			sourceType: "",
			since: "",
			until: "",
			scope: null,
			limit: 5,
		},
		ids: null,
		mutation: { agentId: "agent-a", project: null },
	},
	{
		op: "forget_candidates",
		legacy: false,
		query: { query: "", type: "fact", tags: "", who: "", sourceType: "", since: "", until: "", scope: null, limit: 5 },
		ids: ["m-a1"],
		mutation: { agentId: "agent-a", project: null },
	},
	{ op: "blackbox_list", agentId: "agent-a", project: null, limit: 5 },
	{ op: "import_file", jobId: "j", fileId: "f", cursor: null },
	{ op: "import_file", jobId: "j", fileId: "f", cursor: 0 },
	{ op: "source_access", sourceId: "src", agentId: "agent-a" },
	{
		op: "projection_rows",
		query: {
			limit: 10,
			offset: 0,
			filters: { query: "al%", who: ["x"], tags: ["t"], pinned: false, importanceMin: 0 },
		},
	},
	{ op: "similar", vector: [1, 1, 0], excludeId: "m-a1", limit: 5, type: null },
	{ op: "embeddings", vectors: true, limit: 5, offset: 0 },
	{
		op: "documents",
		localGlobal: false,
		memoryReader: null,
		mode: "list",
		id: null,
		status: null,
		limit: 5,
		offset: 0,
	},
	{
		op: "documents",
		localGlobal: true,
		memoryReader: null,
		mode: "detail",
		id: "d",
		status: null,
		limit: 5,
		offset: 0,
	},
	{
		op: "documents",
		localGlobal: false,
		memoryReader: null,
		mode: "chunks",
		id: "d",
		status: null,
		limit: 5,
		offset: 0,
	},
	{ op: "summary_expand", id: "sum", agentId: "agent-a", includeTranscript: true, transcriptCharLimit: null },
	{ op: "transcripts", mode: "list", sessionKey: null, query: null, excludeSessionKey: null, limit: 5 },
	{ op: "transcripts", mode: "detail", sessionKey: "session:s-x", query: null, excludeSessionKey: null, limit: 5 },
	{ op: "transcripts", mode: "search", sessionKey: null, query: "alpha beta", excludeSessionKey: "s-y", limit: 5 },
	{ op: "summaries", depth: 0, sessionKey: "s-x", limit: 5, offset: 0 },
	{ op: "checkpoints", sessionKey: "s-x", project: "p", limit: 5 },
	{ op: "shards", base: "memories_fts" },
	{
		op: "transcript_fts_candidates",
		words: ["alpha"],
		everyWord: true,
		limit: 5,
		project: "p",
		since: null,
		until: null,
	},
	{ op: "export", table: "memories", author: null, cursor: 0, limit: 5, expectedScopeFingerprint: null },
	{ op: "export", table: "session_transcripts", author: "u1", cursor: 0, limit: 5, expectedScopeFingerprint: null },
	{ op: "export", table: "memory_artifacts", author: null, cursor: 0, limit: 5, expectedScopeFingerprint: null },
	{
		op: "sources.stats_artifacts",
		agentId: "agent-a",
		sourceId: "src",
		obsidianPaths: { start: "/v/", end: "/v/\uffff" },
	},
	{
		op: "sources.stats_chunks",
		agentId: "agent-a",
		chunks: { sourceTypes: ["source_chunk", "source_obsidian_chunk"], start: "src:", end: "src:\uffff" },
	},
	{
		op: "sources.health_orphan_chunks",
		agentId: "agent-a",
		chunks: { sourceTypes: ["source_chunk"], start: "src:", end: "src:\uffff" },
		afterRowid: 0,
		limit: 500,
	},
	{
		op: "sources.health_live_paths",
		agentId: "agent-a",
		sourceId: "src",
		obsidianPaths: null,
		afterRowid: 0,
		limit: 500,
	},
	{ op: "sources.health_artifacts", agentId: "agent-a", sourceId: "src", obsidianPaths: null },
	{ op: "sources.health_failures", agentId: "agent-a", sourceId: "src", sourceKind: "source_obsidian_failure" },
	{ op: "sources.health_discord", agentId: "agent-a", sourceId: "src" },
	{ op: "sources.health_entities", agentId: "agent-a", sourceId: "src" },
	{ op: "sources.health_document_entity", agentId: "agent-a", sourceId: "src" },
	{ op: "sources.health_aspects", agentId: "agent-a", sourceId: "src" },
	{ op: "sources.health_attributes", agentId: "agent-a", sourceId: "src" },
	{ op: "sources.health_dependencies", agentId: "agent-a", sourceId: "src" },
	{ op: "sources.health_communities", agentId: "agent-a", sourceId: "src" },
	{ op: "sources.import.list", agentId: "agent-a" },
	{
		op: "sources.import.export",
		agentId: "agent-a",
		harnesses: ["codex"],
		since: "2020",
		until: null,
		cursor: { createdAt: "2020", sessionKey: "s", agentId: "agent-a" },
		offset: 0,
	},
	{
		op: "sources.import.export.content",
		agentId: "agent-a",
		sessionKey: "s",
		createdAt: "2020",
		revision: "r",
		offset: 0,
	},
	{ op: "sources.import.status", agentId: "agent-a", jobId: "j" },
	{ op: "sources.import.files", agentId: "agent-a", jobId: "j" },
	{ op: "sources.import.rejections", agentId: "agent-a", jobId: "j", afterId: "" },
	{ op: "sources.import.reconciliation", agentId: "agent-a", jobId: "j" },
	{ op: "memory.projection.threads", agentId: "agent-a" },
	{ op: "memory.projection.top" },
	{ op: "memory.projection.temporal", agentId: "agent-a" },
	{ op: "memory.projection.ledger", agentId: "agent-a", since: "2020" },
	{ op: "timeline", tzOffsetMin: 300, now },
	{ op: "blackbox", agentId: "agent-a", project: null, sessionKey: "s", at: null, limit: 5, now },
	{ op: "blackbox", agentId: "agent-a", project: "p", sessionKey: "s", at: now, limit: 5, now },
	{
		op: "source_snapshot",
		source: { id: "src", kind: "obsidian", name: "v", root: "/v" },
		agentId: "agent-a",
		includeLocalDiscord: false,
		now,
	},
	{ op: "dreaming_reviewed" },
];

describe("content.read variants", () => {
	test("every variant runs against a migrated workspace for local, user and claimed-organization readers", () => {
		for (const claimed of [false, true]) {
			const { handle } = workspace({ claimed });
			const readers = claimed ? [own(local), own(user("u1", "s1"))] : [own(local)];
			for (const reader of readers) {
				for (const request of every) {
					const response = (() => {
						try {
							return read(handle, reader, request);
						} catch (error) {
							throw new Error(`${request.op}: ${String(error)}`);
						}
					})();
					expect(response.op).toBe(request.op);
				}
			}
		}
	});

	test("a keyword candidate call lists the requested shards exactly as the shards read does", () => {
		for (const claimed of [false, true]) {
			const { handle } = workspace({ claimed });
			const readers = claimed ? [own(local), own(user("u1", "s1"))] : [own(local)];
			for (const reader of readers) {
				const keyword = {
					op: "fts_candidates",
					family: "combined",
					includeHints: true,
					match: "alpha",
					limit: 10,
					filters: emptyFilters,
				} as const;
				for (const base of ["entities_fts", "memory_artifacts_fts"] as const) {
					const listed = answer(read(handle, reader, { op: "shards", base }), "shards").result;
					const folded = answer(read(handle, reader, { ...keyword, shards: base }), "fts_candidates").result;
					expect(folded.shards).toEqual(listed);
					expect(folded.memories).toEqual(answer(read(handle, reader, keyword), "fts_candidates").result.memories);
				}
				expect(answer(read(handle, reader, keyword), "fts_candidates").result.shards).toBeUndefined();
			}
		}
	});

	test("a keyword candidate call keeps its memories while the requested shards await repair", () => {
		const { handle, db } = workspace({ claimed: true });
		const reader = own(user("u1", "s1"));
		const keyword = {
			op: "fts_candidates",
			family: "combined",
			includeHints: true,
			match: "alpha",
			limit: 10,
			filters: emptyFilters,
		} as const;
		const before = answer(read(handle, reader, keyword), "fts_candidates").result;
		expect(before.memories.map((row) => row.id).sort()).toEqual(["m-a1", "m-a3"]);
		run(
			db,
			"INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('e-a1','alpha','alpha','concept','agent-a',?,?)",
			now,
			now,
		);
		expect(() => read(handle, reader, { op: "shards", base: "entities_fts" })).toThrow("fts_shard_repair_pending");
		expect(answer(read(handle, reader, { ...keyword, shards: "entities_fts" }), "fts_candidates").result).toEqual(
			before,
		);
		memory(db, "m-a4", "agent-a", "alpha later", null);
		expect(() => read(handle, reader, { ...keyword, shards: "entities_fts" })).toThrow("fts_shard_repair_pending");
	});
});

describe("matrix A: agent-only", () => {
	test("a reader bound to agent A cannot target B and B's memory id yields no row or bytes", () => {
		const { handle } = workspace({ claimed: true });
		const bound = user("u1", "s1", { boundAgentId: "agent-a" });
		expect(
			code(() =>
				read(handle, own(bound, "agent-b"), {
					op: "memory_list",
					limit: 5,
					offset: 0,
					type: null,
					author: null,
					team: null,
					classification: null,
				}),
			),
		).toBe("agent_binding_conflict");
		const pointers = answer(
			read(handle, own(bound), {
				op: "readable_pointers",
				references: [
					{ kind: "memory", id: "m-b1" },
					{ kind: "memory", id: "m-a1" },
				],
			}),
			"readable_pointers",
		).result;
		expect(pointers).toEqual(["memory:m-a1"]);
		const attribution = answer(
			read(handle, own(bound), {
				op: "result_attribution",
				authors: [],
				agents: ["agent-b"],
				memories: ["m-b1"],
				artifactPaths: [],
			}),
			"result_attribution",
		).result;
		expect(attribution.memories).toEqual([]);
		expect(attribution.agents).toEqual([]);
		const exported = answer(
			read(handle, own(bound), {
				op: "export",
				table: "memories",
				author: null,
				cursor: 0,
				limit: 50,
				expectedScopeFingerprint: null,
			}),
			"export",
		).result;
		expect(exported.rows.map((row) => ("id" in row ? row.id : null))).not.toContain("m-b1");
		const rowid = handle.connection().prepare("SELECT rowid AS r FROM memories WHERE id='m-b1'").get()?.r;
		const bytes = answer(
			read(handle, own(bound), {
				op: "export_content",
				table: "memories",
				author: null,
				row: Number(rowid),
				offset: 0,
				length: 5,
				expectedBytes: 11,
				expectedUpdatedAt: now,
				expectedRevision: null,
				expectedScopeFingerprint: exported.scopeFingerprint,
			}),
			"export_content",
		).result;
		expect(bytes.contentHex).toBeNull();
	});

	test("a reader without an agent id is agent_required and a malformed principal is principal_required", () => {
		const { handle } = workspace({ claimed: false });
		expect(code(() => memoryIds(handle, own(local, "")))).toBe("agent_required");
		expect(code(() => memoryIds(handle, own(user(" u1", "s1"))))).toBe("principal_required");
	});
});

describe("matrix C and I: classified rows and in-flight intersection", () => {
	test("classified memories are absent from list, embeddings, projection, pointers and similar for a reader outside the audience", () => {
		const { handle } = workspace({ claimed: true });
		const u1 = own(user("u1", "s1"));
		expect(memoryIds(handle, u1)).toEqual(["m-a1", "m-a3"]);
		expect(memoryIds(handle, own(local))).toEqual(["m-a1", "m-a2", "m-a3"]);
		const embeddings = answer(
			read(handle, u1, { op: "embeddings", vectors: false, limit: 50, offset: 0 }),
			"embeddings",
		).result;
		expect(embeddings.rows.map((row) => row.id).sort()).toEqual(["m-a1", "m-a3"]);
		expect(embeddings.total).toBe(2);
		const projection = answer(
			read(handle, u1, { op: "projection_rows", query: { limit: 50 } }),
			"projection_rows",
		).result;
		expect(projection.rows.map((row) => row.id).sort()).toEqual(["m-a1", "m-a3"]);
		const pointers = answer(
			read(handle, u1, { op: "readable_pointers", references: [{ kind: "memory", id: "m-a2" }] }),
			"readable_pointers",
		).result;
		expect(pointers).toEqual([]);
		const similar = answer(
			read(handle, u1, { op: "similar", vector: [4, 1, 0], excludeId: "none", limit: 10, type: null }),
			"similar",
		).result;
		expect(similar.results.map((hit) => hit.id)).not.toContain("m-a2");
	});

	test("a pending classification job hides the target from readers outside its audience before the job applies", () => {
		const { handle, db } = workspace({ claimed: true });
		const u1 = own(user("u1", "s1"));
		expect(memoryIds(handle, u1)).toContain("m-a1");
		run(
			db,
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('job-1','classify','pending',?,?)",
			JSON.stringify({ id: "cls_l2", target: { kind: "memory", agentId: "agent-a", id: "m-a1" } }),
			now,
		);
		expect(memoryIds(handle, u1)).not.toContain("m-a1");
		expect(memoryIds(handle, own(user("u2", "s2"), "agent-a"))).toContain("m-a1");
	});
});

describe("matrix V: stale authority on paged reads", () => {
	test("an export page with a fingerprint from before a group removal is AUTHORITY_CHANGED and an unrelated change keeps paging", () => {
		const { handle, db } = workspace({ claimed: true });
		const u1 = own(user("u1", "s1"));
		const first = answer(
			read(handle, u1, {
				op: "export",
				table: "memories",
				author: null,
				cursor: 0,
				limit: 1,
				expectedScopeFingerprint: null,
			}),
			"export",
		).result;
		expect(first.rows).toHaveLength(1);
		run(db, "DELETE FROM group_members WHERE group_id='g2' AND user_id='u2'");
		const same = answer(
			read(handle, u1, {
				op: "export",
				table: "memories",
				author: null,
				cursor: 0,
				limit: 1,
				expectedScopeFingerprint: first.scopeFingerprint,
			}),
			"export",
		).result;
		expect(same.scopeFingerprint).toBe(first.scopeFingerprint);
		run(db, "DELETE FROM group_members WHERE group_id='g1' AND user_id='u1'");
		expect(
			code(() =>
				read(handle, u1, {
					op: "export",
					table: "memories",
					author: null,
					cursor: 0,
					limit: 1,
					expectedScopeFingerprint: first.scopeFingerprint,
				}),
			),
		).toBe("AUTHORITY_CHANGED");
		expect(
			code(() =>
				read(handle, u1, {
					op: "export_content",
					table: "memories",
					author: null,
					row: 1,
					offset: 0,
					length: 1,
					expectedBytes: 1,
					expectedUpdatedAt: null,
					expectedRevision: null,
					expectedScopeFingerprint: first.scopeFingerprint,
				}),
			),
		).toBe("AUTHORITY_CHANGED");
	});

	test("a projection page read after a label is added to one row omits that row", () => {
		const { handle, db } = workspace({ claimed: true });
		const u1 = own(user("u1", "s1"));
		const before = answer(read(handle, u1, { op: "projection_rows", query: { limit: 50 } }), "projection_rows").result;
		expect(before.rows.map((row) => row.id)).toContain("m-a1");
		const l2 = compartment(db, "cls_l2");
		run(db, "UPDATE memories SET compartment_id=? WHERE id='m-a1'", l2);
		run(db, "UPDATE embeddings SET compartment_id=? WHERE source_id='m-a1'", l2);
		const after = answer(read(handle, u1, { op: "projection_rows", query: { limit: 50 } }), "projection_rows").result;
		expect(after.rows.map((row) => row.id)).not.toContain("m-a1");
		expect(after.total).toBe(before.total - 1);
	});
});

describe("matrix P and O: principal kinds and organization audience", () => {
	test("a revoked session and a host operator do not read classified rows", () => {
		const { handle, db } = workspace({ claimed: true });
		run(db, "UPDATE auth_sessions SET revoked_at=? WHERE id='s1'", now);
		expect(code(() => memoryIds(handle, own(user("u1", "s1"))))).toBe("unauthorized");
		expect(memoryIds(handle, own({ kind: "hostOperator", uid: 1000, username: "host" }))).toEqual(["m-a1"]);
	});
});

describe("session-owner closure", () => {
	test("a session key shared by A and B is readable through neither agent's pointer, and transcripts stay per agent", () => {
		const { handle, db } = workspace({ claimed: false });
		for (const agent of ["agent-a", "agent-b"])
			run(
				db,
				"INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at) VALUES('s-shared',?,?,?,?)",
				`turns of ${agent}`,
				agent,
				now,
				now,
			);
		run(
			db,
			"INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at) VALUES('s-own','mine','agent-a',?,?)",
			now,
			now,
		);
		const reader = own(local);
		const transcripts = answer(
			read(handle, reader, {
				op: "transcripts",
				mode: "list",
				sessionKey: null,
				query: null,
				excludeSessionKey: null,
				limit: 50,
			}),
			"transcripts",
		).result;
		if (transcripts.mode !== "list") throw new Error("list expected");
		expect(transcripts.transcripts.map((t) => `${t.sessionKey}:${t.agentId}`).sort()).toEqual([
			"s-own:agent-a",
			"s-shared:agent-a",
		]);
		const pointers = answer(
			read(handle, reader, {
				op: "readable_pointers",
				references: [
					{ kind: "session", id: "s-shared" },
					{ kind: "session", id: "s-own" },
				],
			}),
			"readable_pointers",
		).result;
		expect(pointers).toEqual(["session:s-own"]);
	});
});

describe("transcript search excerpts", () => {
	function search(handle: CoreHandle, query: string, limit = 5) {
		const found = answer(
			read(handle, own(local), {
				op: "transcripts",
				mode: "search",
				sessionKey: null,
				query,
				excludeSessionKey: null,
				limit,
			}),
			"transcripts",
		).result;
		if (found.mode !== "search") throw new Error("search expected");
		return found.hits.map((hit) => ({ key: hit.transcript.sessionKey, excerpt: hit.excerpt }));
	}

	function transcript(db: Db, key: string, content: string): void {
		run(
			db,
			"INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at) VALUES(?,?,'agent-a',?,?)",
			key,
			content,
			now,
			now,
		);
	}

	test("shows the matching passage of a transcript of normal size", () => {
		const { handle, db } = workspace({ claimed: false });
		transcript(db, "s-small", `${"filler words ".repeat(400)}the zebra crossed the road ${"more text ".repeat(400)}`);
		const [hit] = search(handle, "zebra");
		expect(hit?.key).toBe("s-small");
		expect(hit?.excerpt).toContain("zebra crossed the road");
	});

	test("prefers the passage with the most search words", () => {
		const { handle, db } = workspace({ claimed: false });
		transcript(
			db,
			"s-best",
			`the zebra slept ${"filler words ".repeat(400)}see content_read in #2674: the zebra crossed the café road ${"more text ".repeat(400)}`,
		);
		const [hit] = search(handle, "zebra crossed #2674 read");
		expect(hit?.excerpt).toContain("content_read in #2674: the zebra crossed the café road");
		expect(hit?.excerpt.length).toBeLessThan(260);
	});

	test("counts only words that are complete inside the excerpt", () => {
		const { handle, db } = workspace({ claimed: false });
		for (const gap of [155, 153])
			transcript(db, `s-gap-${gap}`, `alpha${" ".repeat(gap)}beta${" ".repeat(200)}${"filler ".repeat(40)}alpha beta`);
		const found = search(handle, "alpha beta");
		expect(found).toHaveLength(2);
		for (const hit of found) expect(hit.excerpt).toContain("alpha beta");
	});

	test("keeps combining marks inside a word", () => {
		const { handle, db } = workspace({ claimed: false });
		transcript(db, "s-marks", `क या ${"filler words ".repeat(400)}यह क्या है`);
		expect(search(handle, "क्या")[0]?.excerpt).toContain("क्या");
	});

	test("keeps the excerpt short in text without spaces", () => {
		const { handle, db } = workspace({ claimed: false });
		transcript(db, "s-dense", `${"é,".repeat(100_000)}zebra${",é".repeat(100_000)}`);
		const [hit] = search(handle, "zebra");
		expect(hit?.excerpt).toContain("zebra");
		expect(hit?.excerpt.length).toBeLessThan(260);
	});

	test("picks the passage by the words that were searched", () => {
		const { handle, db } = workspace({ claimed: false });
		transcript(db, "s-terms", `alpha opens ${"filler words ".repeat(400)}beta gamma`);
		expect(search(handle, `${"alpha ".repeat(32)}beta gamma`)[0]?.excerpt).toContain("alpha opens");
	});

	test("shows the start of a very large transcript when the match is far behind it", () => {
		const { handle, db } = workspace({ claimed: false });
		transcript(db, "s-late", `opening line ${"more text ".repeat(300_000)} the walrus slept`);
		expect(search(handle, "walrus")[0]?.excerpt).toStartWith("opening line");
	});

	test.skipIf(process.env.SIGNET_CORE_ASAN === "1")(
		"finishes quickly when large transcripts match many times",
		() => {
			const { handle, db } = workspace({ claimed: false });
			for (let i = 0; i < 6; i++) transcript(db, `s-huge-${i}`, "alpha filler words ".repeat(50_000));
			const started = performance.now();
			const found = search(handle, "alpha", 2);
			const elapsed = performance.now() - started;
			expect(found).toHaveLength(2);
			expect(elapsed).toBeLessThan(1_500);
		},
		60_000,
	);
});

describe("transcript evidence candidates", () => {
	test("one read lists only the reader's transcript artifacts that match the project and date bounds", () => {
		const { handle, db } = workspace({ claimed: false });
		for (const [agent, path, project, captured] of [
			["agent-a", "a-old.jsonl", null, "2026-01-01T00:00:00.000Z"],
			["agent-a", "a-new.jsonl", "p", "2026-12-01T00:00:00.000Z"],
			["agent-a", "a-other.jsonl", "q", "2026-12-01T00:00:00.000Z"],
			["agent-b", "b-new.jsonl", "p", "2026-12-01T00:00:00.000Z"],
		] as const)
			run(
				db,
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,project,harness,captured_at,content,updated_at) VALUES(?,?,'sha','transcript',?,?,?,'codex',?,'user: harbor violet lantern',?)",
				agent,
				path,
				path,
				path,
				project,
				captured,
				captured,
			);
		const candidates = (since: string | null) =>
			answer(
				read(handle, own(local), {
					op: "transcript_fts_candidates",
					words: ["harbor"],
					everyWord: true,
					limit: 10,
					project: "p",
					since,
					until: null,
				}),
				"transcript_fts_candidates",
			)
				.result.map((row) => `${row.agentId}:${row.sourcePath}`)
				.sort();
		expect(candidates(null)).toEqual(["agent-a:a-new.jsonl", "agent-a:a-old.jsonl"]);
		expect(candidates("2026-06-01T00:00:00.000Z")).toEqual(["agent-a:a-new.jsonl"]);
	});
});

describe("source health", () => {
	test("retained artifacts count only removed rows that still hold text", () => {
		const { handle, db } = workspace({ claimed: false });
		for (const [path, sourceId, deleted, content, sentence] of [
			["/v/live.md", "src", 0, "live text", null],
			["/v/clean.md", "src", 1, "", null],
			["/v/text.md", "src", 1, "left text", null],
			["/v/sentence.md", "src", 1, "", "left sentence"],
			["/v/legacy.md", null, 1, "legacy text", null],
			["/v/other.md", "other", 1, "other text", null],
		] as const)
			run(
				db,
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,harness,session_id,session_token,captured_at,content,updated_at,source_id,is_deleted,memory_sentence) VALUES('agent-a',?,'h','obsidian','obsidian','x','t',?,?,?,?,?,?)",
				path,
				now,
				content,
				now,
				sourceId,
				deleted,
				sentence,
			);
		const health = (obsidianPaths: { start: string; end: string } | null) =>
			answer(
				read(handle, own(local), {
					op: "sources.health_artifacts",
					agentId: "agent-a",
					sourceId: "src",
					obsidianPaths,
				}),
				"sources.health_artifacts",
			).result;
		expect(health(null)).toEqual({ latestArtifactAt: now, deletedArtifacts: 3, retainedArtifacts: 2 });
		expect(health({ start: "/v/", end: "/v/\uffff" })).toEqual({
			latestArtifactAt: now,
			deletedArtifacts: 4,
			retainedArtifacts: 3,
		});
	});
});

describe("import reads", () => {
	test("another agent's import job is missing for the reader and the job list stays per agent", () => {
		const { handle, db } = workspace({ claimed: true });
		run(
			db,
			"INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state,generation,created_at,updated_at) VALUES('job-b','import','agent-b','claude-code',1,'running',1,?,?)",
			now,
			now,
		);
		run(
			db,
			"INSERT INTO source_import_files(id,job_id,source_id,agent_id,ordinal,name,managed_path,size_bytes,state,created_at,updated_at,upload_generation,upload_offset,upload_size,storage_state) VALUES('file-b','job-b','src','agent-b',0,'f','/m',1,'ready',?,?,1,0,1,'sealed')",
			now,
			now,
		);
		const missing = answer(
			read(handle, own(user("u1", "s1")), { op: "import_file", jobId: "job-b", fileId: "file-b", cursor: null }),
			"import_file",
		).result;
		expect(missing.kind).toBe("missing");
		const mine = answer(
			read(handle, own(local, "agent-b"), { op: "import_file", jobId: "job-b", fileId: "file-b", cursor: null }),
			"import_file",
		).result;
		expect(mine.kind).toBe("file");
		expect(
			answer(read(handle, own(local), { op: "sources.import.list", agentId: "agent-a" }), "sources.import.list").result,
		).toEqual([]);
	});
});

describe("content.redactPointers and content.publicResponse", () => {
	const inline = (value: JsonValue, organizationMode: boolean) =>
		redactUnreferencedJson(JSON.stringify(value), organizationMode);

	test("the pure projection separates actual references from fields it can redact locally", () => {
		const value = {
			content: "session:not-a-pointer",
			sessionKey: "row",
			agentId: "agent-a",
			id: "row",
			rowid: 7,
		};
		expect(inline(value, false)).toEqual({ complete: true });
		expect(inline(value, true)).toEqual({
			complete: true,
			value: { content: value.content, sessionKey: value.sessionKey, agentId: value.agentId, id: value.id },
		});
		expect(inline({ supersededBy: null, supersededAt: "old" }, false)).toEqual({
			complete: true,
			value: { supersededBy: null, supersededAt: null },
		});
		for (const organizationMode of [true, false]) {
			expect(inline([{ source_ref: "artifact:some-id" }], organizationMode)).toBeNull();
			expect(inline({ metadata: { nested: [""] } }, organizationMode)).toBeNull();
		}
	});

	test("redaction round-trips UTF-16 code units without aliasing readable references", () => {
		const { handle, db } = workspace({ claimed: false });
		const marker = "\u{10ffff}";
		const id = `real${marker}`;
		memory(db, id, "agent-a", "marker", null);
		memory(db, `${marker}\ue000`, "agent-a", "not the surrogate", null);
		const value = {
			"lone\ud800": "tail\udfff🙂",
			[marker]: marker,
			rowid: 7,
		};
		const expected = { "lone\ud800": "tail\udfff🙂", [marker]: marker };
		expect(inline(value, true)).toBeNull();
		expect(
			isolationCall(handle, "content.redactPointers", { reader: own(local), value, organizationMode: true }),
		).toEqual({ complete: true, value: expected });
		const result = isolationCall(handle, "content.redactPointers", {
			reader: own(local),
			value: { ...value, memoryId: id, parentId: "\ud800", metadata: [id, "\udfff"] },
			organizationMode: true,
		});
		expect(result).toEqual({
			complete: false,
			value: { ...expected, memoryId: id, parentId: null, metadata: [id, "\udfff"] },
		});
	});

	test("the pure projection enforces the pointer depth limit even after finding a reference", () => {
		let value: JsonValue = { sessionId: "hidden" };
		for (let depth = 0; depth < 31; depth++) value = [value];
		expect(inline(value, false)).toBeNull();
		expect(code(() => inline([value], false))).toBe("LIMIT_EXCEEDED");
	});
	test("a hidden memory reference is redacted together with its derived lineage and reason", () => {
		const { handle } = workspace({ claimed: true });
		const value: JsonValue = {
			id: "m-a1",
			supersededBy: "m-a2",
			supersededAt: "2026",
			supersededReason: "merged",
			reason: "kept",
			metadata: { link: "m-a2", keep: "m-a1" },
			memoryId: "m-a1",
			compartment_id: 3,
			author_user_id: "u2",
		};
		const redacted = isolationCall(handle, "content.redactPointers", {
			reader: own(user("u1", "s1")),
			value,
			organizationMode: true,
		});
		expect(redacted.complete).toBe(false);
		expect(redacted.value).toEqual({
			id: "m-a1",
			supersededBy: null,
			supersededAt: null,
			supersededReason: null,
			reason: null,
			metadata: { link: null, keep: "m-a1" },
			memoryId: "m-a1",
		});
		const visible = isolationCall(handle, "content.redactPointers", {
			reader: own(user("u2", "s2"), "agent-a"),
			value,
			organizationMode: true,
		});
		expect(visible.complete).toBe(true);
		expect(
			isolationCall(handle, "content.redactPointers", {
				reader: own(user("u2", "s2"), "agent-a"),
				value: { id: "m-a1", supersededBy: "m-a2", reason: "kept" },
				organizationMode: false,
			}),
		).toEqual({ complete: true });
	});

	test("organization responses drop internal fields and numeric ids while local responses keep them", () => {
		const { handle } = workspace({ claimed: false });
		const value: JsonValue = { id: 7, rowid: 7, normalized_content: "x", nested: [{ id: "keep", content_hash: "h" }] };
		expect(
			isolationCall(handle, "content.publicResponse", { reader: own(local), value, organizationMode: false }).value,
		).toEqual(value);
		expect(
			isolationCall(handle, "content.publicResponse", { reader: own(local), value, organizationMode: true }).value,
		).toEqual({ nested: [{ id: "keep" }] });
	});

	test("public response projection preserves own __proto__ keys without changing object prototypes", () => {
		const { handle } = workspace({ claimed: false });
		const value: JsonValue = {
			["__proto__"]: { ["__proto__"]: { signetPrototypeSentinel: true }, rowid: 7 },
			__proto_: "distinct",
		};
		const { value: projected } = isolationCall(handle, "content.publicResponse", {
			reader: own(local),
			value,
			organizationMode: true,
		});
		expect(projected).toEqual({
			["__proto__"]: { ["__proto__"]: { signetPrototypeSentinel: true } },
			__proto_: "distinct",
		});
		if (typeof projected !== "object" || projected === null) throw new Error("projected object expected");
		const nested: unknown = Reflect.get(projected, "__proto__");
		if (typeof nested !== "object" || nested === null) throw new Error("nested object expected");
		for (const object of [projected, nested]) {
			expect(Object.hasOwn(object, "__proto__")).toBe(true);
			const prototype: unknown = Object.getPrototypeOf(object);
			expect(prototype === Object.prototype || prototype === null).toBe(true);
		}
		expect("signetPrototypeSentinel" in {}).toBe(false);
	});

	test("a value without pointers is projected without a reader lookup; any pointer still resolves the reader", () => {
		const { handle, db } = workspace({ claimed: true });
		run(db, "UPDATE auth_sessions SET revoked_at=? WHERE id='s1'", now);
		const reader = own(user("u1", "s1"));
		const plain: JsonValue = { id: "m-a1", content: "x", author_user_id: "u2", nested: [{ rowid: 1, kept: true }] };
		expect(isolationCall(handle, "content.redactPointers", { reader, value: plain, organizationMode: true })).toEqual({
			value: { id: "m-a1", content: "x", nested: [{ kept: true }] },
			complete: true,
		});
		expect(
			isolationCall(handle, "content.redactPointers", { reader: own(local), value: plain, organizationMode: false }),
		).toEqual({ complete: true });
		expect(
			code(() =>
				isolationCall(handle, "content.redactPointers", {
					reader,
					value: { id: "m-a1", supersededBy: "m-a2" },
					organizationMode: true,
				}),
			),
		).toBe("unauthorized");
	});

	test("pointer nesting beyond the bound is refused before any read", () => {
		const { handle } = workspace({ claimed: false });
		let value: JsonValue = "leaf";
		for (let depth = 0; depth < 40; depth++) value = [value];
		expect(
			code(() =>
				isolationCall(handle, "content.redactPointers", { reader: own(local), value, organizationMode: false }),
			),
		).toBe("LIMIT_EXCEEDED");
	});
});

describe("pinned export pages recheck live authority (7.1 item 7)", () => {
	const budget = { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 };
	const audience: MaintenanceScope = {
		kind: "workspaceBackup",
		principal: { kind: "workspaceMaintenance", operatorId: "export-test", local: true },
		audienceUserId: "u1",
	};
	const agentScope: MaintenanceScope = {
		kind: "agent",
		agentId: "agent-a",
		visibility: "global",
		principal: { kind: "agent", agentId: "agent-a", userId: "u1" },
	};
	function pages(handle: CoreHandle, scope: MaintenanceScope): { readonly next: () => unknown } {
		const opened = maintenanceCall(handle, "offline.exportOpen", { scope, budget, now });
		let cursor: string | undefined;
		return {
			next: () => {
				const page = maintenanceCall(handle, "offline.exportPage", {
					scope,
					snapshotId: opened.snapshotId,
					...(cursor === undefined ? {} : { cursor }),
					maxRows: 1,
					maxBytes: 1048576,
					includeEmbeddings: false,
				});
				cursor = page.nextCursor ?? undefined;
				return page.rows.map((row) => row.row.id);
			},
		};
	}
	const cases: readonly [string, MaintenanceScope, string][] = [
		["group G removed from user U", audience, "DELETE FROM group_members WHERE group_id='g1' AND user_id='u1'"],
		[
			"label L2 added to a page-2 row",
			audience,
			"UPDATE memories SET compartment_id=(SELECT id FROM compartments WHERE key='cls_l2') WHERE id='m-a3'",
		],
		["a page-2 row deleted", audience, "UPDATE memories SET is_deleted=1 WHERE id='m-a3'"],
		[
			"group G removed from user U in an agent-scope export",
			agentScope,
			"DELETE FROM group_members WHERE group_id='g1' AND user_id='u1'",
		],
		["a page-2 row deleted in an agent-scope export", agentScope, "UPDATE memories SET is_deleted=1 WHERE id='m-a3'"],
	];
	for (const [name, scope, change] of cases)
		test(`${name} ends the export with AUTHORITY_CHANGED and no page-2 rows`, () => {
			const { handle, db } = workspace({ claimed: true });
			const export_ = pages(handle, scope);
			expect(export_.next()).toEqual(["m-a1"]);
			run(db, change);
			expect(code(() => export_.next())).toBe("AUTHORITY_CHANGED");
			expect(code(() => export_.next())).not.toBe("ok");
		});

	test("moving a pinned row out of the session filter ends the export", () => {
		const { handle, db } = workspace({ claimed: true });
		run(db, "UPDATE memories SET source_id='session:one' WHERE id IN ('m-a1','m-a3')");
		const export_ = pages(handle, { ...agentScope, sessionKey: "one" });
		expect(export_.next()).toEqual(["m-a1"]);
		run(db, "UPDATE memories SET source_id='session:two' WHERE id='m-a3'");
		expect(code(() => export_.next())).toBe("AUTHORITY_CHANGED");
	});

	test("an unrelated agent's change leaves the export running", () => {
		const { handle, db } = workspace({ claimed: true });
		for (const scope of [audience, agentScope]) {
			const export_ = pages(handle, scope);
			expect(export_.next()).toEqual(["m-a1"]);
			run(
				db,
				"UPDATE memories SET compartment_id=(SELECT id FROM compartments WHERE key='cls_l2'),content='changed' WHERE id='m-b1'",
			);
			expect(export_.next()).toEqual(["m-a3"]);
			run(db, "UPDATE memories SET compartment_id=NULL WHERE id='m-b1'");
		}
	});
});

describe("clock-bound and write-preview reads", () => {
	test("the timeline counts only readable memories and buckets them around the supplied now", () => {
		const { handle } = workspace({ claimed: true });
		const today = (reader: ReaderInput) => {
			const timeline = answer(read(handle, reader, { op: "timeline", tzOffsetMin: 0, now }), "timeline").result;
			expect(timeline.generatedAt).toBe(now);
			expect(timeline.generatedFor).toBe("2026-12-19T00:00:00.000Z");
			expect(timeline.dailyBuckets).toHaveLength(252);
			expect(timeline.dailyBuckets.at(-1)).toEqual({
				date: "2026-12-19",
				memoriesAdded: timeline.buckets[0]?.memoriesAdded,
			});
			return timeline.buckets[0]?.memoriesAdded;
		};
		expect(today(own(local))).toBe(3);
		expect(today(own(user("u1", "s1")))).toBe(2);
	});

	test("the black box shows only the reader's agent and a frame at the supplied now", () => {
		const { handle, db } = workspace({ claimed: false });
		for (const [id, agent] of [
			["t-a", "agent-a"],
			["t-b", "agent-b"],
		] as const)
			run(
				db,
				"INSERT INTO memory_search_telemetry(id,created_at,route,agent_id,session_key,query,filters_json,method,result_count,timings_json,results_json) VALUES(?,?,'recall',?,'s-x','alpha','{}','hybrid',1,'{}',?)",
				id,
				now,
				agent,
				JSON.stringify([{ id: `m-${agent}`, content: "alpha   notes", score: 0.9 }]),
			);
		const session = answer(
			read(handle, own(local), {
				op: "blackbox",
				agentId: "agent-a",
				project: null,
				sessionKey: "s-x",
				at: null,
				limit: 10,
				now,
			}),
			"blackbox",
		).result;
		expect(session.generatedAt).toBe(now);
		expect(session.events.map((event) => event.id)).toEqual(["telemetry:t-a:query", "telemetry:t-a:results"]);
		expect(session.frame.activeRefs.map((ref) => `${ref.kind}:${ref.id}:${ref.label}`)).toEqual([
			"memory:m-agent-a:alpha notes",
		]);
		const empty = answer(
			read(handle, own(local), {
				op: "blackbox",
				agentId: "agent-a",
				project: null,
				sessionKey: "none",
				at: null,
				limit: 10,
				now,
			}),
			"blackbox",
		).result;
		expect(empty.frame.at).toBe(now);
		const list = answer(
			read(handle, own(local), { op: "blackbox_list", agentId: "agent-a", project: null, limit: 10 }),
			"blackbox_list",
		).result;
		expect(list.map((entry) => `${entry.sessionKey}:${entry.recallEvents}`)).toEqual(["s-x:1"]);
	});

	test("a source snapshot exports only the reader's artifacts and skips local discord unless asked", () => {
		const { handle, db } = workspace({ claimed: true });
		for (const [agent, path, meta] of [
			["agent-a", "/v/a.md", null],
			["agent-a", "discord-cache://guild/@me/x", null],
			["agent-b", "/v/b.md", null],
		] as const)
			run(
				db,
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,content,updated_at,source_id,source_meta_json) VALUES(?,?,'sha','source_obsidian','sid','tok',?,'body',?,'src',?)",
				agent,
				path,
				now,
				now,
				meta,
			);
		const snapshot = (reader: ReaderInput, includeLocalDiscord: boolean) =>
			answer(
				read(handle, reader, {
					op: "source_snapshot",
					source: { id: "src", kind: "obsidian", name: "Vault", root: "/v" },
					agentId: "agent-a",
					includeLocalDiscord,
					now,
				}),
				"source_snapshot",
			).result;
		const scoped = snapshot(own(user("u1", "s1")), false);
		expect(scoped.exportedAt).toBe(now);
		expect(scoped.artifacts.map((artifact) => artifact.sourcePath)).toEqual(["/v/a.md"]);
		expect(scoped.skipped.localDiscordArtifacts).toBe(1);
		expect(snapshot(own(user("u1", "s1")), true).artifacts).toHaveLength(2);
	});

	test("projection pages carry a row version that moves with the row and a scope fingerprint that moves with authority", () => {
		const { handle, db } = workspace({ claimed: true });
		const u1 = own(user("u1", "s1"));
		const page = () =>
			answer(read(handle, u1, { op: "projection_rows", query: { limit: 50 } }), "projection_rows").result;
		const first = page();
		const version = (rows: typeof first.rows, id: string) => rows.find((row) => row.id === id)?.version;
		run(db, "UPDATE memories SET content='alpha notes v2',version=version+1 WHERE id='m-a1'");
		const second = page();
		expect(version(second.rows, "m-a1")).not.toBe(version(first.rows, "m-a1"));
		expect(version(second.rows, "m-a3")).toBe(version(first.rows, "m-a3"));
		expect(second.scopeFingerprint).toBe(first.scopeFingerprint);
		run(db, "DELETE FROM group_members WHERE group_id='g1' AND user_id='u1'");
		const third = page();
		expect(third.scopeFingerprint).not.toBe(first.scopeFingerprint);
		expect(third.rows.map((row) => row.id)).toEqual(["m-a1"]);
	});
});

describe("reviewed Dreaming evidence", () => {
	test("reviews are read only for the reader's agent and only for passes that agent owns", () => {
		const { handle, db } = workspace({ claimed: false });
		run(db, "INSERT INTO dreaming_passes(id,agent_id) VALUES('pass-a','agent-a'),('pass-b','agent-b')");
		for (const [agent, pass, source] of [
			["agent-a", "pass-a", "m-a1"],
			["agent-b", "pass-b", "m-b1"],
			["agent-a", "pass-b", "m-a3"],
		] as const)
			run(
				db,
				"INSERT INTO dreaming_evidence_reviews(agent_id,source_kind,source_id,source_captured_at,source_revision,reason,pass_id,reviewed_at) VALUES(?,'memory',?,?,'r1','ok',?,?)",
				agent,
				source,
				now,
				pass,
				now,
			);
		const reviewed = answer(read(handle, own(local), { op: "dreaming_reviewed" }), "dreaming_reviewed").result;
		expect(reviewed.map((row) => `${row.agentId}:${row.sourceId}:${row.passId}`)).toEqual(["agent-a:m-a1:pass-a"]);
		expect(
			answer(read(handle, own(local), { op: "dreaming_reviewed" }), "dreaming_reviewed").result[0]?.sourceKind,
		).toBe("memory");
		const scoped = answer(
			read(handle, own(local, "agent-a", { projects: ["p1"] }), { op: "dreaming_reviewed" }),
			"dreaming_reviewed",
		).result;
		expect(scoped).toEqual([]);
	});
});

describe("approved 2.2 behavior changes (D6)", () => {
	test("artifact attribution answers with the artifact's source path", () => {
		const { handle, db } = workspace({ claimed: false });
		run(
			db,
			"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,content,updated_at,author_user_id) VALUES('agent-a','/v/attributed.md','sha','source_obsidian','sid','tok',?,'body',?,NULL)",
			now,
			now,
		);
		const attribution = answer(
			read(handle, own(local), {
				op: "result_attribution",
				authors: [],
				agents: [],
				memories: [],
				artifactPaths: ["/v/attributed.md", "/v/missing.md"],
			}),
			"result_attribution",
		).result;
		expect(attribution.memories).toEqual([
			{ id: "/v/attributed.md", agentId: "agent-a", authorUserId: null, sourcePath: "/v/attributed.md" },
		]);
	});

	test("the timeline reads offset-less timestamps as UTC", () => {
		const { handle, db } = workspace({ claimed: false });
		run(
			db,
			"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,importance,pinned) VALUES('m-naive','naive time','agent-a','global','fact','2026-12-18 23:30:00','2026-12-18 23:30:00',0.5,0)",
		);
		const timeline = answer(
			read(handle, own(local), { op: "timeline", tzOffsetMin: 0, now: "2026-12-19T00:10:00.000Z" }),
			"timeline",
		).result;
		const day = (date: string) => timeline.dailyBuckets.find((bucket) => bucket.date === date)?.memoriesAdded;
		expect(day("2026-12-18")).toBe(1);
		expect(day("2026-12-19")).toBe(3);
	});
});
