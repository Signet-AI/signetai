import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentClassificationFixture } from "./test-support/classification-fixture.test";
import { classificationPrincipal } from "./test-support/native-classification.test";
import { createDbOwnerClient } from "../../db/owner/client";
import { repairVectorAdmissionThroughOwner } from "../../embeddings/vectors/projection";
import {
	classificationCall,
	classificationRead,
	executeClassificationJob,
	mutation,
	type ClassificationCall,
} from "./classifications";

test("real DB owner commits classifications and exposes terminal durable job state through IPC", async () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-classification-owner-"));
	const dbPath = join(directory, "signet.db");
	const db = currentClassificationFixture();
	db.exec(
		"UPDATE organization SET claimed_at='now',agent_model='single' WHERE id=1; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3] distance_metric=cosine)",
	);
	db.prepare(
		"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,agent_id,chunk_text,created_at) VALUES('v','v',?,3,'memory','m','default','secret','now')",
	).run(new Uint8Array(12));
	const principal = classificationPrincipal(db, { userId: "carol", compliance: true });
	db.prepare("VACUUM INTO ?").run(dbPath);
	db.close();
	const owner = createDbOwnerClient({ dbPath });
	const call: ClassificationCall = (command) => classificationCall(command, owner);
	try {
		await owner.initialize(directory);
		await repairVectorAdmissionThroughOwner(owner);
		const created = await call(
			mutation({
				op: "create",
				principal,
				name: "HR",
				color: null,
				description: null,
				audience: [{ kind: "user", id: "alice" }],
				appliers: [],
			}),
		);
		if (created.op !== "create") throw new Error("invalid owner result");
		const queued = await call(
			mutation({
				op: "enqueue",
				principal,
				id: created.result.id,
				target: { kind: "memory", id: "m", agentId: "default" },
				remove: false,
			}),
		);
		if (queued.op !== "enqueue") throw new Error("invalid owner result");
		const jobId = queued.result.jobId;
		await executeClassificationJob(jobId, "default", call);
		const state = await owner.submit(
			{
				kind: "query",
				statement: {
					sql: "SELECT j.status,m.compartment_id FROM org_jobs j JOIN memories m ON m.id='m' WHERE j.id=?",
					params: [jobId],
					result: "get",
					readonly: true,
				},
			},
			{ operation: "classification.verify", lane: "read", deadlineMs: 5000 },
		).result;
		expect(state).toMatchObject({ status: "complete", compartment_id: expect.any(Number) });
		expect((await call(classificationRead(principal, { op: "readable" }))).result).toEqual([]);
	} finally {
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 30000);
