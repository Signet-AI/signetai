import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	LATEST_SCHEMA_VERSION,
	migrate,
	open,
	openConnection,
	verifyMigrationSnapshot,
	type IntegrityCheckpointAttemptResponse,
} from "@signet/core-binding";
import { reservePort } from "../../../../../tests/support/reserve-port";
import { pendingMigrationBackupPath, releaseMigrationBackups } from "../owner/accessor";
import { createDbOwnerClient, DbOwnerWritesBlockedError, type DbOwnerClient } from "../owner/client";
import {
	INTEGRITY_PRINCIPAL,
	fullIntegrityBudget,
	markMigrationVerifyTerminal,
	settleMigrationVerifyAttempt,
	startMigrationVerifyAttempt,
} from "./incremental";
import {
	MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS,
	MIGRATION_VERIFY_FAILED_STATUS,
	MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS,
	migrationVerifyCheckpointKey,
	readMigrationVerifySidecarStatus,
	runMigrationIntegrityVerifyGate,
} from "./migration-verify";
import { verifyWithHelper } from "./migration-verifier-process";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function writeCopy(database: string, version: number, stamp: number): string {
	const copy = `${database}.bak-v${version}-${stamp}`;
	copyFileSync(database, copy);
	writeFileSync(
		`${copy}.cursor.json`,
		JSON.stringify({ sourcePath: database, sourceSize: 1, sourceMtimeMs: 1, destination: copy, offset: 1 }),
	);
	return copy;
}

function workspaceAt(version: number): {
	readonly workspace: string;
	readonly database: string;
	readonly copy: string;
} {
	const root = mkdtempSync(join(tmpdir(), "migration-copies-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "ws");
	mkdirSync(join(workspace, "data"), { recursive: true });
	writeFileSync(join(workspace, "workspace-layout.json"), '{"version":2}');
	const database = join(workspace, "data", "signet.db");
	const now = new Date().toISOString();
	migrate(database, { networkFilesystem: false, now, targetVersion: version });
	change(
		database,
		"INSERT INTO memories(id,content,type,created_at,updated_at,updated_by) VALUES('kept','the harbor crane is yellow','fact','2026-01-01','2026-01-01','test')",
	);
	return { workspace, database, copy: writeCopy(database, version - 1, 1_700_000_000_000) };
}

function change(database: string, sql: string): void {
	const db = openConnection(database, {
		networkFilesystem: false,
		now: new Date().toISOString(),
		deferMigrations: true,
	});
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
}

function read(database: string): unknown {
	const db = openConnection(database, { networkFilesystem: false, now: new Date().toISOString(), readonly: true });
	try {
		return db
			.prepare("SELECT (SELECT MAX(version) FROM schema_migrations) version,(SELECT content FROM memories) content")
			.get();
	} finally {
		db.close();
	}
}

const copies = (database: string): string[] =>
	readdirSync(dirname(database))
		.filter((name) => /\.bak-v\d+-\d+$/.test(name))
		.sort();

const boundaries = (database: string): (string | undefined)[] =>
	copies(database).map((name) => /\.bak-v(\d+)-/.exec(name)?.[1]);

async function start<Result>(
	database: string,
	use?: (owner: DbOwnerClient) => Promise<Result>,
): Promise<string | null> {
	const owner = createDbOwnerClient({ dbPath: database });
	try {
		await owner.initialize(dirname(dirname(database)));
		await use?.(owner);
		return null;
	} catch (error) {
		return String(error);
	} finally {
		await owner.close();
	}
}

async function check(database: string, owner: DbOwnerClient): Promise<string> {
	const backupPath = pendingMigrationBackupPath(database);
	if (backupPath === null) throw new Error("No copy waits for a check");
	const { phase } = await runMigrationIntegrityVerifyGate({
		owner,
		backupPath,
		pruneBackup: () => releaseMigrationBackups(database, backupPath),
	});
	return phase;
}

const kept = { version: LATEST_SCHEMA_VERSION, content: "the harbor crane is yellow" };

describe("an earlier rollback copy that was not checked (#2783)", () => {
	test.each([171, 203])(
		"does not stop an update from schema %d, and a pass releases all copies",
		async (version) => {
			const { database, copy } = workspaceAt(version);
			let phase = "";
			expect(await start(database)).toBeNull();
			expect(read(database)).toEqual(kept);
			expect(boundaries(database)).toEqual([String(version - 1), String(version)]);
			expect(existsSync(copy)).toBe(true);

			await start(database, async (owner) => {
				phase = await check(database, owner);
			});
			expect(phase).toBe("pass");
			expect(readdirSync(dirname(database)).filter((name) => name.includes(".bak-"))).toEqual([]);
			expect(read(database)).toEqual(kept);
		},
		60_000,
	);

	test("a third quick update keeps the copies of the first two until one check releases all three", async () => {
		const { database, copy } = workspaceAt(203);
		const first = writeCopy(database, 201, 1_600_000_000_000);
		expect(await start(database)).toBeNull();
		expect(boundaries(database)).toEqual(["201", "202", "203"]);
		expect(existsSync(first) && existsSync(copy)).toBe(true);
		expect(await start(database, (owner) => check(database, owner))).toBeNull();
		expect(copies(database)).toEqual([]);
	}, 60_000);

	test("a migration that fails again and again leaves one copy for its schema version", async () => {
		const { database, copy } = workspaceAt(203);
		change(database, "CREATE VIEW org_job_events AS SELECT 1 AS seq, 'x' AS job_id");
		const older = basename(copy);
		expect(await start(database)).toContain("204");
		const [, first = ""] = copies(database);
		for (let attempt = 0; attempt < 3; attempt++) {
			expect(await start(database)).toContain("204");
			expect(boundaries(database)).toEqual(["202", "203"]);
		}
		expect(copies(database)[0]).toBe(older);
		const killed = `${database}.bak-v203-1700000000001`;
		writeFileSync(killed, "half");
		writeFileSync(
			`${killed}.cursor.json`,
			JSON.stringify({ sourcePath: database, sourceSize: 9, sourceMtimeMs: 1, destination: killed, offset: 4 }),
		);
		writeFileSync(`${database}.bak-v203-1700000000002.cursor.json`, "{}");
		change(database, "UPDATE memories SET importance=0.9");
		expect(await start(database)).toContain("204");
		expect(copies(database)).not.toContain(first);
		expect(readdirSync(dirname(database)).filter((name) => name.endsWith(".cursor.json"))).toHaveLength(2);
		expect(boundaries(database)).toEqual(["202", "203"]);
		change(database, "DROP VIEW org_job_events");
		expect(await start(database)).toBeNull();
		expect(read(database)).toEqual(kept);
		expect(boundaries(database)).toEqual(["202", "203"]);
	}, 60_000);

	test("a check that passed before a crash is finished by the next one", async () => {
		const { database } = workspaceAt(203);
		await start(database);
		const newest = pendingMigrationBackupPath(database);
		if (newest === null) throw new Error("The update made no copy");
		expect(
			await start(database, (owner) =>
				markMigrationVerifyTerminal(owner, "complete", migrationVerifyCheckpointKey(newest)),
			),
		).toBeNull();
		expect(copies(database)).toHaveLength(2);
		expect(await start(database, (owner) => check(database, owner))).toBeNull();
		expect(copies(database)).toEqual([]);
	}, 60_000);

	test("damage found later belongs to the newest copy and refuses every further start alike", async () => {
		const { database, copy } = workspaceAt(203);
		await start(database);
		change(
			database,
			"CREATE INDEX wrong ON memories(content); PRAGMA writable_schema=ON; UPDATE sqlite_schema SET sql='CREATE INDEX wrong ON memories(type)' WHERE name='wrong'; PRAGMA writable_schema=RESET",
		);
		let phase = "";
		await start(database, async (owner) => {
			phase = await check(database, owner);
		});
		expect(phase).toBe("failed");
		expect(existsSync(`${copy}.verdict.json`)).toBe(false);
		const before = readdirSync(dirname(database)).filter((name) => name.includes(".bak-"));
		const first = await start(database);
		expect(first).toContain("the database failed integrity verification after an earlier upgrade");
		expect(first).toContain("First: ");
		for (const name of copies(database)) expect(first).toContain(name);
		expect(first).toContain("restore the database from a backup that you know is good");
		expect(await start(database)).toBe(first);
		expect(readdirSync(dirname(database)).filter((name) => name.includes(".bak-"))).toEqual(before);
	}, 60_000);

	test.each(["symlink", "renamed directory"])(
		"a failed check still refuses the start through a %s",
		async (kind) => {
			const { workspace, database, copy } = workspaceAt(203);
			writeFileSync(`${copy}.verdict.json`, JSON.stringify({ status: "failed:integrity-unverified" }));
			const other = join(dirname(workspace), "other");
			if (kind === "symlink") symlinkSync(workspace, other);
			else renameSync(workspace, other);
			const reached = join(other, "data", basename(database));
			expect(await start(reached)).toContain("failed integrity verification");
			expect(read(reached)).toMatchObject({ version: 203 });
			expect(boundaries(reached)).toEqual(["202"]);
		},
		60_000,
	);

	test("a moved workspace cleans up a half-written copy and releases the others after a check", async () => {
		const { workspace, database } = workspaceAt(203);
		const half = `${database}.bak-v203-1700000000001`;
		writeFileSync(half, "half");
		writeFileSync(
			`${half}.cursor.json`,
			JSON.stringify({ sourcePath: database, sourceSize: 9, sourceMtimeMs: 1, destination: half, offset: 4 }),
		);
		const moved = join(dirname(workspace), "moved");
		renameSync(workspace, moved);
		const reached = join(moved, "data", basename(database));
		expect(await start(reached)).toBeNull();
		expect(copies(reached)).toHaveLength(2);
		expect(copies(reached)).not.toContain(basename(half));
		expect(await start(reached, (owner) => check(reached, owner))).toBeNull();
		expect(copies(reached)).toEqual([]);
	}, 60_000);

	test("only a finished migration is recorded in the cursor files", async () => {
		const { database } = workspaceAt(203);
		const finished = (): unknown[] =>
			copies(database).map(
				(name) => JSON.parse(readFileSync(join(dirname(database), `${name}.cursor.json`), "utf8")).upgradeFinished,
			);
		change(database, "CREATE VIEW org_job_events AS SELECT 1 AS seq, 'x' AS job_id");
		expect(await start(database)).toContain("204");
		expect(finished()).toEqual([undefined, undefined]);
		change(database, "DROP VIEW org_job_events");
		expect(await start(database)).toBeNull();
		expect(finished()).toEqual([true, true]);
	}, 60_000);

	test.each(["{", '{"status":""}', '{"status":"complete"}'])(
		"a stored result that cannot be read refuses with the reason: %s",
		async (content) => {
			const { database, copy } = workspaceAt(203);
			writeFileSync(`${copy}.verdict.json`, content);
			expect(await start(database)).toContain(`${copy}.verdict.json is damaged`);
			expect(read(database)).toMatchObject({ version: 203 });
			rmSync(`${copy}.verdict.json`);
			expect(await start(database)).toBeNull();
		},
		60_000,
	);
});

async function runDaemon(
	workspace: string,
	port: number,
	preload?: string,
): Promise<{ readonly output: () => string; readonly exited: Promise<number | null>; readonly pid: number }> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: join(workspace, "..", "home"),
		SIGNET_PATH: workspace,
		SIGNET_WORKSPACE: workspace,
		SIGNET_PORT: String(port),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		SIGNET_DAEMON_ENTRYPOINT: "1",
		SIGNET_DAEMON_URL: `http://127.0.0.1:${port}`,
		SIGNET_TELEMETRY_OPTOUT: "1",
	};
	for (const name of ["HERMES_HOME", "CODEX_HOME", "SIGNET_LOG_FILE", "SIGNET_LOG_DIR"]) delete env[name];
	if (preload !== undefined) env.BUN_OPTIONS = `${env.BUN_OPTIONS ?? ""} --preload=${preload}`.trim();
	let output = "";
	const child = spawn(process.execPath, [join(import.meta.dir, "..", "..", "daemon.ts")], {
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	for (const stream of [child.stdout, child.stderr])
		stream.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
	const { pid } = child;
	if (pid === undefined) throw new Error("The daemon was not started");
	cleanups.push(() => {
		try {
			process.kill(-pid, "SIGKILL");
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
		}
	});
	return { output: () => output, pid, exited: new Promise((resolve) => child.once("close", (code) => resolve(code))) };
}

const QUIET_CONFIG =
	"version: 1\nschema: signet/v1\nname: copies\nmemory:\n  pipelineV2:\n    enabled: false\n  dreaming:\n    enabled: false\nembedding:\n  provider: none\nupdates:\n  auto_install: false\nharnesses: []\n";

interface Health {
	readonly pid: number;
	readonly status: string;
	readonly databaseIntegrity: { readonly state: string; readonly migrationVerification?: string };
}

async function waitUntilReady(port: number, output: () => string): Promise<Health> {
	const url = `http://127.0.0.1:${port}/health`;
	const deadline = Date.now() + 40_000;
	while (Date.now() < deadline) {
		const ready = await fetch(`${url}/ready`, { signal: AbortSignal.timeout(2_000) }).then(
			(response) => response.ok,
			() => false,
		);
		if (ready) return await (await fetch(url)).json();
		await Bun.sleep(100);
	}
	throw new Error(`The daemon did not become ready:\n${output()}`);
}

test("one daemon start finishes the second update and takes writes at once (#2783)", async () => {
	const { workspace, database } = workspaceAt(203);
	writeFileSync(join(workspace, "agent.yaml"), QUIET_CONFIG);
	const port = await reservePort();
	const daemon = await runDaemon(workspace, port);
	const url = `http://127.0.0.1:${port}`;
	const health = await waitUntilReady(port, daemon.output);
	const saved = await fetch(`${url}/api/memory/remember`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ content: "the ferry leaves at noon", type: "fact" }),
	});
	expect(saved.status).toBe(200);
	expect(health.pid).toBe(daemon.pid);
	expect(boundaries(database)).toEqual(["202", "203"]);
}, 60_000);

async function workspaceWithVerificationLoad(): Promise<{
	readonly workspace: string;
	readonly database: string;
	readonly backup: string;
}> {
	const { workspace, database } = workspaceAt(203);
	writeFileSync(join(workspace, "agent.yaml"), `configVersion: 11\n${QUIET_CONFIG}`);
	expect(await start(database)).toBeNull();
	change(
		database,
		`
		CREATE TABLE verify_load(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
		WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<1250000)
		INSERT INTO verify_load SELECT n, printf('%0200x', n*15485863%32452843) FROM ids;
		CREATE INDEX verify_load_value ON verify_load(value);
	`,
	);
	const backup = pendingMigrationBackupPath(database);
	if (backup === null) throw new Error("The update made no rollback copy");
	return { workspace, database, backup };
}

test("the owner answers requests during post-migration verification (#2732)", async () => {
	const { workspace, backup } = await workspaceWithVerificationLoad();
	const port = await reservePort();
	const daemon = await runDaemon(workspace, port);
	const url = `http://127.0.0.1:${port}`;
	expect((await waitUntilReady(port, daemon.output)).pid).toBe(daemon.pid);
	const deadline = Date.now() + 40_000;
	let running = false;
	while (Date.now() < deadline && existsSync(backup)) {
		const health: Health = await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(2_000) })).json();
		if (health.databaseIntegrity.migrationVerification === "running") {
			expect(health.status).toBe("healthy");
			running = true;
			break;
		}
		await Bun.sleep(50);
	}
	if (!running) throw new Error(`Did not observe post-migration verification:\n${daemon.output()}`);
	const response = await fetch(`${url}/api/agents`, { signal: AbortSignal.timeout(500) }).catch((error: unknown) => {
		throw new Error("The owner did not answer during the full check", { cause: error });
	});
	expect(response.status).toBe(200);
	expect(existsSync(backup)).toBe(true);
	await waitForCondition(() => (existsSync(backup) ? undefined : true), daemon.output);
}, 90_000);

async function waitForCondition<Value>(get: () => Value | undefined, message: () => string): Promise<Value> {
	const deadline = Date.now() + 40_000;
	while (Date.now() < deadline) {
		const value = get();
		if (value !== undefined) return value;
		await Bun.sleep(20);
	}
	throw new Error(message());
}

const seedViolation = (database: string): void =>
	change(
		database,
		"CREATE TABLE verifier_check(value INTEGER CHECK (value > 0)); PRAGMA ignore_check_constraints=ON; INSERT INTO verifier_check VALUES(-1)",
	);

function schemaCookie(database: string): unknown {
	const db = openConnection(database, { networkFilesystem: false, now: new Date().toISOString(), readonly: true });
	try {
		return db.prepare("PRAGMA schema_version").get();
	} finally {
		db.close();
	}
}

test.each([false, true])(
	"a save during verification preserves the verdict (damaged: %s)",
	async (damaged) => {
		const { workspace, database } = workspaceAt(203);
		writeFileSync(join(workspace, "agent.yaml"), `configVersion: 11\n${QUIET_CONFIG}`);
		expect(await start(database)).toBeNull();
		const backup = pendingMigrationBackupPath(database);
		if (backup === null) throw new Error("The update made no rollback copy");
		if (damaged) seedViolation(database);
		const entered = join(workspace, "verifier-entered");
		const proceed = join(workspace, "verifier-proceed");
		const preload = join(workspace, "wait-for-save.ts");
		writeFileSync(
			preload,
			`import { existsSync, writeFileSync } from "node:fs";
if (process.env.SIGNET_MIGRATION_VERIFIER_DB) {
	writeFileSync(${JSON.stringify(entered)}, "");
	while (!existsSync(${JSON.stringify(proceed)})) await Bun.sleep(10);
}`,
		);
		const port = await reservePort();
		const daemon = await runDaemon(workspace, port, preload);
		expect((await waitUntilReady(port, daemon.output)).pid).toBe(daemon.pid);
		await waitForCondition(() => (existsSync(entered) ? true : undefined), daemon.output);
		const before = schemaCookie(database);
		const url = `http://127.0.0.1:${port}`;
		const remember = (content: string) =>
			fetch(`${url}/api/memory/remember`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ content, project: join(workspace, "new-project") }),
				signal: AbortSignal.timeout(5_000),
			});
		expect((await remember("New project notes during upgrade verification")).status).toBe(200);
		expect(schemaCookie(database)).not.toEqual(before);
		writeFileSync(proceed, "");
		const verdict = await waitForCondition(
			() =>
				/Global integrity check (passed;|FAILED;)|Migration integrity verify incomplete;/.exec(daemon.output())?.[0],
			daemon.output,
		);
		if (damaged) {
			const health: Health = await (await fetch(`${url}/health`)).json();
			expect(health.databaseIntegrity.state).toBe("corrupt");
			expect((await remember("Do not save after an integrity failure")).status).toBe(503);
			expect(existsSync(backup)).toBe(true);
		} else {
			expect(verdict).toBe("Global integrity check passed;");
			expect(existsSync(backup)).toBe(false);
		}
		expect(checkpoint(database, migrationVerifyCheckpointKey(backup))).toEqual({
			status: damaged ? MIGRATION_VERIFY_FAILED_STATUS : "complete",
			attempt_count: 1,
		});
	},
	90_000,
);

test.each([1, MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS])(
	"a failed commit of a damaged verdict leaves writes blocked (attempt %i)",
	async (attempt) => {
		const { database, copy } = workspaceAt(LATEST_SCHEMA_VERSION);
		const key = migrationVerifyCheckpointKey(copy);
		seedViolation(database);
		if (attempt > 1)
			change(
				database,
				`INSERT INTO db_integrity_checkpoints(checkpoint_key, status, attempt_count, updated_at)
VALUES('${key}', 'running', ${attempt - 1}, '2026-01-01')`,
			);
		change(
			database,
			`CREATE TRIGGER reject_failed_verdict BEFORE UPDATE ON db_integrity_checkpoints
WHEN NEW.status = '${MIGRATION_VERIFY_FAILED_STATUS}' BEGIN SELECT RAISE(ABORT, 'verdict commit refused'); END`,
		);
		let blocked = false;
		const published: string[] = [];
		const errors: unknown[] = [];
		let failure: unknown;
		expect(
			await start(database, async (owner) => {
				try {
					const result = await runMigrationIntegrityVerifyGate({
						owner,
						backupPath: copy,
						supervisor: { database, signal: new AbortController().signal, onStart: () => {} },
						pruneBackup: () => {
							throw new Error("Must retain the rollback copy");
						},
						publishStatus: (status) => published.push(status),
						log: (_message, details) => {
							if (details?.error !== undefined) errors.push(details.error);
						},
						armWriteBlock: () => {
							blocked = true;
							owner.setWriteBlocked(true);
						},
					});
					failure = result.phase;
				} catch (error) {
					failure = error instanceof Error ? error.message : String(error);
				}
				if (blocked)
					expect(() =>
						owner.submit(
							{ kind: "query", statement: { sql: "INSERT INTO verifier_check VALUES(1)", result: "run" } },
							{ operation: "application.write", lane: "write", deadlineMs: 1_000 },
						),
					).toThrow(DbOwnerWritesBlockedError);
			}),
		).toBeNull();
		expect(published.at(-1)).toBe("corrupt");
		expect(blocked).toBe(true);
		expect(failure).toBe("failed");
		expect(errors).toEqual([expect.stringContaining("verdict commit refused")]);
		expect(readMigrationVerifySidecarStatus(copy)).toBe(MIGRATION_VERIFY_FAILED_STATUS);
		expect(checkpoint(database, key)).toEqual({ status: "running", attempt_count: attempt });
	},
	60_000,
);

test("the eighth migration check runs inside the owner", async () => {
	const { database, copy } = workspaceAt(LATEST_SCHEMA_VERSION);
	const key = migrationVerifyCheckpointKey(copy);
	const before = MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS - 2;
	change(
		database,
		`INSERT INTO db_integrity_checkpoints(checkpoint_key, status, attempt_count, updated_at)
VALUES('${key}', 'running', ${before}, '2026-01-01')`,
	);
	let launchedHelper = false;
	let pruned = false;
	expect(
		await start(database, async (owner) => {
			const epoch = owner.health().coreEpoch;
			if (epoch === undefined) throw new Error("Missing owner epoch");
			const previous = await startMigrationVerifyAttempt(owner, key, MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS, epoch);
			expect(previous.verifier).toBeDefined();
			await expect(
				runMigrationIntegrityVerifyGate({
					owner,
					backupPath: copy,
					supervisor: {
						database,
						signal: new AbortController().signal,
						onStart: () => {
							launchedHelper = true;
						},
					},
					pruneBackup: () => {
						pruned = true;
					},
				}),
			).resolves.toMatchObject({ phase: "pass", attemptCount: MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS });
		}),
	).toBeNull();
	expect(launchedHelper).toBe(false);
	expect(pruned).toBe(true);
	expect(checkpoint(database, key)).toEqual({
		status: "complete",
		attempt_count: MIGRATION_VERIFY_MAX_INCOMPLETE_ATTEMPTS,
	});
}, 60_000);

test.each([false, true])(
	"the helper stops when WAL has no disk allowance (after launch: %s)",
	async (afterLaunch) => {
		const { database, copy } = workspaceAt(LATEST_SCHEMA_VERSION);
		const disk = await filesystem.statfs(dirname(database));
		let launched = false;
		expect(
			await start(database, async (owner) => {
				const epoch = owner.health().coreEpoch;
				if (epoch === undefined) throw new Error("Missing owner epoch");
				const { verifier } = await startMigrationVerifyAttempt(owner, migrationVerifyCheckpointKey(copy), 5_000, epoch);
				if (verifier == null) throw new Error("The WAL database did not issue a verifier ticket");
				const space = spyOn(filesystem, "statfs").mockResolvedValue({ ...disk, bavail: 0 });
				if (afterLaunch) space.mockResolvedValueOnce(disk);
				try {
					await expect(
						verifyWithHelper({
							owner,
							database,
							verifier,
							budget: fullIntegrityBudget(5_000),
							log: (message) => {
								if (message === "Migration integrity verifier started") launched = true;
							},
						}),
					).rejects.toThrow(/WAL growth/);
					expect(space).toHaveBeenCalledWith(dirname(database));
				} finally {
					space.mockRestore();
				}
			}),
		).toBeNull();
		expect(launched).toBe(afterLaunch);
	},
	60_000,
);

function processStopped(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return process.platform === "linux" && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "ENOENT")) return true;
		throw error;
	}
}

function checkpoint(database: string, key: string): unknown {
	const db = openConnection(database, { networkFilesystem: false, now: new Date().toISOString(), readonly: true });
	try {
		return db.prepare("SELECT status, attempt_count FROM db_integrity_checkpoints WHERE checkpoint_key=?").get(key);
	} finally {
		db.close();
	}
}

test.each(["verifier", "daemon"])(
	"SIGKILL of the %s retains the rollback copy without recording a pass",
	async (target) => {
		const { workspace, database, backup } = await workspaceWithVerificationLoad();
		const port = await reservePort();
		const daemon = await runDaemon(workspace, port);
		const health = await waitUntilReady(port, daemon.output);
		expect(health.pid).toBe(daemon.pid);
		const verifier = await waitForCondition(
			() => /Migration integrity verifier started[^\n]*"pid":(\d+)/.exec(daemon.output())?.[1],
			daemon.output,
		);
		const verifierPid = Number(verifier);
		process.kill(target === "daemon" ? daemon.pid : verifierPid, "SIGKILL");
		await waitForCondition(
			() => (processStopped(verifierPid) ? true : undefined),
			() => `Verifier ${verifierPid} survived ${target} exit`,
		);
		if (target === "verifier") {
			await waitForCondition(
				() =>
					daemon.output().includes("Migration integrity verify incomplete; next attempt scheduled") ? true : undefined,
				daemon.output,
			);
			const response = await fetch(`http://127.0.0.1:${port}/api/agents`, { signal: AbortSignal.timeout(2_000) });
			expect(response.status).toBe(200);
			process.kill(daemon.pid, "SIGTERM");
		}
		await daemon.exited;
		expect(existsSync(backup)).toBe(true);
		expect(checkpoint(database, migrationVerifyCheckpointKey(backup))).toEqual({ status: "running", attempt_count: 1 });
	},
	90_000,
);

test("the migration snapshot detects CHECK violations and its verdict is single-use and bound to the live database", async () => {
	const { database, copy } = workspaceAt(LATEST_SCHEMA_VERSION);
	change(
		database,
		"CREATE TABLE verifier_check(value INTEGER CHECK (value > 0)); PRAGMA ignore_check_constraints=ON; INSERT INTO verifier_check VALUES(-1)",
	);
	copyFileSync(database, copy);
	let foreignEpoch: number | undefined;
	expect(
		await start(copy, async (owner) => {
			foreignEpoch = owner.health().coreEpoch;
		}),
	).toBeNull();
	const foreign = openConnection(copy, { networkFilesystem: false, readonly: true, now: new Date().toISOString() });
	const foreignSchema: unknown = foreign.prepare("PRAGMA schema_version").get();
	foreign.close();
	const key = migrationVerifyCheckpointKey(copy);
	expect(
		await start(database, async (owner) => {
			const epoch = owner.health().coreEpoch;
			if (epoch === undefined) throw new Error("Missing owner epoch");
			const { verifier } = await startMigrationVerifyAttempt(owner, key, 5_000, epoch);
			if (verifier == null) throw new Error("The WAL database did not issue a verifier ticket");
			expect(foreignEpoch).toBe(verifier.ownerEpoch);
			expect(foreignSchema).toMatchObject({ schema_version: verifier.schemaVersion });
			const request = JSON.stringify([verifier, fullIntegrityBudget(5_000)]);
			await expect(verifyMigrationSnapshot(copy, request)).rejects.toThrow("Migration verifier checkpoint is missing");
			const result = await verifyMigrationSnapshot(database, request);
			expect(result.check).toMatchObject({
				ok: false,
				phase: "complete",
				messages: ["CHECK constraint failed in verifier_check"],
			});
			await expect(markMigrationVerifyTerminal(owner, "complete", key)).rejects.toThrow(
				"Checkpoint terminal status conflict",
			);
			for (const other of [
				{ ...verifier, checkId: "other-check" },
				{ ...verifier, schemaVersion: verifier.schemaVersion + 1 },
				{ ...verifier, ownerEpoch: verifier.ownerEpoch + 1 },
			]) {
				await expect(
					settleMigrationVerifyAttempt(
						owner,
						{ ...result, verifier: other },
						MIGRATION_VERIFY_FAILED_STATUS,
						MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS,
					),
				).rejects.toThrow("no longer live");
			}
			await settleMigrationVerifyAttempt(
				owner,
				result,
				MIGRATION_VERIFY_FAILED_STATUS,
				MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS,
			);
			await expect(
				settleMigrationVerifyAttempt(
					owner,
					result,
					MIGRATION_VERIFY_FAILED_STATUS,
					MIGRATION_VERIFY_ATTEMPT_DEADLINE_MS,
				),
			).rejects.toThrow("no longer live");
		}),
	).toBeNull();
	expect(checkpoint(database, key)).toEqual({ status: "failed:integrity-unverified", attempt_count: 1 });
	const db = openConnection(database, { networkFilesystem: false, now: new Date().toISOString(), readonly: true });
	try {
		expect(db.prepare("SELECT target_id FROM audit_events WHERE action='database.migration_verify'").all()).toEqual([
			{ target_id: key },
		]);
	} finally {
		db.close();
	}
}, 60_000);

test("a replacement owner cannot authorize the previous epoch's verifier", async () => {
	const { database, copy } = workspaceAt(LATEST_SCHEMA_VERSION);
	const now = new Date().toISOString();
	const checkpointKey = migrationVerifyCheckpointKey(copy);
	const host = open(database, { networkFilesystem: false, now });
	const requestId = crypto.randomUUID();
	let result: Awaited<ReturnType<typeof verifyMigrationSnapshot>>;
	try {
		const { verifier } = host.call<IntegrityCheckpointAttemptResponse>(
			"integrity.checkpointAttempt",
			{
				requestId,
				now,
				principal: INTEGRITY_PRINCIPAL,
				checkpointKey,
				expectedStatus: "running",
				verifierEpoch: host.epoch,
			},
			requestId,
		);
		if (verifier == null) throw new Error("The WAL database did not issue a verifier ticket");
		result = await verifyMigrationSnapshot(database, JSON.stringify([verifier, fullIntegrityBudget(5_000)]));
		expect(result.check).toMatchObject({ ok: true, phase: "complete" });
	} finally {
		host.close();
	}
	const replacement = open(database, { networkFilesystem: false, now });
	try {
		expect(replacement.epoch).toBeGreaterThan(result.verifier.ownerEpoch);
		expect(replacement.connection().prepare("PRAGMA schema_version").get()).toMatchObject({
			schema_version: result.verifier.schemaVersion,
		});
		const terminalId = crypto.randomUUID();
		expect(() =>
			replacement.call(
				"integrity.checkpointTerminal",
				{
					requestId: terminalId,
					now,
					principal: INTEGRITY_PRINCIPAL,
					checkpointKey,
					expectedStatus: "running",
					status: "complete",
					verification: { ...result, verifier: { ...result.verifier, ownerEpoch: replacement.epoch } },
				},
				terminalId,
			),
		).toThrow("no longer live");
	} finally {
		replacement.close();
	}
	expect(checkpoint(database, checkpointKey)).toEqual({ status: "running", attempt_count: 1 });
});

test("a rollback-journal database counts the attempt without issuing a verifier ticket", () => {
	const { database, copy } = workspaceAt(LATEST_SCHEMA_VERSION);
	const now = new Date().toISOString();
	const host = open(database, { networkFilesystem: true, now });
	try {
		const requestId = crypto.randomUUID();
		const result = host.call<IntegrityCheckpointAttemptResponse>(
			"integrity.checkpointAttempt",
			{
				requestId,
				now,
				principal: INTEGRITY_PRINCIPAL,
				checkpointKey: migrationVerifyCheckpointKey(copy),
				expectedStatus: "running",
				verifierEpoch: host.epoch,
			},
			requestId,
		);
		expect(result.checkpoint.attemptCount).toBe(1);
		expect(result.verifier).toBeUndefined();
	} finally {
		host.close();
	}
});

test("a daemon that cannot read the stored check state starts and reports it as unverified", async () => {
	const { workspace, database } = workspaceAt(203);
	writeFileSync(join(workspace, "agent.yaml"), QUIET_CONFIG);
	expect(await start(database)).toBeNull();
	const newest = pendingMigrationBackupPath(database);
	if (newest === null) throw new Error("The update made no copy");
	change(
		database,
		`PRAGMA ignore_check_constraints=ON; INSERT INTO db_integrity_checkpoints(checkpoint_key,status,attempt_count,updated_at) VALUES('${migrationVerifyCheckpointKey(newest)}','unknown',0,'2026-01-01')`,
	);
	const port = await reservePort();
	const daemon = await runDaemon(workspace, port);
	expect((await waitUntilReady(port, daemon.output)).databaseIntegrity.state).toBe("degraded");
	expect(daemon.output()).toContain("Could not read the stored migration check state");
}, 60_000);

test("a daemon on a database that failed its check says what to do, twice alike (#2783)", async () => {
	const { workspace, copy } = workspaceAt(203);
	writeFileSync(join(workspace, "agent.yaml"), "version: 1\nschema: signet/v1\nname: copies\nharnesses: []\n");
	writeFileSync(
		`${copy}.verdict.json`,
		JSON.stringify({ status: "failed:integrity-unverified", findingsCount: 2, firstFinding: "row 1 missing" }),
	);
	const messages: (string | undefined)[] = [];
	for (let run = 0; run < 2; run++) {
		const daemon = await runDaemon(workspace, await reservePort());
		expect(await daemon.exited).toBe(1);
		expect(daemon.output()).not.toContain("must initialize before serving jobs");
		expect(daemon.output()).not.toContain("Database has closed");
		messages.push(/the database failed integrity verification[^\n]*/.exec(daemon.output())?.[0]);
	}
	expect(messages[0]).toContain("Problems found: 2. First: row 1 missing.");
	expect(messages[0]).toContain(basename(copy));
	expect(messages[1]).toBe(messages[0]);
	expect(readFileSync(copy).length).toBeGreaterThan(0);
}, 60_000);
