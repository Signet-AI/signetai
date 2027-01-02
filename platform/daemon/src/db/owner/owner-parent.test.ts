import { migrate, openConnection } from "@signet/core-binding";
import { resolveWorkspaceLayout } from "@signet/core";
import type { DbOwnerEvent, DbOwnerRequest } from "./protocol";
import { DbOwnerLineBuffer } from "./line-buffer";
import { loadMemoryConfig } from "../../config/memory-config";
import { localTestReadScope } from "../../recall/scope/test-support/local-read-scope";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { pipeline } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("DB owner parent binding", () => {
	test.each([
		["projection", "shutdown"],
		["projection", "retire_writes"],
		["recall", "shutdown"],
		["recall", "eof"],
		["recall", "retire_writes"],
		["recall", "rollback"],
		["autocommit", "retire_writes"],
		["vacuum", "retire_writes"],
		["transcript", "retire_writes"],
		["scoped head", "retire_writes"],
		["committed transaction", "shutdown"],
	] as const)(
		"handles %s across %s",
		async (kind, command) => {
			const directory = mkdtempSync(join(tmpdir(), "owner-retiring-write-"));
			const data = kind === "transcript" ? join(directory, "memory") : directory;
			if (data !== directory) mkdirSync(data);
			const dbPath = join(data, kind === "transcript" ? "memories.db" : "memory.db");
			const entered = join(data, "entered");
			const released = join(data, "release");
			const fixture = join(import.meta.dir, "../../../test-support/retiring-write-worker.ts");
			const importFilter = {
				recall: /memory-search$/,
				autocommit: /audit-owner$/,
				projection: /$^/,
				vacuum: /maintenance\/vacuum$/,
				transcript: /store\/session-transcripts$/,
				"scoped head": /$^/,
				"committed transaction": /$^/,
			}[kind];
			const committedFixture = join(import.meta.dir, "../../../test-support/committed-owner-result.ts");
			const commitGate = join(directory, "commit-gate");
			const workerPath = join(directory, "db-owner-worker.js");
			const now = new Date().toISOString();
			let worker: ReturnType<typeof launch> | undefined;
			function launch() {
				const args = command === "rollback" ? ["--preload", fixture, workerPath] : [workerPath];
				return spawn(process.execPath, args, {
					stdio: ["pipe", "pipe", "inherit"],
					env: {
						...process.env,
						SIGNET_DB_OWNER_DB_PATH: dbPath,
						SIGNET_DB_OWNER_WORKER: "1",
						SIGNET_DB_OWNER_PARENT_PID: String(process.pid),
						SIGNET_TEST_RETIRE_COMMAND: command,
						SIGNET_TEST_COMMITTED_OWNER_RESULT_GATE: commitGate,
					},
				});
			}
			try {
				const built = await Bun.build({
					entrypoints: [join(import.meta.dir, "db-owner-worker.ts")],
					target: "bun",
					outdir: directory,
					external: ["@signet/core-binding", "@signet/core"],
					plugins: [
						{
							name: "pause owner import",
							setup(build) {
								if (kind === "committed transaction") {
									build.onLoad({ filter: /db-owner-worker\.ts$/ }, ({ path }) => ({
										contents: `import { withWritePrincipal } from ${JSON.stringify(committedFixture)};\n${readFileSync(path, "utf8").replace("	withWritePrincipal,\n", "")}`,
										loader: "ts",
									}));
								} else if (kind === "projection") {
									build.onLoad({ filter: /db-owner-worker\.ts$/ }, ({ path }: { path: string }) => {
										const source = readFileSync(path, "utf8");
										const dispatch = "const result = isolationCommand(coreHandle, job.request.command);";
										if (!source.includes(dispatch)) throw new Error("Native owner command dispatch not found");
										return {
											contents: source.replace(
												dispatch,
												`if (job.request.command.op === "index.project") await import(${JSON.stringify(fixture)});\n${dispatch}`,
											),
											loader: "ts",
										};
									});
								} else if (command !== "rollback") {
									build.onResolve({ filter: importFilter }, (args) =>
										args.kind === "dynamic-import" ? { path: fixture } : undefined,
									);
								}
							},
						},
					],
				});
				if (!built.success) throw new Error(built.logs.join("\n"));
				symlinkSync(join(import.meta.dir, "../../../node_modules"), join(directory, "node_modules"), "junction");
				migrate(dbPath, { networkFilesystem: false, now });
				if (kind === "vacuum") {
					const legacy = new Database(dbPath);
					try {
						legacy.exec("PRAGMA auto_vacuum=NONE; VACUUM");
					} finally {
						legacy.close();
					}
				}
				const child = launch();
				worker = child;
				const events: DbOwnerEvent[] = [];
				const input = new DbOwnerLineBuffer();
				child.stdout.setEncoding("utf8");
				child.stdout.on("data", (chunk: string) => {
					for (const line of input.read(chunk)) if (line.length > 0) events.push(JSON.parse(line));
				});
				const submit = (id: string, lane: "read" | "write" | "maintenance", request: DbOwnerRequest): void => {
					const now = Date.now();
					child.stdin.write(
						`${JSON.stringify({
							type: "submit",
							job: {
								id,
								operation: id,
								lane,
								enqueuedAt: now,
								deadlineAt: now + 15_000,
								estimatedWorkUnits: 1,
								request,
							},
						})}\n`,
					);
				};
				const waitFor = async (predicate: () => boolean): Promise<void> => {
					const deadline = Date.now() + 10_000;
					while (!predicate() && child.exitCode === null && Date.now() < deadline) await Bun.sleep(5);
				};
				const resultFor = (id: string) => events.find((event) => event.type === "result" && event.jobId === id);
				await waitFor(() => events.some((event) => event.type === "ready"));
				submit("init", "maintenance", { kind: "initialize", agentsDir: directory });
				await waitFor(() => resultFor("init") !== undefined);
				expect(resultFor("init")).toMatchObject({ outcome: "completed" });
				if (kind === "committed transaction") {
					writeFileSync(commitGate, "");
					submit("pending", "write", {
						kind: "transaction",
						transaction: { statements: [{ sql: "CREATE TABLE committed_fixture (n INTEGER)", result: "run" }] },
					});
					await waitFor(() => existsSync(`${commitGate}.committed`));
					expect(existsSync(`${commitGate}.committed`)).toBe(true);
					child.stdin.write(`${JSON.stringify({ type: command })}\n`);
					await waitFor(() => child.exitCode !== null);
					expect(child.exitCode).toBe(0);
					const db = new Database(dbPath, { readonly: true });
					try {
						expect(db.query("SELECT n FROM committed_fixture").all()).toEqual([]);
					} finally {
						db.close();
					}
					expect(resultFor("pending")).toMatchObject({
						outcome: "owner_died",
						error: { code: "DB_OWNER_COMMITTED_WITHOUT_RESULT" },
					});
					return;
				}
				if (kind === "scoped head") {
					const inspect = (content: string): DbOwnerRequest => ({
						kind: "memory_head",
						request: {
							action: "inspect",
							agentId: "agent-a",
							content: `<!-- signet-generated-memory -->\n${content}`,
							readScope: { ...localTestReadScope("agent-a"), compartments: [] },
						},
					});
					const staleHead = { outcome: "completed", result: { generated: true, status: "stale" } };
					submit("before", "read", inspect("first"));
					await waitFor(() => resultFor("before") !== undefined);
					expect(resultFor("before")).toMatchObject(staleHead);
					child.stdin.write(`${JSON.stringify({ type: command })}\n`);
					submit("after", "read", inspect("different content"));
					await waitFor(() => resultFor("after") !== undefined);
					expect(resultFor("after")).toMatchObject(staleHead);
					return;
				}
				let recallRequest: DbOwnerRequest | undefined;
				if (kind === "recall") {
					submit("seed", "write", {
						kind: "transaction",
						transaction: {
							statements: [
								{
									sql: "INSERT INTO memories(id,content,type,agent_id,visibility,created_at,updated_at,updated_by) VALUES('fixture','owner retirement fixture','fact','agent-a','global',datetime('now'),datetime('now'),'test')",
									result: "run",
								},
							],
						},
					});
					await waitFor(() => resultFor("seed") !== undefined);
					expect(resultFor("seed")).toMatchObject({ outcome: "completed" });
					const raw = loadMemoryConfig(directory);
					recallRequest = {
						kind: "recall",
						payload: {
							agentId: "agent-a",
							queryEmbedding: null,
							params: {
								query: "owner retirement fixture",
								keywordQuery: "owner retirement fixture",
								limit: 5,
								agentId: "agent-a",
								readScope: localTestReadScope("agent-a"),
								readPolicy: "isolated",
								trackRecallAccess: true,
								claimRecallResults: false,
							},
							config: {
								...raw,
								embedding: { ...raw.embedding, provider: "none" },
								search: { ...raw.search, rehearsal_enabled: false, min_score: 0 },
								pipelineV2: {
									...raw.pipelineV2,
									graph: { ...raw.pipelineV2.graph, enabled: false },
									reranker: { ...raw.pipelineV2.reranker, enabled: false },
								},
							},
						},
					};
					submit("pending", "read", recallRequest);
				} else if (kind === "autocommit") {
					submit("seed", "write", {
						kind: "transaction",
						transaction: {
							statements: [
								{
									sql: "INSERT INTO api_keys(id,prefix,name,key_hash,kind,created_at) VALUES('retirement-key','retirement','retirement','fixture','connector',datetime('now'))",
									result: "run",
								},
							],
						},
					});
					await waitFor(() => resultFor("seed") !== undefined);
					expect(resultFor("seed")).toMatchObject({ outcome: "completed" });
					submit("pending", "write", {
						kind: "connector_errors",
						input: { keyId: "retirement-key", record: { status: 403, reason: "denied", requestId: "fixture" } },
					});
				} else if (kind === "vacuum") {
					submit("pending", "maintenance", { kind: "vacuum_conversion" });
				} else if (kind === "transcript") {
					submit("pending", "write", {
						kind: "session_transcript_capture",
						input: {
							kind: "audit",
							input: {
								basePath: directory,
								agentId: "agent-a",
								sourceIdentity: "retirement-audit",
								sourcePath: null,
								sourceSha256: null,
								sourceSizeBytes: null,
								sourceFormat: null,
								sessionId: "retirement-audit",
								sessionKey: "retirement-audit",
							},
						},
					});
				} else {
					submit("pending", "write", {
						kind: "embedding_projection",
						command: {
							op: "index.project",
							payload: {
								requestId: "projection-retirement",
								now,
								principal: { kind: "local" },
								store: "embeddings",
								projection: "vec_embeddings",
								mode: { kind: "reset", ids: [], dimensions: 17 },
							},
						},
					});
				}
				if (command === "rollback") {
					await waitFor(() => resultFor("pending") !== undefined);
					expect(resultFor("pending")).toMatchObject({
						outcome: "failed",
						error: { message: "injected access-tracking commit failure" },
					});
					await waitFor(() => child.exitCode !== null);
					expect(child.exitCode).toBe(1);
					const db = new Database(dbPath, { readonly: true });
					try {
						expect(db.query("SELECT access_count FROM memories WHERE id='fixture'").get()).toEqual({ access_count: 0 });
					} finally {
						db.close();
					}
					return;
				}
				await waitFor(() => existsSync(entered));
				expect(existsSync(entered)).toBe(true);
				if (command === "eof") child.stdin.end();
				else child.stdin.write(`${JSON.stringify({ type: command })}\n`);
				await waitFor(() => resultFor("pending") !== undefined);
				if (command !== "retire_writes") {
					await waitFor(() => child.exitCode !== null);
					expect(child.exitCode).toBe(0);
				}
				if (command === "retire_writes" && recallRequest !== undefined) {
					submit("after-retirement", "read", recallRequest);
					await waitFor(() => resultFor("after-retirement") !== undefined);
					const recalled = { outcome: "completed", result: { results: [expect.objectContaining({ id: "fixture" })] } };
					expect(resultFor("after-retirement")).toMatchObject(recalled);
					expect(resultFor("pending")).toMatchObject(recalled);
				}
				const db = openConnection(dbPath, { readonly: true, networkFilesystem: false, now });
				try {
					if (kind === "recall")
						expect(db.prepare("SELECT access_count FROM memories WHERE id='fixture'").get()).toEqual({
							access_count: 0,
						});
					else if (kind === "autocommit")
						expect(
							db
								.prepare(
									"SELECT count(*) AS n FROM audit_events WHERE target_id='retirement-key' AND action='auth.failure'",
								)
								.get(),
						).toEqual({ n: 0 });
					else if (kind === "vacuum") expect(db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 0 });
					else if (kind === "transcript")
						expect(existsSync(join(resolveWorkspaceLayout(directory).runtime, "logs", "transcripts"))).toBe(false);
					else
						expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='vec_embeddings'").get()?.sql).not.toContain(
							"FLOAT[17]",
						);
				} finally {
					db.close();
				}
				expect(existsSync(released)).toBe(command === "retire_writes");
				if (kind !== "recall" || command !== "retire_writes") {
					expect(resultFor("pending")).toMatchObject({
						outcome: "failed",
						error: { code: command === "retire_writes" ? "STALE_EPOCH" : "DB_OWNER_RETIRING" },
					});
				}
			} finally {
				if (worker !== undefined && worker.exitCode === null && worker.signalCode === null) {
					const exited = new Promise<void>((resolve) => worker?.once("exit", () => resolve()));
					worker.kill("SIGKILL");
					await exited;
				}
				rmSync(directory, { recursive: true, force: true });
			}
		},
		45_000,
	);

	test("an owner whose expected parent is not its parent refuses to open the database", async () => {
		const directory = mkdtempSync(join(tmpdir(), "owner-parent-"));
		const dbPath = join(directory, "memory.db");
		migrate(dbPath, { networkFilesystem: false, now: new Date().toISOString() });
		const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
		const expectedParent = exited.pid;
		expect(expectedParent).toBeGreaterThan(0);
		expect(expectedParent).not.toBe(process.pid);
		const worker = spawn(process.execPath, [join(import.meta.dir, "db-owner-worker.ts")], {
			env: {
				...process.env,
				SIGNET_DB_OWNER_DB_PATH: dbPath,
				SIGNET_DB_OWNER_WORKER: "1",
				SIGNET_DB_OWNER_PARENT_PID: String(expectedParent),
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		worker.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		const exit = new Promise<number | null>((resolve) => worker.once("exit", (code) => resolve(code)));
		try {
			const code = await Promise.race([exit, Bun.sleep(30_000).then(() => "running" as const)]);
			expect(code).toBe(1);
			expect(stdout).not.toContain('"type":"ready"');
		} finally {
			if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
			await Promise.race([exit, Bun.sleep(10_000)]);
			rmSync(directory, { recursive: true, force: true });
		}
	}, 60_000);

	async function orphanScenario(
		jobId: string,
		request: unknown,
		options: {
			readonly warm?: unknown;
			readonly holdWriteLock: boolean;
			readonly pausedBacklog?: number;
			readonly commitProbeTable?: string;
			readonly rewrite?: "vacuum" | "vacuum-copyback" | "snapshot";
		},
	): Promise<{
		readonly result: Record<string, unknown> | undefined;
		readonly workerExited: boolean;
		readonly backlogDelivered: number;
	}> {
		const directory = mkdtempSync(join(tmpdir(), "owner-orphan-job-"));
		const dbPath = join(directory, "memory.db");
		const releaseFile = join(directory, "release-parent");
		migrate(dbPath, { networkFilesystem: false, now: new Date().toISOString() });
		const destination = join(directory, "partial-snapshot.db");
		const vacuumState = (db: Database) => ({
			pages: db.query("PRAGMA page_count").get(),
			mode: db.query("PRAGMA auto_vacuum").get(),
		});
		let beforeRewrite: ReturnType<typeof vacuumState> | undefined;
		if (options.rewrite !== undefined) {
			const seed = new Database(dbPath);
			try {
				seed.exec(`PRAGMA journal_mode=DELETE; PRAGMA auto_vacuum=NONE; VACUUM;
					CREATE TABLE rewrite_fixture (data BLOB);
					WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<40000)
					INSERT INTO rewrite_fixture SELECT zeroblob(8192) FROM n;
					DELETE FROM rewrite_fixture WHERE rowid % 4 = 0`);
				beforeRewrite = vacuumState(seed);
			} finally {
				seed.close();
			}
		}
		const pauseFile = join(directory, "pause-reader");
		const parentArgs = [
			join(import.meta.dir, "../../../test-support/orphan-parent.ts"),
			join(import.meta.dir, "db-owner-worker.ts"),
			dbPath,
			releaseFile,
		];
		const commitMarker = join(directory, "commit-started");
		const parent = spawn(process.execPath, parentArgs, {
			stdio: ["pipe", "pipe", "inherit"],
			detached: true,
			env: {
				...process.env,
				...(options.commitProbeTable === undefined
					? {}
					: { SIGNET_DB_OWNER_TEST_COMMIT_STARTED: commitMarker, SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS: "5000" }),
			},
		});
		const reader =
			options.pausedBacklog === undefined
				? undefined
				: spawn(process.execPath, [join(import.meta.dir, "../../../test-support/slow-reader.ts"), pauseFile], {
						stdio: ["pipe", "pipe", "inherit"],
					});
		if (reader !== undefined)
			pipeline(parent.stdout, reader.stdin, (error) => {
				if (error && !reader.killed) reader.kill();
			});
		const stdout = reader === undefined ? parent.stdout : reader.stdout;
		const parentExited = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
		const events: Record<string, unknown>[] = [];
		let buffered = "";
		stdout.on("data", (chunk: Buffer) => {
			buffered += chunk.toString("utf8");
			let newline = buffered.indexOf("\n");
			while (newline !== -1) {
				events.push(JSON.parse(buffered.slice(0, newline)));
				buffered = buffered.slice(newline + 1);
				newline = buffered.indexOf("\n");
			}
		});
		const waitFor = async (predicate: () => boolean, timeoutMs: number, intervalMs = 10): Promise<boolean> => {
			const deadline = Date.now() + timeoutMs;
			while (!predicate() && Date.now() < deadline) await Bun.sleep(intervalMs);
			return predicate();
		};
		const submit = (id: string, lane: string, body: unknown): void => {
			const now = Date.now();
			parent.stdin?.write(
				`${JSON.stringify({
					type: "submit",
					job: {
						id,
						operation: id,
						lane,
						workloadClass: lane === "write" ? "foreground" : "maintenance",
						enqueuedAt: now,
						deadlineAt: now + 60_000,
						estimatedWorkUnits: 1,
						cancellation: "pending",
						request: body,
					},
				})}\n`,
			);
		};
		const resultFor = (id: string) => events.find((event) => event.type === "result" && event.jobId === id);
		const alive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		let workerPid = 0;
		let lock: Database | undefined;
		try {
			expect(await waitFor(() => events.some((event) => event.type === "ready"), 30_000)).toBe(true);
			workerPid = Number(events.find((event) => event.type === "ready")?.pid);
			submit("initialize", "maintenance", { kind: "initialize", agentsDir: directory });
			expect(await waitFor(() => resultFor("initialize") !== undefined, 30_000)).toBe(true);
			expect(resultFor("initialize")).toMatchObject({ outcome: "completed" });
			if (options.warm !== undefined) {
				submit("warm", "write", options.warm);
				expect(await waitFor(() => resultFor("warm") !== undefined, 30_000)).toBe(true);
				expect(resultFor("warm")).toMatchObject({ outcome: "completed" });
			}
			if (options.holdWriteLock) {
				lock = new Database(dbPath);
				lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
			}
			const backlog = Array.from({ length: options.pausedBacklog ?? 0 }, (_, index) => `backlog-${index}`);
			if (backlog.length > 0) {
				writeFileSync(pauseFile, "");
				await Bun.sleep(100);
				for (const id of backlog)
					submit(id, "write", {
						kind: "transaction",
						transaction: { statements: [{ sql: "SELECT hex(zeroblob(120000)) AS v", result: "all" }] },
					});
			}
			const rewrite = options.rewrite;
			if (rewrite !== undefined) {
				const now = new Date().toISOString();
				const bytesRead = () => Number(/^rchar:\s+(\d+)/m.exec(readFileSync(`/proc/${workerPid}/io`, "utf8"))?.[1]);
				const bytes = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
				const initialRead = bytesRead();
				const initialWal = bytes(`${dbPath}-wal`);
				submit(
					jobId,
					"maintenance",
					rewrite !== "snapshot"
						? { kind: "vacuum_conversion" }
						: {
								kind: "storage_snapshot",
								command: {
									op: "storage.snapshot",
									payload: {
										destination,
										now,
										principal: { kind: "workspaceMaintenance", operatorId: "owner-parent-test", local: true },
										freeBytes: 2_000_000_000,
										budget: { deadlineMs: 30_000, maxWorkUnits: 50_000, maxBytes: 1_000_000_000, maxRows: 100_000 },
									},
								},
							},
				);
				const copying = () => {
					if (rewrite === "snapshot") return bytes(destination) > 0;
					if (rewrite === "vacuum-copyback") return bytes(`${dbPath}-wal`) > initialWal + 4 * 1024 * 1024;
					return bytesRead() > initialRead + 16 * 1024 * 1024;
				};
				expect(await waitFor(() => copying() || resultFor(jobId) !== undefined, 30_000, 1)).toBe(true);
				expect(resultFor(jobId)).toBeUndefined();
				expect(parent.kill("SIGKILL")).toBe(true);
			} else {
				submit(jobId, "write", request);
			}
			if (rewrite !== undefined) {
				await parentExited;
			} else if (options.commitProbeTable === undefined) {
				await Bun.sleep(300);
				writeFileSync(releaseFile, "");
			} else {
				expect(await waitFor(() => existsSync(commitMarker), 30_000)).toBe(true);
				expect(readFileSync(commitMarker, "utf8").trim()).toBe("waiting");
				expect(parent.kill("SIGKILL")).toBe(true);
			}
			if (backlog.length > 0) {
				await Bun.sleep(2_500);
				rmSync(pauseFile);
			} else await parentExited;
			if (lock !== undefined) {
				lock.exec("ROLLBACK");
				lock.close();
				lock = undefined;
			}
			await waitFor(() => resultFor(jobId) !== undefined, 30_000);
			const workerExited = await waitFor(() => !alive(workerPid), 10_000);
			if (rewrite === "snapshot") {
				for (const suffix of ["", "-wal", "-shm", "-journal"]) expect(existsSync(destination + suffix)).toBe(false);
			}
			if (rewrite !== undefined && rewrite !== "snapshot") {
				expect(workerExited).toBe(true);
				if (beforeRewrite === undefined) throw new Error("Missing pre-VACUUM state");
				const after = new Database(dbPath, { readonly: true });
				try {
					expect(vacuumState(after)).toEqual(beforeRewrite);
				} finally {
					after.close();
				}
			}
			if (options.commitProbeTable !== undefined) {
				expect(workerExited).toBe(true);
				const after = new Database(dbPath, { readonly: true });
				try {
					expect(after.query("SELECT name FROM sqlite_schema WHERE name = ?").get(options.commitProbeTable)).toBeNull();
				} finally {
					after.close();
				}
			}
			return {
				result: resultFor(jobId),
				workerExited,
				backlogDelivered: backlog.filter((id) => resultFor(id)?.outcome === "completed").length,
			};
		} finally {
			lock?.close();
			reader?.kill("SIGKILL");
			for (const target of [parent.pid === undefined ? 0 : -parent.pid, workerPid]) {
				if (target === 0) continue;
				try {
					process.kill(target, "SIGKILL");
				} catch {}
			}
			await waitFor(() => workerPid === 0 || !alive(workerPid), 10_000);
			rmSync(directory, { recursive: true, force: true });
		}
	}

	for (const rewrite of ["vacuum", "vacuum-copyback", "snapshot"] as const) {
		test.skipIf(process.platform !== "linux")(
			`parent death interrupts an in-flight ${rewrite} without publishing it`,
			async () => {
				const outcome = await orphanScenario(`orphaned-${rewrite}`, undefined, { holdWriteLock: false, rewrite });
				expect(outcome.result).toMatchObject({ outcome: "failed", error: { code: "OWNER_ORPHANED" } });
				expect(outcome.workerExited).toBe(true);
			},
			120_000,
		);
	}

	test.skipIf(process.platform === "win32")(
		"an owner whose parent dies before commit rolls back and exits with OWNER_ORPHANED",
		async () => {
			const outcome = await orphanScenario(
				"orphaned-write",
				{
					kind: "transaction",
					transaction: {
						statements: [
							{ sql: "CREATE TABLE orphan_fixture(x INTEGER)", result: "run" },
							{ sql: "INSERT INTO orphan_fixture VALUES (1)", result: "run" },
						],
					},
				},
				{ holdWriteLock: false, commitProbeTable: "orphan_fixture" },
			);
			expect(outcome.result).toMatchObject({
				outcome: "failed",
				error: { code: "OWNER_ORPHANED", message: "DB owner parent exited; commit refused" },
			});
			expect(outcome.workerExited).toBe(true);
		},
		120_000,
	);

	test.skipIf(process.platform === "win32")(
		"an orphaned transcript write reports OWNER_ORPHANED instead of the rollback error",
		async () => {
			const transcript = (sessionKey: string) => ({
				kind: "session_transcript_write",
				input: {
					agentId: "agent-a",
					sessionKey,
					harness: "orphan",
					project: "project-a",
					transcript: `User: ${sessionKey} evidence`,
				},
			});
			const outcome = await orphanScenario("orphaned-transcript", transcript("orphaned"), {
				warm: transcript("warm"),
				holdWriteLock: true,
			});
			expect(outcome.result).toMatchObject({
				outcome: "failed",
				error: { code: "OWNER_ORPHANED", message: "DB owner parent exited; commit refused" },
			});
			expect(outcome.workerExited).toBe(true);
		},
		120_000,
	);

	test.skipIf(process.platform === "win32")(
		"an orphan exit delivers the failure frame to a paused reader before exiting",
		async () => {
			const outcome = await orphanScenario(
				"orphaned-backlogged-write",
				{
					kind: "transaction",
					transaction: {
						statements: [
							{ sql: "CREATE TABLE orphan_backlog(x INTEGER)", result: "run" },
							{
								sql: "INSERT INTO orphan_backlog WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4000000) SELECT i FROM n",
								result: "run",
							},
						],
					},
				},
				{ holdWriteLock: false, pausedBacklog: 6 },
			);
			expect(outcome.backlogDelivered).toBe(6);
			expect(outcome.result).toMatchObject({
				outcome: "failed",
				error: { code: "OWNER_ORPHANED", message: "DB owner parent exited; commit refused" },
			});
			expect(outcome.workerExited).toBe(true);
		},
		120_000,
	);

	test.skipIf(process.platform === "win32")(
		"an owner retired by a failed FTS rollback starts no further job",
		async () => {
			const directory = mkdtempSync(join(tmpdir(), "owner-poisoned-fts-"));
			const dbPath = join(directory, "memory.db");
			const releaseFile = join(directory, "release-parent");
			const trace = join(directory, "poisoned-sql.trace");
			const commitGate = join(directory, "commit-result-gate");
			const arm = join(directory, "arm-fts-fault");
			migrate(dbPath, { networkFilesystem: false, now: new Date().toISOString() });
			const parent = spawn(
				process.execPath,
				[
					join(import.meta.dir, "../../../test-support/orphan-parent.ts"),
					join(import.meta.dir, "../../../test-support/poisoned-fts-worker.ts"),
					dbPath,
					releaseFile,
				],
				{
					stdio: ["pipe", "pipe", "inherit"],
					detached: true,
					env: {
						...process.env,
						SIGNET_TEST_POISONED_SQL_TRACE: trace,
						SIGNET_TEST_POISONED_FTS_ARM: arm,
						SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS: "200",
						SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE: commitGate,
					},
				},
			);
			const events: Record<string, unknown>[] = [];
			let buffered = "";
			parent.stdout?.on("data", (chunk: Buffer) => {
				buffered += chunk.toString("utf8");
				let newline = buffered.indexOf("\n");
				while (newline !== -1) {
					events.push(JSON.parse(buffered.slice(0, newline)));
					buffered = buffered.slice(newline + 1);
					newline = buffered.indexOf("\n");
				}
			});
			const waitFor = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
				const deadline = Date.now() + timeoutMs;
				while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
				return predicate();
			};
			const frame = (id: string, lane: string, request: unknown): string => {
				const now = Date.now();
				return `${JSON.stringify({
					type: "submit",
					job: {
						id,
						operation: id,
						lane,
						workloadClass: lane === "write" ? "foreground" : "maintenance",
						enqueuedAt: now,
						deadlineAt: now + 60_000,
						estimatedWorkUnits: 1,
						cancellation: "pending",
						request,
					},
				})}\n`;
			};
			const statements = (...sql: string[]) => ({
				kind: "transaction",
				transaction: { statements: sql.map((text) => ({ sql: text, result: "run" })) },
			});
			const resultFor = (id: string) => events.find((event) => event.type === "result" && event.jobId === id);
			const alive = (pid: number): boolean => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			let workerPid = 0;
			try {
				expect(await waitFor(() => events.some((event) => event.type === "ready"), 30_000)).toBe(true);
				workerPid = Number(events.find((event) => event.type === "ready")?.pid);
				parent.stdin?.write(frame("initialize", "maintenance", { kind: "initialize", agentsDir: directory }));
				expect(await waitFor(() => resultFor("initialize") !== undefined, 30_000)).toBe(true);
				expect(resultFor("initialize")).toMatchObject({ outcome: "completed" });
				await Bun.sleep(200);
				writeFileSync(commitGate, "");
				parent.stdin?.write(
					frame("schedule-fts", "write", statements("INSERT INTO no_such_table VALUES (1)")) +
						frame(
							"queue-fts-repair",
							"write",
							statements("UPDATE fts_shard_repairs SET source_root=1, job_id=NULL, phase='pending'"),
						),
				);
				expect(await waitFor(() => resultFor("schedule-fts") !== undefined, 30_000)).toBe(true);
				writeFileSync(
					`${arm}.next`,
					frame("after-poison", "write", statements("CREATE TABLE after_poison_marker(x INTEGER)")),
				);
				renameSync(`${arm}.next`, arm);
				expect(await waitFor(() => !alive(workerPid), 30_000)).toBe(true);
				expect(resultFor("schedule-fts")).toMatchObject({ outcome: "failed" });
				expect(resultFor("queue-fts-repair")).toMatchObject({ outcome: "completed" });
				expect(existsSync(commitGate)).toBe(false);
				expect(resultFor("after-poison")).toBeUndefined();
				const executed = existsSync(trace) ? readFileSync(trace, "utf8") : "";
				expect(executed).not.toContain("BEGIN");
				expect(executed).not.toContain("after_poison_marker");
				const db = new Database(dbPath, { readonly: true });
				try {
					expect(db.query("SELECT name FROM sqlite_schema WHERE name='after_poison_marker'").get()).toBeNull();
				} finally {
					db.close();
				}
			} finally {
				for (const target of [parent.pid === undefined ? 0 : -parent.pid, workerPid]) {
					if (target === 0) continue;
					try {
						process.kill(target, "SIGKILL");
					} catch {}
				}
				await waitFor(() => workerPid === 0 || !alive(workerPid), 10_000);
				rmSync(directory, { recursive: true, force: true });
			}
		},
		120_000,
	);
});
