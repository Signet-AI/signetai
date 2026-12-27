import type { Connection as Database } from "@signet/core-binding";
import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { DbOwnerDeadlineError } from "../../db/owner/client";
import { registerClassificationRoutes } from "../../http/routes/classification-routes";
import {
	type ClassificationCall,
	executeClassificationJob,
	mutation,
	rearmClassificationJob,
	startClassificationResumption,
} from "./classifications";
import { currentClassificationFixture } from "./test-support/classification-fixture.test";
import { classificationPrincipal, fixtureCall } from "./test-support/native-classification.test";

function fixture() {
	const db = currentClassificationFixture();
	const carol = classificationPrincipal(db, { userId: "carol", compliance: true });
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_hr','HR');INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('one','evidence','default','now','now'),('two','evidence','default','now','now')",
	);
	const native = fixtureCall(db);
	let lost: string | null = null;
	const call: ClassificationCall = async (command) => {
		const response = await native(command);
		if (command.op === "classification.mutate" && command.payload.op === lost) {
			lost = null;
			throw new DbOwnerDeadlineError("lost-reply");
		}
		return response;
	};
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", {
			kind: "user",
			userId: "carol",
			role: "admin",
			groupIds: [],
			compliance: true,
			permissions: new Set(["classify"]),
			credential: { kind: "session", id: "fixture-carol" },
			sessionId: "fixture-carol",
			deviceId: null,
			harness: null,
			allowedProjects: null,
			boundAgentId: null,
		});
		await next();
	});
	app.onError((_error, c) => c.json({ error: "failed" }, 500));
	registerClassificationRoutes(app, { call });
	const loseReply = (op: string) => {
		lost = op;
	};
	const post = (path: string, body: unknown) =>
		app.request(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	return { db, carol, native, call, loseReply, post };
}

const target = { kind: "agent", id: "default", agentId: "default" } as const;

function job(db: Database): { id: string; status: string } {
	const row = db.prepare("SELECT id,status FROM org_jobs WHERE kind LIKE '%classify%'").get();
	return { id: String(row?.id), status: String(row?.status) };
}

async function reads(call: ClassificationCall): Promise<string> {
	try {
		await call({
			op: "classification.read",
			payload: {
				reader: {
					principal: { kind: "local" },
					requestedReach: { kind: "all" },
					projects: null,
					now: new Date().toISOString(),
				},
				read: { op: "settled", memoryId: null, messages: false },
			},
		});
		return "served";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

async function until(done: () => boolean): Promise<void> {
	for (let poll = 0; poll < 400 && !done(); poll++) await Bun.sleep(5);
}

async function idle(native: ClassificationCall) {
	const resumption = startClassificationResumption(native, 60_000);
	await resumption.recovered;
	return resumption;
}

test("a retry whose reply is lost is driven to completion without a restart", async () => {
	const { db, carol, call, loseReply, post } = fixture();
	const resumption = await idle(call);
	try {
		await call(mutation({ op: "enqueue", principal: carol, id: "cls_hr", target, remove: false }));
		const { id } = job(db);
		db.exec(
			"CREATE TEMP TRIGGER slow_label AFTER UPDATE OF compartment_id ON memories BEGIN SELECT (WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000000) SELECT max(i) FROM n); END; CREATE TEMP TRIGGER fail_label BEFORE UPDATE OF compartment_id ON memories WHEN old.id='two' BEGIN SELECT RAISE(ABORT,'label_failed'); END",
		);
		await expect(executeClassificationJob(id, null, call)).rejects.toThrow("label_failed");
		db.exec("DROP TRIGGER slow_label; DROP TRIGGER fail_label");
		expect(await reads(call)).toBe("classification_failed");

		loseReply("cancel");
		expect((await post(`/api/classifications/jobs/${id}/cancel`, {})).status).toBe(500);

		await until(() => job(db).status === "cancelled");
		expect(job(db).status).toBe("cancelled");
		expect(await reads(call)).toBe("served");
	} finally {
		await resumption.stop();
		db.close();
	}
});

for (const route of ["apply", "remove"] as const)
	test(`an admitted ${route} whose reply is lost is driven without a restart`, async () => {
		const { db, carol, call, loseReply, post } = fixture();
		const resumption = await idle(call);
		try {
			if (route === "remove") {
				await call(mutation({ op: "enqueue", principal: carol, id: "cls_hr", target, remove: false }));
				await executeClassificationJob(job(db).id, null, call);
				db.exec("DELETE FROM org_jobs");
			}
			loseReply("enqueue");
			expect((await post(`/api/classifications/cls_hr/${route}`, { target })).status).toBe(500);

			await until(() => job(db).status === "complete");
			expect(job(db).status).toBe("complete");
			expect(await reads(call)).toBe("served");
		} finally {
			await resumption.stop();
			db.close();
		}
	});

test("the interval picks up a job nothing kicked", async () => {
	const { db, carol, native } = fixture();
	const resumption = startClassificationResumption(native, 10);
	try {
		await resumption.recovered;
		await native(mutation({ op: "enqueue", principal: carol, id: "cls_hr", target, remove: false }));
		await until(() => job(db).status === "complete");
		expect(job(db).status).toBe("complete");
	} finally {
		await resumption.stop();
		db.close();
	}
});

test("one driver owns a job however many callers and sweeps ask for it", async () => {
	const { db, carol, native } = fixture();
	const gate = Promise.withResolvers<void>();
	let jobId = "";
	let inFlight = 0;
	let peak = 0;
	let turns = 0;
	const gated: ClassificationCall = async (command) => {
		if (command.op !== "classification.mutate" || command.payload.op !== "execute" || command.payload.jobId !== jobId)
			return native(command);
		turns++;
		peak = Math.max(peak, ++inFlight);
		await gate.promise;
		try {
			return await native(command);
		} finally {
			inFlight--;
		}
	};
	try {
		await native(mutation({ op: "enqueue", principal: carol, id: "cls_hr", target, remove: false }));
		jobId = job(db).id;
		const resumption = startClassificationResumption(gated, 5);
		const callers = [executeClassificationJob(jobId, null, gated), executeClassificationJob(jobId, "default", gated)];
		await Bun.sleep(40);
		expect(turns).toBe(1);
		gate.resolve();
		await Promise.all([...callers, resumption.recovered]);
		await resumption.stop();
		expect(peak).toBe(1);
		expect(job(db).status).toBe("complete");
	} finally {
		db.close();
	}
});

test("stop ends a backing-off driver without recording the job as failed", async () => {
	const { db, carol, native } = fixture();
	let failures = 0;
	const counted: ClassificationCall = async (command) => {
		if (command.op === "classification.mutate" && command.payload.op === "record-error") failures++;
		return native(command);
	};
	try {
		const resumption = startClassificationResumption(counted, 5);
		await resumption.recovered;
		db.exec(
			"CREATE TEMP TRIGGER fail_label BEFORE UPDATE OF compartment_id ON memories BEGIN SELECT RAISE(ABORT,'label_failed'); END",
		);
		await native(mutation({ op: "enqueue", principal: carol, id: "cls_hr", target, remove: false }));
		await until(() => failures > 0);
		await resumption.stop();
		const stopped = failures;
		await Bun.sleep(400);
		expect(failures).toBe(stopped);
		expect(job(db).status).not.toBe("failed");
	} finally {
		db.close();
	}
});

function seedRecomputes(db: Database, count: number): void {
	const insert = db.prepare(
		`INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES(?,'recompute','running','{"agentId":"default"}','2026-12-01')`,
	);
	for (let index = 0; index < count; index++) insert.run(`job_recompute_${index}`);
}

function heldExecutes(native: ClassificationCall) {
	const gate = Promise.withResolvers<void>();
	const held = { inFlight: 0, peak: 0, release: () => gate.resolve() };
	const call: ClassificationCall = async (command) => {
		if (command.op !== "classification.mutate" || command.payload.op !== "execute") return native(command);
		held.peak = Math.max(held.peak, ++held.inFlight);
		await gate.promise;
		try {
			return await native(command);
		} finally {
			held.inFlight--;
		}
	};
	return { held, call };
}

test("boot recovery, sweeps and route drivers share four turn slots", async () => {
	const { db, native } = fixture();
	const { held, call } = heldExecutes(native);
	seedRecomputes(db, 8);
	try {
		const resumption = startClassificationResumption(call, 5);
		const route = executeClassificationJob("job_recompute_7", null, call);
		await Bun.sleep(60);
		expect(held.peak).toBe(4);
		held.release();
		await Promise.all([route, resumption.recovered]);
		await until(() => job(db).status === "complete");
		await resumption.stop();
		expect(held.peak).toBe(4);
	} finally {
		db.close();
	}
});

test("stop waits for the owner call a driver has in flight", async () => {
	const { db, native } = fixture();
	const { held, call } = heldExecutes(native);
	seedRecomputes(db, 1);
	try {
		const resumption = startClassificationResumption(call, 60_000);
		await until(() => held.inFlight === 1);
		let stopped = false;
		const stopping = resumption.stop().then(() => {
			stopped = true;
		});
		await Bun.sleep(40);
		expect(stopped).toBe(false);
		held.release();
		await stopping;
		expect(held.inFlight).toBe(0);
	} finally {
		db.close();
	}
});

for (const [kind, id, params] of [
	["recompute", "job_stuck", '{"agentId":"default"}'],
	["supersede-audience-repair", "job_supersede_audience_repair", "{}"],
	[
		"supersede-restore",
		"job_stuck",
		'{"since":"2026-12-01","until":"2026-12-09","cause":"classification_failed","target":{"kind":"agent","id":"default","agentId":"default"}}',
	],
] as const)
	test(`a pending ${kind} job that keeps failing stops at the bound and can be retried`, async () => {
		const { db, carol, native } = fixture();
		let turns = 0;
		const broken: ClassificationCall = async (command) => {
			if (command.op !== "classification.mutate" || command.payload.op !== "execute" || command.payload.jobId !== id)
				return native(command);
			turns++;
			throw new Error("boom");
		};
		db.prepare("DELETE FROM org_jobs").run();
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_at) VALUES(?,?,'pending',?,?,'2026-12-01')",
		).run(
			id,
			kind,
			params,
			kind === "recompute" ? null : kind === "supersede-restore" ? '{"cursor":null}' : '{"rowid":0}',
		);
		const state = () => db.prepare("SELECT status,error FROM org_jobs WHERE id=?").get(id);
		try {
			const resumption = startClassificationResumption(broken, 5);
			await until(() => state()?.status === "failed");
			await Bun.sleep(60);
			await resumption.stop();
			expect(state()).toEqual({ status: "failed", error: "boom" });
			expect(turns).toBe(5);
			expect(db.prepare("SELECT COUNT(*) n FROM org_jobs").get()?.n).toBeLessThanOrEqual(2);
			await native(mutation({ op: "cancel", principal: carol, jobId: id }));
			expect(state()?.status).not.toBe("failed");
		} finally {
			db.close();
		}
	});

test("retries of a failing pending job back off", async () => {
	const { db, native } = fixture();
	const attempts: number[] = [];
	const broken: ClassificationCall = async (command) => {
		if (command.op !== "classification.mutate" || command.payload.op !== "execute") return native(command);
		if (command.payload.jobId !== "job_recompute_0") return native(command);
		attempts.push(performance.now());
		throw new Error("boom");
	};
	db.prepare(
		`INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('job_recompute_0','recompute','pending','{"agentId":"default"}','2026-12-01')`,
	).run();
	try {
		const resumption = startClassificationResumption(broken, 40);
		await until(() => attempts.length === 4);
		await resumption.stop();
		expect((attempts[2] ?? 0) - (attempts[1] ?? 0)).toBeGreaterThanOrEqual(75);
		expect((attempts[3] ?? 0) - (attempts[2] ?? 0)).toBeGreaterThanOrEqual(155);
	} finally {
		db.close();
	}
});

test("a queued job's pending timeout is not counted as a failure", async () => {
	const { db, carol, native } = fixture();
	try {
		await native(mutation({ op: "enqueue", principal: carol, id: "cls_hr", target, remove: false }));
		const running = job(db).id;
		db.prepare("UPDATE org_jobs SET status='running',kind='classify' WHERE id=?").run(running);
		await native(mutation({ op: "enqueue", principal: carol, id: "cls_hr", target, remove: false }));
		const queued = String(db.prepare("SELECT id FROM org_jobs WHERE status='pending'").get()?.id);
		for (let attempt = 0; attempt < 6; attempt++)
			await native(
				mutation({
					op: "record-error",
					principal: { kind: "local" },
					jobId: queued,
					error: "classification_pending_timeout",
				}),
			);
		expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(queued)).toEqual({ status: "pending" });
	} finally {
		db.close();
	}
});

test("every driver owner call waits for one of the four slots", async () => {
	const { db, native } = fixture();
	const gate = Promise.withResolvers<void>();
	const held: Promise<void>[] = [];
	const started: string[] = [];
	let inFlight = 0;
	let peak = 0;
	let executes = 0;
	let polls = 0;
	const waiting = "job_recompute_waiting";
	const counted: ClassificationCall = async (command) => {
		if (command.op !== "classification.mutate") return native(command);
		const { op } = command.payload;
		started.push(op);
		peak = Math.max(peak, ++inFlight);
		try {
			if (command.payload.op === "execute" && command.payload.jobId === waiting) {
				if (++polls === 60) {
					for (let index = 0; index < 4; index++)
						held.push(executeClassificationJob(`job_recompute_${index}`, null, counted));
					await until(() => executes === 3);
				}
				return { op: "execute", result: { jobId: waiting, status: "pending" } } as never;
			}
			if (command.payload.op === "execute" && command.payload.jobId.startsWith("job_recompute_")) {
				executes++;
				await gate.promise;
			}
			if (command.payload.op === "record-error")
				return { op: "record-error", result: { status: "pending", failures: 0, followUp: null } } as never;
			return await native(command);
		} finally {
			inFlight--;
		}
	};
	const original = setTimeout;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation((callback, _delay, ...args) =>
		original(callback, 0, ...args),
	);
	try {
		const boot = startClassificationResumption(counted, 60_000);
		await boot.recovered;
		started.length = 0;
		seedRecomputes(db, 4);
		const timedOut = executeClassificationJob(waiting, null, counted).catch((error: unknown) => error);
		await until(() => executes === 4);
		timer.mockRestore();
		const resumption = startClassificationResumption(counted, 5);
		const rearmed = rearmClassificationJob("job_recompute_0", counted);
		await Bun.sleep(40);
		expect(peak).toBe(4);
		expect(started).not.toContain("record-error");
		expect(started).not.toContain("recover");
		expect(started).not.toContain("rearm");
		gate.resolve();
		expect(await timedOut).toEqual(new Error("classification_pending_timeout"));
		await Promise.all([...held, rearmed, resumption.recovered]);
		await resumption.stop();
		await boot.stop();
		expect(polls).toBe(60);
		expect(started).toContain("record-error");
		expect(started).toContain("recover");
		expect(started).toContain("rearm");
		expect(peak).toBe(4);
	} finally {
		timer.mockRestore();
		gate.resolve();
		db.close();
	}
});
