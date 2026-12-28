import { expect, test } from "bun:test";
import { migrate, openConnection } from "@signet/core-binding";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
test("registered domain reads execute on the owned connection", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-domain-"));
	const path = join(directory, "signet.db");
	const now = new Date().toISOString();
	migrate(path, { networkFilesystem: false, now });
	const owner = createDbOwnerClient({ dbPath: path });
	try {
		await owner.initialize(directory);
		await owner.submit(
			{
				kind: "query",
				statement: {
					sql: "INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at) VALUES (?,?,?,?,?)",
					params: ["other", "purge", 1, "fenced", now],
					result: "run",
				},
			},
			{ lane: "write", operation: "domain-test.seed", deadlineMs: 5000 },
		).result;
		const read = (agentId: string) =>
			owner.submit(
				{
					kind: "domain",
					ownerKind: "operator_job",
					command: {
						op: "agent.purgeStatus",
						payload: {
							reader: { principal: { kind: "local" }, now, requestedReach: { kind: "all" }, projects: null },
							target: { agentId, project: null, compartmentId: null, sessionKey: null },
							input: { jobId: "purge" },
						},
					},
				},
				{ lane: "read", operation: "agent.purgeStatus", deadlineMs: 5000 },
			).result;
		await expect(read("other")).resolves.toMatchObject({ jobId: "purge", phase: "fenced" });
		await expect(read("another")).resolves.toBeNull();
	} finally {
		await owner.close();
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
