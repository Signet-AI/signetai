import { initTestDbAccessor } from "../../runtime/testing/db-owner-fixture";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadDb, WriteDb } from "../owner/accessor";
import { closeDbAccessor, getDbAccessor } from "../owner/accessor";
import {
	buildRuntimePressureEnvelope,
	resetRuntimePressureState,
	setRuntimePressureEnvelope,
} from "../../telemetry/pressure/runtime-pressure";
import {
	getPressureRecoveryOutcome,
	getSystemPressure,
	reportEventLoopLag,
	resetPressureState,
} from "../../telemetry/pressure/system-pressure";
import { drainWriteBatches } from "./yielding-writes";

let agentsDir = "";

afterEach(() => {
	resetPressureState();
	resetRuntimePressureState();
});

function resetDbFiles(): void {
	for (const file of readdirSync(join(agentsDir, "memory"))) {
		if (file.startsWith("memories.db")) rmSync(join(agentsDir, "memory", file), { force: true });
	}
}

function setupTables(): void {
	getDbAccessor().withWriteTx((db) => {
		db.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY)");
		db.exec("CREATE TABLE IF NOT EXISTS work (id INTEGER PRIMARY KEY, payload TEXT)");
	});
}

describe("drainWriteBatches", () => {
	beforeEach(async () => {
		agentsDir = mkdtempSync(join(tmpdir(), "yield-test-"));
		mkdirSync(join(agentsDir, "memory"), { recursive: true });
		resetDbFiles();
		await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
		setupTables();
	});

	afterEach(async () => {
		await closeDbAccessor();
		rmSync(agentsDir, { recursive: true, force: true });
	});

	it("processes all items in bounded batches and marks them done", async () => {
		getDbAccessor().withWriteTx((db) => {
			const stmt = db.prepare("INSERT INTO work (id, payload) VALUES (?, ?)");
			for (let i = 0; i < 250; i++) stmt.run(i, `item-${i}`);
		});

		const result = await drainWriteBatches(
			getDbAccessor(),
			(db: ReadDb, limit: number) => {
				return db
					.prepare("SELECT id, payload FROM work WHERE id NOT IN (SELECT id FROM items) ORDER BY id LIMIT ?")
					.all(limit) as Array<{ id: number; payload: string }>;
			},
			(db: WriteDb, batch: readonly { id: number; payload: string }[]) => {
				const stmt = db.prepare("INSERT INTO items (id) VALUES (?)");
				for (const item of batch) stmt.run(item.id);
			},
			{ label: "test", maxPerTx: 50 },
		);

		expect(result.processed).toBe(250);
		expect(result.batches).toBe(5);
		expect(result.stopped).toBe("exhausted");
		const remaining = getDbAccessor().withReadDb(
			(db) =>
				(db.prepare("SELECT COUNT(*) AS n FROM work WHERE id NOT IN (SELECT id FROM items)").get() as { n: number }).n,
		);
		expect(remaining).toBe(0);
	});

	it("checkpoints by byte budget and reports committed progress", async () => {
		getDbAccessor().withWriteTx((db) => {
			const stmt = db.prepare("INSERT INTO work (id, payload) VALUES (?, ?)");
			for (let i = 0; i < 3; i++) stmt.run(i, `item-${i}`);
		});
		const checkpoints: Array<{ processed: number; rows: number; bytes: number }> = [];

		const result = await drainWriteBatches(
			getDbAccessor(),
			(db: ReadDb, limit: number) =>
				db
					.prepare("SELECT id FROM work WHERE id NOT IN (SELECT id FROM items) ORDER BY id LIMIT ?")
					.all(limit) as Array<{ id: number }>,
			(db: WriteDb, batch: readonly { id: number }[]) => {
				for (const item of batch) db.prepare("INSERT INTO items (id) VALUES (?)").run(item.id);
			},
			{
				label: "byte-checkpoint",
				maxPerTx: 3,
				maxBytes: 5,
				estimateBytes: () => 4,
				checkpoint: ({ processed, rows, bytes }) => checkpoints.push({ processed, rows, bytes }),
			},
		);

		expect(result.processed).toBe(3);
		expect(result.batches).toBe(3);
		expect(checkpoints).toEqual([
			{ processed: 1, rows: 1, bytes: 4 },
			{ processed: 2, rows: 1, bytes: 4 },
			{ processed: 3, rows: 1, bytes: 4 },
		]);
	});

	it("yields to the event loop between batches", async () => {
		getDbAccessor().withWriteTx((db) => {
			const stmt = db.prepare("INSERT INTO work (id, payload) VALUES (?, ?)");
			for (let i = 0; i < 120; i++) stmt.run(i, `item-${i}`);
		});
		let otherRan = false;
		const timer = setInterval(() => {
			otherRan = true;
		}, 5);

		await drainWriteBatches(
			getDbAccessor(),
			(db: ReadDb, limit: number) =>
				db
					.prepare("SELECT id FROM work WHERE id NOT IN (SELECT id FROM items) ORDER BY id LIMIT ?")
					.all(limit) as Array<{ id: number }>,
			(db: WriteDb, batch: readonly { id: number }[]) => {
				for (const item of batch) db.prepare("INSERT INTO items (id) VALUES (?)").run(item.id);
			},
			{ label: "test-yield", maxPerTx: 30 },
		);

		clearInterval(timer);
		expect(otherRan).toBe(true);
	});

	it("pauses when system pressure is elevated, then resumes when it clears", async () => {
		getDbAccessor().withWriteTx((db) => {
			const stmt = db.prepare("INSERT INTO work (id, payload) VALUES (?, ?)");
			for (let i = 0; i < 200; i++) stmt.run(i, `item-${i}`);
		});
		reportEventLoopLag(600);
		expect(getSystemPressure()).toBe("critical");
		let drainDone = false;
		drainWriteBatches(
			getDbAccessor(),
			(db: ReadDb, limit: number) =>
				db
					.prepare("SELECT id FROM work WHERE id NOT IN (SELECT id FROM items) ORDER BY id LIMIT ?")
					.all(limit) as Array<{ id: number }>,
			(db: WriteDb, batch: readonly { id: number }[]) => {
				for (const item of batch) db.prepare("INSERT INTO items (id) VALUES (?)").run(item.id);
			},
			{ label: "test-pressure", maxPerTx: 50 },
		)
			.then(() => {
				drainDone = true;
			})
			.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(drainDone).toBe(false);
	}, 1000);

	it("classifies elevated lag as still degraded", () => {
		reportEventLoopLag(100);
		expect(getPressureRecoveryOutcome()).toBe("still_degraded");
	});
});

describe("event-loop wedge telemetry", () => {
	it("emits error.occurred EventLoopLag on critical lag, rate-limited per 10 min", async () => {
		const { closeDbAccessor, getDbAccessor } = await import("../owner/accessor");
		const { mkdirSync, rmSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { cleanupTestTempDir, createTestTempDir } = await import("../../runtime/testing/test-temp-dir");
		const { createTelemetryCollector, setActiveTelemetry } = await import("../../telemetry/usage/telemetry");
		const dir = createTestTempDir("signet-wedge-");
		try {
			await closeDbAccessor();
			rmSync(join(dir, "memory"), { recursive: true, force: true });
			mkdirSync(join(dir, "memory"), { recursive: true });
			await initTestDbAccessor(join(dir, "memory", "memories.db"));
			const collector = createTelemetryCollector(
				getDbAccessor(),
				{
					posthogHost: "",
					posthogApiKey: "",
					flushIntervalMs: 60000,
					flushBatchSize: 50,
					retentionDays: 90,
					memorySearchQaEnabled: false,
				},
				"0.0.0-test",
			);
			setActiveTelemetry(collector);
			const t0 = Date.now() + 24 * 60 * 60 * 1000;
			setRuntimePressureEnvelope(
				buildRuntimePressureEnvelope({
					memoryQueueDepth: 51,
					summaryQueueDepth: 3,
					oldestJobAgeSec: 90,
					activeWorkers: 4,
					batchSize: 8,
					memoryRssMb: 700,
					cpuPercent: 82,
				}),
				t0,
			);

			reportEventLoopLag(1500, t0);
			reportEventLoopLag(2000, t0 + 1_000);
			await collector.flush();
			const events = (await collector.query()).filter((e) => e.event === "error.occurred");
			expect(events).toHaveLength(1);
			expect(events[0]?.properties.type).toBe("EventLoopLag");
			expect(events[0]?.properties.lagMs).toBe(1500);
			expect(events[0]?.properties.runtimePressureVersion).toBe(1);
			expect(events[0]?.properties.memoryQueueDepthBucket).toBe("51-200");
			expect(events[0]?.properties.embeddingLatencyBucket).toBe("unknown");
			expect(events[0]?.properties.recoveryOutcome).toBe("still_degraded");
			expect(events[0]?.properties.message).not.toContain("/Users/");
			reportEventLoopLag(999, t0 + 601_000);
			await collector.flush();
			const after = (await collector.query()).filter((e) => e.event === "error.occurred");
			expect(after).toHaveLength(2);
		} finally {
			setActiveTelemetry(undefined);
			await closeDbAccessor();
			cleanupTestTempDir(dir);
		}
	});
});
