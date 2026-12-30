import { expect, test } from "bun:test";
import { migrate, openConnection } from "@signet/core-binding";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("a replacement interrupted by a write block is initialized once writes resume", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-reinit-blocked-"));
	const path = join(directory, "signet.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
	const owner = createDbOwnerClient({ dbPath: path });
	const read = () =>
		owner.submit(
			{ kind: "query", statement: { sql: "SELECT 1 ready", result: "get", readonly: true } },
			{ lane: "read", operation: "test.blocked-replacement", deadlineMs: 20_000 },
		).result;
	const crash = async () => {
		const { pid } = owner.health();
		if (pid === null) throw new Error("Missing owner process");
		process.kill(pid, "SIGKILL");
		const deadline = Date.now() + 5000;
		while (owner.health().state === "ready" && Date.now() < deadline) await Bun.sleep(10);
	};
	try {
		await owner.initialize(directory);
		await crash();
		owner.setWriteBlocked(true);
		await expect(read()).rejects.toThrow();
		owner.setWriteBlocked(false);
		expect(await read()).toEqual({ ready: 1 });

		await crash();
		const interrupted = read().catch(() => undefined);
		const deadline = Date.now() + 10_000;
		while (owner.health().initialization !== "running" && Date.now() < deadline)
			await new Promise((resolve) => setImmediate(resolve));
		owner.setWriteBlocked(true);
		await interrupted;
		owner.setWriteBlocked(false);
		expect(await read()).toEqual({ ready: 1 });
		expect(owner.health()).toMatchObject({ state: "ready", initialization: "ready", generation: 3 });
	} finally {
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 60_000);

test("a replacement that reports a failed initialization is kept instead of orphaned", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-reinit-failed-"));
	const starts = join(directory, "starts");
	const workerPath = join(directory, "worker.mjs");
	writeFileSync(starts, "");
	writeFileSync(
		workerPath,
		`import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(starts)}, process.pid + "\\n");
const first = readFileSync(${JSON.stringify(starts)}, "utf8").trim().split("\\n").length === 1;
const send = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
send({ type: "ready", pid: process.pid });
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
	const lines = (input + chunk).split("\\n");
	input = lines.pop() ?? "";
	for (const line of lines) {
		if (!line) continue;
		const command = JSON.parse(line);
		if (command.type === "shutdown") process.exit(0);
		if (command.type !== "submit") continue;
		const { id, request, workloadClass } = command.job;
		if (request.kind === "sleep") send({ type: "started", jobId: id, workloadClass });
		else if (request.kind === "initialize" && first) send({ type: "result", jobId: id, outcome: "completed", result: {} });
		else send({ type: "result", jobId: id, outcome: "failed", error: { name: "Error", message: "broken", code: "TEST_BROKEN" } });
	}
});
`,
	);
	const owner = createDbOwnerClient({ dbPath: join(directory, "signet.db"), workerPath });
	try {
		await owner.initialize(directory);
		const stuck = owner.submit(
			{ kind: "sleep", durationMs: 30_000 },
			{ lane: "maintenance", operation: "test.stuck", deadlineMs: 50 },
		);
		await expect(stuck.result).rejects.toMatchObject({ code: "DB_OWNER_DEADLINE" });
		const deadline = Date.now() + 15_000;
		while (owner.health().initialization !== "failed" && Date.now() < deadline) await Bun.sleep(10);
		await Bun.sleep(50);
		for (let index = 0; index < 2; index += 1) {
			await expect(
				owner.submit(
					{ kind: "query", statement: { sql: "SELECT 1", result: "get", readonly: true } },
					{ lane: "read", operation: "test.after-failure", deadlineMs: 5000 },
				).result,
			).rejects.toMatchObject({ code: "TEST_BROKEN" });
		}
		expect(readFileSync(starts, "utf8").trim().split("\n")).toHaveLength(2);
		expect(owner.health()).toMatchObject({ generation: 2, initialization: "failed", databaseReady: false });
	} finally {
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 60_000);
