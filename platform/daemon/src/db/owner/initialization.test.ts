import { expect, test } from "bun:test";
import { migrate, openConnection } from "@signet/core-binding";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient } from "./client";
import { readRetainedMigrationVerifyStatus } from "../integrity/migration-startup";

test("uninitialized owner rejects reads without migrating evidence", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-preinit-"));
	const path = join(directory, "signet.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString(), targetVersion: 60 });
	const owner = createDbOwnerClient({ dbPath: path });
	try {
		await owner.start();
		expect(await readRetainedMigrationVerifyStatus(owner, "retained-backup", join(directory, "backup"))).toBeNull();
		await expect(
			owner.submit(
				{
					kind: "query",
					statement: { sql: "SELECT MAX(version) v FROM schema_migrations", result: "get", readonly: true },
				},
				{ lane: "read", operation: "preinit.read", deadlineMs: 5000 },
			).result,
		).rejects.toMatchObject({ code: "DB_OWNER_NOT_INITIALIZED" });
		expect(owner.health().initialization).toBe("not_started");
		expect(readdirSync(directory).some((name) => name.includes(".bak"))).toBe(false);
	} finally {
		await owner.close();
	}
	const db = openConnection(path, { networkFilesystem: false, now: new Date().toISOString(), readonly: true });
	try {
		expect(db.prepare("SELECT MAX(version) v FROM schema_migrations").get()).toEqual({ v: 60 });
	} finally {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
test("replacement jobs wait for explicit initialization of the new generation", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-reinit-"));
	const path = join(directory, "signet.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
	const owner = createDbOwnerClient({ dbPath: path });
	try {
		await owner.initialize(directory);
		const before = owner.health();
		if (before.pid === null) throw new Error("Missing owner process");
		process.kill(before.pid, "SIGKILL");
		const deadline = Date.now() + 5000;
		while (owner.health().state === "ready" && Date.now() < deadline) await Bun.sleep(10);
		const results = await Promise.all(
			Array.from(
				{ length: 3 },
				() =>
					owner.submit(
						{ kind: "query", statement: { sql: "SELECT 1 ready", result: "get", readonly: true } },
						{ lane: "read", operation: "test.reinitialized", deadlineMs: 5000 },
					).result,
			),
		);
		expect(results).toEqual([{ ready: 1 }, { ready: 1 }, { ready: 1 }]);
		expect(owner.health().initialization).toBe("ready");
		expect(owner.health().coreEpoch).toBeGreaterThan(before.coreEpoch ?? 0);
	} finally {
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each(["crash", "hard deadline"])(
	"a stalled replacement after a %s does not leave later owners uninitialized",
	async (cause) => {
		const directory = mkdtempSync(join(tmpdir(), "owner-reinit-stalled-"));
		const path = join(directory, "signet.db");
		const stalled = join(directory, "stalled");
		const workerPath = join(directory, "worker.ts");
		migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
		writeFileSync(
			workerPath,
			`import { existsSync } from "node:fs";
if (existsSync(${JSON.stringify(stalled)})) setInterval(() => {}, 1000);
else {
	const { runDbOwnerWorker } = await import(${JSON.stringify(join(import.meta.dir, "db-owner-worker.ts"))});
	await runDbOwnerWorker();
}
`,
		);
		const previousTimeout = process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS;
		const owner = createDbOwnerClient({ dbPath: path, workerPath });
		const read = () =>
			owner.submit(
				{ kind: "query", statement: { sql: "SELECT 1 ready", result: "get", readonly: true } },
				{ lane: "read", operation: "test.stalled-replacement", deadlineMs: 20_000 },
			).result;
		try {
			await owner.initialize(directory);
			const before = owner.health();
			if (before.pid === null) throw new Error("Missing owner process");
			writeFileSync(stalled, "");
			process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS = "300";
			if (cause === "crash") process.kill(before.pid, "SIGKILL");
			else {
				const stuck = owner.submit(
					{ kind: "sleep", durationMs: 30_000 },
					{ lane: "maintenance", operation: "test.stuck", deadlineMs: 50 },
				);
				await expect(stuck.result).rejects.toMatchObject({ code: "DB_OWNER_DEADLINE" });
			}
			const deadline = Date.now() + 15_000;
			while (owner.health().state === "ready" && Date.now() < deadline) await Bun.sleep(10);
			await expect(read()).rejects.toMatchObject({ code: "DB_OWNER_START_TIMEOUT" });
			rmSync(stalled);
			process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS = "20000";
			expect(await read()).toEqual({ ready: 1 });
			expect(owner.health()).toMatchObject({ state: "ready", initialization: "ready", databaseReady: true });
		} finally {
			if (previousTimeout === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_START_TIMEOUT_MS");
			else process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS = previousTimeout;
			await owner.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
	60_000,
);
