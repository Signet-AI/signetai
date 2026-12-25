import { executeClassification, fixtureCall } from "./test-support/native-classification.test";
import * as recovery from "../../db/integrity/startup-recovery";
import { readScopeSql, readVisibilitySchema } from "../../recall/scope/read-scope";
import { expect, test, spyOn } from "bun:test";
import { currentClassificationFixture } from "./test-support/classification-fixture.test";
import { resumeClassificationJobs, executeClassificationJob, type ClassificationCall } from "./classifications";
import type { ClassificationActor } from "./test-support/native-classification.test";
const actor: ClassificationActor = {
	userId: "carol",
	local: false,
	groupIds: [],
	compliance: true,
	boundAgentId: null,
	allowedProjects: null,
	credential: "session:test",
};
function job(db: ReturnType<typeof currentClassificationFixture>, kind: "agent" | "memory") {
	const value = executeClassification(db, {
		op: "enqueue",
		actor,
		id: "cls_hr",
		target: { kind, id: kind === "agent" ? "default" : "m", agentId: "default" },
		remove: false,
	});
	if (typeof value !== "object" || value === null || !("jobId" in value) || typeof value.jobId !== "string")
		throw new Error("missing job");
	return value.jobId;
}
test("five consecutive batch failures are terminal, audited, and release the agent queue", async () => {
	const db = currentClassificationFixture();
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_hr','HR');WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<2011) INSERT INTO memories(id,content,agent_id,created_at,updated_at) SELECT 'batch-'||printf('%06d',x),'secret','default','now','now' FROM n",
	);
	const first = job(db, "agent");
	executeClassification(db, { op: "execute", jobId: first });
	const next = job(db, "memory");
	db.exec(
		"CREATE TRIGGER fail_batch BEFORE UPDATE OF compartment_id ON memories WHEN new.id=(SELECT id FROM memories WHERE compartment_id IS NULL ORDER BY rowid LIMIT 1) BEGIN SELECT RAISE(ABORT,'broken batch');END",
	);
	let failures = 0;
	const request: ClassificationCall = async (command) => {
		if (command.op === "classification.mutate" && command.payload.op === "execute" && command.payload.jobId === first)
			failures++;
		return fixtureCall(db)(command);
	};
	await expect(executeClassificationJob(first, null, request)).rejects.toThrow("broken batch");
	expect(failures).toBe(5);
	expect(db.prepare("SELECT status,error FROM org_jobs WHERE id=?").get(first)).toEqual({
		status: "failed",
		error: "broken batch",
	});
	expect(db.prepare("SELECT outcome FROM audit_events WHERE action='classification.failed'").all()).toEqual([
		{ outcome: "failed" },
	]);
	expect(db.prepare("SELECT json_extract(progress_json,'$.failures') n FROM org_jobs WHERE id=?").get(first)).toEqual({
		n: 5,
	});
	const scope = {
		reach: { kind: "all" as const },
		projects: null,
		...readVisibilitySchema.parse(
			executeClassification(db, { op: "visibility", subject: { userId: "bob", local: false, groupIds: [] } }),
		),
	};
	const hidden = readScopeSql("m", scope);
	expect(db.prepare(`SELECT count(*) n FROM memories m WHERE 1=1 ${hidden.sql}`).get(...hidden.args)).toEqual({ n: 0 });
	await executeClassificationJob(next, null, request);
	expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(next)).toEqual({ status: "complete" });
	db.close();
});
test("a recovered job's audience repair follow-up runs after its fifth failure", async () => {
	const db = currentClassificationFixture();
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_hr','HR');WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<2011) INSERT INTO memories(id,content,agent_id,created_at,updated_at) SELECT 'batch-'||printf('%06d',x),'secret','default','now','now' FROM n",
	);
	const first = job(db, "agent");
	executeClassification(db, { op: "execute", jobId: first });
	db.exec(
		"CREATE TRIGGER fail_batch BEFORE UPDATE OF compartment_id ON memories WHEN new.id=(SELECT id FROM memories WHERE compartment_id IS NULL ORDER BY rowid LIMIT 1) BEGIN SELECT RAISE(ABORT,'broken batch');END",
	);
	await expect(executeClassificationJob(first, "default", fixtureCall(db))).rejects.toThrow("broken batch");
	expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(first)).toEqual({ status: "failed" });
	expect(db.prepare("SELECT status,error FROM org_jobs WHERE id='job_supersede_audience_repair'").get()).toEqual({
		status: "complete",
		error: null,
	});
	db.close();
});
test("a failed follow-up is reported, not dropped", async () => {
	const principals: unknown[] = [];
	await expect(
		executeClassificationJob("broken", "default", async (command) => {
			if (command.op !== "classification.mutate") throw new Error("unexpected operation");
			const request = command.payload;
			if (request.op === "execute") {
				principals.push(request.principal);
				throw new Error(request.jobId === "broken" ? "broken batch" : "repair failed");
			}
			if (request.op === "record-error")
				return {
					op: "record-error",
					result: { status: "failed", failures: 5, followUp: request.jobId === "broken" ? "repair" : null },
				};
			throw new Error("unexpected operation");
		}),
	).rejects.toThrow("repair failed");
	expect(principals).toEqual([{ kind: "systemJob", jobId: "broken", agentId: "default" }, { kind: "local" }]);
});
test("recovery settles a failed job and continues the rest of its page", async () => {
	const completed: string[] = [];
	await expect(
		resumeClassificationJobs({ kind: "local" }, async (command) => {
			if (command.op !== "classification.mutate") throw new Error("unexpected operation");
			const request = command.payload;
			if (request.op === "recover")
				return {
					op: "recover",
					result: {
						jobs: ["broken", "two", "three", "four", "five"].map((jobId) => ({ jobId, agentId: null })),
						nextCursor: null,
					},
				};
			if (request.op === "record-error")
				return { op: "record-error", result: { status: "failed", failures: 5, followUp: null } };
			if (request.op === "execute") {
				if (request.jobId === "broken") throw new Error("broken recovery");
				completed.push(request.jobId);
				return { op: "execute", result: { jobId: request.jobId, status: "complete" } };
			}
			throw new Error("unexpected operation");
		}),
	).resolves.toBeUndefined();
	expect(completed).toEqual(["two", "three", "four", "five"]);
});
test("startup recovery observers consume callback rejections", async () => {
	let observed = false;
	await expect(
		recovery.observeStartupRecoveryCompletion(() => {
			observed = true;
			throw new Error("observer failure");
		}),
	).resolves.toBeUndefined();
	expect(observed).toBe(true);
});
test("pending polling has a finite request budget", async () => {
	const original = setTimeout,
		delays: number[] = [];
	const timer = spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
		delays.push(delay ?? 0);
		return original(callback, 0, ...args);
	});
	let calls = 0;
	try {
		await expect(
			executeClassificationJob("waiting", null, async (command) => {
				if (command.op === "classification.mutate" && command.payload.op === "record-error")
					return { op: "record-error", result: { status: "pending", failures: 0, followUp: null } };
				calls++;
				if (calls > 60) throw new Error("poll budget not enforced");
				return { op: "execute", result: { jobId: "waiting", status: "pending" } };
			}),
		).rejects.toThrow("classification_pending_timeout");
		expect(calls).toBe(60);
		expect(delays[0]).toBe(100);
		expect(Math.max(...delays)).toBe(5000);
	} finally {
		timer.mockRestore();
	}
});
test("pending job polling backs off rather than spinning every fifty milliseconds", async () => {
	const arrivals: number[] = [];
	await executeClassificationJob("waiting", null, async () => {
		arrivals.push(performance.now());
		return { op: "execute", result: { jobId: "waiting", status: arrivals.length < 4 ? "pending" : "complete" } };
	});
	expect(arrivals[1] - arrivals[0]).toBeGreaterThanOrEqual(90);
	expect(arrivals[2] - arrivals[1]).toBeGreaterThanOrEqual(180);
	expect(arrivals[3] - arrivals[2]).toBeGreaterThanOrEqual(360);
});

test("a caller executing a job another executor completed gets job_not_pending", async () => {
	const db = currentClassificationFixture();
	db.exec("INSERT INTO classifications(id,name) VALUES('cls_hr','HR')");
	const jobId = job(db, "memory");
	for (
		let turn = 0;
		turn < 20 && db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)?.status !== "complete";
		turn++
	)
		executeClassification(db, { op: "execute", jobId });
	expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: "complete" });
	await expect(executeClassificationJob(jobId, null, fixtureCall(db))).rejects.toThrow("job_not_pending");
	expect(db.prepare("SELECT status,error FROM org_jobs WHERE id=?").get(jobId)).toEqual({
		status: "complete",
		error: null,
	});
	db.close();
});
