import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compartmentForWrite,
	isolationCall,
	open,
	openConnection,
	runMigrations,
	type CoreHandle,
	type Connection,
	type IsolationPrincipal,
	type IsolationRequests,
} from "@signet/core-binding";

const now = "2026-12-19T12:00:00.000Z";
const local: IsolationPrincipal = { kind: "local" };
const budget = { maxRows: 2, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 };
const root = mkdtempSync(join(tmpdir(), "shard-operations-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
after(() => rmSync(root, { recursive: true, force: true }));

const credential = { kind: "token", id: "token-a" } as const;
const outsiders: readonly IsolationPrincipal[] = [
	{
		kind: "user",
		userId: "user-a",
		credential,
		role: "admin",
		permissions: ["admin"],
		compliance: true,
		sessionId: null,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
	},
	{ kind: "legacy", credential, role: "admin", permissions: ["admin"], boundAgentId: null, allowedProjects: null },
	{ kind: "systemJob", jobId: "job-a", agentId: "default" },
];

function fixture(): { readonly handle: CoreHandle; readonly db: Connection } {
	const path = join(root, `case-${sequence++}.db`);
	const setup = openConnection(path, { networkFilesystem: false, repair: true, lock: "file", now });
	runMigrations(setup);
	setup.exec(`DELETE FROM embedding_index_state;
		DROP TABLE IF EXISTS vec_embeddings;
		CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);
		INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES('agent-b','Agent B','legacy','2020','2020');
		INSERT INTO classifications(id,name) VALUES('cls_hidden','Hidden');
		INSERT INTO classification_assignments VALUES('agent','agent-b','agent-b','cls_hidden',NULL,'2020')`);
	setup.close();
	const handle = open(path, { networkFilesystem: false, repair: true, repairWrite: true, lock: "file", now });
	handles.push(handle);
	return { handle, db: handle.connection() };
}

function embed(db: Connection, id: string, agent: string, x: number): void {
	const c = compartmentForWrite(db, { agentId: agent, memoryId: id });
	db.prepare(
		"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,compartment_id) VALUES(?,?,?,'global','fact','2020','2020',?)",
	).run(id, `memory ${id}`, agent, c);
	db.prepare(
		"INSERT INTO embeddings(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at,compartment_id) VALUES(?,?,?,'memory',?,?,3,'','2020',?)",
	).run(id, id, id, agent, new Float32Array([x, 1 - x, 0]), c);
}

function project(
	requestId: string,
	mode: IsolationRequests["index.project"]["mode"],
	extra: Partial<IsolationRequests["index.project"]> = {},
): IsolationRequests["index.project"] {
	return { requestId, now, principal: local, mode, store: "embeddings", projection: "vec_embeddings", ...extra };
}

function count(db: Connection, table: string): number {
	const row = db.prepare(`SELECT count(*) n FROM ${table}`).get();
	if (typeof row?.n !== "number") throw new Error(`missing count for ${table}`);
	return row.n;
}

function compartment(db: Connection, id: string): number {
	const row = db.prepare("SELECT compartment_id FROM embeddings WHERE id=?").get(id);
	if (typeof row?.compartment_id !== "number") throw new Error(`embedding ${id} has no compartment`);
	return row.compartment_id;
}

describe("index.project", () => {
	test("projects each row into the shard its canonical labels select, never the base", () => {
		const { handle, db } = fixture();
		embed(db, "open-a", "default", 1);
		embed(db, "hidden-b", "agent-b", 0);
		const result = isolationCall(
			handle,
			"index.project",
			project("sync-1", { kind: "sync", ids: ["open-a", "hidden-b", "open-a"] }),
		);
		assert.equal(result.updated, 2);
		assert.equal(result.complete, true);
		const c = compartment(db, "hidden-b");
		assert.deepEqual(db.prepare("SELECT id FROM vec_embeddings ORDER BY id").all(), [{ id: "open-a" }]);
		assert.deepEqual(db.prepare(`SELECT id FROM vec_embeddings__c${c}`).all(), [{ id: "hidden-b" }]);
	});

	test("a replayed request returns the stored receipt and a reused id with new input conflicts", () => {
		const { handle, db } = fixture();
		embed(db, "open-a", "default", 1);
		embed(db, "open-b", "default", 0.5);
		const request = project("sync-replay", { kind: "sync", ids: ["open-a"] });
		const first = isolationCall(handle, "index.project", request);
		assert.deepEqual(isolationCall(handle, "index.project", request), first);
		assert.throws(
			() => isolationCall(handle, "index.project", { ...request, mode: { kind: "sync", ids: ["open-b"] } }),
			{ code: "REQUEST_ID_CONFLICT" },
		);
		assert.deepEqual(db.prepare("SELECT id FROM vec_embeddings").all(), [{ id: "open-a" }]);
	});

	test("principals other than the host runtime cannot project and write nothing", () => {
		const { handle, db } = fixture();
		embed(db, "open-a", "default", 1);
		outsiders.forEach((principal, index) => {
			const modes: readonly IsolationRequests["index.project"]["mode"][] = [
				{ kind: "sync", ids: ["open-a"] },
				{ kind: "reset", ids: [], dimensions: 3 },
				{ kind: "repair", ftsBase: null },
			];
			for (const mode of modes)
				assert.throws(
					() => isolationCall(handle, "index.project", { ...project(`denied-${index}-${mode.kind}`, mode), principal }),
					{ code: "unauthorized" },
					principal.kind,
				);
		});
		assert.equal(count(db, "vec_embeddings"), 0);
	});

	test("a shard name, an unbounded batch or invalid dimensions are rejected before any write", () => {
		const { handle, db } = fixture();
		embed(db, "hidden-b", "agent-b", 0);
		isolationCall(handle, "index.project", project("sync-shard", { kind: "sync", ids: ["hidden-b"] }));
		const c = compartment(db, "hidden-b");
		const sync = project("named-shard", { kind: "sync", ids: ["hidden-b"] });
		assert.throws(
			() => handle.call("index.project", { ...sync, projection: `vec_embeddings__c${c}` }, sync.requestId),
			{
				code: "INVALID_REQUEST",
			},
		);
		assert.throws(() => handle.call("index.project", { ...sync, shard: `vec_embeddings__c${c}` }, sync.requestId), {
			code: "INVALID_REQUEST",
		});
		const ids = Array.from({ length: 101 }, (_, index) => `id-${index}`);
		assert.throws(() => isolationCall(handle, "index.project", project("too-many", { kind: "sync", ids })), {
			code: "LIMIT_EXCEEDED",
		});
		for (const dimensions of [0, 65537])
			assert.throws(
				() =>
					isolationCall(handle, "index.project", project(`dims-${dimensions}`, { kind: "reset", ids: [], dimensions })),
				{ code: "INVALID_REQUEST" },
			);
		assert.throws(
			() =>
				handle.call("index.project", { ...project("lease", { kind: "sync", ids: [] }), leaseGeneration: 1 }, "lease"),
			{ code: "INVALID_REQUEST" },
		);
		assert.deepEqual(db.prepare(`SELECT id FROM vec_embeddings__c${c}`).all(), [{ id: "hidden-b" }]);
		assert.equal(count(db, "vec_embeddings"), 0);
	});

	test("a stale expected generation projects nothing", () => {
		const { handle, db } = fixture();
		embed(db, "open-a", "default", 1);
		const current = isolationCall(handle, "index.project", project("generation", { kind: "sync", ids: [] })).generation;
		assert.throws(
			() =>
				isolationCall(
					handle,
					"index.project",
					project("stale", { kind: "sync", ids: ["open-a"] }, { expectedGeneration: current + 1 }),
				),
			{ code: "CONFLICT" },
		);
		assert.equal(count(db, "vec_embeddings"), 0);
	});

	test("a store is projected only into the projection it feeds", () => {
		const { handle, db } = fixture();
		embed(db, "open-a", "default", 1);
		db.prepare(
			"INSERT INTO embeddings_staging(id,content_hash,source_id,source_type,agent_id,vector,dimensions,chunk_text,created_at) VALUES('stg-1','h','open-a','memory','default',?,3,'','2020')",
		).run(new Float32Array([0, 1, 0]));
		const mismatched: ReadonlyArray<Pick<IsolationRequests["index.project"], "store" | "projection" | "mode">> = [
			{ store: "embeddings_staging", projection: "vec_embeddings", mode: { kind: "sync", ids: ["stg-1"] } },
			{ store: "embeddings_staging", projection: "vec_embeddings", mode: { kind: "reset", ids: [], dimensions: 3 } },
			{ store: "embeddings", projection: "vec_embeddings_staging", mode: { kind: "sync", ids: ["open-a"] } },
			{ store: "embeddings", projection: "vec_embeddings_staging", mode: { kind: "reset", ids: [], dimensions: 3 } },
		];
		for (const [index, { store, projection, mode }] of mismatched.entries())
			assert.throws(
				() => isolationCall(handle, "index.project", project(`mismatch-${index}`, mode, { store, projection })),
				{ code: "INVALID_REQUEST" },
				`${store} into ${projection} (${mode.kind})`,
			);
		assert.equal(count(db, "vec_embeddings"), 0);
		assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='vec_embeddings_staging'").get(), null);
		isolationCall(handle, "index.project", project("matched", { kind: "sync", ids: ["open-a"] }));
		assert.deepEqual(db.prepare("SELECT id FROM vec_embeddings").all(), [{ id: "open-a" }]);
	});

	test("reset recreates the projection at the requested width and drops every compartment shard", () => {
		const { handle, db } = fixture();
		embed(db, "hidden-b", "agent-b", 0);
		isolationCall(handle, "index.project", project("before-reset", { kind: "sync", ids: ["hidden-b"] }));
		const c = compartment(db, "hidden-b");
		isolationCall(handle, "index.project", project("reset", { kind: "reset", ids: [], dimensions: 4 }));
		const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='vec_embeddings'").get();
		assert.match(String(schema?.sql), /FLOAT\[4\]/);
		assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(`vec_embeddings__c${c}`), null);
	});

	test("repair steps vector admission until the published projection is complete", () => {
		const { handle, db } = fixture();
		embed(db, "open-a", "default", 1);
		embed(db, "hidden-b", "agent-b", 0);
		let result = isolationCall(handle, "index.project", project("repair-0", { kind: "repair", ftsBase: null }));
		for (let turn = 1; turn < 20 && !result.complete; turn++)
			result = isolationCall(handle, "index.project", project(`repair-${turn}`, { kind: "repair", ftsBase: null }));
		assert.equal(result.phase, "ready");
		assert.equal(result.complete, true);
		assert.ok(result.generation >= 1);
		assert.equal(count(db, "vector_shard_members"), 2);
	});
});

describe("fts.partition", () => {
	function partition(
		requestId: string,
		action: "ensure" | "rebuild",
		extra: Partial<IsolationRequests["fts.partition"]> = {},
	): IsolationRequests["fts.partition"] {
		return { requestId, now, principal: local, action, base: "memories_fts", budget, ...extra };
	}

	test("a rebuild pages through the corpus within its row budget and ends ready", () => {
		const { handle, db } = fixture();
		isolationCall(handle, "fts.partition", partition("ensure", "ensure"));
		for (let index = 0; index < 5; index++) embed(db, `memory-${index}`, "default", index / 10);
		let result = isolationCall(handle, "fts.partition", partition("rebuild-0", "rebuild"));
		let pages = 1;
		while (!result.complete && pages < 50)
			result = isolationCall(
				handle,
				"fts.partition",
				partition(`rebuild-${pages++}`, "rebuild", result.cursor ? { cursor: result.cursor } : {}),
			);
		assert.equal(result.phase, "ready");
		assert.equal(result.cursor, undefined);
		assert.ok(pages > 3, `rebuild finished in ${pages} pages`);
		assert.equal(
			db.prepare("SELECT count(DISTINCT rowid) n FROM fts_shard_members WHERE base='memories_fts'").get()?.n,
			5,
		);
	});

	test("a stale cursor, a stale generation or a non-host principal changes nothing", () => {
		const { handle, db } = fixture();
		for (let index = 0; index < 5; index++) embed(db, `memory-${index}`, "default", index / 10);
		const started = isolationCall(handle, "fts.partition", partition("start", "rebuild"));
		assert.equal(started.complete, false);
		const state = () =>
			db.prepare("SELECT phase,cursor,partition_cursor FROM fts_shard_repairs WHERE base='memories_fts'").get();
		const before = state();
		assert.throws(
			() => isolationCall(handle, "fts.partition", partition("stale-cursor", "rebuild", { cursor: "0:0:0" })),
			{
				code: "invalid_cursor",
			},
		);
		assert.throws(
			() =>
				isolationCall(
					handle,
					"fts.partition",
					partition("stale-generation", "rebuild", { expectedGeneration: started.generation + 1 }),
				),
			{ code: "CONFLICT" },
		);
		outsiders.forEach((principal, index) => {
			assert.throws(
				() => isolationCall(handle, "fts.partition", { ...partition(`outsider-${index}`, "ensure"), principal }),
				{ code: "unauthorized" },
				principal.kind,
			);
		});
		assert.deepEqual(state(), before);
	});
});
