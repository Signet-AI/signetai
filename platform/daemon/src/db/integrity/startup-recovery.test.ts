import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DreamingConfig } from "@signet/core";
import type { WriteDb } from "../owner/accessor";
import { closeDbAccessor, getDbAccessor } from "../owner/accessor";
import { getDbOwnerForAccessor } from "../owner/runtime";
import { startDreamingWorker } from "../../dreaming/passes/worker";
import { getStartupRecoveryCompletion, runStartupRecovery, runStartupRecoveryAsync } from "./startup-recovery";
import { coreOperation } from "../maintenance/core-operation";
import type { RecoveryStartupStepRequest } from "@signet/core-binding";
import { DEFAULT_DREAMING_POLICIES } from "../../dreaming/passes/policies";

let agentsDir = "";

function resetDbFiles(): void {
	for (const file of readdirSync(join(agentsDir, "memory"))) {
		if (file.startsWith("memories.db")) rmSync(join(agentsDir, "memory", file), { force: true });
	}
}

function seedTables(db: WriteDb): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS memory_jobs (
			id TEXT PRIMARY KEY, job_type TEXT, status TEXT,
			memory_id TEXT, document_id TEXT, created_at TEXT, updated_at TEXT,
			attempts INTEGER DEFAULT 0, max_attempts INTEGER DEFAULT 5,
			leased_at TEXT, lease_token TEXT, failed_at TEXT, error TEXT
		);
		CREATE TABLE IF NOT EXISTS documents (
			id TEXT PRIMARY KEY, status TEXT, error TEXT, updated_at TEXT
		);
		CREATE TABLE IF NOT EXISTS embeddings (
			id TEXT PRIMARY KEY, source_type TEXT, source_id TEXT,
			content_hash TEXT, vector BLOB, dimensions INTEGER,
			chunk_text TEXT, created_at TEXT
		);
		CREATE TABLE IF NOT EXISTS embeddings_staging (
			id TEXT PRIMARY KEY, content_hash TEXT, vector BLOB,
			dimensions INTEGER, source_type TEXT, source_id TEXT,
			chunk_text TEXT, created_at TEXT
		);
		CREATE TABLE IF NOT EXISTS dreaming_passes (
			id TEXT PRIMARY KEY, agent_id TEXT, status TEXT,
			started_at TEXT, completed_at TEXT, error TEXT
		);
	`);
	const columns = db.prepare("PRAGMA table_info(memory_jobs)").all() as Array<{ name?: unknown }>;
	if (!columns.some((column) => column.name === "lease_token")) {
		db.exec("ALTER TABLE memory_jobs ADD COLUMN lease_token TEXT");
	}
}

function insertJob(db: WriteDb, id: string, status: string, createdAt: string): void {
	db.prepare(
		"INSERT INTO memory_jobs (id, job_type, status, memory_id, created_at, updated_at) VALUES (?, 'extract', ?, ?, ?, ?)",
	).run(id, status, id, createdAt, createdAt);
}

function insertEmbedding(db: WriteDb, id: string, hash: string, table: "embeddings" | "embeddings_staging"): void {
	db.prepare(
		`INSERT INTO ${table} (id, source_type, source_id, content_hash, vector, dimensions, chunk_text, created_at)
		 VALUES (?, 'memory', ?, ?, x'00', 768, 'test', datetime('now'))`,
	).run(id, hash, hash);
}

function insertPass(db: WriteDb, id: string, status: string, startedAt = "datetime('now', '-1 minute')"): void {
	db.prepare(
		`INSERT INTO dreaming_passes (id, agent_id, status, started_at) VALUES (?, 'default', ?, ${startedAt})`,
	).run(id, status);
}

function dreamingConfig(): DreamingConfig {
	return {
		enabled: true,
		tokenThreshold: 100_000,
		maxInterval: 6 * 60 * 60 * 1_000,
		maxInputTokens: 32_000,
		maxOutputTokens: 16_000,
		timeout: 300_000,
		backfillOnFirstRun: false,
		policies: DEFAULT_DREAMING_POLICIES,
	};
}

function countRows(table: string): number {
	return getDbAccessor().withReadDb(
		(db) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
	);
}

describe("runStartupRecovery", () => {
	beforeEach(async () => {
		agentsDir = mkdtempSync(join(tmpdir(), "recovery-test-"));
		mkdirSync(join(agentsDir, "memory"), { recursive: true });
		resetDbFiles();
		await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
		getDbAccessor().withWriteTx(seedTables);
	});

	afterEach(async () => {
		await closeDbAccessor();
		rmSync(agentsDir, { recursive: true, force: true });
	});

	it("restarts recovery after an owner dies at a committed page boundary", async () => {
		const now = new Date().toISOString();
		getDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(
				"INSERT INTO memory_jobs(id,job_type,status,attempts,max_attempts,leased_at,lease_token,created_at,updated_at) VALUES(?,'prospective_index','leased',1,3,?,'token',?,?)",
			);
			for (let index = 0; index < 2501; index++) insert.run(`lease-${String(index).padStart(5, "0")}`, now, now, now);
		});
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const recoveryEpoch = owner.health().coreEpoch;
		if (recoveryEpoch === undefined) throw new Error("Missing fixture epoch");
		const payload: RecoveryStartupStepRequest = {
			requestId: "restart-page",
			now,
			principal: { kind: "workspaceMaintenance", operatorId: "restart-proof", local: true },
			recoveryEpoch,
			phase: "jobs",
			limit: 500,
		};
		const command = { op: "recovery.startupStep", payload } as const;
		const first = await coreOperation(owner, command, { deadlineMs: 10000 });
		expect(first.affected).toBe(500);
		expect(first.complete).toBe(false);
		expect(await coreOperation(owner, command, { deadlineMs: 10000 })).toEqual(first);
		const pid = owner.health().pid;
		if (pid === null) throw new Error("Missing fixture owner PID");
		const active = owner.submit(
			{ kind: "sleep", durationMs: 10000 },
			{ operation: "maintenance.recovery-restart", lane: "maintenance", deadlineMs: 20000 },
		);
		const failure = active.result.catch((error: unknown) => error);
		const until = Date.now() + 5000;
		while (owner.health().activeJobId !== active.job.id && Date.now() < until) await Bun.sleep(5);
		expect(owner.health().activeJobId).toBe(active.job.id);
		process.kill(pid, "SIGKILL");
		expect(await failure).toMatchObject({ code: "DB_OWNER_DIED" });
		await owner.start();
		expect(owner.health().pid).not.toBe(pid);
		expect(owner.health().coreEpoch).toBeGreaterThan(recoveryEpoch);
		const report = await runStartupRecoveryAsync(getDbAccessor(), { owner });
		expect(report.recoveryPhase).toBe("complete");
		expect(report.prospectiveLeasesRecovered).toBe(2001);
		expect(
			getDbAccessor().withReadDb((db) => db.prepare("SELECT count(*) n FROM memory_jobs WHERE status='pending'").get()),
		).toEqual({ n: 2501 });
		await expect(coreOperation(owner, command, { deadlineMs: 10000 })).rejects.toMatchObject({ code: "STALE_EPOCH" });
	}, 30000);

	it("recovers a lease beyond sixty thousand completed jobs on the first start", async () => {
		const now = new Date().toISOString();
		await getDbAccessor().withWriteTxAsync((db) => {
			db.exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<60000)
				INSERT INTO memory_jobs(id,job_type,status,created_at,updated_at)
				SELECT printf('a%06d',x),'extract','completed','fixed','fixed' FROM n`);
			db.prepare(
				"INSERT INTO memory_jobs(id,job_type,status,attempts,max_attempts,leased_at,created_at,updated_at) VALUES('z-lease','prospective_index','leased',1,3,?,?,?)",
			).run(now, now, now);
		});
		const report = await runStartupRecoveryAsync(getDbAccessor());
		expect(report.prospectiveLeasesRecovered).toBe(1);
		expect(report.recoveryPhase).toBe("complete");
		expect(
			await getDbAccessor().withReadDbAsync((db) =>
				db.prepare("SELECT status FROM memory_jobs WHERE id='z-lease'").get(),
			),
		).toEqual({ status: "pending" });
	}, 30000);

	it("refuses owner failure instead of running accessor recovery", async () => {
		const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
		getDbAccessor().withWriteTx((db) => insertJob(db, "never-fallback", "dead", old));
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		await owner.close();
		await expect(runStartupRecoveryAsync(getDbAccessor(), { owner })).rejects.toThrow();
		await expect(getStartupRecoveryCompletion()).rejects.toThrow();
		expect(countRows("memory_jobs")).toBe(1);
	});

	it("purges dead jobs older than 7 days but keeps recent ones", async () => {
		const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
		const recent = new Date(Date.now() - 1 * 86_400_000).toISOString();

		getDbAccessor().withWriteTx((db) => {
			insertJob(db, "dead-old-1", "dead", old);
			insertJob(db, "dead-old-2", "dead", old);
			insertJob(db, "dead-recent", "dead", recent);
			insertJob(db, "pending-1", "pending", recent);
		});

		const report = await runStartupRecoveryAsync(getDbAccessor());

		expect(report.deadJobsPurged).toBe(2);
		expect(countRows("memory_jobs")).toBe(2);
	});

	it("routes startup cleanup through the DB owner without blocking the caller", async () => {
		const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
		getDbAccessor().withWriteTx((db) => insertJob(db, "owner-dead-old", "dead", old));
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		try {
			const report = await runStartupRecoveryAsync(getDbAccessor(), { owner });
			expect(report.deadJobsPurged).toBe(1);
			expect(owner.health().state).toBe("ready");
			expect(owner.health().generation).toBe(1);
			expect(countRows("memory_jobs")).toBe(0);
		} finally {
			await owner.close();
		}
	});

	it("clears document and prospective lease tokens through the DB owner", async () => {
		const now = new Date(Date.now() - 10 * 60 * 1000).toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO documents (id, source_type, status, error, created_at, updated_at) VALUES (?, 'test', 'extracting', NULL, ?, ?)",
			).run("owner-doc", now, now);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, job_type, status, document_id, attempts, max_attempts, leased_at, lease_token, created_at, updated_at)
				 VALUES (?, 'document_ingest', 'leased', ?, 1, 3, ?, ?, ?, ?)`,
			).run("owner-document-pending", "owner-doc", now, "document-token", now, now);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, job_type, status, document_id, attempts, max_attempts, leased_at, lease_token, created_at, updated_at)
				 VALUES (?, 'document_ingest', 'leased', ?, 3, 3, ?, ?, ?, ?)`,
			).run("owner-document-dead", "owner-doc", now, "dead-document-token", now, now);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, job_type, status, memory_id, attempts, max_attempts, leased_at, lease_token, created_at, updated_at)
				 VALUES (?, 'prospective_index', 'leased', NULL, 1, 3, ?, ?, ?, ?)`,
			).run("owner-prospective-pending", now, "prospective-token", now, now);
		});

		const owner = await getDbOwnerForAccessor(getDbAccessor());
		try {
			const report = await runStartupRecoveryAsync(getDbAccessor(), { owner });
			expect(report.documentLeasesRecovered).toBe(2);
			expect(report.prospectiveLeasesRecovered).toBe(1);
			const jobs = getDbAccessor().withReadDb(
				(db) =>
					db
						.prepare("SELECT id, status, lease_token FROM memory_jobs WHERE id LIKE 'owner-%' ORDER BY id")
						.all() as Array<{
						id: string;
						status: string;
						lease_token: string | null;
					}>,
			);
			expect(jobs).toEqual([
				{ id: "owner-document-dead", status: "dead", lease_token: null },
				{ id: "owner-document-pending", status: "pending", lease_token: null },
				{ id: "owner-prospective-pending", status: "pending", lease_token: null },
			]);
		} finally {
			await owner.close();
		}
	});

	it("recovers every startup lease and updates only document state for document jobs", async () => {
		const now = Date.now();
		const createdAt = new Date(now - 20 * 60 * 1000).toISOString();
		const staleAt = new Date(now - 10 * 60 * 1000).toISOString();
		const freshAt = new Date(now - 60 * 1000).toISOString();

		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO documents (id, source_type, status, created_at, updated_at) VALUES (?, 'test', 'extracting', ?, ?)",
			).run("doc-stale", createdAt, createdAt);
			db.prepare(
				"INSERT INTO documents (id, source_type, status, created_at, updated_at) VALUES (?, 'test', 'extracting', ?, ?)",
			).run("doc-exhausted", createdAt, createdAt);
			db.prepare(
				"INSERT INTO documents (id, source_type, status, created_at, updated_at) VALUES (?, 'test', 'extracting', ?, ?)",
			).run("doc-fresh", createdAt, createdAt);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, job_type, status, document_id, attempts, max_attempts, leased_at, created_at, updated_at)
				 VALUES (?, 'document_ingest', 'leased', ?, 1, 3, ?, ?, ?)`,
			).run("document-stale", "doc-stale", staleAt, createdAt, staleAt);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, job_type, status, document_id, attempts, max_attempts, leased_at, created_at, updated_at)
				 VALUES (?, 'document_ingest', 'leased', ?, 3, 3, ?, ?, ?)`,
			).run("document-exhausted", "doc-exhausted", staleAt, createdAt, staleAt);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, job_type, status, document_id, attempts, max_attempts, leased_at, created_at, updated_at)
				 VALUES (?, 'document_ingest', 'leased', ?, 1, 3, ?, ?, ?)`,
			).run("document-fresh", "doc-fresh", freshAt, createdAt, freshAt);
			db.prepare(
				`INSERT INTO memory_jobs
				 (id, job_type, status, memory_id, attempts, max_attempts, leased_at, created_at, updated_at)
				 VALUES (?, 'prospective_index', 'leased', NULL, 1, 3, ?, ?, ?)`,
			).run("other-stale", staleAt, createdAt, staleAt);
		});

		const report = await runStartupRecoveryAsync(getDbAccessor());

		expect(report.documentLeasesRecovered).toBe(3);
		expect(report.prospectiveLeasesRecovered).toBe(1);
		const statuses = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT id, status, leased_at FROM memory_jobs ORDER BY id").all() as Array<{
					id: string;
					status: string;
					leased_at: string | null;
				}>,
		);
		expect(statuses).toEqual([
			{ id: "document-exhausted", status: "dead", leased_at: null },
			{ id: "document-fresh", status: "pending", leased_at: null },
			{ id: "document-stale", status: "pending", leased_at: null },
			{ id: "other-stale", status: "pending", leased_at: null },
		]);
		const documents = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT id, status, error FROM documents ORDER BY id").all() as Array<{
					id: string;
					status: string;
					error: string | null;
				}>,
		);
		expect(documents).toEqual([
			{ id: "doc-exhausted", status: "failed", error: "Document ingest lease expired before completion" },
			{ id: "doc-fresh", status: "extracting", error: null },
			{ id: "doc-stale", status: "extracting", error: null },
		]);
	});

	it("deletes redundant staging rows but keeps genuinely new ones", async () => {
		getDbAccessor().withWriteTx((db) => {
			insertEmbedding(db, "emb-1", "hash-A", "embeddings");
			insertEmbedding(db, "stage-1", "hash-A", "embeddings_staging");
			insertEmbedding(db, "stage-2", "hash-B", "embeddings_staging");
			insertEmbedding(db, "stage-other-parent", "hash-A", "embeddings_staging");
			db.prepare("UPDATE embeddings_staging SET source_id='other-parent' WHERE id='stage-other-parent'").run();
		});

		const report = await runStartupRecoveryAsync(getDbAccessor());

		expect(report.stagingRowsCleaned).toBe(1);
		expect(countRows("embeddings_staging")).toBe(2);
	});

	it("sweeps orphaned dreaming passes left by a crash", async () => {
		getDbAccessor().withWriteTx((db) => {
			insertPass(db, "running-1", "running");
			insertPass(db, "running-2", "running");
			insertPass(db, "completed-1", "completed");
		});

		const report = await runStartupRecoveryAsync(getDbAccessor());

		expect(report.orphanedPassesSwept).toBe(2);
		const failedCount = getDbAccessor().withReadDb(
			(db) =>
				(db.prepare("SELECT COUNT(*) AS n FROM dreaming_passes WHERE status = 'failed'").get() as { n: number }).n,
		);
		expect(failedCount).toBe(2);
	});

	it("keeps the immediate report in draining state until orphan telemetry is countable", async () => {
		getDbAccessor().withWriteTx((db) => {
			insertPass(db, "running-draining", "running");
		});

		const immediate = runStartupRecovery(getDbAccessor());
		expect(immediate.recoveryPhase).toBe("draining");
		expect(immediate.orphanedPassesSwept).toBe(0);

		const completed = await getStartupRecoveryCompletion();
		expect(completed.recoveryPhase).toBe("complete");
		expect(completed.orphanedPassesSwept).toBe(1);
	});

	it("keeps orphan telemetry countable when the dreaming worker starts during recovery", async () => {
		getDbAccessor().withWriteTx((db) => {
			insertPass(db, "running-worker-start", "running");
		});

		const immediate = runStartupRecovery(getDbAccessor());
		const worker = startDreamingWorker(getDbAccessor(), dreamingConfig(), agentsDir, "default");
		try {
			expect(immediate.recoveryPhase).toBe("draining");
			const completed = await getStartupRecoveryCompletion();
			expect(completed.recoveryPhase).toBe("complete");
			expect(completed.orphanedPassesSwept).toBe(1);
		} finally {
			worker.stop();
		}
	});

	it("does not fail a live pass created in the recovery cutoff second", async () => {
		getDbAccessor().withWriteTx((db) => {
			insertPass(db, "abandoned-before-recovery", "running");
			for (let index = 0; index < 1_000; index++) {
				const hash = `recovery-race-${index}`;
				insertEmbedding(db, `recovery-emb-${index}`, hash, "embeddings");
				insertEmbedding(db, `recovery-stage-${index}`, hash, "embeddings_staging");
			}
		});

		let livePassInserted = false;
		setTimeout(() => {
			getDbAccessor().withWriteTx((db) => {
				insertPass(db, "live-during-recovery", "running", "datetime('now')");
			});
			livePassInserted = true;
		}, 0);

		const report = await runStartupRecoveryAsync(getDbAccessor());

		expect(livePassInserted).toBe(true);
		expect(report.orphanedPassesSwept).toBe(1);
		const livePass = getDbAccessor().withReadDb(
			(db) =>
				db.prepare("SELECT status FROM dreaming_passes WHERE id = ?").get("live-during-recovery") as { status: string },
		);
		expect(livePass.status).toBe("running");
	});

	it("is idempotent — a clean workspace cleans nothing", async () => {
		const report1 = await runStartupRecoveryAsync(getDbAccessor());
		expect(report1.deadJobsPurged).toBe(0);
		expect(report1.documentLeasesRecovered).toBe(0);
		expect(report1.stagingRowsCleaned).toBe(0);
		expect(report1.orphanedPassesSwept).toBe(0);
		expect(report1.databaseIntegrity.phase).toBe("pending");
		expect(report1.databaseIntegrity.quickCheck.messages).toEqual(["not checked"]);
		const report2 = await runStartupRecoveryAsync(getDbAccessor());
		expect(report2.deadJobsPurged).toBe(0);
		expect(report2.stagingRowsCleaned).toBe(0);
	});

	it("returns before a large staging drain finishes and yields to liveness work", async () => {
		getDbAccessor().withWriteTx((db) => {
			for (let index = 0; index < 1_000; index++) {
				const hash = `backlog-hash-${index}`;
				insertEmbedding(db, `emb-backlog-${index}`, hash, "embeddings");
				insertEmbedding(db, `stage-backlog-${index}`, hash, "embeddings_staging");
			}
		});

		let livenessAnswered = false;
		setTimeout(() => {
			livenessAnswered = true;
		}, 0);
		const immediate = runStartupRecovery(getDbAccessor());

		expect(immediate.databaseIntegrity.phase).toBe("pending");
		const report = await runStartupRecoveryAsync(getDbAccessor());

		expect(livenessAnswered).toBe(true);
		expect(report.stagingRowsCleaned).toBe(1_000);
		expect(countRows("embeddings_staging")).toBe(0);
	});
});
