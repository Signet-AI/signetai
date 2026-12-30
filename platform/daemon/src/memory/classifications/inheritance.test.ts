import {
	assertTranscriptInShard,
	indexTranscripts,
	storedTranscripts,
	transcriptPlaces,
} from "../../../test-support/transcript-evidence";
import { executeClassification, fixtureCall } from "./test-support/native-classification.test";
import { migrationAt } from "../../../../core/binding/test/migrations/fixture.ts";
const writeMigration = migrationAt(178);
import { executeClassificationJob } from "./classifications";

import { expect, setSystemTime, spyOn, test } from "bun:test";
import * as shards from "../../../../core/src/compartment-shards";
import { classificationFixture, currentClassificationFixture } from "./test-support/classification-fixture.test";
import { txIngestEnvelope, txModifyMemory, txSupersedeMemory } from "../../../test-support/memory-fixture";
import { commitCompletedTranscriptBatchInTx } from "../../transcripts/import/commit";
import { upsertMemoryArtifactInTx } from "../../sources/lifecycle/memory-lineage";
import { writeSessionTranscriptRow } from "../../transcripts/store/session-transcripts";
import { domainParentCall } from "@signet/core-binding";
import { WriteProject } from "../write-project";

test("migration upgrades legacy message compartments and installs message guards", () => {
	const db = classificationFixture();
	db.exec(
		"INSERT INTO cross_agent_messages(id,from_agent_id,from_session_key,content,message_type,broadcast,delivery_path,delivery_status,created_at,expires_at) VALUES('legacy-message','default','legacy-thread','Legacy evidence','info',1,'local','delivered','now','later'); INSERT INTO classifications(id,name) VALUES('cls_legacy','Legacy'); INSERT INTO classification_assignments VALUES('session','legacy-thread','default','cls_legacy','alice','now')",
	);
	writeMigration(db);
	expect(
		db
			.prepare(
				"SELECT cm.classification_id FROM cross_agent_messages m JOIN compartment_members cm ON cm.compartment_id=m.compartment_id WHERE m.id='legacy-message'",
			)
			.all(),
	).toEqual([{ classification_id: "cls_legacy" }]);
	expect(() =>
		db.exec(
			"INSERT INTO cross_agent_messages(id,from_agent_id,from_session_key,content,message_type,broadcast,delivery_path,delivery_status,created_at,expires_at) VALUES('unsafe-message','default','legacy-thread','New evidence','info',1,'local','delivered','now','later')",
		),
	).toThrow("compartment_required");
	db.close();
});

for (const table of ["embeddings", "embeddings_staging"]) {
	test(`classification resolves legacy ${table} ownership before inheritance`, async () => {
		const db = currentClassificationFixture();
		try {
			db.exec("INSERT INTO classifications(id,name) VALUES('cls_legacy_vector','Legacy vector')");
			db.prepare(
				`INSERT INTO ${table}(id,content_hash,vector,dimensions,source_type,source_id,agent_id,created_at,chunk_text) VALUES('legacy-vector','legacy-vector',?,3,'memory','m',NULL,'now','legacy')`,
			).run(new Uint8Array(12));
			const job = executeClassification(db, {
				op: "enqueue",
				id: "cls_legacy_vector",
				target: { kind: "memory", id: "m", agentId: "default" },
				remove: false,
				actor: {
					userId: "carol",
					groupIds: [],
					local: false,
					compliance: true,
					boundAgentId: null,
					allowedProjects: null,
					credential: "session:test",
				},
			});
			if (typeof job !== "object" || job === null || !("jobId" in job) || typeof job.jobId !== "string")
				throw new Error("missing job");
			await executeClassificationJob(job.jobId, null, fixtureCall(db));
			expect(db.prepare("SELECT status,error FROM org_jobs WHERE id=?").get(job.jobId)).toEqual({
				status: "complete",
				error: null,
			});
			const parent = db.prepare("SELECT agent_id,compartment_id FROM memories WHERE id='m'").get();
			expect(parent?.compartment_id).toBeNumber();
			expect(db.prepare(`SELECT agent_id,compartment_id FROM ${table} WHERE id='legacy-vector'`).get()).toEqual(parent);
		} finally {
			db.close();
		}
	});
}

test("unresolved legacy vector ownership is reported without publishing an unscoped row", () => {
	const db = currentClassificationFixture();
	try {
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,agent_id,created_at,chunk_text) VALUES('orphan','orphan',?,3,'memory','absent',NULL,'now','orphan')",
		).run(new Uint8Array(12));
		expect(() => executeClassification(db, { op: "rebuild" })).toThrow("classification_ownership_unresolved");
		expect(db.prepare("SELECT agent_id,compartment_id FROM embeddings WHERE id='orphan'").get()).toEqual({
			agent_id: null,
			compartment_id: null,
		});
		expect(
			db
				.prepare(
					"SELECT count(*) n FROM embeddings e JOIN memories m ON e.source_id=m.id AND e.agent_id=m.agent_id WHERE e.id='orphan'",
				)
				.get(),
		).toEqual({ n: 0 });
	} finally {
		db.close();
	}
});

function assigned() {
	const db = currentClassificationFixture();
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_hr','HR');INSERT INTO classification_assignments VALUES('agent','default','default','cls_hr','carol','now')",
	);
	return db;
}
test("A18 equal evidence survives convergence into the same compartment", () => {
	const db = classificationFixture();
	writeMigration(db);
	db.exec("INSERT INTO classifications(id,name) VALUES('cls_unique','Unique')");
	const compartment = shards.compartmentFor(db, ["cls_unique"]);
	db.prepare(
		"UPDATE memories SET content_hash='same-content-key',idempotency_key='same-write-key',compartment_id=? WHERE id='m'",
	).run(compartment);
	const insert = db.prepare(
		"INSERT INTO memories(id,content,content_hash,idempotency_key,agent_id,created_at,updated_at) VALUES(?,'identical','same-content-key','same-write-key','default','now','now')",
	);
	insert.run("public-key");
	insert.run("same-compartment-retry");
	db.prepare("UPDATE memories SET compartment_id=NULL WHERE id='m'").run();
	expect(db.prepare("SELECT count(*) n FROM memories WHERE content_hash='same-content-key'").get()).toEqual({ n: 3 });
	writeMigration(db);
	expect(db.prepare("SELECT count(*) n FROM memories WHERE content_hash='same-content-key'").get()).toEqual({ n: 3 });
	db.close();
});

test("A14 embedding hashes coexist for separate classified evidence parents", () => {
	const db = currentClassificationFixture();
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_hidden','Hidden');INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('visible','Visible','default','now','now')",
	);
	const compartment = shards.compartmentFor(db, ["cls_hidden"]);
	db.prepare("UPDATE memories SET compartment_id=? WHERE id='m'").run(compartment);
	const insert = db.prepare(
		"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,agent_id,compartment_id,created_at,chunk_text) VALUES(?,?,?,3,'memory',?,'default',?,'now','identical chunk')",
	);
	insert.run("hidden-vector", "same-vector", new Uint8Array(12), "m", compartment);
	insert.run("visible-vector", "same-vector", new Uint8Array(12), "visible", null);
	expect(
		db
			.prepare("SELECT source_id,compartment_id FROM embeddings WHERE content_hash='same-vector' ORDER BY source_id")
			.all(),
	).toEqual([
		{ source_id: "m", compartment_id: compartment },
		{ source_id: "visible", compartment_id: null },
	]);
	db.prepare("UPDATE memories SET content_hash='edit-target' WHERE id='m'").run();
	expect(
		txModifyMemory(db, {
			memoryId: "visible",
			patch: { content: "private secret", contentHash: "edit-target" },
			reason: "edit",
			changedBy: "alice",
			changedAt: "now",
			ctx: { readScope: "internal", author: { userId: "alice", credential: "session:alice" } },
		}),
	).toMatchObject({ status: "updated" });
	db.close();
});

test("A14 pending jobs label new evidence before assignments are materialized", () => {
	const db = currentClassificationFixture();
	db.exec("INSERT INTO classifications(id,name) VALUES('cls_pending','Pending')");
	db.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES('pending-job','classify','pending',?)").run(
		JSON.stringify({ id: "cls_pending", target: { kind: "session", id: "pending-session", agentId: "default" } }),
	);
	db.transaction(() =>
		txIngestEnvelope(db, {
			author: { userId: "alice", credential: "session:alice" },
			id: "pending-memory",
			content: "pendingclassified",
			contentHash: "pending-hash",
			who: "alice",
			why: null,
			project: WriteProject.fromSource(null),
			importance: 0.5,
			type: "fact",
			tags: null,
			pinned: 0,
			sourceType: "user",
			sourceId: null,
			sessionKey: "pending-session",
			agentId: "default",
			createdAt: new Date().toISOString(),
		}),
	)();
	expect(
		db
			.prepare(
				"SELECT cm.classification_id FROM memories m JOIN compartment_members cm ON cm.compartment_id=m.compartment_id WHERE m.id='pending-memory'",
			)
			.all(),
	).toEqual([{ classification_id: "cls_pending" }]);
	expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'pendingclassified'").get()).toEqual({
		n: 0,
	});
	db.close();
});

test("canonical memory ingestion inherits a session assignment before publication", () => {
	const db = currentClassificationFixture();
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_session','Session'); INSERT INTO classification_assignments VALUES('session','s','default','cls_session','carol','now')",
	);
	db.transaction(() =>
		txIngestEnvelope(db, {
			author: { userId: "alice", credential: "session:alice" },
			id: "session-memory",
			content: "sessionsecret",
			contentHash: "sessionhash",
			who: "alice",
			why: null,
			project: WriteProject.fromSource(null),
			importance: 0.5,
			type: "fact",
			tags: null,
			pinned: 0,
			sourceType: "user",
			sourceId: null,
			sessionKey: "s",
			agentId: "default",
			createdAt: new Date().toISOString(),
		}),
	)();
	expect(db.prepare("SELECT compartment_id,author_user_id FROM memories WHERE id='session-memory'").get()).toEqual({
		compartment_id: expect.any(Number),
		author_user_id: "alice",
	});
	expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'sessionsecret'").get()).toEqual({
		n: 0,
	});
	db.close();
});

test("modifying a classified memory labels the replacement embedding before its guard", () => {
	const db = assigned();
	const compartment = shards.compartmentForWrite(db, { agentId: "default", memoryId: "m" });
	db.prepare("UPDATE memories SET compartment_id=? WHERE id='m'").run(compartment);
	expect(
		txModifyMemory(db, {
			ctx: { readScope: "internal", author: { userId: "alice", credential: "session:alice" } },
			memoryId: "m",
			patch: { content: "updated secret", contentHash: "updated-hash" },
			reason: "edit",
			changedBy: "alice",
			changedAt: "now",
			embeddingVector: [1, 0, 0],
		}),
	).toMatchObject({ status: "updated" });
	expect(db.prepare("SELECT agent_id,compartment_id FROM embeddings WHERE source_id='m'").get()).toEqual({
		agent_id: "default",
		compartment_id: compartment,
	});
	db.close();
});

test("pending assignment guards reject evidence and child writes that forget compartments", () => {
	const db = assigned();
	expect(() =>
		db
			.prepare(
				"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('forgot','secret','default','now','now')",
			)
			.run(),
	).toThrow("compartment_required");
	expect(() => db.prepare("UPDATE memories SET source_id='forgot label' WHERE id='m'").run()).toThrow(
		"compartment_required",
	);
	expect(() =>
		db.prepare("INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES('hint','m','default','secret')").run(),
	).toThrow("compartment_required");
	db.close();
});
test("write helper unions pending scope assignments and parent labels before indexing", () => {
	const db = assigned();
	expect(typeof shards.compartmentForWrite).toBe("function");
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_session','Session'),('cls_source','Source'),('cls_memory','Memory'),('cls_parent','Parent');INSERT INTO classification_assignments VALUES('session','s','default','cls_session','carol','now'),('source','src','default','cls_source','carol','now'),('memory','new','default','cls_memory','carol','now')",
	);
	db.transaction(() => {
		const parent = shards.compartmentFor(db, ["cls_parent"]);
		const c = shards.compartmentForWrite(db, {
			agentId: "default",
			sessionKey: "s",
			sourceId: "src",
			memoryId: "new",
			parentCompartment: parent,
		});
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,source_id,compartment_id,created_at,updated_at) VALUES('new','hidden','default','src',?,'now','now')",
		).run(c);
		expect(
			db
				.prepare("SELECT classification_id FROM compartment_members WHERE compartment_id=? ORDER BY classification_id")
				.all(c),
		).toEqual(
			["cls_hr", "cls_memory", "cls_parent", "cls_session", "cls_source"].map((classification_id) => ({
				classification_id,
			})),
		);
		expect(shards.compartmentForWrite(db, { agentId: "default", memoryId: "new" })).toBe(c);
	})();
	expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'hidden'").get()).toEqual({ n: 0 });
	db.close();
});
test("compaction summaries inherit their session classification on insert and repeated upsert", () => {
	const db = assigned();
	for (const summaryId of ["summary-one", "summary-two"])
		db.transaction(() =>
			domainParentCall(
				db,
				"memory.commitCompaction",
				{
					requestId: summaryId,
					now: "2026-11-25T00:00:00.000Z",
					deadlineMs: 5000,
					actor: { kind: "principal", principal: { kind: "local" } },
					target: {
						kind: "agent",
						scope: { agentId: "default", sessionKey: "session", project: null, compartmentId: null },
					},
				},
				{
					input: {
						summaryId,
						harness: "test",
						summary: "hidden summary",
						author: { userId: null, credential: "local" },
					},
				},
			),
		)();
	expect(db.prepare("SELECT count(*) n FROM session_summaries WHERE compartment_id IS NOT NULL").get()).toEqual({
		n: 1,
	});
	expect(
		db.prepare("SELECT count(*) n FROM memories WHERE id LIKE 'summary-%' AND compartment_id IS NOT NULL").get(),
	).toEqual({ n: 2 });
	expect(
		db
			.prepare(
				"SELECT count(*) n FROM evidence_citations WHERE derived_kind='memory' AND derived_id LIKE 'summary-%' AND evidence_kind='summary'",
			)
			.get(),
	).toEqual({ n: 2 });
	expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'summary'").get()).toEqual({ n: 0 });
	db.close();
});

test("canonical memory ingestion inherits an already classified agent", () => {
	const db = assigned();
	db.transaction(() =>
		txIngestEnvelope(db, {
			author: { userId: null, credential: "system" },
			id: "ingested",
			content: "new secret",
			contentHash: "new-hash",
			who: "test",
			why: null,
			project: WriteProject.fromSource(null),
			importance: 0.5,
			type: "fact",
			tags: null,
			pinned: 0,
			sourceType: "user",
			sourceId: null,
			agentId: "default",
			createdAt: new Date().toISOString(),
		}),
	)();
	expect(db.prepare("SELECT compartment_id FROM memories WHERE id='ingested'").get()).toMatchObject({
		compartment_id: expect.any(Number),
	});
	db.close();
});
test("live transcripts inherit classified agents before their FTS triggers execute", () => {
	const db = assigned();
	db.transaction(() =>
		writeSessionTranscriptRow(db, {
			sessionKey: "live",
			transcript: "new secret",
			harness: "test",
			project: null,
			agentId: "default",
			capturedAt: "now",
		}),
	)();
	const [live] = storedTranscripts(db, "session_key='live'");
	expect(live).toMatchObject({ content: "new secret", turn_storage: 1, compartment_id: expect.any(Number) });
	if (!live) throw new Error("missing live transcript");
	indexTranscripts(db);
	assertTranscriptInShard(db, live, "secret");
	expect(transcriptPlaces(db, "secret", (compartment) => compartment === live.compartment_id)).toEqual([]);
	db.close();
});
test("scope guards seek complete assignment keys instead of scanning an agent", () => {
	const db = classificationFixture();
	const plan = db.prepare("EXPLAIN UPDATE memories SET source_id='other' WHERE id='m'").all();
	expect(plan.some((row) => row.opcode === "SeekGE" && row.p4 === "3")).toBe(true);
	db.close();
});
test("NULL-agent embeddings cannot bypass their parent memory compartment", () => {
	const db = assigned();
	const c = shards.compartmentForWrite(db, { agentId: "default", memoryId: "m" });
	db.prepare("UPDATE memories SET compartment_id=? WHERE id='m'").run(c);
	const insert = db.prepare(
		"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) VALUES('legacy','legacy',X'0000803f0000000000000000',3,'memory','m','secret','now',NULL,?)",
	);
	expect(() => insert.run(null)).toThrow("compartment_required");
	insert.run(c);
	shards.inheritEmbeddingCompartment(db, "embeddings", "legacy");
	expect(db.prepare("SELECT agent_id,compartment_id FROM embeddings WHERE id='legacy'").get()).toEqual({
		agent_id: "default",
		compartment_id: c,
	});
	db.close();
});
test("source artifact upserts inherit classified agents before their FTS triggers execute", () => {
	const db = assigned();
	db.transaction(() =>
		upsertMemoryArtifactInTx(db, {
			agentId: "default",
			sourcePath: "notes/private",
			sourceSha256: "hash",
			sourceKind: "source",
			sessionId: "source",
			sessionKey: null,
			sessionToken: "token",
			project: null,
			harness: null,
			capturedAt: "now",
			startedAt: null,
			endedAt: null,
			manifestPath: null,
			sourceNodeId: null,
			memorySentence: null,
			memorySentenceQuality: null,
			content: "new secret",
			updatedAt: "now",
			sourceMtimeMs: null,
			sourceId: "src",
			sourceRoot: null,
			sourceExternalId: null,
			sourceParentPath: null,
			sourceMetaJson: null,
		}),
	)();
	expect(
		db.prepare("SELECT compartment_id FROM memory_artifacts WHERE source_path='notes/private'").get(),
	).toMatchObject({ compartment_id: expect.any(Number) });
	expect(
		db.prepare("SELECT count(*) n FROM memory_artifacts_fts WHERE memory_artifacts_fts MATCH 'secret'").get(),
	).toEqual({ n: 0 });
	db.close();
});

test("transcript imports inherit source assignments and retain the admitted author", () => {
	const db = currentClassificationFixture();
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_source','Source'); INSERT INTO classification_assignments VALUES('source','src','default','cls_source','carol','now')",
	);
	const commit = {
		author: { userId: "alice", credential: "session:alice" },
		recordId: "record",
		sourceId: "src",
		sourceRecordId: "record",
		agentId: "default",
		harness: "test",
		project: null,
		sessionKey: "imported",
		capturedAt: "2026-11-25T00:00:00.000Z",
		messages: [{ role: "user", content: "importsecret" }] as const,
		contentHash: "hash",
		sourceMetaJson: null,
		sourcePath: null,
		externalIdentity: "external",
		canonicalId: "canonical",
		canonicalKey: "imported",
	};
	expect(db.transaction(() => commitCompletedTranscriptBatchInTx(db, [commit]))()).toMatchObject([
		{ outcome: "imported" },
	]);
	const row = db
		.prepare("SELECT compartment_id,speaker_user_id FROM session_transcripts WHERE session_key='imported'")
		.get();
	expect(row).toEqual({ compartment_id: expect.any(Number), speaker_user_id: "alice" });
	const [imported] = storedTranscripts(db, "session_key='imported'");
	if (!imported) throw new Error("missing imported transcript");
	indexTranscripts(db);
	assertTranscriptInShard(db, imported, "importsecret");
	expect(transcriptPlaces(db, "importsecret", (compartment) => compartment === imported.compartment_id)).toEqual([]);
	db.close();
});

test("A18 classification apply and unapply finish with equal evidence intact", () => {
	const db = currentClassificationFixture();
	db.exec("INSERT INTO classifications(id,name) VALUES('cls_equal','Equal')");
	const compartment = shards.compartmentFor(db, ["cls_equal"]);
	db.prepare(
		"UPDATE memories SET content_hash='equal-hash',idempotency_key='equal-key',compartment_id=? WHERE id='m'",
	).run(compartment);
	db.exec(
		"INSERT INTO memories(id,content,content_hash,idempotency_key,agent_id,created_at,updated_at) VALUES('equal-public','private secret','equal-hash','equal-key','default','now','now')",
	);
	for (const remove of [false, true]) {
		const value = executeClassification(db, {
			op: "enqueue",
			id: "cls_equal",
			remove,
			target: { kind: "agent", id: "default", agentId: "default" },
			actor: {
				userId: "carol",
				local: false,
				compliance: true,
				groupIds: [],
				boundAgentId: null,
				allowedProjects: null,
				credential: "session:test",
			},
		});
		if (typeof value !== "object" || value === null || !("jobId" in value) || typeof value.jobId !== "string")
			throw new Error("job missing");
		for (
			let step = 0;
			step < 20 && db.prepare("SELECT status FROM org_jobs WHERE id=?").get(value.jobId)?.status !== "complete";
			step++
		)
			executeClassification(db, { op: "execute", jobId: value.jobId });
		expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(value.jobId)).toEqual({ status: "complete" });
		expect(
			db
				.prepare(
					"SELECT count(*) n FROM memories WHERE content_hash='equal-hash' AND is_deleted=0 AND compartment_id IS ?",
				)
				.get(remove ? null : compartment),
		).toEqual({ n: 2 });
	}
	db.close();
});

test("A18 nonunique embedding stores preserve equal rows for the same parent", () => {
	const db = classificationFixture();
	writeMigration(db);
	for (const table of ["embeddings", "embeddings_staging"]) {
		for (const id of ["first", "second"])
			db.prepare(
				`INSERT INTO ${table}(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES(?,'equal-vector',?,3,'memory','m','equal','now','default')`,
			).run(id, new Uint8Array(12));
	}
	writeMigration(db);
	for (const table of ["embeddings", "embeddings_staging"])
		expect(db.prepare(`SELECT count(*) n FROM ${table} WHERE source_id='m'`).get()).toEqual({ n: 2 });
	db.close();
});

test("at-rest narrowing supersede repair resumes from its marker and never starts in local mode", async () => {
	const db = currentClassificationFixture();
	try {
		const recover = () => executeClassification(db, { op: "recover" });
		db.exec("UPDATE organization SET claimed_at=NULL WHERE id=1");
		expect(recover()).toEqual({ jobs: [], nextCursor: null });
		expect(db.prepare("SELECT COUNT(*) AS n FROM org_jobs WHERE kind='supersede-audience-repair'").get()).toEqual({
			n: 0,
		});
		db.exec(
			"UPDATE organization SET claimed_at='now' WHERE id=1;INSERT INTO classifications(id,name) VALUES('cls_repair','Repair')",
		);
		const compartment = shards.compartmentFor(db, ["cls_repair"]);
		const insert = db.prepare(
			"INSERT INTO memories(rowid,id,content,agent_id,visibility,project,compartment_id,superseded_by,superseded_reason,created_at,updated_at) VALUES(?,?,?,'default','private','atlas',?,?,?,'now','now')",
		);
		insert.run(4000, "hidden", "Hidden superseder", compartment, null, null);
		insert.run(4005, "early", "Early predecessor", null, "hidden", "pre-upgrade");
		insert.run(9000, "late", "Late predecessor", null, "hidden", "pre-upgrade");
		insert.run(9001, "covered", "Covered predecessor", compartment, "hidden", "same audience");
		expect(recover()).toEqual({ jobs: ["job_supersede_audience_repair"], nextCursor: null });
		db.prepare("UPDATE org_jobs SET progress_json=? WHERE id='job_supersede_audience_repair'").run(
			JSON.stringify({ rowid: 6000 }),
		);
		await executeClassificationJob("job_supersede_audience_repair", null, fixtureCall(db));
		expect(
			db
				.prepare(
					"SELECT id,superseded_by,superseded_reason FROM memories WHERE id IN ('early','late','covered') ORDER BY rowid",
				)
				.all(),
		).toEqual([
			{ id: "early", superseded_by: "hidden", superseded_reason: "pre-upgrade" },
			{ id: "late", superseded_by: null, superseded_reason: null },
			{ id: "covered", superseded_by: "hidden", superseded_reason: "same audience" },
		]);
		const records = db
			.prepare("SELECT id,event,reason,metadata,compartment_id FROM memory_history WHERE memory_id='hidden'")
			.all();
		expect(records).toEqual([
			{
				id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
				event: "supersede_detached",
				reason: "repair",
				metadata: JSON.stringify({ supersedes: "late", supersededAt: null, supersededReason: "pre-upgrade" }),
				compartment_id: compartment,
			},
		]);
		expect(
			JSON.parse(
				String(
					db
						.prepare(
							"SELECT progress_json FROM org_jobs WHERE id='job_supersede_audience_repair' AND status='complete'",
						)
						.get()?.progress_json,
				),
			),
		).toEqual({ rowid: 9072 });
		expect(recover()).toEqual({ jobs: [], nextCursor: null });
	} finally {
		db.close();
	}
});

const supersedeActor = {
	userId: "carol",
	local: false,
	compliance: true,
	groupIds: [],
	boundAgentId: null,
	allowedProjects: null,
	credential: "session:test",
};
function supersedeFixture() {
	const db = currentClassificationFixture();
	db.exec(
		"UPDATE organization SET claimed_at='now' WHERE id=1;INSERT INTO classifications(id,name) VALUES('cls_flight','Flight'),('cls_later','Later')",
	);
	return db;
}
function insertMemory(db: ReturnType<typeof supersedeFixture>, id: string, supersededBy: string | null = null) {
	db.prepare(
		"INSERT INTO memories(id,content,agent_id,author_user_id,superseded_by,superseded_at,superseded_reason,created_at,updated_at) VALUES(?,?,'default','carol',?,?,?,'now','now')",
	).run(id, `${id} content`, supersededBy, supersededBy ? "then" : null, supersededBy ? "newer evidence" : null);
}
function enqueueClassification(db: ReturnType<typeof supersedeFixture>, memoryId: string, id: string, remove = false) {
	const value = executeClassification(db, {
		op: "enqueue",
		id,
		remove,
		target: { kind: "memory", id: memoryId, agentId: "default" },
		actor: supersedeActor,
	});
	if (typeof value !== "object" || value === null || !("jobId" in value) || typeof value.jobId !== "string")
		throw new Error("job missing");
	return value.jobId;
}
function runClassification(db: ReturnType<typeof supersedeFixture>, jobId: string, until: string) {
	for (
		let step = 0;
		step < 20 && db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)?.status !== until;
		step++
	)
		executeClassification(db, { op: "execute", jobId });
	expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: until });
}
function attemptSupersede(db: ReturnType<typeof supersedeFixture>, memoryId: string, supersededBy: string) {
	return db.transaction(() =>
		txSupersedeMemory(db, {
			memoryId,
			supersededBy,
			reason: "alice replacement",
			changedBy: "alice",
			changedAt: new Date().toISOString(),
			ctx: { readScope: "internal", author: { userId: "alice", credential: "session:alice" } },
		}),
	)();
}
function link(db: ReturnType<typeof supersedeFixture>, id: string) {
	return db.prepare("SELECT superseded_by,superseded_reason FROM memories WHERE id=?").get(id);
}
function supersedeEvents(db: ReturnType<typeof supersedeFixture>, memoryId: string) {
	return db
		.prepare(
			"SELECT event,reason,json_extract(metadata,'$.supersedes') AS supersedes FROM memory_history WHERE memory_id=? AND event LIKE 'supersede_%' ORDER BY rowid",
		)
		.all(memoryId);
}
function detachDuringFlight(db: ReturnType<typeof supersedeFixture>) {
	insertMemory(db, "flight-successor");
	insertMemory(db, "flight-predecessor", "flight-successor");
	const jobId = enqueueClassification(db, "flight-successor", "cls_flight");
	expect(db.prepare("SELECT kind,status FROM org_jobs WHERE id=?").get(jobId)).toEqual({
		kind: "classify",
		status: "pending",
	});
	expect(attemptSupersede(db, "flight-predecessor", "missing-replacement")).toMatchObject({
		status: "target_not_found",
	});
	expect(link(db, "flight-predecessor")).toEqual({ superseded_by: null, superseded_reason: null });
	expect(supersedeEvents(db, "flight-successor")).toEqual([
		{ event: "supersede_detached", reason: "supersede", supersedes: "flight-predecessor" },
	]);
	return jobId;
}
function expectFlightRestored(db: ReturnType<typeof supersedeFixture>, reason: string) {
	expect(link(db, "flight-predecessor")).toEqual({
		superseded_by: "flight-successor",
		superseded_reason: "newer evidence",
	});
	expect(supersedeEvents(db, "flight-successor")).toEqual([
		{ event: "supersede_detached", reason: "supersede", supersedes: "flight-predecessor" },
		{ event: "supersede_restored", reason, supersedes: "flight-predecessor" },
	]);
}

test("cancelling a pending classification restores a link supersede detached during its window", () => {
	const db = supersedeFixture();
	try {
		const jobId = detachDuringFlight(db);
		expect(executeClassification(db, { op: "cancel", actor: supersedeActor, jobId })).toEqual({
			jobId,
			status: "running",
		});
		expectFlightRestored(db, "classification_cancelled");
		runClassification(db, jobId, "cancelled");
		expectFlightRestored(db, "classification_cancelled");
	} finally {
		db.close();
	}
});

test("a pending classification that fails admission restores a link detached during its window", () => {
	const db = supersedeFixture();
	try {
		const jobId = detachDuringFlight(db);
		db.exec("UPDATE classifications SET archived_at='now' WHERE id='cls_flight'");
		expect(() => executeClassification(db, { op: "execute", jobId })).toThrow("archived_classification");
		expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: "failed" });
		expectFlightRestored(db, "classification_failed");
	} finally {
		db.close();
	}
});

test("reversing a started classification before it publishes restores a link detached during its window", () => {
	const db = supersedeFixture();
	try {
		const jobId = detachDuringFlight(db);
		db.exec(
			"INSERT INTO classification_assignments VALUES('memory','flight-successor','default','cls_flight','carol','now')",
		);
		db.prepare(
			"UPDATE org_jobs SET status='running',started_at='now',progress_json=?,params_json=json_set(params_json,'$.previousAssignment',json('false')) WHERE id=?",
		).run(JSON.stringify({ table: 0, rowid: 0, updated: 0 }), jobId);
		expect(link(db, "flight-predecessor")).toEqual({ superseded_by: null, superseded_reason: null });
		const cancelled = executeClassification(db, { op: "cancel", actor: supersedeActor, jobId });
		expect(cancelled).toEqual({ jobId, status: "running" });
		runClassification(db, jobId, "cancelled");
		expect(db.prepare("SELECT compartment_id FROM memories WHERE id='flight-successor'").get()).toEqual({
			compartment_id: null,
		});
		expectFlightRestored(db, "classification_cancelled");
	} finally {
		db.close();
	}
});

test("several detached successors of one predecessor end with the newest live successor", () => {
	setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
	let next = 99_999_999;
	const uuid = spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
		next--;
		return `${String(next).padStart(8, "0")}-0000-4000-8000-000000000000`;
	});
	const db = supersedeFixture();
	try {
		insertMemory(db, "fork-first");
		insertMemory(db, "fork-second");
		insertMemory(db, "fork-predecessor", "fork-first");
		runClassification(db, enqueueClassification(db, "fork-first", "cls_flight"), "complete");
		expect(link(db, "fork-predecessor")).toEqual({ superseded_by: null, superseded_reason: null });
		expect(attemptSupersede(db, "fork-predecessor", "fork-second")).toMatchObject({ status: "superseded" });
		runClassification(db, enqueueClassification(db, "fork-second", "cls_later"), "complete");
		expect(link(db, "fork-predecessor")).toEqual({ superseded_by: null, superseded_reason: null });
		runClassification(db, enqueueClassification(db, "fork-first", "cls_flight", true), "complete");
		expect(link(db, "fork-predecessor")).toEqual({ superseded_by: null, superseded_reason: null });
		expect(supersedeEvents(db, "fork-first")).toEqual([
			{ event: "supersede_detached", reason: "classification", supersedes: "fork-predecessor" },
		]);
		runClassification(db, enqueueClassification(db, "fork-second", "cls_later", true), "complete");
		expect(link(db, "fork-predecessor")).toEqual({
			superseded_by: "fork-second",
			superseded_reason: "alice replacement",
		});
		expect(supersedeEvents(db, "fork-second")).toEqual([
			{ event: "supersede_detached", reason: "classification", supersedes: "fork-predecessor" },
			{ event: "supersede_restored", reason: "classification", supersedes: "fork-predecessor" },
		]);
		expect(supersedeEvents(db, "fork-first")).toEqual([
			{ event: "supersede_detached", reason: "classification", supersedes: "fork-predecessor" },
		]);
	} finally {
		db.close();
		uuid.mockRestore();
		setSystemTime();
	}
});

test("a purged earlier detach record does not block detaching the predecessor again", () => {
	const db = supersedeFixture();
	try {
		insertMemory(db, "purge-first");
		insertMemory(db, "purge-second");
		insertMemory(db, "purge-third");
		insertMemory(db, "purge-predecessor", "purge-first");
		runClassification(db, enqueueClassification(db, "purge-first", "cls_flight"), "complete");
		expect(attemptSupersede(db, "purge-predecessor", "purge-second")).toMatchObject({ status: "superseded" });
		runClassification(db, enqueueClassification(db, "purge-second", "cls_later"), "complete");
		db.prepare("DELETE FROM memory_history WHERE memory_id='purge-first'").run();
		expect(attemptSupersede(db, "purge-predecessor", "purge-third")).toMatchObject({ status: "superseded" });
		runClassification(db, enqueueClassification(db, "purge-third", "cls_later"), "complete");
		expect(link(db, "purge-predecessor")).toEqual({ superseded_by: null, superseded_reason: null });
		expect(supersedeEvents(db, "purge-third")).toEqual([
			{ event: "supersede_detached", reason: "classification", supersedes: "purge-predecessor" },
		]);
		runClassification(db, enqueueClassification(db, "purge-third", "cls_later", true), "complete");
		expect(link(db, "purge-predecessor")).toEqual({
			superseded_by: "purge-third",
			superseded_reason: "alice replacement",
		});
	} finally {
		db.close();
	}
});

test("supersede audience records carry opaque ids that reveal no other successor", () => {
	const db = supersedeFixture();
	try {
		insertMemory(db, "opaque-first");
		insertMemory(db, "opaque-second");
		insertMemory(db, "opaque-predecessor", "opaque-first");
		runClassification(db, enqueueClassification(db, "opaque-first", "cls_flight"), "complete");
		expect(attemptSupersede(db, "opaque-predecessor", "opaque-second")).toMatchObject({ status: "superseded" });
		runClassification(db, enqueueClassification(db, "opaque-second", "cls_later"), "complete");
		runClassification(db, enqueueClassification(db, "opaque-second", "cls_later", true), "complete");
		const records = db
			.prepare(
				"SELECT id,event,metadata FROM memory_history WHERE event IN ('supersede_detached','supersede_restored') ORDER BY rowid",
			)
			.all();
		expect(records.map((row) => row.event)).toEqual(["supersede_detached", "supersede_detached", "supersede_restored"]);
		const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
		for (const row of records) {
			expect(String(row.id)).toMatch(uuid);
			for (const value of Object.values(JSON.parse(String(row.metadata))))
				if (typeof value === "string" && value !== "opaque-predecessor") expect(value).not.toMatch(/:\d+$/);
		}
	} finally {
		db.close();
	}
});

test("a classification that fails while fencing its target re-arms the narrowing supersede repair", async () => {
	const db = supersedeFixture();
	try {
		insertMemory(db, "fenced-successor");
		insertMemory(db, "fenced-predecessor");
		const run = async (jobId: string) => executeClassificationJob(jobId, null, fixtureCall(db));
		expect(executeClassification(db, { op: "recover" })).toEqual({
			jobs: ["job_supersede_audience_repair"],
			nextCursor: null,
		});
		await run("job_supersede_audience_repair");
		const jobId = enqueueClassification(db, "fenced-successor", "cls_flight");
		db.exec(
			"INSERT INTO classification_assignments VALUES('memory','fenced-successor','default','cls_flight','carol','now')",
		);
		db.prepare(
			"UPDATE org_jobs SET status='running',started_at='now',progress_json=?,params_json=json_set(params_json,'$.previousAssignment',json('false')) WHERE id=?",
		).run(JSON.stringify({ table: 0, rowid: 0, updated: 0 }), jobId);
		db.prepare(
			"UPDATE memories SET superseded_by='fenced-successor',superseded_reason='at rest' WHERE id='fenced-predecessor'",
		).run();
		for (let failure = 0; failure < 5; failure++)
			executeClassification(db, { op: "record-error", jobId, error: "publish_failed" });
		expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: "failed" });
		expect(executeClassification(db, { op: "recover" })).toEqual({
			jobs: ["job_supersede_audience_repair"],
			nextCursor: null,
		});
		await run("job_supersede_audience_repair");
		expect(link(db, "fenced-predecessor")).toEqual({ superseded_by: null, superseded_reason: null });
		expect(supersedeEvents(db, "fenced-successor")).toEqual([
			{ event: "supersede_detached", reason: "repair", supersedes: "fenced-predecessor" },
		]);
	} finally {
		db.close();
	}
});

for (const transition of ["cancel", "failed admission"] as const)
	test(`${transition} restores a large detach window in bounded resumable batches without skipping ties`, async () => {
		setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
		const db = supersedeFixture();
		try {
			insertMemory(db, "window-target");
			const jobId = enqueueClassification(db, "window-target", "cls_flight");
			const total = 300;
			const record = db.prepare(
				"INSERT INTO memory_history(id,memory_id,event,changed_by,reason,metadata,created_at,actor_type,agent_id) VALUES(?,?,'supersede_detached','signet:supersede-audience','supersede',?,?,'system','default')",
			);
			for (let index = 0; index < total; index++) {
				insertMemory(db, `window-predecessor-${index}`);
				record.run(
					crypto.randomUUID(),
					"window-target",
					JSON.stringify({
						supersedes: `window-predecessor-${index}`,
						supersededAt: "then",
						supersededReason: "window",
					}),
					new Date().toISOString(),
				);
			}
			const linked = () =>
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM memories WHERE id LIKE 'window-predecessor-%' AND superseded_by IS NOT NULL",
					)
					.get();
			const drive = () => executeClassificationJob(jobId, null, fixtureCall(db));
			if (transition === "cancel")
				expect(executeClassification(db, { op: "cancel", actor: supersedeActor, jobId })).toEqual({
					jobId,
					status: "running",
				});
			else {
				db.exec("UPDATE classifications SET archived_at='now' WHERE id='cls_flight'");
				expect(() => executeClassification(db, { op: "execute", jobId })).toThrow("archived_classification");
			}
			const first = Number(linked()?.n);
			expect(first).toBeGreaterThan(0);
			expect(first).toBeLessThan(total);
			if (transition === "cancel") {
				expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: "running" });
				await drive();
			} else await expect(drive()).rejects.toThrow("job_not_pending");
			expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({
				status: transition === "cancel" ? "cancelled" : "failed",
			});
			expect(linked()).toEqual({ n: total });
			expect(
				db
					.prepare(
						"SELECT COUNT(*) AS n, COUNT(DISTINCT json_extract(metadata,'$.supersedes')) AS predecessors FROM memory_history WHERE event='supersede_restored'",
					)
					.get(),
			).toEqual({ n: total, predecessors: total });
			expect(executeClassification(db, { op: "recover" })).toEqual({
				jobs: ["job_supersede_audience_repair"],
				nextCursor: null,
			});
		} finally {
			db.close();
			setSystemTime();
		}
	});

test("every rowid table keeps an INTEGER PRIMARY KEY or an index so VACUUM keeps resumable cursors", () => {
	const db = supersedeFixture();
	try {
		const tables = db
			.prepare(
				"SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'",
			)
			.all() as { name: string; sql: string }[];
		expect(tables.length).toBeGreaterThan(100);
		const renumberable = tables.filter((table) => {
			if (/WITHOUT\s+ROWID/i.test(table.sql)) return false;
			const key = (db.prepare(`PRAGMA table_info("${table.name}")`).all() as { pk: number; type: string }[]).filter(
				(column) => column.pk > 0,
			);
			const alias = key.length === 1 && /^INTEGER$/i.test(key[0]?.type ?? "");
			return !alias && db.prepare(`PRAGMA index_list("${table.name}")`).all().length === 0;
		});
		expect(renumberable.map((table) => table.name)).toEqual([]);
	} finally {
		db.close();
	}
});

test("a restore resumed across a VACUUM restores every detach record", async () => {
	setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
	const db = supersedeFixture();
	try {
		insertMemory(db, "vacuum-target");
		insertMemory(db, "vacuum-filler-owner");
		const jobId = enqueueClassification(db, "vacuum-target", "cls_flight");
		const total = 300;
		for (let index = 0; index < total; index++) {
			insertMemory(db, `vacuum-filler-${index}`);
			detachRecord(db, "vacuum-filler-owner", `vacuum-filler-${index}`);
			insertMemory(db, `vacuum-predecessor-${index}`);
			detachRecord(db, "vacuum-target", `vacuum-predecessor-${index}`);
		}
		const historyRowids = () =>
			db.prepare("SELECT id,rowid AS position FROM memory_history WHERE memory_id='vacuum-target' ORDER BY id").all();
		expect(executeClassification(db, { op: "cancel", actor: supersedeActor, jobId })).toEqual({
			jobId,
			status: "running",
		});
		const linked = () =>
			Number(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM memories WHERE id LIKE 'vacuum-predecessor-%' AND superseded_by IS NOT NULL",
					)
					.get()?.n,
			);
		const first = linked();
		expect(first).toBeGreaterThan(0);
		expect(first).toBeLessThan(total);
		db.exec("DELETE FROM memory_history WHERE memory_id='vacuum-filler-owner'");
		db.exec("DELETE FROM memories WHERE id LIKE 'vacuum-filler-%'");
		const before = historyRowids();
		db.exec("VACUUM");
		expect(historyRowids()).toEqual(before);
		await executeClassificationJob(jobId, null, fixtureCall(db));
		expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: "cancelled" });
		expect(linked()).toBe(total);
		expect(
			db
				.prepare(
					"SELECT COUNT(DISTINCT json_extract(metadata,'$.supersedes')) AS n FROM memory_history WHERE event='supersede_restored'",
				)
				.get(),
		).toEqual({ n: total });
	} finally {
		db.close();
		setSystemTime();
	}
});

function detachRecord(
	db: ReturnType<typeof supersedeFixture>,
	successor: string,
	predecessor: string,
	agent = "default",
) {
	db.prepare(
		"INSERT INTO memory_history(id,memory_id,event,changed_by,reason,metadata,created_at,actor_type,agent_id) VALUES(?,?,'supersede_detached','signet:supersede-audience','supersede',?,?,'system',?)",
	).run(
		crypto.randomUUID(),
		successor,
		JSON.stringify({ supersedes: predecessor, supersededAt: "then", supersededReason: "window" }),
		new Date().toISOString(),
		agent,
	);
}
async function cancelWorld(foreign: number) {
	setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
	const db = supersedeFixture();
	try {
		insertMemory(db, "scope-target");
		insertMemory(db, "scope-bystander");
		const jobId = enqueueClassification(db, "scope-target", "cls_flight");
		for (const index of [0, 1]) {
			insertMemory(db, `scope-own-${index}`);
			detachRecord(db, "scope-target", `scope-own-${index}`);
		}
		insertMemory(db, "scope-sibling");
		detachRecord(db, "scope-bystander", "scope-sibling");
		const other = db.prepare(
			"INSERT INTO memories(id,content,agent_id,author_user_id,created_at,updated_at) VALUES(?,'foreign','other','carol','now','now')",
		);
		for (let index = 0; index < foreign; index++) {
			other.run(`foreign-successor-${index}`);
			other.run(`foreign-predecessor-${index}`);
			detachRecord(db, `foreign-successor-${index}`, `foreign-predecessor-${index}`, "other");
		}
		const cancelled = executeClassification(db, { op: "cancel", actor: supersedeActor, jobId });
		const turns: unknown[] = [];
		await executeClassificationJob(jobId, null, async (command) => {
			const value = await fixtureCall(db)(command);
			if (value.op === "execute") {
				const { status, phase, updated } = value.result;
				turns.push({
					status,
					...(phase ? { phase } : {}),
					...(updated === undefined || updated === null ? {} : { updated }),
				});
			}
			return value;
		});
		return {
			cancelled: { ...Object(cancelled), jobId: "<job>" },
			turns,
			jobs: db.prepare("SELECT kind,status,progress_json,created_by FROM org_jobs ORDER BY kind").all(),
			linked: db.prepare("SELECT id,superseded_by FROM memories WHERE superseded_by IS NOT NULL ORDER BY id").all(),
			restored: db
				.prepare("SELECT agent_id,COUNT(*) AS n FROM memory_history WHERE event='supersede_restored' GROUP BY agent_id")
				.all(),
		};
	} finally {
		db.close();
		setSystemTime();
	}
}

test("a cancel restores only its own agent and target, unaffected by other agents' detach records", async () => {
	const quiet = await cancelWorld(0);
	const busy = await cancelWorld(1000);
	expect(busy).toEqual(quiet);
	expect(quiet.linked).toEqual([
		{ id: "scope-own-0", superseded_by: "scope-target" },
		{ id: "scope-own-1", superseded_by: "scope-target" },
	]);
	expect(quiet.restored).toEqual([{ agent_id: "default", n: 2 }]);
	expect(quiet.turns).toEqual([{ status: "cancelled" }]);
	expect(quiet.jobs.map((job) => job.kind)).toEqual(["classify-cancelling"]);
});

test("a cancel whose restore job failed reports failed until a retried cancel restores every link", async () => {
	setSystemTime(new Date("2026-11-30T12:00:00.000Z"));
	const db = supersedeFixture();
	try {
		insertMemory(db, "retry-target");
		const jobId = enqueueClassification(db, "retry-target", "cls_flight");
		const total = 300;
		for (let index = 0; index < total; index++) {
			insertMemory(db, `retry-predecessor-${index}`);
			detachRecord(db, "retry-target", `retry-predecessor-${index}`);
		}
		const linked = () =>
			Number(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM memories WHERE id LIKE 'retry-predecessor-%' AND superseded_by IS NOT NULL",
					)
					.get()?.n,
			);
		const job = (id: string) => db.prepare("SELECT status,error FROM org_jobs WHERE id=?").get(id);
		expect(executeClassification(db, { op: "cancel", actor: supersedeActor, jobId })).toEqual({
			jobId,
			status: "running",
		});
		const restore = `job_supersede_restore_${jobId}`;
		db.prepare("UPDATE org_jobs SET status='running' WHERE id=?").run(restore);
		for (let attempt = 0; attempt < 5; attempt++)
			executeClassification(db, { op: "record-error", jobId: restore, error: "restore_io_failed" });
		expect(job(restore)).toEqual({ status: "failed", error: "restore_io_failed" });
		const drive = () => executeClassificationJob(jobId, null, fixtureCall(db));
		await expect(drive()).rejects.toThrow("supersede_restore_failed");
		expect(job(jobId)).toEqual({ status: "failed", error: "supersede_restore_failed" });
		expect(linked()).toBeLessThan(total);
		expect(executeClassification(db, { op: "cancel", actor: supersedeActor, jobId })).toEqual({
			jobId,
			status: "running",
		});
		await drive();
		expect(job(jobId)).toEqual({ status: "cancelled", error: null });
		expect(job(restore)).toEqual({ status: "complete", error: null });
		expect(linked()).toBe(total);
	} finally {
		db.close();
		setSystemTime();
	}
});
