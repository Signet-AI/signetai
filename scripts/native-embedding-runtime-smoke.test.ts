import { createMigrationDb } from "../platform/core/binding/test/migrations/fixture.ts";
import { resolveWorkspaceLayout } from "../platform/core/src/workspace-layout";

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { MIGRATIONS } from "../platform/core/binding/test/migrations/fixture.ts";

const root = join(import.meta.dir, "..");
const enabled = process.env.SIGNET_NATIVE_EMBEDDING_SMOKE === "1";
const dbOwnerSmokeEnabled = process.env.SIGNET_DB_OWNER_SMOKE === "1";
const dreamingTokenSmokeEnabled = process.env.SIGNET_DREAMING_TOKEN_SMOKE === "1";
const workerThreadSmokeEnabled = process.env.SIGNET_NATIVE_WORKER_THREAD_SMOKE === "1";
const tempDirs: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const CHILD_KILL_REAP_MS = 2_000;
const CHILD_TERM_GRACE_MS = 2_000;
const DB_OWNER_SMOKE_TIMEOUT_MS = 30_000;

interface StoppableChild {
	readonly exitCode: number | null;
	kill(signal: "SIGTERM" | "SIGKILL"): void;
	once(event: "close", listener: () => void): void;
}

interface StopTimings {
	readonly termGraceMs: number;
	readonly killReapMs: number;
}

function closesWithin(closed: Promise<true>, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), timeoutMs);
		void closed.then(() => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}
export function nativeSmokeBinary(): string {
	const override = process.env.SIGNET_NATIVE_SMOKE_BINARY;
	if (override) return resolve(root, override);
	const key = `${process.platform}-${process.arch}`;
	const name = `signet-${key}`;
	return join(root, "dist", "native", key.startsWith("win32-") ? `${name}.exe` : name);
}

function tempDir(): string {
	const path = mkdtempSync(join(tmpdir(), "signet-native-embedding-smoke-"));
	tempDirs.push(path);
	return path;
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("failed to allocate smoke-test port");
	const port = address.port;
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	return port;
}

async function waitForHealth(origin: string, child: ChildProcessWithoutNullStreams): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) throw new Error(`native daemon exited before health check (status ${child.exitCode})`);
		try {
			const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1_000) });
			if (response.ok) return;
		} catch {}
		await Bun.sleep(100);
	}
	throw new Error("native daemon did not become healthy within 30 seconds");
}

async function waitForJsonEvent(
	output: () => string,
	predicate: (event: Record<string, unknown>) => boolean,
	timeoutMs = DB_OWNER_SMOKE_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		for (const line of output().split("\n")) {
			if (line.length === 0) continue;
			try {
				const event = JSON.parse(line) as unknown;
				if (typeof event === "object" && event !== null && predicate(event as Record<string, unknown>)) {
					return event as Record<string, unknown>;
				}
			} catch {}
		}
		await Bun.sleep(10);
	}
	throw new Error(`native DB owner event did not arrive within ${timeoutMs}ms`);
}

function initializeWorkspace(binary: string, workspace: string): void {
	mkdirSync(workspace, { recursive: true });
	const result = spawnSync(
		binary,
		[
			"setup",
			"--non-interactive",
			"--path",
			workspace,
			"--name",
			"Native Embedding Smoke",
			"--identity-mode",
			"managed",
			"--identity-preset",
			"minimal",
			"--network-mode",
			"localhost",
			"--remote-url",
			"http://127.0.0.1:1",
			"--embedding-provider",
			"none",
			"--extraction-provider",
			"none",
			"--skip-git",
			"--disable-signet-secrets",
			"--disable-graphiq",
		],
		{
			cwd: workspace,
			env: { ...process.env, SIGNET_PATH: workspace, SIGNET_TELEMETRY_OPTOUT: "1" },
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	if (result.status !== 0) {
		throw new Error(`native setup failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`);
	}
}

function floatVector(value: unknown): Float32Array {
	if (!(value instanceof Uint8Array)) throw new Error("embedding vector was not stored as bytes");
	return new Float32Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
}

async function stopChild(
	child: StoppableChild,
	timings: StopTimings = { termGraceMs: CHILD_TERM_GRACE_MS, killReapMs: CHILD_KILL_REAP_MS },
): Promise<void> {
	if (child.exitCode !== null) return;
	const closed = new Promise<true>((resolve) => child.once("close", () => resolve(true)));
	child.kill("SIGTERM");
	if (await closesWithin(closed, timings.termGraceMs)) return;

	if (child.exitCode === null) child.kill("SIGKILL");
	if (!(await closesWithin(closed, timings.killReapMs))) {
		throw new Error(`native smoke child did not close within ${timings.killReapMs}ms after SIGKILL`);
	}
}

const blackholeServers: Server[] = [];
async function blackholeOrigin(): Promise<string> {
	return new Promise((resolve, reject) => {
		const server = createServer((socket) => {
			socket.on("error", () => {});
		});
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") return reject(new Error("blackhole did not bind"));
			blackholeServers.push(server);
			resolve(`http://127.0.0.1:${address.port}`);
		});
	});
}

afterEach(async () => {
	for (const child of children.splice(0)) await stopChild(child);
	for (const server of blackholeServers.splice(0)) server.close();
	for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
}, 30_000);
async function startOAuthLoginSse(origin: string, providerId: string): Promise<string> {
	const controller = new AbortController();
	const response = await fetch(`${origin}/api/inference/oauth/login/${providerId}`, {
		method: "POST",
		signal: controller.signal,
	});
	if (!response.body) throw new Error(`OAuth login ${providerId}: response has no body`);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const terminalEvent = providerId === "anthropic" ? /event: (auth|error|done)\b/ : /event: (auth|select|error|done)\b/;
	let text = "";
	let selectedBrowser = false;
	while (!terminalEvent.test(text)) {
		const next = await reader.read();
		if (next.done) break;
		text += decoder.decode(next.value, { stream: true });
		if (providerId !== "anthropic" || selectedBrowser) continue;
		const selection = /event: select\ndata: ([^\n]+)\n\n/.exec(text)?.[1];
		if (selection === undefined) continue;
		const event: unknown = JSON.parse(selection);
		const responseId = typeof event === "object" && event !== null ? Reflect.get(event, "responseId") : undefined;
		const sessionId = response.headers.get("X-Signet-OAuth-Session-Id");
		if (typeof responseId !== "string" || sessionId === null)
			throw new Error("OAuth selection has no session or response ID");
		const completed = await fetch(`${origin}/api/inference/oauth/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ sessionId, responseId, value: "browser" }),
			signal: AbortSignal.timeout(5_000),
		});
		if (!completed.ok) throw new Error(`OAuth browser selection failed: ${completed.status}`);
		selectedBrowser = true;
	}
	controller.abort();
	return text;
}

const previousTelemetryOptout = process.env.SIGNET_TELEMETRY_OPTOUT;
process.env.SIGNET_TELEMETRY_OPTOUT = "1";
afterAll(() => {
	if (previousTelemetryOptout === undefined) delete process.env.SIGNET_TELEMETRY_OPTOUT;
	else process.env.SIGNET_TELEMETRY_OPTOUT = previousTelemetryOptout;
});

describe("native smoke binary path", () => {
	test("resolves a relative SIGNET_NATIVE_SMOKE_BINARY override to an absolute path", () => {
		const prev = process.env.SIGNET_NATIVE_SMOKE_BINARY;
		process.env.SIGNET_NATIVE_SMOKE_BINARY = join(".", "dist", "native", "signet-test-binary");
		try {
			const binary = nativeSmokeBinary();
			expect(isAbsolute(binary), binary).toBe(true);
			expect(binary).toBe(join(root, "dist", "native", "signet-test-binary"));
		} finally {
			if (prev === undefined) delete process.env.SIGNET_NATIVE_SMOKE_BINARY;
			else process.env.SIGNET_NATIVE_SMOKE_BINARY = prev;
		}
	});

	test("respects an absolute SIGNET_NATIVE_SMOKE_BINARY override unchanged", () => {
		const prev = process.env.SIGNET_NATIVE_SMOKE_BINARY;
		const abs = join(root, "dist", "native", "signet-abs-binary");
		process.env.SIGNET_NATIVE_SMOKE_BINARY = abs;
		try {
			expect(nativeSmokeBinary()).toBe(abs);
		} finally {
			if (prev === undefined) delete process.env.SIGNET_NATIVE_SMOKE_BINARY;
			else process.env.SIGNET_NATIVE_SMOKE_BINARY = prev;
		}
	});
});

describe("native embedding smoke teardown", () => {
	test("waits for close after escalating a SIGTERM-resistant child", async () => {
		const signals: string[] = [];
		let closed = false;
		let onClose: (() => void) | undefined;
		const child: StoppableChild = {
			exitCode: null,
			kill(signal) {
				signals.push(signal);
				if (signal === "SIGKILL") {
					setTimeout(() => {
						closed = true;
						onClose?.();
					}, 10);
				}
			},
			once(_event, listener) {
				onClose = listener;
			},
		};

		await stopChild(child, { termGraceMs: 1, killReapMs: 100 });

		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(closed).toBe(true);
	});

	test("fails within the reap bound when a killed child never closes", async () => {
		const child: StoppableChild = {
			exitCode: null,
			kill() {},
			once() {},
		};

		await expect(stopChild(child, { termGraceMs: 1, killReapMs: 5 })).rejects.toThrow(
			"native smoke child did not close within 5ms after SIGKILL",
		);
	});
});

describe("compiled native embedding runtime", () => {
	const smoke = enabled ? test : test.skip;
	const dreamingTokenSmoke = dreamingTokenSmokeEnabled ? test : test.skip;
	const dbOwnerSmoke = dbOwnerSmokeEnabled ? test : test.skip;
	const workerThreadSmoke = workerThreadSmokeEnabled ? test : test.skip;

	workerThreadSmoke.each(["projection-worker", "export-worker"])(
		"embeds the %s asset in the compiled daemon",
		(name) => {
			const temp = mkdtempSync(join(tmpdir(), "signet-embedded-worker-"));
			tempDirs.push(temp);
			const result = spawnSync(nativeSmokeBinary(), [], {
				env: {
					...process.env,
					TMPDIR: temp,
					TEMP: temp,
					TMP: temp,
					SIGNET_NATIVE_WORKER_THREAD_SMOKE: "1",
					SIGNET_TELEMETRY_OPTOUT: "1",
				},
				encoding: "utf8",
				timeout: 30_000,
			});
			if (result.error) throw result.error;
			expect(result.status).toBe(0);
			const event: { embeddedWorkers: Record<string, string | null> } = JSON.parse(result.stdout.trim());
			const path = event.embeddedWorkers[name];
			if (!path) throw new Error(`Compiled daemon is missing the ${name} asset`);
			const source = readFileSync(path, "utf8");
			expect(new Bun.Transpiler({ loader: "js" }).transformSync(source).length).toBeGreaterThan(0);
		},
		30_000,
	);

	workerThreadSmoke(
		"runs an embedded Worker entrypoint in-process without spawning another signet executable",
		() => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const result = spawnSync(binary, [], {
				env: {
					...process.env,
					SIGNET_NATIVE_WORKER_THREAD_SMOKE: "1",
					SIGNET_TELEMETRY_OPTOUT: "1",
				},
				encoding: "utf8",
				timeout: 30_000,
			});
			if (result.error) throw result.error;
			expect(result.status).toBe(0);
			const event = JSON.parse(result.stdout.trim()) as {
				type: string;
				parentPid: number;
				workerPid: number;
				workerThreadId: number;
			};
			expect(event).toMatchObject({ type: "worker-thread-smoke" });
			expect(event.parentPid).toBe(event.workerPid);
			expect(event.workerThreadId).toBeGreaterThan(0);
		},
		30_000,
	);

	dreamingTokenSmoke(
		"loads the embedded tokenizer WASM across sequential Dreaming cache workers",
		() => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const result = spawnSync(binary, [], {
				env: {
					...process.env,
					SIGNET_DREAMING_TOKEN_WORKER_SMOKE: "1",
					SIGNET_TELEMETRY_OPTOUT: "1",
				},
				encoding: "utf8",
				timeout: 30_000,
			});
			if (result.error) throw result.error;
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout)).toEqual({ type: "dreaming-token-count", first: 625, second: 626 });
		},
		30_000,
	);

	dbOwnerSmoke(
		"dispatches the embedded DB owner through the compiled binary",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const directory = tempDir();
			const dbPath = join(directory, "memory.db");
			const database = createMigrationDb(dbPath);
			database.close();
			const child = spawn(binary, [], {
				env: {
					...process.env,
					SIGNET_DB_OWNER_DB_PATH: dbPath,
					SIGNET_DB_OWNER_PARENT_PID: String(process.pid),
					SIGNET_TELEMETRY_OPTOUT: "1",
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			children.push(child);
			let output = "";
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				output += chunk;
			});
			let errors = "";
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				errors += chunk;
			});

			await waitForJsonEvent(outputText, (event) => event.type === "ready");
			const initializedAt = Date.now();
			child.stdin.write(
				`${JSON.stringify({
					type: "submit",
					job: {
						id: "native-db-owner-initialize",
						operation: "db.initialize",
						lane: "maintenance",
						enqueuedAt: initializedAt,
						deadlineAt: initializedAt + DB_OWNER_SMOKE_TIMEOUT_MS,
						estimatedWorkUnits: 10_000,
						cancellation: "pending",
						request: { kind: "initialize", agentsDir: directory },
					},
				})}\n`,
			);
			const initialized = await waitForJsonEvent(
				outputText,
				(event) => event.type === "result" && event.jobId === "native-db-owner-initialize",
			);
			expect(initialized).toMatchObject({ outcome: "completed", result: { initialized: true } });
			const now = Date.now();
			child.stdin.write(
				`${JSON.stringify({
					type: "submit",
					job: {
						id: "native-db-owner-smoke",
						operation: "smoke.read",
						lane: "read",
						enqueuedAt: now,
						deadlineAt: now + DB_OWNER_SMOKE_TIMEOUT_MS,
						estimatedWorkUnits: 1,
						cancellation: "pending",
						request: { kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
					},
				})}\n`,
			);
			const result = await waitForJsonEvent(
				outputText,
				(event) => event.type === "result" && event.jobId === "native-db-owner-smoke",
			);
			expect(result).toMatchObject({
				type: "result",
				jobId: "native-db-owner-smoke",
				outcome: "completed",
				result: [{ value: 1 }],
			});

			const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
			child.stdin.write('{"type":"shutdown"}\n');
			const code = await closed;
			expect(code, errors).toBe(0);

			function outputText(): string {
				return output;
			}
		},
		60_000,
	);

	dbOwnerSmoke(
		"constructs DbOwnerClient inside the compiled native binary",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const directory = tempDir();
			const dbPath = join(directory, "memory.db");
			const database = createMigrationDb(dbPath);
			database.close();
			const child = spawn(binary, [], {
				env: {
					...process.env,
					SIGNET_DB_OWNER_DB_PATH: dbPath,
					SIGNET_DB_OWNER_CLIENT_SMOKE: "1",
					SIGNET_TELEMETRY_OPTOUT: "1",
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			children.push(child);
			let output = "";
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				output += chunk;
			});
			let errors = "";
			child.stderr.setEncoding("utf8");
			child.stderr.on("data", (chunk: string) => {
				errors += chunk;
			});

			const result = await waitForJsonEvent(outputText, (event) => event.type === "client-result");
			expect(result).toMatchObject({ type: "client-result", result: [{ value: 1 }] });
			const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
			const code = await closed;
			expect(code, errors).toBe(0);

			function outputText(): string {
				return output;
			}
		},
		60_000,
	);

	smoke(
		"serves embedded dashboard assets, connector assets, and fresh workspace migrations",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}

			const home = tempDir();
			const workspace = join(home, ".agents");
			const hermesHome = join(home, ".hermes");
			initializeWorkspace(binary, workspace);
			mkdirSync(hermesHome, { recursive: true });
			writeFileSync(
				join(workspace, "agent.yaml"),
				"version: 1\nschema: signet/v1\nagent:\n  name: Native Release Smoke\nharnesses:\n  - hermes-agent\nmemory:\n  database: memory/memories.db\n  pipelineV2:\n    enabled: false\nembedding:\n  provider: none\n",
			);

			const port = await freePort();
			const origin = `http://127.0.0.1:${port}`;
			const daemonEnv: NodeJS.ProcessEnv = {
				...process.env,
				HOME: home,
				HERMES_HOME: hermesHome,
				SIGNET_DAEMON_ENTRYPOINT: "1",
				SIGNET_PATH: workspace,
				SIGNET_PORT: String(port),
				SIGNET_BIND: "127.0.0.1",
				SIGNET_SKIP_AGENT_REGISTER: "1",
			};
			delete daemonEnv.SIGNET_CONNECTOR_ASSETS_DIR;
			delete daemonEnv.SIGNET_DIR;
			delete daemonEnv.SIGNET_DASHBOARD_DIR;

			const child = spawn(binary, [], { env: daemonEnv, stdio: ["ignore", "pipe", "pipe"] });
			children.push(child);
			const output: Buffer[] = [];
			child.stdout.on("data", (chunk) => output.push(Buffer.from(chunk)));
			child.stderr.on("data", (chunk) => output.push(Buffer.from(chunk)));

			try {
				await waitForHealth(origin, child);

				const dashboard = await fetch(`${origin}/`, { signal: AbortSignal.timeout(10_000) });
				expect(dashboard.ok).toBe(true);
				expect(dashboard.headers.get("content-type")).toContain("text/html");
				const dashboardHtml = await dashboard.text();
				expect(dashboardHtml.toLowerCase()).toContain("<!doctype html>");
				expect(dashboardHtml).toContain("/assets/");

				const db = createMigrationDb(resolveWorkspaceLayout(workspace).database, { readonly: true });
				const applied = db.query("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{
					version: number;
				}>;
				db.close();
				expect(applied.map((migration) => migration.version)).toEqual(MIGRATIONS.map((migration) => migration.version));

				const cliEnv = { ...daemonEnv };
				delete cliEnv.SIGNET_DAEMON_ENTRYPOINT;
				const sync = spawnSync(binary, ["sync"], {
					cwd: home,
					env: cliEnv,
					encoding: "utf8",
					timeout: 30_000,
				});
				expect(sync.status, `${sync.stdout}\n${sync.stderr}`).toBe(0);
				for (const name of ["__init__.py", "client.py", "plugin.yaml", "README.md", "signet.install.json"]) {
					expect(existsSync(join(hermesHome, "plugins", "signet", name)), name).toBe(true);
				}
			} catch (error) {
				const logs = Buffer.concat(output).toString("utf8");
				throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nNative daemon output:\n${logs}`, {
					cause: error,
				});
			}
		},
		60_000,
	);

	smoke(
		"embeds and recalls a fixed sentence through the compiled native binary",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const workspace = tempDir();
			initializeWorkspace(binary, workspace);
			writeFileSync(
				join(workspace, "agent.yaml"),
				"version: 1\nschema: signet/v1\nagent:\n  name: Native Embedding Smoke\nmemory:\n  database: memory/memories.db\n  pipelineV2:\n    enabled: false\nembedding:\n  provider: native\n  model: nomic-embed-text-v1.5\n  dimensions: 768\n",
			);

			const port = await freePort();
			const origin = `http://127.0.0.1:${port}`;
			const child = spawn(binary, [], {
				env: {
					...process.env,
					SIGNET_DAEMON_ENTRYPOINT: "1",
					SIGNET_PATH: workspace,
					SIGNET_PORT: String(port),
					SIGNET_BIND: "127.0.0.1",
					OLLAMA_HOST: "http://127.0.0.1:1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			children.push(child);
			const output: Buffer[] = [];
			child.stdout.on("data", (chunk) => output.push(Buffer.from(chunk)));
			child.stderr.on("data", (chunk) => output.push(Buffer.from(chunk)));

			try {
				await waitForHealth(origin, child);
				const sentence = "Issue 898 native packaging probe remembers the cobalt lighthouse.";
				const rememberResponse = await fetch(`${origin}/api/memory/remember`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ content: sentence, who: "runtime-smoke", importance: 0.9 }),
					signal: AbortSignal.timeout(10 * 60_000),
				});
				const remember = (await rememberResponse.json()) as { id?: unknown; embedded?: unknown; error?: unknown };
				expect(rememberResponse.ok).toBe(true);
				expect(remember.error).toBeUndefined();
				expect(remember.embedded).toBe(true);
				expect(typeof remember.id).toBe("string");

				const db = createMigrationDb(resolveWorkspaceLayout(workspace).database, { readonly: true });
				const row = db
					.query("SELECT dimensions, vector FROM embeddings WHERE source_type = 'memory' AND source_id = ?")
					.get(String(remember.id)) as { dimensions?: unknown; vector?: unknown } | null;
				db.close();
				expect(row?.dimensions).toBe(768);
				const vector = floatVector(row?.vector);
				expect(vector).toHaveLength(768);
				expect(Array.from(vector).every(Number.isFinite)).toBe(true);

				const recallResponse = await fetch(`${origin}/api/memory/recall`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ query: "cobalt lighthouse packaging probe", limit: 5 }),
					signal: AbortSignal.timeout(30_000),
				});
				const recallText = await recallResponse.text();
				expect(recallResponse.ok).toBe(true);
				expect(recallText).toContain(sentence);
			} catch (error) {
				const logs = Buffer.concat(output).toString("utf8");
				throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nNative daemon output:\n${logs}`, {
					cause: error,
				});
			}
		},
		12 * 60_000,
	);

	smoke(
		"keeps /health within SLA while the native embedding download is stalled (event-loop isolation)",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const workspace = tempDir();
			initializeWorkspace(binary, workspace);
			writeFileSync(
				join(workspace, "agent.yaml"),
				"version: 1\nschema: signet/v1\nagent:\n  name: Native Embedding Isolation Smoke\nmemory:\n  database: memory/memories.db\n  pipelineV2:\n    enabled: false\nembedding:\n  provider: native\n  model: nomic-embed-text-v1.5\n  dimensions: 768\n",
			);
			const [port, blackhole] = await Promise.all([freePort(), blackholeOrigin()]);
			const origin = `http://127.0.0.1:${port}`;
			const child = spawn(binary, [], {
				env: {
					...process.env,
					SIGNET_DAEMON_ENTRYPOINT: "1",
					SIGNET_PATH: workspace,
					SIGNET_PORT: String(port),
					SIGNET_BIND: "127.0.0.1",
					SIGNET_EMBEDDING_REMOTE_HOST: blackhole,
					OLLAMA_HOST: "http://127.0.0.1:1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			children.push(child);
			const output: Buffer[] = [];
			child.stdout.on("data", (chunk) => output.push(Buffer.from(chunk)));
			child.stderr.on("data", (chunk) => output.push(Buffer.from(chunk)));

			try {
				await waitForHealth(origin, child);
				const samples: number[] = [];
				const deadline = Date.now() + 5_000;
				while (Date.now() < deadline) {
					const t0 = Date.now();
					const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(2_000) });
					samples.push(Date.now() - t0);
					expect(res.ok).toBe(true);
					await Bun.sleep(250);
				}
				expect(samples.length).toBeGreaterThan(5);
				expect(Math.max(...samples)).toBeLessThan(1_000);
			} catch (error) {
				const logs = Buffer.concat(output).toString("utf8");
				throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nNative daemon output:\n${logs}`, {
					cause: error,
				});
			}
		},
		2 * 60_000,
	);
});

describe("compiled native OAuth sign-in", () => {
	const smoke = enabled ? test : test.skip;
	smoke(
		"starts anthropic and openai-codex sign-in without the pi-ai dynamic-import failure",
		async () => {
			const binary = nativeSmokeBinary();
			if (!existsSync(binary)) {
				throw new Error(`native binary not found at ${binary}; build it first (bun run build:native-bun)`);
			}
			const home = tempDir();
			const workspace = join(home, ".agents");
			initializeWorkspace(binary, workspace);
			writeFileSync(
				join(workspace, "agent.yaml"),
				"version: 1\nschema: signet/v1\nagent:\n  name: Native OAuth Smoke\nmemory:\n  database: memory/memories.db\n  pipelineV2:\n    enabled: false\nembedding:\n  provider: none\n",
			);
			const port = await freePort();
			const origin = `http://127.0.0.1:${port}`;
			const child = spawn(binary, [], {
				env: {
					...process.env,
					SIGNET_DAEMON_ENTRYPOINT: "1",
					SIGNET_PATH: workspace,
					SIGNET_PORT: String(port),
					SIGNET_BIND: "127.0.0.1",
					SIGNET_SKIP_AGENT_REGISTER: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			children.push(child);
			const output: Buffer[] = [];
			child.stdout.on("data", (chunk) => output.push(Buffer.from(chunk)));
			child.stderr.on("data", (chunk) => output.push(Buffer.from(chunk)));

			try {
				await waitForHealth(origin, child);
				const anthropic = await startOAuthLoginSse(origin, "anthropic");
				expect(anthropic).toContain("event: auth");
				expect(anthropic).toContain("https://claude.ai/oauth/authorize");
				expect(anthropic).not.toContain("Cannot find module");
				const codex = await startOAuthLoginSse(origin, "openai-codex");
				expect(codex).toContain("event: select");
				expect(codex).not.toContain("Cannot find module");
			} catch (error) {
				const logs = Buffer.concat(output).toString("utf8");
				throw new Error(`${error instanceof Error ? error.message : String(error)}\n\nNative daemon output:\n${logs}`, {
					cause: error,
				});
			}
		},
		60_000,
	);
});
