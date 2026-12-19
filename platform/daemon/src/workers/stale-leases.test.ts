import { open, maintenanceCall, type CoreHandle } from "@signet/core-binding";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";

function insertMemory(db: Database, id: string): void {
	const now = new Date().toISOString();
	db.prepare(
		`INSERT INTO memories
		 (id, type, content, confidence, importance, created_at, updated_at,
		  updated_by, vector_clock, is_deleted, extraction_status)
		 VALUES (?, 'fact', ?, 1.0, 0.5, ?, ?, 'test', '{}', 0, 'none')`,
	).run(id, `content for ${id}`, now, now);
}

describe("recoverStaleLeases", () => {
	let db: Database;
	let handle: CoreHandle;

	beforeEach(() => {
		handle = open(":memory:", { networkFilesystem: false, now: "2026-03-25T00:15:00.000Z" });
		db = handle.connection();
	});

	afterEach(() => {
		handle.close();
	});

	it("repairs generic leases with a replayable atomic workspace audit", () => {
		const now = "2026-03-25T00:15:00.000Z";
		const cutoff = "2026-03-25T00:10:00.000Z";
		insertMemory(db, "generic-memory");
		db.exec(
			"INSERT INTO memory_jobs(id,memory_id,job_type,status,attempts,max_attempts,leased_at,created_at,updated_at) VALUES('generic-job','generic-memory','custom','leased',1,3,'2026-03-25T00:00:00.000Z','fixed','fixed')",
		);
		const payload = {
			requestId: "generic-repair",
			now,
			cutoff,
			principal: { kind: "workspaceMaintenance", operatorId: "test", local: true },
			recoveryEpoch: handle.epoch,
			phase: "lease_repair",
			limit: 1000,
			leaseAudit: {
				actor: "test",
				actorType: "operator",
				reason: "generic recovery",
				repairRequestId: "operator-request",
			},
		} as const;
		db.exec(
			"CREATE TRIGGER fail_lease_audit BEFORE INSERT ON memory_history BEGIN SELECT RAISE(ABORT,'audit unavailable'); END",
		);
		expect(() => maintenanceCall(handle, "recovery.startupStep", payload)).toThrow("audit unavailable");
		expect(db.query("SELECT status FROM memory_jobs WHERE id='generic-job'").get()).toEqual({ status: "leased" });
		expect(db.query("SELECT count(*) n FROM core_request_results WHERE request_id='generic-repair'").get()).toEqual({
			n: 0,
		});
		db.exec("DROP TRIGGER fail_lease_audit");
		const first = maintenanceCall(handle, "recovery.startupStep", payload);
		expect(first).toMatchObject({ pending: 1, dead: 0, affected: 1, complete: true });
		expect(maintenanceCall(handle, "recovery.startupStep", payload)).toEqual(first);
		const audit = db
			.query(
				"SELECT memory_id,event,changed_by,reason,actor_type,request_id,agent_id,compartment_id,metadata FROM memory_history WHERE id='repair:generic-repair:generic-repair'",
			)
			.get<{
				memory_id: string;
				event: string;
				changed_by: string;
				reason: string;
				actor_type: string;
				request_id: string;
				agent_id: null;
				compartment_id: null;
				metadata: string;
			}>();
		expect(audit).toMatchObject({
			memory_id: "system",
			event: "none",
			changed_by: "test",
			reason: "generic recovery",
			actor_type: "operator",
			request_id: "operator-request",
			agent_id: null,
			compartment_id: null,
		});
		expect(JSON.parse(audit?.metadata ?? "null")).toEqual({
			repairAction: "releaseStaleLeases",
			affected: 1,
			message: "released 1 stale lease(s) back to pending",
			runId: "generic-repair",
			runningTotal: 1,
		});
	});

	it("preserves committed page audits when a later page audit fails", () => {
		for (const id of ["a", "b"]) {
			insertMemory(db, id);
			db.query(
				"INSERT INTO memory_jobs(id,memory_id,job_type,status,attempts,max_attempts,leased_at,created_at,updated_at) VALUES(?,?,'custom','leased',1,3,'2026-03-25T00:00:00.000Z','fixed','fixed')",
			).run(id, id);
		}
		const payload = {
			requestId: "page-one",
			now: "2026-03-25T00:15:00.000Z",
			cutoff: "2026-03-25T00:10:00.000Z",
			principal: { kind: "workspaceMaintenance", operatorId: "test", local: true },
			recoveryEpoch: handle.epoch,
			phase: "lease_repair",
			limit: 1,
			leaseAudit: { actor: "test", actorType: "operator", reason: "page recovery", repairRequestId: "run" },
		} as const;
		const first = maintenanceCall(handle, "recovery.startupStep", payload);
		expect(first).toMatchObject({ affected: 1, complete: false });
		db.exec(
			"CREATE TRIGGER fail_second_audit BEFORE INSERT ON memory_history BEGIN SELECT RAISE(ABORT,'later audit unavailable'); END",
		);
		const second = { ...payload, requestId: "page-two", cursor: first.cursor };
		expect(() => maintenanceCall(handle, "recovery.startupStep", second)).toThrow("later audit unavailable");
		expect(db.query("SELECT id,status FROM memory_jobs ORDER BY id").all()).toEqual([
			{ id: "a", status: "pending" },
			{ id: "b", status: "leased" },
		]);
		expect(db.query("SELECT count(*) n FROM memory_history WHERE request_id='run'").get()).toEqual({ n: 1 });
		expect(db.query("SELECT count(*) n FROM core_request_results WHERE request_id='page-two'").get()).toEqual({ n: 0 });
		expect(maintenanceCall(handle, "recovery.startupStep", payload)).toEqual(first);
		db.exec("DROP TRIGGER fail_second_audit");
		expect(maintenanceCall(handle, "recovery.startupStep", second)).toMatchObject({ affected: 1, complete: true });
		const audits = db
			.query("SELECT metadata FROM memory_history WHERE request_id='run' ORDER BY id")
			.all<{ metadata: string }>();
		expect(audits.map((row) => JSON.parse(row.metadata).runningTotal)).toEqual([1, 2]);
	});

	it("requeues stale leased jobs and dead-letters exhausted leases", () => {
		const createdAt = new Date("2026-03-25T00:00:00.000Z").toISOString();
		const staleAt = new Date("2026-03-25T00:05:00.000Z").toISOString();
		const freshAt = new Date("2026-03-25T00:14:30.000Z").toISOString();
		const now = new Date("2026-03-25T00:15:00.000Z").toISOString();
		const cutoff = new Date("2026-03-25T00:10:00.000Z").toISOString();

		insertMemory(db, "mem-1");
		insertMemory(db, "mem-2");
		insertMemory(db, "mem-3");

		db.prepare(
			`INSERT INTO memory_jobs
			 (id, memory_id, job_type, status, attempts, max_attempts, leased_at, created_at, updated_at)
			 VALUES (?, ?, 'prospective_index', 'leased', ?, ?, ?, ?, ?)`,
		).run("job-stale", "mem-1", 1, 3, staleAt, createdAt, staleAt);

		db.prepare(
			`INSERT INTO memory_jobs
			 (id, memory_id, job_type, status, attempts, max_attempts, leased_at, created_at, updated_at)
			 VALUES (?, ?, 'prospective_index', 'leased', ?, ?, ?, ?, ?)`,
		).run("job-dead", "mem-2", 3, 3, staleAt, createdAt, staleAt);

		db.prepare(
			`INSERT INTO memory_jobs
			 (id, memory_id, job_type, status, attempts, max_attempts, leased_at, created_at, updated_at)
			 VALUES (?, ?, 'prospective_index', 'leased', ?, ?, ?, ?, ?)`,
		).run("job-fresh", "mem-3", 1, 3, freshAt, createdAt, freshAt);

		const page = maintenanceCall(handle, "recovery.startupStep", {
			requestId: "stale-leases",
			now,
			cutoff,
			principal: { kind: "workspaceMaintenance", operatorId: "test", local: true },
			recoveryEpoch: handle.epoch,
			phase: "lease_repair",
			limit: 1000,
			leaseAudit: { actor: "test", actorType: "operator", reason: "test stale lease recovery" },
		});
		const result = { pending: page.pending, dead: page.dead, total: page.affected };

		expect(result).toEqual({
			pending: 1,
			dead: 1,
			total: 2,
		});

		const stale = db
			.prepare(
				`SELECT status, leased_at, lease_token, failed_at, error
				 FROM memory_jobs WHERE id = 'job-stale'`,
			)
			.get() as
			| {
					status: string;
					leased_at: string | null;
					lease_token: string | null;
					failed_at: string | null;
					error: string | null;
			  }
			| undefined;
		expect(stale?.status).toBe("pending");
		expect(stale?.leased_at).toBeNull();
		expect(stale?.lease_token).toBeNull();
		expect(stale?.failed_at).toBeNull();
		expect(stale?.error).toBeNull();

		const dead = db
			.prepare(
				`SELECT status, leased_at, lease_token, failed_at, error
				 FROM memory_jobs WHERE id = 'job-dead'`,
			)
			.get() as
			| {
					status: string;
					leased_at: string | null;
					lease_token: string | null;
					failed_at: string | null;
					error: string | null;
			  }
			| undefined;
		expect(dead?.status).toBe("dead");
		expect(dead?.leased_at).toBeNull();
		expect(dead?.lease_token).toBeNull();
		expect(dead?.failed_at).toBe(now);
		expect(dead?.error).toBe("lease expired before completion");

		const fresh = db
			.prepare(
				`SELECT status, leased_at
				 FROM memory_jobs WHERE id = 'job-fresh'`,
			)
			.get() as
			| {
					status: string;
					leased_at: string | null;
			  }
			| undefined;
		expect(fresh?.status).toBe("leased");
		expect(fresh?.leased_at).toBe(freshAt);
	});
});
