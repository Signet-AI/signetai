import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient } from "./client";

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
