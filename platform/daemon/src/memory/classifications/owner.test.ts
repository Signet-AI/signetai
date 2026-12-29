import { executeClassification, fixtureCall } from "./test-support/native-classification.test";
import {
	fixtureOutsiderReader,
	fixtureVectorSearch,
	fixtureVectorStep,
	openVectorFixtureConnection,
} from "../../embeddings/vectors/test-support/vector-fixture.test";
import { migrationAt } from "../../../../core/binding/test/migrations/fixture.ts";
const dreamingPartitionMigration = migrationAt(179);
import { classificationLabelsForJobsSql } from "../../../../core/src/read-scope";
import type { Connection as Database } from "@signet/core-binding";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classificationFixture as legacyClassificationFixture } from "./test-support/classification-fixture.test";
import {
	compartmentFor,
	syncEmbeddingCompartment,
	resetVectorAdmissionProjection,
	FTS_BASES,
	repairFtsAdmissionStepInTx,
	withFtsAdmissionWrites,
} from "@signet/core";
import { findSqliteVecExtension } from "../../../../core/binding/test/sqlite-vec";
import { executeClassificationJob, resumeClassificationJobs } from "./classifications";
import { currentClassificationFixture as classificationFixture } from "./test-support/classification-fixture.test";
import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { purgeMemoryInTx } from "../../sources/lifecycle/purge-tx";

import type { ClassificationActor } from "./test-support/native-classification.test";
import { enqueueDreamingAttentionInTx } from "../../dreaming/passes/attention";

const CLASSIFICATION_CRASH_CHILD = `const e=process.env;const{openVectorFixtureConnection}=await import(e.CRASH_FIXTURE);const{executeClassification}=await import(e.CRASH_OWNER);const db=openVectorFixtureConnection(e.CRASH_DB,{networkFilesystem:false,repair:true,repairWrite:true,lock:"file",now:new Date().toISOString()});db.prepare("SELECT vec_version()").get();db.exec('PRAGMA synchronous=FULL');const boundary=e.CRASH_BOUNDARY;if(boundary)db.exec('CREATE TEMP TABLE spin(x);WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000) INSERT INTO temp.spin SELECT i FROM n;CREATE TEMP TRIGGER crash_boundary BEFORE '+boundary+' BEGIN SELECT count(*) FROM temp.spin a,temp.spin b,temp.spin c,temp.spin d; END');process.stdout.write('ready\\n');executeClassification(db,{op:'execute',jobId:e.CRASH_JOB});if(boundary)throw Error('crash_boundary_not_reached');process.kill(process.pid,'SIGKILL');`;

const compliance: ClassificationActor = {
	userId: "carol",
	groupIds: [],
	local: false,
	compliance: true,
	boundAgentId: null,
	allowedProjects: null,
	credential: "session:test",
};
const alice: ClassificationActor = {
	userId: "alice",
	groupIds: [],
	local: false,
	compliance: false,
	boundAgentId: null,
	allowedProjects: null,
	credential: "session:alice",
};
const bob: ClassificationActor = { ...alice, userId: "bob" };
test("classification and rebuild never relabel structural person identities", async () => {
	const db = classificationFixture();
	try {
		db.exec("UPDATE agents SET kind='organization' WHERE id='default'; UPDATE organization SET agent_model='single'");
		dreamingPartitionMigration(db);
		const before = db.prepare("SELECT * FROM entities WHERE person_user_id IS NOT NULL ORDER BY id").all();
		expect(before).toHaveLength(3);
		const created = executeClassification(db, {
			op: "create",
			actor: compliance,
			name: "Private",
			color: null,
			description: null,
			audience: [{ kind: "user", id: "alice" }],
			appliers: [],
		});
		if (typeof created !== "object" || created === null || !("id" in created) || typeof created.id !== "string")
			throw new Error("Classification fixture failed");
		const queued = executeClassification(db, {
			op: "enqueue",
			actor: compliance,
			id: created.id,
			target: { kind: "agent", id: "default", agentId: "default" },
			remove: false,
		});
		if (typeof queued !== "object" || queued === null || !("jobId" in queued) || typeof queued.jobId !== "string")
			throw new Error("Job fixture failed");
		await executeClassificationJob(queued.jobId, null, fixtureCall(db));
		executeClassification(db, { op: "rebuild", agentId: "default" });
		expect(db.prepare("SELECT * FROM entities WHERE person_user_id IS NOT NULL ORDER BY id").all()).toEqual(before);
		expect(db.prepare("SELECT compartment_id FROM memories WHERE id='m'").get()?.compartment_id).toBeNumber();
	} finally {
		db.close();
	}
});

const target = { kind: "memory", id: "m", agentId: "default" } as const;
test("rebuild preserves the pass label when an entity cites only public evidence", () => {
	const db = classificationFixture();
	try {
		dreamingPartitionMigration(db);
		db.exec(`INSERT INTO classifications(id,name) VALUES('cls_secret','Secret');
			INSERT INTO compartments(id,key) VALUES(4,'cls_secret');
			INSERT INTO compartment_members VALUES(4,'cls_secret');
			INSERT INTO dreaming_passes(id,agent_id,status,compartment_id) VALUES('pass-labeled','default','completed',4);
			INSERT INTO ontology_proposals(id,agent_id,operation,payload,evidence,created_by,created_at,updated_at,compartment_id,dreaming_pass_id)
			VALUES('proposal-labeled','default','create_entity','{}','[]','dreaming','now','now',4,'pass-labeled');
			UPDATE entities SET proposal_id='proposal-labeled',compartment_id=4 WHERE id='e';`);
		executeClassification(db, { op: "rebuild", agentId: "default" });
		expect(db.prepare("SELECT compartment_id FROM entities WHERE id='e'").get()).toEqual({ compartment_id: 4 });
	} finally {
		db.close();
	}
});

test("owners apply, only compliance removes, hidden definitions are absent and fanout is atomic", async () => {
	const db = classificationFixture();
	dreamingPartitionMigration(db);
	const attentionId = enqueueDreamingAttentionInTx(db, {
		agentId: "default",
		kind: "evidence_requeue",
		subjectRef: "memory:m",
		details: { summary: "private secret" },
	});
	const created = executeClassification(db, {
		op: "create",
		actor: compliance,
		name: "HR",
		color: null,
		description: null,
		audience: [{ kind: "user", id: "alice" }],
		appliers: [],
	});
	const id =
		typeof created === "object" && created !== null && "id" in created && typeof created.id === "string"
			? created.id
			: "";
	expect(id.startsWith("cls_")).toBe(true);
	expect(executeClassification(db, { op: "list", actor: bob })).toEqual([]);
	expect(() => executeClassification(db, { op: "get", actor: bob, id })).toThrow("not_found");
	expect(() => executeClassification(db, { op: "get", actor: bob, id: "cls_missing" })).toThrow("not_found");
	const enqueue = executeClassification(db, { op: "enqueue", actor: alice, id, target, remove: false });
	const jobId =
		typeof enqueue === "object" && enqueue !== null && "jobId" in enqueue && typeof enqueue.jobId === "string"
			? enqueue.jobId
			: "";
	await executeClassificationJob(jobId, null, fixtureCall(db));
	const m = db.prepare("SELECT compartment_id FROM memories WHERE id=?").get("m");
	expect(m?.compartment_id).toBeNumber();
	expect(db.prepare("SELECT compartment_id FROM entities WHERE id=?").get("e")).toEqual(m);
	expect(db.prepare("SELECT compartment_id FROM dreaming_attention WHERE id=?").get(attentionId)).toEqual(m);
	expect(executeClassification(db, { op: "readable", subject: alice })).toEqual([m?.compartment_id]);
	expect(executeClassification(db, { op: "readable", subject: compliance })).toEqual([]);
	expect(() => executeClassification(db, { op: "enqueue", actor: alice, id, target, remove: true })).toThrow(
		"permission",
	);
	const remove = executeClassification(db, { op: "enqueue", actor: compliance, id, target, remove: true });
	const removeId =
		typeof remove === "object" && remove !== null && "jobId" in remove && typeof remove.jobId === "string"
			? remove.jobId
			: "";
	await executeClassificationJob(removeId, null, fixtureCall(db));
	expect(db.prepare("SELECT compartment_id FROM memories WHERE id=?").get("m")).toEqual({ compartment_id: null });
	expect(db.prepare("SELECT compartment_id FROM entities WHERE id=?").get("e")).toEqual({ compartment_id: null });
	expect(
		db
			.prepare(
				"SELECT count(*) n FROM audit_events WHERE action='classification.apply' OR action='classification.remove'",
			)
			.get(),
	).toEqual({ n: 2 });
	db.close();
});

function field(value: unknown, name: string): string {
	if (typeof value === "object" && value !== null && name in value) {
		const result = Reflect.get(value, name);
		if (typeof result === "string") return result;
	}
	throw new Error("missing field");
}
function classification(db: ReturnType<typeof classificationFixture>): string {
	return field(
		executeClassification(db, {
			op: "create",
			actor: compliance,
			name: "HR",
			color: null,
			description: null,
			audience: [{ kind: "user", id: "alice" }],
			appliers: [],
		}),
		"id",
	);
}
test("audit failure rolls back assignments, derived rows and FTS and leaves a failed durable job", async () => {
	const db = classificationFixture(),
		id = classification(db);
	const jobId = field(executeClassification(db, { op: "enqueue", actor: alice, id, target, remove: false }), "jobId");
	db.exec(
		"CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events WHEN new.action='classification.apply' BEGIN SELECT RAISE(ABORT,'crash'); END",
	);
	await expect(executeClassificationJob(jobId, null, fixtureCall(db))).rejects.toThrow("crash");
	expect(db.prepare("SELECT count(*) n FROM classification_assignments").get()).toEqual({ n: 0 });
	expect(db.prepare("SELECT compartment_id FROM memories WHERE id=?").get("m")).toEqual({ compartment_id: null });
	expect(db.prepare("SELECT compartment_id FROM entities WHERE id=?").get("e")).toEqual({ compartment_id: null });
	expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'secret'").get()).toEqual({ n: 1 });
	expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: "failed" });
	db.close();
});
test("audience intersection and group revocation are effective on the next owner read", async () => {
	const db = classificationFixture(),
		first = classification(db);
	db.exec(
		"INSERT INTO groups(id,name) VALUES('hr','HR'); INSERT INTO group_members(group_id,user_id,role) VALUES('hr','bob','member')",
	);
	executeClassification(db, {
		op: "audience",
		id: first,
		actor: compliance,
		principals: [{ kind: "group", id: "hr" }],
	});
	const jobId = field(
		executeClassification(db, { op: "enqueue", actor: compliance, id: first, target, remove: false }),
		"jobId",
	);
	await executeClassificationJob(jobId, null, fixtureCall(db));
	expect(executeClassification(db, { op: "readable", subject: bob })).toHaveLength(1);
	db.exec("DELETE FROM group_members WHERE group_id='hr' AND user_id='bob'");
	expect(executeClassification(db, { op: "readable", subject: bob })).toEqual([]);
	expect(executeClassification(db, { op: "readable", subject: compliance })).toEqual([]);
	const second = field(
		executeClassification(db, {
			op: "create",
			actor: compliance,
			name: "Legal",
			color: null,
			description: null,
			audience: [{ kind: "user", id: "bob" }],
			appliers: [],
		}),
		"id",
	);
	const job2 = field(
		executeClassification(db, { op: "enqueue", actor: compliance, id: second, target, remove: false }),
		"jobId",
	);
	await executeClassificationJob(job2, null, fixtureCall(db));
	expect(executeClassification(db, { op: "readable", subject: bob })).toHaveLength(0);
	const current = db.prepare("SELECT compartment_id FROM memories WHERE id=?").get("m");
	expect(executeClassification(db, { op: "readable", subject: bob })).not.toContain(current?.compartment_id);
	db.close();
});
test("session and managed source fan out once and rebuild repairs tampered derived labels", async () => {
	const db = classificationFixture(),
		id = classification(db);
	db.exec(
		"INSERT INTO session_transcripts(session_key,content,agent_id,created_at,source_id) VALUES('s','transcript','default','now','src'); INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,captured_at,updated_at,source_id,content) VALUES('default','notes/x','sha','source','s','s','token','now','now','src','artifact'); UPDATE memories SET source_type='transcript',source_id='s' WHERE id='m'; INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('second','Second','second','concept','default','now','now'); INSERT INTO evidence_citations VALUES('entity','second','default','artifact','notes/x');",
	);
	const sourceTarget = { kind: "source", id: "src", agentId: "default" } as const;
	const job = field(
		executeClassification(db, { op: "enqueue", actor: compliance, id, target: sourceTarget, remove: false }),
		"jobId",
	);
	await executeClassificationJob(job, null, fixtureCall(db));
	const c = db.prepare("SELECT compartment_id FROM memories WHERE id=?").get("m");
	expect(c?.compartment_id).toBeNumber();
	expect(db.prepare("SELECT compartment_id FROM entities WHERE id='second'").get()).toEqual(c);
	db.exec("UPDATE entities SET compartment_id=NULL WHERE id='second'");
	executeClassification(db, { op: "rebuild", agentId: "default" });
	expect(db.prepare("SELECT compartment_id FROM entities WHERE id='second'").get()).toEqual(c);
	executeClassification(db, { op: "recover" });
	expect(db.prepare("SELECT count(*) n FROM org_jobs WHERE status='running'").get()).toEqual({ n: 0 });
	db.close();
});

test("direct attributes, their materialized memories, hints and vectors move without transitive fanout", async () => {
	const db = classificationFixture(),
		id = classification(db);
	db.exec(`INSERT INTO memories(id,content,agent_id,memory_kind,created_at,updated_at) VALUES('derived','claim','default','derived','now','now');
 INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name) VALUES('aspect','e','default','Aspect','aspect');
 INSERT INTO entity_attributes(id,aspect_id,agent_id,memory_id,kind,content,normalized_content) VALUES('attr','aspect','default','derived','fact','claim','claim');
 INSERT INTO evidence_citations VALUES('attribute','attr','default','memory','m');
 INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES('hint','derived','default','claim');
 INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,chunk_text,created_at,agent_id) VALUES('emb','derived-hash','memory','derived',X'0000803f0000000000000000',3,'claim','now','default');
 INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('second','Second','second','concept','default','now','now');
 INSERT INTO evidence_citations VALUES('entity','second','default','memory','derived');`);
	const jobId = field(
		executeClassification(db, { op: "enqueue", actor: compliance, id, target, remove: false }),
		"jobId",
	);
	await executeClassificationJob(jobId, null, fixtureCall(db));
	const expected = db.prepare("SELECT compartment_id FROM memories WHERE id='m'").get();
	for (const [table, key] of [
		["entity_attributes", "attr"],
		["memories", "derived"],
		["memory_hints", "hint"],
		["embeddings", "emb"],
	])
		expect({ table, row: db.prepare(`SELECT compartment_id FROM ${table} WHERE id=?`).get(key) }).toEqual({
			table,
			row: expected,
		});
	expect(db.prepare("SELECT count(*) n FROM memory_hints_fts WHERE memory_hints_fts MATCH 'claim'").get()).toEqual({
		n: 0,
	});
	expect(db.prepare("SELECT count(*) n FROM entities_fts WHERE entities_fts MATCH 'E'").get()).toEqual({ n: 0 });
	expect(db.prepare("SELECT compartment_id FROM entities WHERE id='second'").get()).toEqual({ compartment_id: null });
	expect(
		executeClassification(db, {
			op: "preview",
			actor: compliance,
			id,
			target,
			scope: { reach: { kind: "all" }, projects: null, compartments: [] },
		}),
	).toEqual({ evidence: 0, derived: 0 });
	db.close();
});

test("an execution admission failure preserves a pending job for startup resumption", async () => {
	const db = classificationFixture(),
		id = classification(db);
	const jobId = field(
		executeClassification(db, { op: "enqueue", actor: compliance, id, target, remove: false }),
		"jobId",
	);
	await expect(
		executeClassificationJob(jobId, null, async (command) => {
			if (command.op === "classification.mutate" && command.payload.op === "execute")
				throw new Error("owner_admission_failed");
			return fixtureCall(db)(command);
		}),
	).rejects.toThrow("owner_admission_failed");
	expect(db.prepare("SELECT status,error FROM org_jobs WHERE id=?").get(jobId)).toEqual({
		status: "pending",
		error: "owner_admission_failed",
	});
	expect(db.prepare("SELECT count(*) n FROM classification_assignments").get()).toEqual({ n: 0 });
	await resumeClassificationJobs({ kind: "local" }, fixtureCall(db));
	expect(db.prepare("SELECT status,error FROM org_jobs WHERE id=?").get(jobId)).toEqual({
		status: "complete",
		error: null,
	});
	db.close();
});

test("classification authority never overrides credential agent or project bindings", async () => {
	const db = classificationFixture(),
		id = classification(db);
	expect(() =>
		executeClassification(db, {
			op: "enqueue",
			actor: { ...compliance, boundAgentId: "other" },
			id,
			target,
			remove: false,
		}),
	).toThrow("agent_binding_conflict");
	expect(() =>
		executeClassification(db, {
			op: "enqueue",
			actor: { ...compliance, allowedProjects: ["atlas"] },
			id,
			target,
			remove: false,
		}),
	).toThrow("project_not_permitted");
	db.exec("UPDATE memories SET project='atlas' WHERE id='m'");
	executeClassification(db, { op: "appliers", actor: compliance, id, principals: [{ kind: "user", id: "bob" }] });
	expect(() => executeClassification(db, { op: "enqueue", actor: alice, id, target, remove: false })).toThrow(
		"permission",
	);
	const scoped = { ...compliance, boundAgentId: "default", allowedProjects: ["atlas"] };
	const jobId = field(executeClassification(db, { op: "enqueue", actor: scoped, id, target, remove: false }), "jobId");
	await executeClassificationJob(jobId, null, fixtureCall(db));
	const otherItems = () =>
		executeClassification(db, {
			op: "items",
			id,
			actor: { ...compliance, boundAgentId: "other" },
			cursor: null,
			scope: { reach: { kind: "own", agentId: "other" }, projects: null, compartments: [] },
		});
	expect(otherItems).toThrow("not_found");
	db.exec("INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES('other','Other','organization','now','now')");
	expect(otherItems()).toEqual({ items: [], nextCursor: null });
	db.exec("UPDATE agents SET archived_at='now' WHERE id='default'");
	const removal = field(executeClassification(db, { op: "enqueue", actor: scoped, id, target, remove: true }), "jobId");
	await executeClassificationJob(removal, null, fixtureCall(db));
	expect(db.prepare("SELECT compartment_id FROM memories WHERE id='m'").get()).toEqual({ compartment_id: null });
	db.close();
});

test("routine user activity leaves the audience generation unchanged", () => {
	const db = classificationFixture();
	const version = () => db.prepare("SELECT version FROM classification_access_version WHERE id=1").get();
	const before = version();
	db.prepare("UPDATE users SET last_active_at='later',display_name='Alice A' WHERE id='alice'").run();
	expect(version()).toEqual(before);
	db.prepare("UPDATE users SET role='admin' WHERE id='alice'").run();
	expect(version()).not.toEqual(before);
	db.close();
});

test("hidden definitions and unreadable targets cannot be distinguished by apply or remove", () => {
	const db = classificationFixture(),
		id = classification(db);
	for (const remove of [false, true])
		expect(() => executeClassification(db, { op: "enqueue", actor: bob, id, target, remove })).toThrow("not_found");
	db.exec("INSERT INTO classifications(id,name) VALUES('cls_other','Other')");
	const c = compartmentFor(db, ["cls_other"]);
	db.prepare("UPDATE memories SET compartment_id=? WHERE id='m'").run(c);
	expect(() => executeClassification(db, { op: "enqueue", actor: alice, id, target, remove: false })).toThrow(
		"not_found",
	);
	db.close();
});
test("preview requires acting authority on the target agent even when its content is readable", () => {
	const db = classificationFixture(),
		id = classification(db);
	db.exec(
		"INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at) VALUES('foreign','Foreign','personal','bob','now','now');INSERT INTO memories(id,content,agent_id,author_user_id,created_at,updated_at) VALUES('foreign-memory','readable','foreign','alice','now','now')",
	);
	expect(() =>
		executeClassification(db, {
			op: "preview",
			actor: alice,
			id,
			target: { kind: "memory", id: "foreign-memory", agentId: "foreign" },
			scope: { reach: { kind: "all" }, compartments: [], projects: null },
		}),
	).toThrow("not_found");
	db.close();
});

test("child relabel closure retains independent pass provenance through classify, remove and rebuild", async () => {
	const db = classificationFixture();
	try {
		db.exec(`INSERT INTO classifications(id,name) VALUES('cls_child','Child');
			INSERT INTO compartments(id,key) VALUES(44,'cls_child');
			INSERT INTO compartment_members VALUES(44,'cls_child');
			INSERT INTO dreaming_passes(id,agent_id,status,compartment_id) VALUES('child-pass','default','completed',44);
			INSERT INTO memory_entity_mentions(memory_id,entity_id,agent_id,compartment_id,dreaming_pass_id) VALUES('m','e','default',44,'child-pass');
			INSERT INTO memory_history(id,memory_id,event,changed_by,created_at,agent_id,compartment_id,dreaming_pass_id) VALUES('child-event','m','updated','test','now','default',44,'child-pass');
			INSERT INTO derived_memory_sources(derived_memory_id,source_kind,source_id,agent_id,created_at,compartment_id,dreaming_pass_id) VALUES('m','memory','m','default','now',44,'child-pass');
			INSERT INTO relations(id,source_entity_id,target_entity_id,relation_type,created_at,agent_id,compartment_id,dreaming_pass_id) VALUES('child-edge','e','e','uses','now','default',44,'child-pass');`);
		const tables = ["memory_entity_mentions", "memory_history", "derived_memory_sources", "relations"];
		executeClassification(db, { op: "rebuild", agentId: "default" });
		for (const table of tables)
			expect(db.prepare(`SELECT compartment_id FROM ${table}`).all()).toEqual([{ compartment_id: 44 }]);
		const classification = field(
			executeClassification(db, {
				op: "create",
				actor: compliance,
				name: "Root",
				color: null,
				description: null,
				audience: [{ kind: "user", id: "alice" }],
				appliers: [],
			}),
			"id",
		);
		const apply = field(
			executeClassification(db, { op: "enqueue", actor: compliance, id: classification, target, remove: false }),
			"jobId",
		);
		await executeClassificationJob(apply, null, fixtureCall(db));
		for (const table of tables)
			expect(
				db
					.prepare(
						`SELECT cm.classification_id FROM ${table} child JOIN compartment_members cm ON cm.compartment_id=child.compartment_id ORDER BY cm.classification_id`,
					)
					.all()
					.map((row) => row.classification_id)
					.sort(),
			).toEqual(["cls_child", classification].sort());
		const remove = field(
			executeClassification(db, { op: "enqueue", actor: compliance, id: classification, target, remove: true }),
			"jobId",
		);
		await executeClassificationJob(remove, null, fixtureCall(db));
		executeClassification(db, { op: "rebuild", agentId: "default" });
		for (const table of tables)
			expect(db.prepare(`SELECT compartment_id FROM ${table}`).all()).toEqual([{ compartment_id: 44 }]);
		purgeMemoryInTx(db, "m");
		for (const table of tables.filter((table) => table !== "relations"))
			expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
		expect(db.prepare("SELECT id FROM relations").all()).toEqual([{ id: "child-edge" }]);
	} finally {
		db.close();
	}
});

test("hidden-agent vectors cannot delay another agent's classification publication", () => {
	const run = (hidden: number) => {
		const db = classificationFixture();
		try {
			const extension = findSqliteVecExtension();
			if (!extension) throw new Error("sqlite-vec required");
			db.prepare("SELECT vec_version()").get();
			db.exec(
				"DROP TABLE IF EXISTS vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at) VALUES('hidden','Hidden','personal','bob','now','now')",
			);
			fixtureVectorStep(db, "vec_embeddings", "embeddings");
			const memory = db.prepare(
				"INSERT INTO memories(id,content,agent_id,author_user_id,created_at,updated_at) VALUES(?,'fixture','hidden','bob','now','now')",
			);
			const embedding = db.prepare(
				"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES(?,?,'memory',?,?,3,'now',?,'fixture')",
			);
			db.exec("BEGIN");
			embedding.run("visible-vector", "visible-hash", "m", new Float32Array([1, 0, 0]), "default");
			syncEmbeddingCompartment(db, "embeddings", "visible-vector");
			for (let i = 0; i < hidden; i++) {
				const id = `hidden-${i.toString().padStart(4, "0")}`;
				memory.run(id);
				embedding.run(id, id, id, new Float32Array([0, 1, 0]), "hidden");
				syncEmbeddingCompartment(db, "embeddings", id);
			}
			db.exec("COMMIT");
			const label = field(
				executeClassification(db, {
					op: "create",
					actor: compliance,
					name: "Private",
					color: null,
					description: null,
					audience: [{ kind: "user", id: "alice" }],
					appliers: [],
				}),
				"id",
			);
			const jobId = field(
				executeClassification(db, { op: "enqueue", actor: alice, id: label, target, remove: false }),
				"jobId",
			);
			db.exec(`CREATE TEMP TABLE preparation_work(entry TEXT);
				CREATE TEMP TRIGGER preparation_cursor AFTER UPDATE ON vector_shard_repairs BEGIN INSERT INTO preparation_work VALUES(json_array(new.projection,new.phase,new.cursor)); END;
				CREATE TEMP TRIGGER preparation_partition AFTER INSERT ON vector_shard_repair_partitions BEGIN INSERT INTO preparation_work VALUES(json_array('partition',new.projection,(SELECT agent_id FROM vector_shard_keys WHERE id=new.partition_id))); END;
				CREATE TEMP TRIGGER preparation_member AFTER INSERT ON vector_shard_members BEGIN INSERT INTO preparation_work VALUES(json_array('member',new.projection,new.embedding_id)); END`);
			for (let turn = 0; turn < 500; turn++) {
				executeClassification(db, { op: "execute", jobId });
				if (db.prepare("SELECT kind FROM org_jobs WHERE id=?").get(jobId)?.kind === "classify")
					return db.prepare("SELECT DISTINCT entry FROM preparation_work ORDER BY entry").all();
			}
			throw new Error("classification never published");
		} finally {
			db.close();
		}
	};
	const alone = run(0);
	expect(alone).toContainEqual({ entry: JSON.stringify(["member", "vec_embeddings", "visible-vector"]) });
	expect(run(401)).toEqual(alone);
});

test("a hidden agent's keyword backlog adds no turn to another agent's fastest classification publication", () => {
	const run = (hidden: number) => {
		const raw = classificationFixture();
		const db = withFtsAdmissionWrites(raw);
		try {
			const extension = findSqliteVecExtension();
			if (!extension) throw new Error("sqlite-vec required");
			raw.prepare("SELECT vec_version()").get();
			raw.exec(
				"DROP TABLE IF EXISTS vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
			);
			fixtureVectorStep(raw, "vec_embeddings", "embeddings");
			db.prepare(
				"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES('visible-vector','visible-hash','memory','m',?,3,'now','default','fixture')",
			).run(new Float32Array([1, 0, 0]));
			syncEmbeddingCompartment(raw, "embeddings", "visible-vector");
			for (const base of FTS_BASES) {
				let ready = false;
				for (let turn = 0; turn < 20 && !ready; turn++) ready = repairFtsAdmissionStepInTx(raw, base).phase === "ready";
				if (!ready) throw new Error("keyword fixture repair did not finish");
			}
			db.exec(
				"INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at) VALUES('hidden','Hidden','personal','bob','now','now')",
			);
			db.prepare(
				"WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO memories(id,content,agent_id,author_user_id,created_at,updated_at) SELECT 'hidden-'||i,'hidden fixture','hidden','bob','now','now' FROM n WHERE ?>0",
			).run(hidden, hidden);
			expect(raw.query("SELECT count(*) n FROM fts_shard_dirty WHERE base='memories_fts'").get()).toEqual({
				n: hidden,
			});
			const label = field(
				executeClassification(raw, {
					op: "create",
					actor: compliance,
					name: "Private",
					color: null,
					description: null,
					audience: [{ kind: "user", id: "alice" }],
					appliers: [],
				}),
				"id",
			);
			const jobId = field(
				executeClassification(raw, { op: "enqueue", actor: alice, id: label, target, remove: false }),
				"jobId",
			);
			const pendingHidden = () =>
				raw
					.query(
						"SELECT count(*) n FROM fts_shard_dirty d JOIN memories m ON m.rowid=d.rowid WHERE d.base='memories_fts' AND m.agent_id='hidden'",
					)
					.get();
			raw.exec(`CREATE TEMP TABLE keyword_work(entry TEXT);
				CREATE TEMP TRIGGER keyword_member AFTER INSERT ON fts_shard_members BEGIN INSERT INTO keyword_work VALUES(json_array('member',new.base,new.rowid)); END;
				CREATE TEMP TRIGGER keyword_consumed AFTER DELETE ON fts_shard_dirty BEGIN INSERT INTO keyword_work VALUES(json_array('consumed',old.base,old.rowid)); END`);
			for (let turn = 0; turn < 500; turn++) {
				executeClassification(raw, { op: "execute", jobId });
				if (raw.prepare("SELECT kind FROM org_jobs WHERE id=?").get(jobId)?.kind === "classify") {
					expect(pendingHidden()).toEqual({ n: hidden });
					return {
						turns: turn + 1,
						work: raw.prepare("SELECT DISTINCT entry FROM keyword_work ORDER BY entry").all(),
					};
				}
			}
			throw new Error("classification never published");
		} finally {
			raw.close();
		}
	};

	const alone = [run(0), run(0), run(0)];
	const [{ work }] = alone;
	expect(work.length).toBeGreaterThan(0);
	const fewest = Math.min(...alone.map((result) => result.turns));
	let turns = Number.POSITIVE_INFINITY;
	for (let attempt = 0; attempt < 10 && turns > fewest; attempt++) {
		const behind = run(401);
		expect(behind.work).toEqual(work);
		turns = Math.min(turns, behind.turns);
	}
	expect(turns).toBeLessThanOrEqual(fewest);
}, 120_000);

describe("classification cancellation durability", () => {
	let prepared: { directory: string; path: string } | null = null;
	beforeAll(() => {
		const directory = mkdtempSync(join(tmpdir(), "signet-classification-cancel-")),
			path = join(directory, "fixture.db");
		prepared = { directory, path };
		const db = classificationFixture(legacyClassificationFixture(path));
		db.close();
	});
	afterAll(() => {
		if (prepared) rmSync(prepared.directory, { recursive: true, force: true });
	});
	test("classification cancellation and reversal survive interrupted cleanup", async () => {
		if (!prepared) throw Error("fixture_missing");
		const { directory, path } = prepared;
		const extension = findSqliteVecExtension();
		if (!extension) throw Error("sqlite_vec_required");
		const initial = openVectorFixtureConnection(path, {
			networkFilesystem: false,
			repair: true,
			repairWrite: true,
			lock: "file",
			now: new Date().toISOString(),
		});
		let initialClosed = false;
		initial.exec("PRAGMA synchronous=FULL");
		const read = (db: Database) => fixtureVectorSearch(db, fixtureOutsiderReader, [1, 0, 0], 1);
		const membership = (db: Database) =>
			db
				.query(
					`SELECT m.embedding_id,json_array(k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,json(${classificationLabelsForJobsSql("k", "in_flight_jobs")})) fingerprint FROM vector_shard_members m JOIN vector_shard_keys k ON k.id=m.partition_id JOIN vector_shard_repairs r ON r.projection=m.projection WHERE k.retired_generation IS NULL AND k.generation<=r.active_generation ORDER BY m.embedding_id`,
				)
				.all();
		const open = (readonly = false) => {
			const db = readonly
				? openVectorFixtureConnection(path, {
						networkFilesystem: false,
						repair: true,
						lock: "file",
						now: new Date().toISOString(),
						...{ readonly: true },
					})
				: openVectorFixtureConnection(path, {
						networkFilesystem: false,
						repair: true,
						repairWrite: true,
						lock: "file",
						now: new Date().toISOString(),
					});
			db.prepare("SELECT vec_version()").get();
			return db;
		};
		const crash = async (jobId: string, boundary = "") => {
			const child = Bun.spawn([process.execPath, "-e", CLASSIFICATION_CRASH_CHILD], {
				env: {
					...process.env,
					CRASH_FIXTURE: import.meta.resolve("../../embeddings/vectors/test-support/vector-fixture.test"),
					CRASH_OWNER: import.meta.resolve("./test-support/native-classification.test"),
					CRASH_DB: path,
					CRASH_JOB: jobId,
					CRASH_BOUNDARY: boundary,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			try {
				if (boundary) {
					const reader = child.stdout.getReader();
					let output = "";
					while (!output.includes("ready\n")) {
						const chunk = await reader.read();
						if (chunk.done) break;
						output += new TextDecoder().decode(chunk.value);
					}
					reader.releaseLock();
					await Bun.sleep(2000);
					child.kill("SIGKILL");
				}
				await child.exited;
			} finally {
				child.kill("SIGKILL");
			}
			expect({ signal: child.signalCode, error: await new Response(child.stderr).text() }).toEqual({
				signal: "SIGKILL",
				error: "",
			});
		};
		const finish = (db: Database, jobId: string, status: string) => {
			for (let i = 0; i < 100; i++) {
				executeClassification(db, { op: "execute", jobId });
				if (
					db.query<{ status: string }, [string]>("SELECT status FROM org_jobs WHERE id=?").get(jobId)?.status === status
				)
					return;
			}
			throw Error("job_did_not_settle");
		};
		try {
			initial.prepare("SELECT vec_version()").get();
			initial.exec(
				"UPDATE agents SET kind='organization' WHERE id='default';DROP TABLE IF EXISTS vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
			);
			fixtureVectorStep(initial, "vec_embeddings", "embeddings");
			initial.exec("BEGIN");
			for (let i = 0; i < 101; i++) {
				const id = i === 0 ? "m" : `row-${i}`;
				if (i)
					initial
						.prepare(
							"INSERT INTO memories(id,agent_id,author_user_id,content,created_at,updated_at) VALUES(?,'default','alice','fixture','2020','2020')",
						)
						.run(id);
				initial
					.prepare(
						"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES(?,?,'memory',?,?,3,'2020','default','')",
					)
					.run(id, id, id, new Float32Array([1, i / 1000, 0]));
				syncEmbeddingCompartment(initial, "embeddings", id);
			}
			initial.exec("COMMIT");
			const before = membership(initial);
			expect(read(initial)).toEqual(["m"]);
			const label = field(
				executeClassification(initial, {
					op: "create",
					actor: compliance,
					name: "Cancel",
					color: null,
					description: null,
					audience: [{ kind: "user", id: "alice" }],
					appliers: [],
				}),
				"id",
			);
			const all = { kind: "agent", id: "default", agentId: "default" } as const;
			const jobId = field(
				executeClassification(initial, { op: "enqueue", actor: compliance, id: label, target: all, remove: false }),
				"jobId",
			);
			executeClassification(initial, { op: "execute", jobId });
			for (let turn = 0; turn < 100; turn++) {
				const copied = initial
					.query<{ n: number }, []>("SELECT count(*) n FROM vector_shard_members WHERE generation>1")
					.get();
				if (copied?.n === 101) break;
				executeClassification(initial, { op: "execute", jobId });
			}
			expect(initial.query("SELECT count(*) n FROM vector_shard_members WHERE generation>1").get()).toEqual({ n: 101 });
			expect(initial.query("SELECT kind FROM org_jobs WHERE id=?").get(jobId)).toEqual({ kind: "classify-preparing" });
			expect(() => executeClassification(initial, { op: "cancel", actor: alice, jobId })).toThrow("permission");
			initial.exec(
				"INSERT INTO agents(id,name,created_at,updated_at,kind) VALUES('cancel_other','Other','2020','2020','organization')",
			);
			for (const id of [jobId, "missing"]) {
				expect(() =>
					executeClassification(initial, {
						op: "cancel",
						actor: { ...compliance, boundAgentId: "cancel_other" },
						jobId: id,
					}),
				).toThrow("not_found");
				expect(() =>
					executeClassification(initial, { op: "cancel", actor: { ...compliance, allowedProjects: [] }, jobId: id }),
				).toThrow("permission");
			}
			executeClassification(initial, { op: "cancel", actor: compliance, jobId });
			initial.close();
			initialClosed = true;
			await crash(jobId, "DELETE ON main.vector_shard_members");
			let reader = open(true);
			expect(membership(reader)).toEqual(before);
			expect(read(reader)).toEqual(["m"]);
			expect(reader.query("SELECT COUNT(*) n FROM vector_shard_members WHERE generation>1").get()).toEqual({ n: 101 });
			reader.close();
			await crash(jobId);
			reader = open(true);
			expect(membership(reader)).toEqual(before);
			expect(read(reader)).toEqual(["m"]);
			expect(reader.query("SELECT COUNT(*) n FROM vector_shard_members WHERE generation>1").get()).toEqual({ n: 1 });
			reader.close();
			let db = open();
			try {
				finish(db, jobId, "cancelled");
				expect(membership(db)).toEqual(before);
				expect(db.query("SELECT COUNT(*) n FROM vector_shard_members WHERE generation>1").get()).toEqual({ n: 0 });
				const slot =
					db.query("SELECT active_slot FROM vector_shard_repairs WHERE projection='vec_embeddings'").get()
						?.active_slot === 1
						? 1
						: 0;
				expect(
					db.query(`SELECT COUNT(*) n FROM vec_embeddings__admission_${slot} WHERE json_extract(id,'$[1]')>1`).get(),
				).toEqual({ n: 0 });
				db.exec(
					"WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<299) INSERT INTO session_transcripts(session_key,content,agent_id,created_at) SELECT printf('pause-%03d',i),'fixture','default','2020' FROM n",
				);
				const applied = field(
					executeClassification(db, { op: "enqueue", actor: compliance, id: label, target: all, remove: false }),
					"jobId",
				);
				db.exec(
					"CREATE TEMP TRIGGER pause_materialization BEFORE UPDATE OF compartment_id ON session_transcripts WHEN new.session_key='pause-299' AND new.compartment_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'pause_materialization');END",
				);
				expect(() => finish(db, applied, "complete")).toThrow("pause_materialization");
				db.exec("DROP TRIGGER pause_materialization");
				expect(db.query("SELECT status FROM org_jobs WHERE id=?").get(applied)).toEqual({ status: "running" });
				expect(read(db)).toEqual([]);
				executeClassification(db, { op: "cancel", actor: compliance, jobId: applied });
				expect(read(db)).toEqual([]);
				expect(db.query("SELECT COUNT(*) n FROM classification_assignments").get()).toEqual({ n: 1 });
				db.close();
				await crash(applied, "UPDATE OF params_json ON main.org_jobs");
				const recovered = open(true);
				try {
					expect(read(recovered)).toEqual([]);
					expect(recovered.query("SELECT COUNT(*) n FROM classification_assignments").get()).toEqual({ n: 1 });
					expect(recovered.query("SELECT status FROM org_jobs WHERE id=?").get(applied)).toEqual({ status: "running" });
				} finally {
					recovered.close();
				}
				db = open();
				finish(db, applied, "cancelled");
				expect(db.query("SELECT COUNT(*) n FROM classification_assignments").get()).toEqual({ n: 0 });
				expect(db.query("SELECT COUNT(*) n FROM memories").get()).toEqual({ n: 101 });
				expect(db.query("SELECT COUNT(*) n FROM embeddings").get()).toEqual({ n: 101 });
				expect(read(db)).toEqual(["m"]);
				expect(membership(db)).toEqual(before);
				expect(
					db.query("SELECT COUNT(*) n FROM org_jobs WHERE kind='classify' AND status IN ('pending','running')").get(),
				).toEqual({ n: 0 });
			} finally {
				db.close();
			}
		} finally {
			if (!initialClosed) initial.close();
			rmSync(directory, { recursive: true, force: true });
		}
	}, 30_000);
});

test("classification owner prepares vector membership before publishing its read fence", () => {
	const db = classificationFixture();
	try {
		const extension = findSqliteVecExtension();
		if (!extension) throw new Error("sqlite-vec required");
		db.prepare("SELECT vec_version()").get();
		db.exec(
			"DROP TABLE IF EXISTS vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
		fixtureVectorStep(db, "vec_embeddings", "embeddings");
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES('vector','hash','memory','m',?,3,'now','default','chunk')",
		).run(new Float32Array([1, 0, 0]));
		syncEmbeddingCompartment(db, "embeddings", "vector");
		const read = () => fixtureVectorSearch(db, fixtureOutsiderReader, [1, 0, 0], 2);
		expect(read()).toEqual(["m"]);
		const classification = field(
			executeClassification(db, {
				op: "create",
				actor: compliance,
				name: "Prepared",
				color: null,
				description: null,
				audience: [{ kind: "user", id: "alice" }],
				appliers: [],
			}),
			"id",
		);
		const jobId = field(
			executeClassification(db, { op: "enqueue", actor: compliance, id: classification, target, remove: false }),
			"jobId",
		);
		expect(db.prepare("SELECT kind FROM org_jobs WHERE id=?").get(jobId)).toEqual({ kind: "classify-preparing" });
		expect(read()).toEqual(["m"]);
		for (let i = 0; i < 20; i++) {
			executeClassification(db, { op: "execute", jobId });
			const job = db.prepare("SELECT kind,status FROM org_jobs WHERE id=?").get(jobId);
			if (job?.kind === "classify") {
				expect(read()).toEqual([]);
				break;
			}
			expect(read()).toEqual(["m"]);
		}
		expect(db.prepare("SELECT kind FROM org_jobs WHERE id=?").get(jobId)).toEqual({ kind: "classify" });
	} finally {
		db.close();
	}
});

test("a second vector-staged classification waits for the projection instead of failing busy", () => {
	const db = classificationFixture();
	try {
		const extension = findSqliteVecExtension();
		if (!extension) throw new Error("sqlite-vec required");
		db.prepare("SELECT vec_version()").get();
		db.exec(
			"DROP TABLE IF EXISTS vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
		fixtureVectorStep(db, "vec_embeddings", "embeddings");
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES('vector','hash','memory','m',?,3,'now','default','chunk')",
		).run(new Float32Array([1, 0, 0]));
		syncEmbeddingCompartment(db, "embeddings", "vector");
		for (const id of ["m2", "m3"])
			db.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by,visibility) VALUES(?,?,'fact','default','now','now','test','global')",
			).run(id, `bulk ${id}`);
		const enqueue = (name: string) => {
			const classification = field(
				executeClassification(db, {
					op: "create",
					actor: compliance,
					name,
					color: null,
					description: null,
					audience: [{ kind: "user", id: "alice" }],
					appliers: [],
				}),
				"id",
			);
			return field(
				executeClassification(db, {
					op: "enqueue",
					actor: compliance,
					id: classification,
					target: { kind: "agent", id: "default", agentId: "default" },
					remove: false,
				}),
				"jobId",
			);
		};
		const state = (jobId: string) => db.prepare("SELECT kind,status,error FROM org_jobs WHERE id=?").get(jobId);
		resetVectorAdmissionProjection(db, "vec_embeddings");
		const first = enqueue("First");
		const second = enqueue("Second");
		for (let i = 0; i < 400; i++) {
			fixtureVectorStep(db, "vec_embeddings", "embeddings");
			for (const jobId of [first, second])
				if (state(jobId)?.status !== "complete") executeClassification(db, { op: "execute", jobId });
			if (state(first)?.status === "complete" && state(second)?.status === "complete") break;
		}
		expect(state(first)).toEqual({ kind: "classify", status: "complete", error: null });
		expect(state(second)).toEqual({ kind: "classify", status: "complete", error: null });
	} finally {
		db.close();
	}
});

function vectorStagedFixture() {
	const db = classificationFixture();
	const extension = findSqliteVecExtension();
	if (!extension) throw new Error("sqlite-vec required");
	db.prepare("SELECT vec_version()").get();
	db.exec(
		"DROP TABLE IF EXISTS vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
	);
	resetVectorAdmissionProjection(db, "vec_embeddings");
	const enqueue = (name: string) => {
		const classification = field(
			executeClassification(db, {
				op: "create",
				actor: compliance,
				name,
				color: null,
				description: null,
				audience: [{ kind: "user", id: "alice" }],
				appliers: [],
			}),
			"id",
		);
		return field(
			executeClassification(db, {
				op: "enqueue",
				actor: compliance,
				id: classification,
				target: { kind: "agent", id: "default", agentId: "default" },
				remove: false,
			}),
			"jobId",
		);
	};
	const read = () => fixtureVectorSearch(db, fixtureOutsiderReader, [1, 0, 0], 2);
	const job = (jobId: string) => db.prepare("SELECT kind,status,error FROM org_jobs WHERE id=?").get(jobId);
	const projection = () =>
		db.prepare("SELECT phase,job_id FROM vector_shard_repairs WHERE projection='vec_embeddings'").get();
	const maintain = () => fixtureVectorStep(db, "vec_embeddings", "embeddings");
	return { db, enqueue, read, job, projection, maintain };
}

test("a vector-staged classification waits for maintenance to build a missing projection", () => {
	const { db, enqueue, read, job, projection, maintain } = vectorStagedFixture();
	try {
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES('vector','hash','memory','m',?,3,'now','default','chunk')",
		).run(new Float32Array([1, 0, 0]));
		const jobId = enqueue("Unprojected");
		expect(job(jobId)).toMatchObject({ kind: "classify-preparing" });
		const marker = () => db.prepare("SELECT * FROM vector_shard_repairs ORDER BY projection").all();
		const before = marker();
		for (let i = 0; i < 50; i++)
			expect(executeClassification(db, { op: "execute", jobId })).toEqual({
				status: "running",
				phase: "waiting-vector-projection",
			});
		expect(marker()).toEqual(before);
		expect(job(jobId)).toMatchObject({ kind: "classify-preparing" });
		for (let i = 0; i < 400 && maintain().phase !== "ready"; i++);
		for (let i = 0; i < 400 && job(jobId)?.kind === "classify-preparing"; i++)
			executeClassification(db, { op: "execute", jobId });
		expect(job(jobId)).toMatchObject({ kind: "classify" });
		expect(projection()).toEqual({ phase: "ready", job_id: null });
		expect(read()).toEqual([]);
	} finally {
		db.close();
	}
});

test("labeling skips stale-dimension vectors instead of failing the projection rebuild", () => {
	const { db, enqueue, job, projection, maintain } = vectorStagedFixture();
	try {
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES('vector','hash','memory','m',?,3,'now','default','chunk')",
		).run(new Float32Array([1, 0, 0]));
		db.prepare(
			"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by,visibility) VALUES('old','old provider','fact','default','now','now','test','global')",
		).run();
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES('stale','hash-old','memory','old',?,2,'now','default','chunk')",
		).run(new Float32Array([1, 0]));
		const jobId = enqueue("Stale");
		for (let i = 0; i < 400 && job(jobId)?.status !== "complete"; i++) {
			maintain();
			executeClassification(db, { op: "execute", jobId });
		}
		expect(job(jobId)).toMatchObject({ kind: "classify", status: "complete" });
		expect(projection()).toEqual({ phase: "ready", job_id: null });
		expect(
			db
				.prepare("SELECT DISTINCT embedding_id FROM vector_shard_members WHERE projection='vec_embeddings' ORDER BY 1")
				.all(),
		).toEqual([{ embedding_id: "vector" }]);
	} finally {
		db.close();
	}
});

test("labeling several agents of an unprojected corpus completes every job", () => {
	const { db, maintain } = vectorStagedFixture();
	try {
		const agents = ["default", "codex", "claude-code", "hermes-agent"];
		db.exec("BEGIN");
		for (const agent of agents.slice(1))
			db.prepare(
				"INSERT INTO agents(id,name,read_policy,kind,owner_user_id,created_at,updated_at) VALUES(?,?,'isolated','personal','alice','now','now')",
			).run(agent, agent);
		for (let i = 0; i < Number(process.env.SIGNET_TEST_LABELING_ROWS ?? 600); i++) {
			const agent = agents[i % agents.length];
			db.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by,visibility) VALUES(?,?,'fact',?,'now','now','test','global')",
			).run(`bulk-${i}`, `bulk ${i}`, agent);
			db.prepare(
				"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES(?,?,'memory',?,?,3,'now',?,'chunk')",
			).run(`vector-${i}`, `hash-${i}`, `bulk-${i}`, new Float32Array([1, i, 0]), agent);
		}
		db.exec("COMMIT");
		const classification = field(
			executeClassification(db, {
				op: "create",
				actor: compliance,
				name: "Owner",
				color: null,
				description: null,
				audience: [{ kind: "user", id: "alice" }],
				appliers: [],
			}),
			"id",
		);
		const jobs = agents.map((agent) =>
			field(
				executeClassification(db, {
					op: "enqueue",
					actor: compliance,
					id: classification,
					target: { kind: "agent", id: agent, agentId: agent },
					remove: false,
				}),
				"jobId",
			),
		);
		const status = (jobId: string) => db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)?.status;
		for (let turn = 0; turn < 20_000 && jobs.some((jobId) => status(jobId) !== "complete"); turn++) {
			maintain();
			for (const jobId of jobs) if (status(jobId) !== "complete") executeClassification(db, { op: "execute", jobId });
		}
		expect(jobs.map(status)).toEqual(["complete", "complete", "complete", "complete"]);
	} finally {
		db.close();
	}
}, 120_000);

test("only the owner of an owner-private label may remove it from their own personal agent", async () => {
	const db = classificationFixture();
	try {
		db.exec("UPDATE agents SET kind='personal',owner_user_id='alice' WHERE id='default'");
		const job = (actor: ClassificationActor, id: string, remove: boolean) => {
			const queued = executeClassification(db, {
				op: "enqueue",
				actor,
				id,
				target: { kind: "agent", id: "default", agentId: "default" },
				remove,
			});
			if (typeof queued !== "object" || queued === null || !("jobId" in queued) || typeof queued.jobId !== "string")
				throw new Error("Job fixture failed");
			return executeClassificationJob(queued.jobId, null, fixtureCall(db));
		};
		const create = (name: string) => {
			const created = executeClassification(db, {
				op: "create",
				actor: compliance,
				name,
				color: null,
				description: null,
				audience: [{ kind: "user", id: "alice" }],
				appliers: [],
			});
			if (typeof created !== "object" || created === null || !("id" in created) || typeof created.id !== "string")
				throw new Error("Classification fixture failed");
			return created.id;
		};
		const owned = create("Private (Alice)");
		db.prepare("UPDATE classifications SET owner_user_id='alice' WHERE id=?").run(owned);
		const shared = create("HR");
		await job(alice, owned, false);
		await job(alice, shared, false);
		expect(() => job(bob, owned, true)).toThrow("not_found");
		expect(() => job(alice, shared, true)).toThrow("permission");
		await job(alice, owned, true);
		expect(
			db.prepare("SELECT classification_id FROM classification_assignments WHERE target_kind='agent' ORDER BY 1").all(),
		).toEqual([{ classification_id: shared }]);
	} finally {
		db.close();
	}
});
