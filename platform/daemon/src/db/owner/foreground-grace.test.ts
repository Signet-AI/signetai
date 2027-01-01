import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FTS_BASES, hasPendingFtsAdmissionRepair } from "@signet/core";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor } from "./accessor";
import { createDbOwnerClient, type DbOwnerClient } from "./client";
import { getDbOwner } from "./runtime";

test("maintenance waits briefly after foreground work so a request chain is not interleaved", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-grace-"));
	const path = join(directory, "memory.db");
	new Database(path).close();
	const owner = createDbOwnerClient({ dbPath: path });
	const query = (operation: string) =>
		owner.submit(
			{ kind: "query", statement: { sql: "SELECT 1 AS one", result: "get", readonly: true } },
			{ operation, lane: "read", deadlineMs: 5_000 },
		).result;
	try {
		await owner.initialize(directory);
		await owner.submit(
			{ kind: "query", statement: { sql: "SELECT 1", result: "get", readonly: true } },
			{ operation: "test.maintenance-warmup", lane: "maintenance", deadlineMs: 5000 },
		).result;
		await query("test.chain-first");
		const maintenance = owner.submit(
			{ kind: "sleep", durationMs: 300 },
			{ operation: "test.maintenance", lane: "maintenance", deadlineMs: 5_000, estimatedWorkUnits: 1 },
		).result;
		await Bun.sleep(3);
		const started = performance.now();
		const next = query("test.chain-next").then(() => performance.now() - started);
		expect(await Promise.race([next.then(() => "foreground"), maintenance.then(() => "maintenance")])).toBe(
			"foreground",
		);
		expect(await next).toBeLessThan(150);
		await maintenance;
	} finally {
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 15_000);

async function withRepairBacklog(run: (owner: DbOwnerClient, backlog: () => Promise<number>) => Promise<void>) {
	const directory = mkdtempSync(join(tmpdir(), "owner-repair-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = directory;
	try {
		await initTestDbAccessor(join(directory, "memory.db"));
		const owner = await getDbOwner();
		const repairing = () =>
			getSyncDbAccessor().withReadDb((db) => FTS_BASES.some((base) => hasPendingFtsAdmissionRepair(db, base)));
		while (repairing()) await Bun.sleep(20);
		await owner.submit(
			{
				kind: "query",
				statement: {
					sql: `WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<4000)
						INSERT INTO memories(id,agent_id,content,created_at,updated_at)
						SELECT 'fixture-'||i,'default','fixture','2026','2026' FROM batch`,
					result: "run",
				},
			},
			{ operation: "test.seed-backlog", lane: "write", deadlineMs: 5_000 },
		).result;
		await run(owner, async () => {
			const row = await owner.submit<{ readonly n: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT COUNT(*) AS n FROM fts_shard_dirty", result: "get", readonly: true },
				},
				{ operation: "test.backlog", lane: "read", deadlineMs: 5_000 },
			).result;
			return row.n;
		});
	} finally {
		await closeDbAccessor();
		if (previous === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previous;
		rmSync(directory, { recursive: true, force: true });
	}
}

test("search index repair gives way to a request chain without stopping", async () => {
	await withRepairBacklog(async (_owner, backlog) => {
		const before = await backlog();
		const started = performance.now();
		let after = before;
		while (performance.now() - started < 1_500) after = await backlog();
		const turns = Math.floor((performance.now() - started) / 250) + 1;
		expect(after).toBeLessThan(before);
		expect(before - after).toBeLessThanOrEqual(turns * 100);
	});
});

test("search index repair continues while requests and maintenance jobs never pause", async () => {
	await withRepairBacklog(async (owner, backlog) => {
		let left = await backlog();
		let repairs = 0;
		const until = performance.now() + 3_000;
		const sql = "WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<8000) SELECT SUM(i) FROM n";
		const keepBusy = async (lane: "read" | "maintenance") => {
			while (performance.now() < until)
				await owner.submit(
					{ kind: "query", statement: { sql, result: "get", readonly: true } },
					{ operation: `test.busy-${lane}`, lane, deadlineMs: 5_000 },
				).result;
		};
		const watch = async () => {
			while (performance.now() < until) {
				const now = await backlog();
				if (now < left) repairs += 1;
				left = now;
			}
		};
		await Promise.all([watch(), keepBusy("maintenance"), ...Array.from({ length: 5 }, () => keepBusy("read"))]);
		expect(repairs).toBeGreaterThanOrEqual(2);
	});
});
