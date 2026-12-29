import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	open,
	maintenanceCall,
	type CoreHandle,
	type RecoveryPhase,
	type RecoveryStartupStepRequest,
} from "@signet/core-binding";

const now = "2026-12-12T12:00:00.000Z";
const principal = { kind: "workspaceMaintenance", operatorId: "startup-recovery", local: true } as const;
const root = mkdtempSync(join(tmpdir(), "startup-recovery-binding-"));
const template = join(root, "template.db");
const handles: CoreHandle[] = [];
let sequence = 0;
before(() => open(template, { networkFilesystem: false, now }).close());
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
after(() => rmSync(root, { recursive: true, force: true }));
function host(): CoreHandle {
	const path = join(root, `case-${sequence++}.db`);
	copyFileSync(template, path);
	const handle = open(path, { networkFilesystem: false, now });
	handles.push(handle);
	return handle;
}
function step(handle: CoreHandle, phase: RecoveryPhase, input: Partial<RecoveryStartupStepRequest> = {}) {
	return maintenanceCall(handle, "recovery.startupStep", {
		requestId: `recovery-${sequence++}`,
		now,
		principal,
		recoveryEpoch: handle.epoch,
		phase,
		limit: 2,
		...input,
	});
}
function job(handle: CoreHandle, id: string, type: string, attempts = 1, createdAt = now): void {
	handle
		.connection()
		.prepare(
			`INSERT INTO memory_jobs(id,job_type,status,attempts,max_attempts,leased_at,lease_token,created_at,updated_at)
		 VALUES(?,?,'leased',?,3,?,'lease-token',?,?)`,
		)
		.run(id, type, attempts, createdAt, createdAt, createdAt);
}

test("startup job pages recover leases atomically, replay once and preserve identity", () => {
	const handle = host();
	const db = handle.connection();
	job(handle, "a", "prospective_index", 3);
	job(handle, "b", "prospective_index");
	job(handle, "c", "prospective_index");
	job(handle, "d", "document_ingest");
	const input = { requestId: "first-job-page" };
	const first = step(handle, "jobs", input);
	assert.equal(first.affected, 2);
	assert.equal(first.complete, false);
	assert.ok(first.cursor);
	assert.deepEqual(step(handle, "jobs", input), first);
	assert.throws(() =>
		handle.call(
			"recovery.startupStep",
			{ now, principal, recoveryEpoch: handle.epoch, phase: "jobs", limit: 2 },
			input.requestId,
		),
	);
	assert.throws(
		() => step(handle, "jobs", { ...input, principal: { ...principal, operatorId: "different-operator" } }),
		{ code: "REQUEST_ID_CONFLICT" },
	);
	assert.throws(() => step(handle, "documents", { cursor: first.cursor }));
	assert.throws(() => step(handle, "jobs", { cursor: first.cursor, cutoff: now }));
	assert.throws(() => step(handle, "jobs", { ...input, limit: 1 }), { code: "REQUEST_ID_CONFLICT" });
	const second = step(handle, "jobs", { cursor: first.cursor });
	assert.equal(second.affected, 1);
	assert.equal(second.complete, true);
	assert.deepEqual(db.prepare("SELECT id,status,leased_at,lease_token FROM memory_jobs ORDER BY id").all(), [
		{ id: "a", status: "dead", leased_at: null, lease_token: null },
		{ id: "b", status: "pending", leased_at: null, lease_token: null },
		{ id: "c", status: "pending", leased_at: null, lease_token: null },
		{ id: "d", status: "leased", leased_at: now, lease_token: "lease-token" },
	]);
	assert.equal(step(handle, "jobs").affected, 0);
	assert.throws(() => step(handle, "jobs", { recoveryEpoch: handle.epoch + 1 }), { code: "STALE_EPOCH" });
	assert.throws(() => step(handle, "jobs", { principal: { kind: "agent", agentId: "a", userId: "user" } }));
	assert.throws(() => step(handle, "jobs", { principal: { ...principal, local: false } }));
	assert.throws(() => step(handle, "jobs", { limit: 1001 }));
	assert.throws(() => step(handle, "jobs", { cursor: "not-a-recovery-cursor" }));
});

test("startup predicates recover candidates beyond sixty thousand unrelated rows", () => {
	const handle = host();
	const db = handle.connection();
	db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<60000)
		INSERT INTO memory_jobs(id,job_type,status,created_at,updated_at)
		SELECT printf('a%06d',x),'extract','completed','2026-12-01T00:00:00.000Z','fixed' FROM n`);
	job(handle, "z-job", "prospective_index", 1, "2026-12-01T00:00:00.000Z");
	job(handle, "z-document", "document_ingest", 1, "2026-12-01T00:00:00.000Z");
	job(handle, "z-dead", "extract", 3, "2026-12-01T00:00:00.000Z");
	db.exec("UPDATE memory_jobs SET status='dead' WHERE id='z-dead'");
	const observed: Record<string, number> = {};
	for (const phase of ["jobs", "documents", "dead_jobs"] as const) {
		const result = step(handle, phase, { cutoff: now, limit: 500 });
		observed[phase] = result.affected;
	}
	db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<60000)
		INSERT INTO cross_agent_messages(id,from_agent_id,to_agent_id,message_type,content,delivery_path,delivery_status,created_at,expires_at,delivery_state,delivery_updated_at)
		SELECT printf('a%06d',x),'a','b','info','message','acp','queued','fixed','2027-01-01','delivered','fixed' FROM n`);
	db.exec(`INSERT INTO cross_agent_messages(id,from_agent_id,to_agent_id,message_type,content,delivery_path,delivery_status,created_at,expires_at,delivery_state,delivery_updated_at)
		VALUES('z-acp','a','b','info','message','acp','queued','fixed','2027-01-01','pending','2026-12-01T00:00:00.000Z')`);
	observed.acp_deliveries = step(handle, "acp_deliveries", { cutoff: now, limit: 500 }).affected;
	db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<60000)
		INSERT INTO dreaming_passes(id,agent_id,status,started_at)
		SELECT printf('a%06d',x),'default','completed','2026-12-01' FROM n`);
	db.exec(
		"INSERT INTO dreaming_passes(id,agent_id,status,started_at) VALUES('z-pass','default','running','2026-12-01')",
	);
	observed.dreaming_passes = step(handle, "dreaming_passes", { cutoff: now, limit: 500 }).affected;
	db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<200001)
		INSERT INTO embeddings_staging(id,source_type,source_id,content_hash,vector,dimensions,chunk_text,created_at)
		SELECT printf('a%06d',x),'memory',printf('source%d',x),printf('hash%d',x),x'00',1,'chunk','fixed' FROM n`);
	for (const table of ["embeddings", "embeddings_staging"]) {
		db.exec(`INSERT INTO ${table}(id,source_type,source_id,content_hash,vector,dimensions,chunk_text,created_at)
			VALUES('z-duplicate','memory','duplicate','duplicate',x'00',1,'chunk','fixed')`);
	}
	observed.staging_duplicates = step(handle, "staging_duplicates", { limit: 500 }).affected;
	assert.deepEqual(observed, {
		jobs: 1,
		documents: 1,
		dead_jobs: 1,
		acp_deliveries: 1,
		dreaming_passes: 1,
		staging_duplicates: 1,
	});
});

test("stale lease cutoff is strict, optional, and dead document recovery is atomic", () => {
	const handle = host();
	const db = handle.connection();
	const cutoff = "2026-12-12T11:50:00.000Z";
	job(handle, "a", "prospective_index", 3, "2026-12-12T11:49:00.000Z");
	job(handle, "b", "prospective_index", 1, cutoff);
	job(handle, "c", "prospective_index", 1, "2026-12-12T11:51:00.000Z");
	assert.equal(step(handle, "jobs", { cutoff, limit: 1000 }).affected, 1);
	assert.deepEqual(db.prepare("SELECT id,status FROM memory_jobs ORDER BY id").all(), [
		{ id: "a", status: "dead" },
		{ id: "b", status: "leased" },
		{ id: "c", status: "leased" },
	]);
	db.prepare(
		"INSERT INTO documents(id,source_type,status,created_at,updated_at) VALUES('doc','test','extracting',?,?)",
	).run(now, now);
	job(handle, "d", "document_ingest", 3);
	db.prepare("UPDATE memory_jobs SET document_id='doc' WHERE id='d'").run();
	db.exec(
		"CREATE TRIGGER fail_document_recovery BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT,'document recovery fault'); END",
	);
	assert.throws(
		() => step(handle, "documents", { requestId: "document-page", limit: 1000 }),
		/document recovery fault/,
	);
	assert.deepEqual(db.prepare("SELECT status,lease_token FROM memory_jobs WHERE id='d'").get(), {
		status: "leased",
		lease_token: "lease-token",
	});
	db.exec("DROP TRIGGER fail_document_recovery");
	assert.equal(step(handle, "documents", { requestId: "document-page", limit: 1000 }).affected, 1);
	assert.deepEqual(db.prepare("SELECT status,error FROM documents WHERE id='doc'").get(), {
		status: "failed",
		error: "Document ingest lease expired before completion",
	});
});

test("dead job retention uses the supplied strict seven-day boundary", () => {
	const handle = host();
	const db = handle.connection();
	const cutoff = "2026-12-05T12:00:00.000Z";
	for (const [id, created] of [
		["a", "2026-12-05T11:59:59.999Z"],
		["b", cutoff],
		["c", now],
	]) {
		job(handle, id, "extract", 3, created);
	}
	db.exec("UPDATE memory_jobs SET status='dead'");
	assert.equal(step(handle, "dead_jobs", { cutoff, limit: 1000 }).affected, 1);
	assert.deepEqual(db.prepare("SELECT id FROM memory_jobs ORDER BY id").all(), [{ id: "b" }, { id: "c" }]);
	assert.throws(() => step(handle, "dead_jobs"), /cutoff/);
	assert.throws(() => step(handle, "dead_jobs", { cutoff: "invalid" }), /cutoff/);
});

test("staging dedup preserves source, agent, compartment, hash and migration state", () => {
	const handle = host();
	const db = handle.connection();
	db.exec(
		"INSERT INTO classifications(id,name,created_at,updated_at) VALUES('test','Test','fixed','fixed'); INSERT INTO compartments(id,key,created_at) VALUES(1,'test','fixed'); INSERT INTO compartment_members VALUES(1,'test')",
	);
	const insert = (
		table: "embeddings" | "embeddings_staging",
		id: string,
		sourceType: string,
		sourceId: string,
		hash: string,
		agent: string | null,
		compartment: number | null,
	) => {
		db.prepare(
			`INSERT INTO ${table}(id,source_type,source_id,content_hash,vector,dimensions,chunk_text,created_at,agent_id,compartment_id) VALUES(?,?,?,?,x'00',1,'chunk',?,?,?)`,
		).run(id, sourceType, sourceId, hash, now, agent, compartment);
	};
	insert("embeddings", "base", "memory", "source-a", "hash-a", "agent-a", null);
	insert("embeddings_staging", "a", "memory", "source-a", "hash-a", "agent-a", null);
	insert("embeddings_staging", "b", "document", "source-a", "hash-a", "agent-a", null);
	insert("embeddings_staging", "c", "memory", "source-b", "hash-a", "agent-a", null);
	insert("embeddings_staging", "d", "memory", "source-a", "hash-b", "agent-a", null);
	insert("embeddings_staging", "e", "memory", "source-a", "hash-a", "agent-b", null);
	insert("embeddings_staging", "f", "memory", "source-a", "hash-a", "agent-a", 1);
	insert("embeddings_staging", "g", "memory", "source-a", "hash-a", null, null);
	insert("embeddings", "null-base", "memory", "null-source", "null-hash", null, null);
	insert("embeddings_staging", "h", "memory", "null-source", "null-hash", null, null);
	db.prepare(
		"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,'{}','building',?,?)",
	).run(now, now);
	assert.equal(step(handle, "staging_duplicates", { limit: 1000 }).affected, 0);
	assert.equal(db.prepare("SELECT count(*) n FROM embeddings_staging").get()?.n, 8);
	db.exec("UPDATE embedding_index_state SET state='ready' WHERE id=1");
	assert.equal(step(handle, "staging_duplicates", { limit: 1000 }).affected, 2);
	assert.deepEqual(
		db.prepare("SELECT id FROM embeddings_staging ORDER BY id").all(),
		["b", "c", "d", "e", "f", "g"].map((id) => ({ id })),
	);
});

test("Dreaming and ACP pages preserve cutoff boundaries and unknown remote outcomes", () => {
	const handle = host();
	const db = handle.connection();
	const cutoff = "2026-12-12T12:00:00.000Z";
	db.prepare(
		"INSERT INTO dreaming_passes(id,agent_id,status,started_at) VALUES('a','agent-a','running','2026-12-12 11:59:59'),('b','agent-b','running','2026-12-12 12:00:00'),('c','agent-b','completed','2026-12-12 11:59:59')",
	).run();
	assert.equal(step(handle, "dreaming_passes", { cutoff, limit: 1000 }).affected, 1);
	assert.equal(
		db.prepare("SELECT completed_at FROM dreaming_passes WHERE id='a'").get()?.completed_at,
		"2026-12-12 12:00:00",
	);
	assert.deepEqual(db.prepare("SELECT id,agent_id,status FROM dreaming_passes ORDER BY id").all(), [
		{ id: "a", agent_id: "agent-a", status: "failed" },
		{ id: "b", agent_id: "agent-b", status: "running" },
		{ id: "c", agent_id: "agent-b", status: "completed" },
	]);
	for (const [id, state, expires, updated] of [
		["a", "in_flight", now, now],
		["b", "pending", null, "2026-12-12T11:59:30.000Z"],
		["c", "pending", null, "2026-12-12T11:59:30.001Z"],
		["d", "in_flight", "2026-12-12T12:00:00.001Z", now],
		["e", "in_flight", null, now],
	]) {
		db.prepare(
			`INSERT INTO cross_agent_messages(id,from_agent_id,to_agent_id,message_type,content,delivery_path,delivery_status,created_at,expires_at,delivery_state,delivery_lease_expires_at,delivery_updated_at,delivery_lease_token) VALUES(?,'agent-a','agent-b','info','message','acp','queued',?, ?,?,?,?,'token')`,
		).run(id, now, "2027-01-01T00:00:00.000Z", state, expires, updated);
	}
	assert.equal(step(handle, "acp_deliveries", { cutoff: "2026-12-12T11:59:30.000Z", limit: 1000 }).affected, 2);
	assert.deepEqual(
		db
			.prepare(
				"SELECT id,delivery_state,delivery_lease_token,delivery_error FROM cross_agent_messages ORDER BY id LIMIT 2",
			)
			.all(),
		[
			{
				id: "a",
				delivery_state: "indeterminate",
				delivery_lease_token: null,
				delivery_error: "ACP relay interrupted; remote outcome is unknown",
			},
			{
				id: "b",
				delivery_state: "indeterminate",
				delivery_lease_token: null,
				delivery_error: "ACP relay was queued but never started",
			},
		],
	);
	assert.equal(step(handle, "acp_deliveries", { cutoff: "2026-12-12T11:59:30.000Z", limit: 1000 }).affected, 0);
});
test("lease repair audits each nonempty page atomically with running totals", () => {
	const handle = host();
	const db = handle.connection();
	const leaseAudit = {
		actor: "operator",
		actorType: "operator",
		reason: "stale leases",
		repairRequestId: "repair-run",
	};
	const input = { cutoff: now, leaseAudit };
	assert.equal(step(handle, "lease_repair", input).affected, 0);
	assert.equal(db.prepare("SELECT count(*) n FROM memory_history").get()?.n, 0);
	for (const [id, attempts] of [
		["a", 1],
		["b", 3],
		["c", 1],
	] as const)
		job(handle, id, "extract", attempts, "2026-12-01T00:00:00.000Z");
	const first = step(handle, "lease_repair", input);
	assert.equal(first.affected, 2);
	assert.equal(first.complete, false);
	assert.equal(db.prepare("SELECT count(*) n FROM memory_history").get()?.n, 1);
	const firstAudit = db.prepare("SELECT metadata FROM memory_history").get();
	const firstMetadata: unknown = JSON.parse(String(firstAudit?.metadata));
	assert.deepEqual(firstMetadata, {
		repairAction: "releaseStaleLeases",
		affected: 2,
		message: "released 1 stale lease(s) back to pending and dead-lettered 1 exhausted job(s)",
		runId: first.cursor ? JSON.parse(first.cursor).lease_run.id : null,
		runningTotal: 2,
	});
	assert.ok(first.cursor);
	assert.throws(() =>
		step(handle, "lease_repair", { ...input, cursor: first.cursor, leaseAudit: { ...leaseAudit, actor: "other" } }),
	);
	const tampered = first.cursor.replace('"pending":1', '"pending":900');
	assert.notEqual(tampered, first.cursor);
	assert.throws(() => step(handle, "lease_repair", { ...input, cursor: tampered }));
	db.exec(
		"CREATE TRIGGER reject_lease_audit BEFORE INSERT ON memory_history BEGIN SELECT RAISE(ABORT,'audit fault'); END",
	);
	const finalInput = { ...input, cursor: first.cursor, requestId: "lease-final" };
	assert.throws(() => step(handle, "lease_repair", finalInput), /audit fault/);
	assert.equal(db.prepare("SELECT status FROM memory_jobs WHERE id='c'").get()?.status, "leased");
	db.exec("DROP TRIGGER reject_lease_audit");
	const final = step(handle, "lease_repair", finalInput);
	assert.equal(final.complete, true);
	assert.equal(final.affected, 1);
	assert.deepEqual(step(handle, "lease_repair", finalInput), final);
	const audits = db.prepare("SELECT changed_by,reason,request_id,metadata FROM memory_history ORDER BY rowid").all();
	assert.equal(audits.length, 2);
	assert.equal(audits[1]?.changed_by, "operator");
	assert.equal(audits[1]?.reason, "stale leases");
	assert.equal(audits[1]?.request_id, "repair-run");
	assert.deepEqual(JSON.parse(String(audits[1]?.metadata)), {
		repairAction: "releaseStaleLeases",
		affected: 1,
		message: "released 1 stale lease(s) back to pending",
		runId: JSON.parse(first.cursor).lease_run.id,
		runningTotal: 3,
	});
});

test("startup ACP recovery leaves fenced deliveries unchanged and recovers a writable peer", () => {
	const handle = host();
	const db = handle.connection();
	const insert =
		db.prepare(`INSERT INTO cross_agent_messages(id,from_agent_id,to_agent_id,to_session_agent_id,message_type,content,delivery_path,delivery_status,created_at,expires_at,delivery_state,delivery_updated_at)
		VALUES(?,?,?,?,'info','message','acp','queued','2026-12-01','2027-01-01','pending','2026-12-01T00:00:00.000Z')`);
	insert.run("a-fenced-sender", "fenced", "peer", null);
	insert.run("b-fenced-recipient", "peer", "fenced", null);
	insert.run("c-fenced-session", "peer", null, "fenced");
	insert.run("d-peer", "peer", "other", null);
	db.prepare("INSERT INTO agents(id,name,created_at,updated_at,archived_at) VALUES ('fenced','fenced',?1,?1,?1)").run(
		now,
	);
	const read = () => db.prepare("SELECT * FROM cross_agent_messages WHERE id<>'d-peer' ORDER BY id").all();
	const before = read();
	const result = step(handle, "acp_deliveries", { cutoff: now, limit: 16 });
	assert.equal(result.complete, true);
	assert.equal(result.affected, 1);
	assert.deepEqual(read(), before);
	assert.deepEqual(db.prepare("SELECT delivery_state FROM cross_agent_messages WHERE id='d-peer'").get(), {
		delivery_state: "indeterminate",
	});
});
