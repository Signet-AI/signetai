import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	open,
	maintenanceCall,
	type CoreHandle,
	type IndexAdmissionRepairStepRequest,
	type MaintenanceScope,
} from "@signet/core-binding";

const now = "2026-12-12T12:00:00.000Z";
const scope: MaintenanceScope = {
	kind: "workspaceBackup",
	principal: { kind: "workspaceMaintenance", operatorId: "vector-operator", local: true },
};
const budget = { maxRows: 1, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 };
const root = mkdtempSync(join(tmpdir(), "offline-vector-"));
const template = join(root, "template.db");
const handles: CoreHandle[] = [];
let sequence = 0;
before(() => {
	const handle = open(template, { now, networkFilesystem: false });
	const db = handle.connection();
	db.exec(
		"DELETE FROM embedding_index_state; DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
	);
	handle.close();
});
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
after(() => rmSync(root, { recursive: true, force: true }));
function fixture() {
	const path = join(root, `case-${sequence++}.db`);
	copyFileSync(template, path);
	const handle = open(path, { now, networkFilesystem: false });
	handles.push(handle);
	return { handle, db: handle.connection(), path };
}
function request(requestId = `page-${sequence++}`): IndexAdmissionRepairStepRequest {
	return { requestId, now, scope, budget, projection: "vec_embeddings", store: "embeddings" };
}
function seed(handle: CoreHandle, count = 3) {
	const db = handle.connection();
	for (let i = 0; i < count; i++) {
		const id = `row-${i}`;
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,type,created_at,updated_at) VALUES(?,?,'default','fact',?,?)",
		).run(id, id, now, now);
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_type,source_id,agent_id,vector,dimensions,chunk_text,created_at) VALUES(?,'equal','memory',?,'default',?,3,'',?)",
		).run(id, id, new Float32Array([1, 0, 0]), now);
	}
	db.exec("UPDATE vector_shard_repairs SET phase='pending' WHERE projection='vec_embeddings'");
}
function finish(handle: CoreHandle) {
	for (let i = 0; i < 100; i++) {
		const result = maintenanceCall(handle, "index.admissionRepairStep", request());
		assert.ok(result.processed <= 1);
		if (result.phase === "ready") return result;
	}
	throw new Error("repair did not finish");
}

test("vector inspection and bounded replayable repair preserve equal-hash payloads", () => {
	const { handle, db } = fixture();
	seed(handle);
	const inspect = maintenanceCall(handle, "offline.vectorInspect", { scope });
	assert.equal(inspect.count, 3);
	assert.equal(inspect.dimensions, 3);
	assert.equal(inspect.projection, "vec_embeddings");
	const first = request();
	const started = maintenanceCall(handle, "index.admissionRepairStep", first);
	assert.equal(started.complete, false);
	assert.deepEqual(maintenanceCall(handle, "index.admissionRepairStep", first), started);
	assert.throws(
		() => maintenanceCall(handle, "index.admissionRepairStep", { ...first, budget: { ...budget, maxRows: 2 } }),
		/different|conflict|identity/i,
	);
	assert.throws(
		() =>
			maintenanceCall(handle, "index.admissionRepairStep", {
				...request(),
				expectedGeneration: started.generation + 1,
			}),
		/generation/i,
	);
	const page = request();
	const result = maintenanceCall(handle, "index.admissionRepairStep", {
		...page,
		expectedGeneration: started.generation,
	});
	assert.equal(result.processed, 1);
	assert.deepEqual(
		maintenanceCall(handle, "index.admissionRepairStep", { ...page, expectedGeneration: started.generation }),
		result,
	);
	assert.equal(
		db
			.prepare("SELECT count(*) n FROM vector_shard_members WHERE projection='vec_embeddings' AND generation=?")
			.get(result.generation)?.n,
		1,
	);
	assert.equal(finish(handle).complete, true);
	assert.equal(
		db.prepare("SELECT count(*) n FROM embeddings WHERE content_hash='equal' AND length(vector)=12").get()?.n,
		3,
	);
	assert.equal(
		db
			.prepare(
				"SELECT count(*) n FROM vector_shard_members m JOIN vector_shard_keys k ON k.id=m.partition_id WHERE k.retired_generation IS NULL",
			)
			.get()?.n,
		3,
	);
});

test("unresolved ownership never produces complete and resumes after a source is repaired", () => {
	const { handle, db } = fixture();
	seed(handle, 1);
	db.prepare(
		"INSERT INTO embeddings(id,content_hash,source_type,source_id,agent_id,vector,dimensions,chunk_text,created_at) VALUES('orphan','equal','memory','missing','default',?,3,'',?)",
	).run(new Float32Array([1, 0, 0]), now);
	const result = finish(handle);
	assert.equal(result.complete, false);
	assert.equal(result.unresolved, 1);
	assert.equal(maintenanceCall(handle, "offline.vectorInspect", { scope }).unresolved, 1);
	db.prepare(
		"INSERT INTO memories(id,content,agent_id,type,created_at,updated_at) VALUES('missing','restored','default','fact',?,?)",
	).run(now, now);
	db.exec("UPDATE vector_shard_repairs SET phase='pending' WHERE projection='vec_embeddings'");
	assert.equal(finish(handle).complete, true);
	assert.equal(db.prepare("SELECT length(vector) n FROM embeddings WHERE id='orphan'").get()?.n, 12);
});

test("repair rejects non-workspace authority and enforces byte admission atomically", () => {
	const { handle, db } = fixture();
	seed(handle, 1);
	const denied: MaintenanceScope = {
		kind: "agent",
		agentId: "default",
		visibility: "private",
		principal: { kind: "agent", agentId: "default", userId: "user" },
	};
	assert.throws(() => maintenanceCall(handle, "offline.vectorInspect", { scope: denied }), /workspace/i);
	assert.throws(
		() => maintenanceCall(handle, "index.admissionRepairStep", { ...request(), scope: denied }),
		/workspace/i,
	);
	maintenanceCall(handle, "index.admissionRepairStep", request());
	const before = db.prepare("SELECT * FROM vector_shard_repairs WHERE projection='vec_embeddings'").get();
	assert.throws(
		() => maintenanceCall(handle, "index.admissionRepairStep", { ...request(), budget: { ...budget, maxBytes: 1 } }),
		/byte|limit|budget/i,
	);
	assert.deepEqual(db.prepare("SELECT * FROM vector_shard_repairs WHERE projection='vec_embeddings'").get(), before);
	assert.equal(db.prepare("SELECT count(*) n FROM vector_shard_members").get()?.n, 0);
	assert.equal(finish(handle).complete, true);
});

test("committed page resumes after close and stale owners cannot apply another page", () => {
	const { handle, path } = fixture();
	seed(handle);
	maintenanceCall(handle, "index.admissionRepairStep", request());
	const page = request();
	const committed = maintenanceCall(handle, "index.admissionRepairStep", page);
	const takeover = open(path, { now, networkFilesystem: false, lock: "external" });
	handles.push(takeover);
	assert.throws(() => maintenanceCall(handle, "index.admissionRepairStep", request()), /epoch/i);
	assert.deepEqual(maintenanceCall(takeover, "index.admissionRepairStep", page), committed);
	assert.equal(finish(takeover).complete, true);
});
