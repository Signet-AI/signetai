import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isolationCall,
	open,
	type ContentRead,
	type ContentReadResponse,
	type CoreHandle,
	type IsolationPrincipal,
	type ReaderInput,
} from "@signet/core-binding";
import { FTS_BASES, repairFtsAdmissionStepInTx } from "../../src/compartment-shards";

const oracle: Record<string, unknown> = JSON.parse(
	readFileSync(join(import.meta.dir, "fixtures", "content-read-oracle.json"), "utf8"),
);
const now = "2026-12-19T12:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "content-read-parity-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Db = ReturnType<CoreHandle["connection"]>;
type Value = string | number | null | Uint8Array;

function run(db: Db, sql: string, ...args: Value[]): void {
	db.prepare(sql).run(...args);
}

function vector(values: readonly number[]): Uint8Array {
	return new Uint8Array(new Float32Array(values).buffer);
}

function memory(db: Db, id: string, agent: string, content: string, compartment: number | null, extra: string): void {
	run(
		db,
		`INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,compartment_id,importance,pinned,tags,who,project,source_id,source_type) VALUES(?,?,?,'global','fact',?,?,?,${extra})`,
		id,
		content,
		agent,
		now,
		now,
		compartment,
	);
	run(
		db,
		"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at,compartment_id) VALUES(?,?,?,'memory',?,?,3,?,?,?)",
		`e-${id}`,
		`h-${id}`,
		id,
		agent,
		vector([content.length, 1, id.length]),
		content,
		now,
		compartment,
	);
}

function workspace(claimed: boolean): {
	readonly handle: CoreHandle;
	readonly db: Db;
} {
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	const db = handle.connection();
	if (claimed)
		run(
			db,
			"UPDATE organization SET claimed_at=?,organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1",
			now,
		);
	run(
		db,
		"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES('u1','u1','User One','member',0,'active')",
	);
	run(db, "INSERT INTO groups(id,name) VALUES('g1','Team')");
	run(db, "INSERT INTO group_members(group_id,user_id,role) VALUES('g1','u1','member')");
	run(
		db,
		"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('s1','u1','browser','h','2027-06-01T00:00:00.000Z')",
	);
	for (const [id, owner] of [
		["agent-a", "u1"],
		["agent-b", "u2"],
	] as const)
		run(
			db,
			"INSERT OR REPLACE INTO agents(id,name,read_policy,created_at,updated_at,kind,owner_user_id,owner_group_id) VALUES(?,?,'isolated',?,?,'personal',?,'g1')",
			id,
			id,
			now,
			now,
			owner,
		);
	run(db, "INSERT INTO classifications(id,name,created_at) VALUES('cls_l1','L1',?),('cls_l2','L2',?)", now, now);
	run(db, "INSERT INTO classification_audience VALUES('cls_l1','group','g1')");
	run(db, "INSERT INTO compartments(key,created_at) VALUES('cls_l1',?),('cls_l2',?)", now, now);
	run(db, "INSERT INTO compartment_members SELECT id,key FROM compartments WHERE key IN ('cls_l1','cls_l2')");
	const id = (key: string) => {
		const row = db.prepare("SELECT id FROM compartments WHERE key=?").get(key);
		if (typeof row?.id !== "number") throw new Error("compartment missing");
		return row.id;
	};
	const l1 = id("cls_l1");
	const l2 = id("cls_l2");
	memory(db, "m-a1", "agent-a", "alpha notes about rust", null, "0.9,1,'rust,core','claude','p1','sess-a','memory'");
	memory(db, "m-a2", "agent-a", "alpha secret rust", l2, "0.4,0,'secret','claude',NULL,NULL,NULL");
	memory(db, "m-a3", "agent-a", "alpha team rust", l1, "0.6,0,'team','codex','p1',NULL,NULL");
	memory(db, "m-b1", "agent-b", "bravo notes rust", null, "0.5,0,'rust','claude',NULL,NULL,NULL");
	run(
		db,
		"INSERT INTO memory_hints(id,memory_id,agent_id,hint,created_at) VALUES('h1','m-a1','agent-a','rust hint',?)",
		now,
	);
	for (const [key, agent, content, compartment] of [
		["sess-a", "agent-a", "we talked about rust and cats", null],
		["sess-shared", "agent-a", "shared rust turn a", null],
		["sess-shared", "agent-b", "shared rust turn b", null],
		["sess-secret", "agent-a", "secret rust turn", l2],
	] as const)
		run(
			db,
			"INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at,compartment_id,harness,project) VALUES(?,?,?,?,?,?,'codex','p1')",
			key,
			content,
			agent,
			now,
			now,
			compartment,
		);
	for (const [sid, agent, depth, key, compartment] of [
		["sum-1", "agent-a", 1, "sess-a", null],
		["sum-0", "agent-a", 0, "sess-a", null],
		["sum-s", "agent-a", 0, "sess-secret", l2],
		["sum-b", "agent-b", 0, "sess-b", null],
	] as const)
		run(
			db,
			"INSERT INTO session_summaries(id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,created_at,source_type,source_ref,meta_json,compartment_id) VALUES(?,'p1',?,'session','summary token=abcd1234efgh about rust',10,?,?,?,'codex',?,?,'summary',?,'{}',?)",
			sid,
			depth,
			now,
			now,
			key,
			agent,
			now,
			key,
			compartment,
		);
	run(
		db,
		"INSERT INTO session_summary_children(parent_id,child_id,ordinal) VALUES('sum-1','sum-0',0),('sum-1','sum-s',1)",
	);
	run(
		db,
		"INSERT INTO session_summary_memories(summary_id,memory_id) VALUES('sum-1','m-a1'),('sum-1','m-a2'),('sum-1','gone')",
	);
	for (const [cid, key, agent, compartment] of [
		["cp-1", "sess-a", "agent-a", null],
		["cp-2", "sess-secret", "agent-a", l2],
	] as const)
		run(
			db,
			"INSERT INTO session_checkpoints(id,session_key,harness,project,project_normalized,trigger,digest,prompt_count,created_at,agent_id,compartment_id) VALUES(?,?,'codex','p1','p1','manual','digest',1,?,?,?)",
			cid,
			key,
			now,
			agent,
			compartment,
		);
	run(
		db,
		"INSERT INTO session_scores(id,session_key,project,harness,score,created_at,agent_id) VALUES('sc-1','sess-a','p1','codex',0.8,?,'agent-a'),('sc-2','sess-shared','p1','codex',0.3,?,'agent-a')",
		now,
		now,
	);
	run(
		db,
		"INSERT INTO documents(id,source_url,source_type,title,status,chunk_count,memory_count,created_at,updated_at,agent_id,project,raw_content) VALUES('d1','https://x','url','Doc','done',3,3,?,?,'agent-a','p1','raw doc')",
		now,
		now,
	);
	run(
		db,
		"INSERT INTO document_memories(document_id,memory_id,chunk_index) VALUES('d1','m-a1',0),('d1','m-a2',1),('d1','m-a3',2)",
	);
	for (const [agent, path, sourceId, kind] of [
		["agent-a", "/v/a.md", "src", "source_obsidian"],
		["agent-a", "/v/legacy.md", null, "source_obsidian"],
		["agent-b", "/v/b.md", "src", "source_obsidian"],
		["agent-a", "/v/fail", "src", "source_obsidian_failure"],
	] as const)
		run(
			db,
			"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,content,updated_at,source_id,harness,author_user_id) VALUES(?,?,'sha',?,'sid','tok',?,'body',?,?,'obsidian','u1')",
			agent,
			path,
			kind,
			now,
			now,
			sourceId,
		);
	run(
		db,
		"INSERT INTO entities(id,name,entity_type,created_at,updated_at,agent_id,source_id) VALUES('ent-1','Rust','source_document',?,?,'agent-a','src'),('ent-2','Bravo','concept',?,?,'agent-b','src')",
		now,
		now,
		now,
		now,
	);
	run(
		db,
		"INSERT INTO dreaming_passes(id,agent_id,compartment_id) VALUES('pass-a','agent-a',NULL),('pass-b','agent-b',NULL),('pass-s','agent-a',?)",
		l2,
	);
	run(
		db,
		"INSERT INTO memory_search_telemetry(id,created_at,route,agent_id,session_key,query,filters_json,method,result_count,timings_json,results_json) VALUES('t1',?,'recall','agent-a','sess-a','rust','{}','hybrid',1,'{}',?)",
		now,
		JSON.stringify([{ id: "m-a1", content: "alpha notes", score: 0.9, source_id: "src", source_path: "/v/a.md" }]),
	);
	run(
		db,
		"INSERT INTO memory_history(id,memory_id,event,changed_by,reason,created_at) VALUES('mh1','m-a1','updated','system','reinforced',?)",
		now,
	);
	for (const base of FTS_BASES) {
		let ready = false;
		for (let turn = 0; turn < 10 && !ready; turn++) ready = repairFtsAdmissionStepInTx(db, base).phase === "ready";
		if (!ready) throw new Error("FTS fixture repair did not finish");
	}
	return { handle, db };
}

const local: IsolationPrincipal = { kind: "local" };
const member: IsolationPrincipal = {
	kind: "user",
	userId: "u1",
	credential: { kind: "session", id: "s1" },
	role: "member",
	permissions: ["recall"],
	compliance: false,
	sessionId: "s1",
	sourceKeyId: null,
	boundAgentId: null,
	allowedProjects: null,
};

interface Pair {
	readonly name: string;
	readonly reader: ReaderInput;
}

function pairs(claimed: boolean): readonly Pair[] {
	const reach = { kind: "own", agentId: "agent-a" } as const;
	const localPair: Pair = {
		name: "local",
		reader: { principal: local, requestedReach: reach, projects: null, now },
	};
	if (!claimed) return [localPair];
	return [
		localPair,
		{
			name: "member",
			reader: { principal: member, requestedReach: reach, projects: null, now },
		},
		{
			name: "member in p1",
			reader: { principal: member, requestedReach: reach, projects: ["p1"], now },
		},
	];
}

function camel(key: string): string {
	return key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (typeof value === "boolean") return value ? 1 : 0;
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, item]) => item !== undefined && item !== null)
			.map(([key, item]) => [camel(key), canonical(item)])
			.sort(([a], [b]) => String(a).localeCompare(String(b))),
	);
}

function native(handle: CoreHandle, reader: ReaderInput, request: ContentRead): ContentReadResponse {
	return isolationCall(handle, "content.read", { reader, read: request });
}

function unwrap(response: ContentReadResponse): unknown {
	const value: unknown = response.result;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	if (response.op === "continuity" && "rows" in value) return value.rows;
	if (response.op === "fts_candidates" && "memories" in value) return value.memories;
	if (response.op === "export" && "rows" in value) return value.rows;
	if (response.op === "export_content" && "contentHex" in value)
		return value.contentHex === null ? null : { content: value.contentHex };
	if (response.op === "transcripts" && "mode" in value) {
		const { mode: _mode, ...rest } = value;
		return Object.values(rest)[0];
	}
	if (response.op === "documents" && "mode" in value) {
		if (value.mode === "list") {
			const { mode: _mode, ...rest } = value;
			return rest;
		}
		const { mode: _mode, ...rest } = value;
		return Object.values(rest)[0];
	}
	if (response.op === "sources.health_entities" && "count" in value) return { n: value.count };
	return value;
}

function exportRows(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((row) => {
		if (typeof row !== "object" || row === null) return row;
		const { table: _table, exportRevision: _revision, ...rest } = row;
		return rest;
	});
}

function flattenHits(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((hit) => {
		if (typeof hit !== "object" || hit === null || !("transcript" in hit)) return hit;
		const { transcript, ...rest } = hit;
		return typeof transcript === "object" && transcript !== null ? { ...transcript, ...rest } : hit;
	});
}

type Case = readonly [string, ContentRead, ((value: unknown) => unknown)?];

const cases: readonly Case[] = [
	[
		"fts memory candidates",
		{ op: "fts_candidates", family: "memory", includeHints: false, match: "rust", limit: 10, filters: {} },
	],
	["dream pass review", { op: "dream_pass_review", ids: ["pass-a", "pass-b", "pass-s"] }],
	[
		"memory list",
		{ op: "memory_list", limit: 10, offset: 0, type: null, author: null, team: null, classification: null },
	],
	[
		"memory list filtered",
		{ op: "memory_list", limit: 10, offset: 0, type: "fact", author: null, team: "g1", classification: null },
	],
	[
		"readable pointers",
		{
			op: "readable_pointers",
			references: [
				{ kind: "memory", id: "m-a1" },
				{ kind: "memory", id: "m-a2" },
				{ kind: "memory", id: "m-b1" },
				{ kind: "memory_value", id: "plain text" },
				{ kind: "session", id: "sess-a" },
				{ kind: "session", id: "session:sess-shared" },
				{ kind: "summary", id: "sum-1" },
				{ kind: "summary", id: "sum-s" },
				{ kind: "artifact", id: "/v/a.md" },
				{ kind: "document", id: "d1" },
			],
		},
	],
	["continuity latest", { op: "continuity", latest: true, project: null, limit: 5 }],
	["continuity sessions", { op: "continuity", latest: false, project: "p1", limit: 5 }],
	[
		"forget candidates by ids",
		{
			op: "forget_candidates",
			legacy: false,
			query: { query: "", type: "", tags: "", who: "", sourceType: "", since: "", until: "", scope: null, limit: 10 },
			ids: ["m-a2", "m-a1", "m-b1"],
			mutation: { agentId: "agent-a", project: null },
		},
	],
	[
		"forget candidates by query",
		{
			op: "forget_candidates",
			legacy: false,
			query: {
				query: "rust",
				type: "fact",
				tags: "",
				who: "",
				sourceType: "",
				since: "",
				until: "",
				scope: null,
				limit: 10,
			},
			ids: null,
			mutation: { agentId: "agent-a", project: null },
		},
	],
	["embeddings", { op: "embeddings", vectors: true, limit: 10, offset: 0 }],
	[
		"documents list",
		{
			op: "documents",
			localGlobal: false,
			memoryReader: null,
			mode: "list",
			id: null,
			status: null,
			limit: 10,
			offset: 0,
		},
	],
	[
		"documents detail",
		{
			op: "documents",
			localGlobal: false,
			memoryReader: null,
			mode: "detail",
			id: "d1",
			status: null,
			limit: 10,
			offset: 0,
		},
	],
	[
		"documents chunks",
		{
			op: "documents",
			localGlobal: false,
			memoryReader: null,
			mode: "chunks",
			id: "d1",
			status: null,
			limit: 10,
			offset: 0,
		},
	],
	[
		"summary expand",
		{ op: "summary_expand", id: "sum-1", agentId: "agent-a", includeTranscript: true, transcriptCharLimit: null },
	],
	[
		"transcripts list",
		{ op: "transcripts", mode: "list", sessionKey: null, query: null, excludeSessionKey: null, limit: 10 },
	],
	[
		"transcripts detail",
		{
			op: "transcripts",
			mode: "detail",
			sessionKey: "session:sess-a",
			query: null,
			excludeSessionKey: null,
			limit: 10,
		},
	],
	[
		"transcripts search",
		{
			op: "transcripts",
			mode: "search",
			sessionKey: null,
			query: "rust cats",
			excludeSessionKey: "sess-shared",
			limit: 10,
		},
		flattenHits,
	],
	["summaries", { op: "summaries", depth: null, sessionKey: null, limit: 10, offset: 0 }],
	["checkpoints", { op: "checkpoints", sessionKey: null, project: null, limit: 10 }],
	["shards", { op: "shards", base: "memories_fts" }],
	[
		"export memories",
		{ op: "export", table: "memories", author: null, cursor: 0, limit: 10, expectedScopeFingerprint: null },
		exportRows,
	],
	[
		"export transcripts",
		{ op: "export", table: "session_transcripts", author: null, cursor: 0, limit: 10, expectedScopeFingerprint: null },
		exportRows,
	],
	[
		"export artifacts",
		{ op: "export", table: "memory_artifacts", author: "u1", cursor: 0, limit: 10, expectedScopeFingerprint: null },
		exportRows,
	],
	["source access", { op: "source_access", sourceId: "src", agentId: "agent-a" }],
	[
		"sources stats artifacts",
		{
			op: "sources.stats_artifacts",
			agentId: "agent-a",
			sourceId: "src",
			obsidianPaths: { start: "/v/", end: "/v/\uffff" },
		},
		(v) => v,
	],
	[
		"sources health failures",
		{ op: "sources.health_failures", agentId: "agent-a", sourceId: "src", sourceKind: "source_obsidian_failure" },
	],
	["sources health entities", { op: "sources.health_entities", agentId: "agent-a", sourceId: "src" }],
	["sources health document entity", { op: "sources.health_document_entity", agentId: "agent-a", sourceId: "src" }],
	["memory projection top", { op: "memory.projection.top" }],
	["memory projection temporal", { op: "memory.projection.temporal", agentId: "agent-a" }],
	["memory projection ledger", { op: "memory.projection.ledger", agentId: "agent-a", since: "2020" }],
	[
		"result attribution",
		{
			op: "result_attribution",
			authors: ["u1"],
			agents: ["agent-a", "agent-b"],
			memories: ["m-a1", "m-a2", "m-b1"],
			artifactPaths: [],
		},
	],
	["similar", { op: "similar", vector: [21, 1, 4], excludeId: "none", limit: 10, type: null }],
	["projection rows", { op: "projection_rows", query: { limit: 10, filters: { query: "rust" } } }, withoutVersions],
	[
		"documents local global",
		{
			op: "documents",
			localGlobal: true,
			memoryReader: null,
			mode: "list",
			id: null,
			status: null,
			limit: 10,
			offset: 0,
		},
	],
	[
		"sources health artifacts",
		{ op: "sources.health_artifacts", agentId: "agent-a", sourceId: "src", obsidianPaths: null },
	],
	[
		"sources live paths",
		{
			op: "sources.health_live_paths",
			agentId: "agent-a",
			sourceId: "src",
			obsidianPaths: { start: "/v/", end: "/v/\uffff" },
			afterRowid: 0,
			limit: 500,
		},
	],
];

function without(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
}

function withoutVersions(value: unknown): unknown {
	const page = without(value, "scopeFingerprint");
	if (typeof page !== "object" || page === null || !("rows" in page) || !Array.isArray(page.rows)) return page;
	return { ...page, rows: page.rows.map((row: unknown) => without(row, "version")) };
}

function sorted(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return [...value].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function expected(key: string): unknown {
	if (!(key in oracle)) throw new Error(`content.read oracle has no entry ${key}`);
	return oracle[key];
}

describe("native content.read keeps the results the TypeScript owner produced", () => {
	for (const claimed of [false, true])
		test(`every captured variant matches the oracle (${claimed ? "claimed organization" : "local"})`, () => {
			const { handle } = workspace(claimed);
			for (const pair of pairs(claimed)) {
				for (const [name, request, shape] of cases) {
					const actual = canonical((shape ?? ((v: unknown) => v))(unwrap(native(handle, pair.reader, request))));
					const normalize = name.startsWith("sources.stats") ? (v: unknown) => v : sorted;
					const key = `${claimed ? "claimed" : "local"}/${pair.name}/${name}`;
					expect({ key, value: normalize(actual) }).toEqual({ key, value: expected(key) });
				}
			}
		});
});

test("forget preview matches literal tag names", () => {
	const { db, handle } = workspace(false);
	run(db, "UPDATE memories SET tags='a_b' WHERE id='m-a1'");
	memory(db, "near", "agent-a", "near match", null, "0.9,0,'aXb','claude','p1',NULL,NULL");
	const response = native(
		handle,
		{ principal: local, requestedReach: { kind: "own", agentId: "agent-a" }, projects: null, now },
		{
			op: "forget_candidates",
			legacy: false,
			query: {
				query: "",
				type: "",
				tags: "a_b",
				who: "",
				sourceType: "",
				since: "",
				until: "",
				scope: null,
				limit: 10,
			},
			ids: null,
			mutation: { agentId: "agent-a", project: null },
		},
	);
	expect(response.result).toEqual([expect.objectContaining({ id: "m-a1" })]);
});

describe("clock-bound variants match the TypeScript builders at the same instant", () => {
	test("timeline and black box match the oracle apart from the generation clock", () => {
		const { handle } = workspace(true);
		for (const pair of pairs(true)) {
			const timeline = native(handle, pair.reader, { op: "timeline", tzOffsetMin: 60, now });
			expect(canonical({ ...unwrapRecord(timeline), generatedAt: null })).toEqual(expected(`timeline/${pair.name}`));
			const session = native(handle, pair.reader, {
				op: "blackbox",
				agentId: "agent-a",
				project: null,
				sessionKey: "sess-a",
				at: now,
				limit: 50,
				now,
			});
			expect(canonical({ ...unwrapRecord(session), generatedAt: null })).toEqual(expected(`blackbox/${pair.name}`));
			expect(
				canonical(
					unwrap(native(handle, pair.reader, { op: "blackbox_list", agentId: "agent-a", project: null, limit: 10 })),
				),
			).toEqual(expected(`blackbox_list/${pair.name}`));
			if (pair.name !== "local") break;
		}
	});
});

function unwrapRecord(response: ContentReadResponse): Record<string, unknown> {
	const value = unwrap(response);
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("record expected");
	return Object.fromEntries(Object.entries(value));
}

describe("reviewed Dreaming evidence matches the TypeScript owner", () => {
	test("scoped reviewed evidence matches the oracle for every reader", () => {
		const { handle, db } = workspace(true);
		run(
			db,
			"INSERT INTO dreaming_evidence_reviews(agent_id,source_kind,source_id,source_captured_at,source_revision,reason,pass_id,reviewed_at) VALUES('agent-a','memory','m-a1',?,'r1','ok','pass-a',?),('agent-b','memory','m-b1',?,'r1','ok','pass-b',?),('agent-a','summary','sum-1',?,'r1','ok','pass-s',?)",
			now,
			now,
			now,
			now,
			now,
			now,
		);
		for (const pair of pairs(true)) {
			const key = `dreaming_reviewed/${pair.name}`;
			expect({ key, value: canonical(unwrap(native(handle, pair.reader, { op: "dreaming_reviewed" }))) }).toEqual({
				key,
				value: expected(key),
			});
		}
	});
});
