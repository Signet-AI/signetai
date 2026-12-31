import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { workspaceSocketPath } from "@signet/core/local-endpoint";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { acquireWorkspaceStartupLock } from "../../../../platform/daemon/src/workspace/startup-lock";
import { reserveClosedPort } from "../../../../tests/support/reserve-port";

const repo = join(import.meta.dir, "../../../..");
const config = "configVersion: 10\n";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Answer {
	readonly status?: number;
	readonly body?: unknown;
	readonly text?: string;
	readonly drop?: boolean;
	readonly location?: string;
}
type Route = (path: string, request: IncomingMessage) => Answer | undefined;

async function listen(route: Route, target?: string, host = "127.0.0.1", fixedPort = 0) {
	const hits: string[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const path = new URL(request.url ?? "/", "http://stub").pathname;
		if (request.method !== "HEAD") hits.push(`${request.method} ${path}`);
		request.resume();
		request.on("end", () => {
			const answer = route(path, request) ?? { status: 404, body: { error: "not found" } };
			if (answer.drop) return void request.socket.destroy();
			response.writeHead(answer.status ?? 200, {
				"content-type": "application/json",
				connection: "close",
				...(answer.location ? { location: answer.location } : {}),
			});
			response.end(answer.text ?? JSON.stringify(answer.body ?? {}));
		});
	});
	await new Promise<void>((done) => (target ? server.listen(target, done) : server.listen(fixedPort, host, done)));
	cleanups.push(
		() =>
			new Promise<void>((done) => {
				server.closeAllConnections();
				server.close(() => done());
			}),
	);
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { hits, port, url: `http://${host}:${port}` };
}

async function sandbox(defaultAddress?: number) {
	const root = mkdtempSync(join(tmpdir(), "signet-target-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "agent.yaml"), config);
	const canary = await listen(() => ({ body: { success: true, paused: true, changed: true, file: null, mode: "x" } }));
	const preload = join(root, "default-address.js");
	writeFileSync(
		preload,
		`const real = globalThis.fetch;
globalThis.fetch = Object.assign((input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.port !== "3850") return real(input, init);
	url.port = "${defaultAddress ?? canary.port}";
	return real(input instanceof Request ? new Request(url, input) : url, init);
}, real);
`,
	);
	const run = async (args: readonly string[], env: Record<string, string> = {}) => {
		const child = Bun.spawn([process.execPath, "--preload", preload, join(repo, "surfaces/cli/src/cli.ts"), ...args], {
			cwd: repo,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: root,
				TMPDIR: root,
				SIGNET_PATH: workspace,
				SIGNET_TELEMETRY_OPTOUT: "1",
				NO_COLOR: "1",
				...env,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const timer = setTimeout(() => child.kill(), 30_000);
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		clearTimeout(timer);
		return { code, output: stdout + stderr, stdout, stderr };
	};
	return { root, workspace, canary, run, config: () => readFileSync(join(workspace, "agent.yaml"), "utf8") };
}

const refusals = [
	{ name: "401", answer: { status: 401, body: { error: "credential required" } }, code: 3 },
	{ name: "403", answer: { status: 403, body: { error: "admin only" } }, code: 4 },
	{ name: "404", answer: { status: 404 }, code: 1 },
	{ name: "500", answer: { status: 500, body: { error: "boom" } }, code: 1 },
	{ name: "a dropped connection", answer: { drop: true }, code: 1 },
] satisfies ReadonlyArray<{ name: string; answer: Answer; code: number }>;

function privateSocket(root: string): string {
	const directory = join(root, "s");
	mkdirSync(directory, { mode: 0o700 });
	return join(directory, "d.sock");
}

function saveUrl(root: string, url: string): void {
	const directory = join(root, ".config/signet");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "config.yaml"), `daemon:\n  url: ${url}\n`);
}

const windows = process.platform === "win32";
const selectors = [
	"--url",
	"SIGNET_DAEMON_URL",
	"saved URL",
	"--socket",
	"default address",
	"SIGNET_PORT",
	"--local",
	"overridden saved URL",
] as const;
const local: ReadonlySet<string> = new Set(["default address", "SIGNET_PORT", "--local", "overridden saved URL"]);
const situations = [
	{ name: "stopped", answer: undefined, code: 5 },
	{ name: "foreign workspace", answer: undefined, code: 0 },
	{ name: "401", answer: { status: 401, body: { error: "no" } }, code: 3 },
	{ name: "403", answer: { status: 403, body: { error: "no" } }, code: 4 },
	{ name: "503", answer: { status: 503, body: { error: "busy" } }, code: 1 },
	{ name: "a dropped connection", answer: { drop: true }, code: 1 },
	{ name: "200 with invalid JSON", answer: { text: "not JSON" }, code: 1 },
] satisfies ReadonlyArray<{ name: string; answer: Answer | undefined; code: number }>;

const variants = ["", "--path", "--non-interactive"] as const;

describe("the winning selector decides which daemon is asked and whether local files are used", () => {
	for (const variant of variants)
		for (const selector of selectors) {
			test.skipIf(windows && selector === "--socket")(
				`${selector} ${variant}`,
				async () => {
					for (const situation of situations) {
						const stopped = situation.name === "stopped";
						const route: Route = (path) => {
							if (situation.answer) return situation.answer;
							if (path === "/health") return { body: { agentsDir: "/another/workspace" } };
							return { body: { success: true, paused: true, changed: true, file: null, mode: "paused" } };
						};
						const socket = selector === "--socket";
						const tcp = socket || stopped ? undefined : await listen(route);
						const port = tcp?.port ?? (await reserveClosedPort());
						const url = `http://127.0.0.1:${port}`;
						const box = await sandbox(selector === "default address" ? port : undefined);
						const path = socket ? privateSocket(box.root) : "";
						const overSocket = socket && !stopped ? await listen(route, path) : undefined;
						if (overSocket) chmodSync(path, 0o600);
						const decoy = await listen(() => ({ body: {} }));
						const env: Record<string, string> = {};
						const flags: string[] = [];
						const ambient = join(box.root, "ambient");
						const ambientConfig = `daemon:\n  url: ${decoy.url}\n`;
						const save = (saved: string) =>
							variant === "--path"
								? writeFileSync(join(box.workspace, "agent.yaml"), `${config}daemon:\n  url: ${saved}\n`)
								: saveUrl(box.root, saved);
						if (variant === "--path") {
							mkdirSync(ambient);
							writeFileSync(join(ambient, "agent.yaml"), ambientConfig);
							env.SIGNET_PATH = ambient;
							flags.push("--path", box.workspace);
						}
						if (variant === "--non-interactive") flags.push("--non-interactive");
						if (selector === "saved URL") save(url);
						if (selector === "overridden saved URL") save(decoy.url);
						if (selector === "SIGNET_DAEMON_URL") env.SIGNET_DAEMON_URL = url;
						if (["SIGNET_PORT", "--local", "overridden saved URL"].includes(selector)) env.SIGNET_PORT = String(port);
						if (selector === "--url") flags.push("--url", url);
						if (selector === "--socket") flags.push("--socket", path);
						if (selector === "--local") flags.push("--local");
						const before = box.config();
						const offline = local.has(selector) && (stopped || situation.name === "foreign workspace");
						const code = offline ? 0 : socket && stopped ? 1 : situation.code;
						const result = await box.run(["daemon", "pause", ...flags], env);
						const label = `${selector} ${variant} / ${situation.name}: ${result.output}`;
						expect(result.code, label).toBe(code);
						const hits = (overSocket ?? tcp)?.hits ?? [];
						if (offline) expect(box.config(), label).toContain("paused: true");
						else expect(box.config(), label).toBe(before);
						expect(hits.includes("POST /api/pipeline/pause"), label).toBe(!local.has(selector) && !stopped);
						expect(hits.length > 0, label).toBe(!stopped);
						expect(box.canary.hits, label).toEqual([]);
						expect(decoy.hits, label).toEqual([]);
						if (variant === "--path") expect(readFileSync(join(ambient, "agent.yaml"), "utf8")).toBe(ambientConfig);
					}
				},
				120_000,
			);
		}

	test.skipIf(process.platform !== "linux")(
		"--non-interactive keeps the SIGNET_HOST daemon",
		async () => {
			const box = await sandbox();
			const selected = await listen(() => ({ body: { memories: [] } }), undefined, "127.0.0.2");
			const other = await listen(() => ({ body: { memories: [] } }), undefined, "127.0.0.1", selected.port);
			for (const flags of [[], ["--non-interactive"]]) {
				selected.hits.length = 0;
				const env = { SIGNET_HOST: "127.0.0.2", SIGNET_PORT: String(selected.port) };
				const result = await box.run(["memory", "list", ...flags], env);
				expect(result.code, result.output).toBe(0);
				expect(selected.hits).toEqual(["GET /api/memories"]);
			}
			expect([...other.hits, ...box.canary.hits]).toEqual([]);
		},
		60_000,
	);
});

describe("a command keeps the connection it selected", () => {
	const confirmed = { success: true, paused: true, changed: true, file: null, mode: "paused" };
	const credentials: Record<string, string>[] = [{}, { SIGNET_API_KEY: "k" }];

	test("a redirect is an error with and without a key", async () => {
		const box = await sandbox();
		const other = await listen((path) => ({
			body: path.startsWith("/api/logs") ? { logs: [], count: 0 } : confirmed,
		}));
		const selected = await listen((path) => ({ status: 307, location: `${other.url}${path}` }));
		for (const env of credentials)
			for (const args of [
				["pause", "--json"],
				["daemon", "logs"],
				["daemon", "logs", "--follow"],
				["status", "--json"],
				["memory", "list", "--json"],
				["remember", "a fact"],
			]) {
				selected.hits.length = 0;
				const result = await box.run([...args, "--url", selected.url], env);
				expect(result.code, `${args.join(" ")}: ${result.output}`).toBe(1);
				expect(selected.hits.length).toBeGreaterThan(0);
			}
		expect([...other.hits, ...box.canary.hits]).toEqual([]);
	}, 120_000);

	test.skipIf(windows)(
		"a socket that disappears after the health check is not replaced by TCP",
		async () => {
			const box = await sandbox();
			const identity = { agentsDir: box.workspace, pid: 1 };
			const tcp = await listen((path) => ({ body: path === "/health" ? identity : confirmed }));
			const runtime = mkdtempSync("/tmp/signet-");
			cleanups.push(() => rmSync(runtime, { recursive: true, force: true }));
			const path = workspaceSocketPath(box.workspace, { XDG_RUNTIME_DIR: runtime });
			mkdirSync(dirname(path), { mode: 0o700 });
			const socket = await listen((route) => {
				if (route === "/health") rmSync(path);
				return { body: route === "/health" ? identity : confirmed };
			}, path);
			chmodSync(path, 0o600);
			const result = await box.run(["daemon", "pause", "--json"], {
				SIGNET_PORT: String(tcp.port),
				XDG_RUNTIME_DIR: runtime,
			});
			expect(result.code, result.output).toBe(1);
			expect(JSON.parse(result.stdout)).toMatchObject({ reason: "local_socket_unavailable" });
			expect(socket.hits).toEqual(["GET /health"]);
			expect([...tcp.hits, ...box.canary.hits]).toEqual([]);
			expect(box.config()).toBe(config);
		},
		60_000,
	);

	test("pause and resume change only a daemon that names this workspace, with and without a key", async () => {
		const box = await sandbox();
		for (const [agentsDir, own] of [
			[box.workspace, true],
			["/another/workspace", false],
			[undefined, false],
		] as const)
			for (const env of credentials)
				for (const command of ["pause", "resume"]) {
					const daemon = await listen((path) => ({
						body: path === "/health" ? { agentsDir } : { ...confirmed, paused: command === "pause" },
					}));
					writeFileSync(join(box.workspace, "agent.yaml"), config);
					const result = await box.run([command, "--json"], { ...env, SIGNET_PORT: String(daemon.port) });
					const label = `${agentsDir} ${command} ${JSON.stringify(env)}: ${result.output}`;
					const offline = agentsDir !== undefined && !own && !env.SIGNET_API_KEY;
					expect(result.code, label).toBe(own || offline ? 0 : 1);
					if (!own && !offline) expect(JSON.parse(result.stdout), label).toMatchObject({ reason: "wrong_daemon" });
					expect(daemon.hits.includes(`POST /api/pipeline/${command}`), label).toBe(own);
				}
		expect(box.canary.hits).toEqual([]);
	}, 120_000);

	test("memory commands use the daemon at the address, whichever workspace it serves", async () => {
		const box = await sandbox();
		const daemon = await listen((path) => ({
			body: path === "/health" ? { agentsDir: "/another/workspace" } : { id: "m1", memories: [], results: [] },
		}));
		for (const env of credentials)
			for (const args of [
				["remember", "a fact"],
				["recall", "a fact"],
				["memory", "list"],
			]) {
				const result = await box.run(args, { ...env, SIGNET_PORT: String(daemon.port) });
				expect(result.code, `${args.join(" ")} ${JSON.stringify(env)}: ${result.output}`).toBe(0);
			}
		expect(daemon.hits).not.toContain("GET /health");
	}, 60_000);

	test("the same failure has the same exit code with and without a key", async () => {
		const box = await sandbox();
		for (const [answer, code] of [
			[undefined, 5],
			[{ status: 401, body: { error: "no" } }, 3],
			[{ status: 403, body: { error: "no" } }, 4],
			[{ status: 500, body: { error: "no" } }, 1],
		] as const) {
			const url = answer ? (await listen(() => answer)).url : `http://127.0.0.1:${await reserveClosedPort()}`;
			for (const env of credentials)
				for (const command of ["pause", "resume", "logs", "status"]) {
					const result = await box.run(["daemon", command], { ...env, SIGNET_DAEMON_URL: url });
					expect(result.code, `${command} ${JSON.stringify(env)}: ${result.output}`).toBe(code);
				}
		}
		expect(box.canary.hits).toEqual([]);
	}, 120_000);
});

describe("a failed or unusable answer is never a result", () => {
	const statusAnswers = [
		[{ status: 503, body: { error: "busy" } }, 1],
		[{ drop: true }, 1],
		[{ text: "not JSON" }, 1],
		[{ status: 403, body: { error: "no" } }, 4],
	] as const;

	test("status of a named target ends with the failure and reads nothing local", async () => {
		const box = await sandbox();
		const database = resolveWorkspaceLayout(box.workspace).database;
		mkdirSync(join(database, ".."), { recursive: true });
		writeFileSync(database, "not a database");
		for (const [answer, code] of statusAnswers) {
			const selected = await listen(() => answer);
			const result = await box.run(["status", "--json"], { SIGNET_DAEMON_URL: selected.url });
			expect(result.code, result.output).toBe(code);
			expect(result.stdout).toBe("");
		}
		const closed = await box.run(["status", "--json"], {
			SIGNET_DAEMON_URL: `http://127.0.0.1:${await reserveClosedPort()}`,
		});
		expect(closed.code, closed.output).toBe(5);
		expect(closed.stdout).toBe("");
		const answering = await listen((path) =>
			path === "/api/mode" ? { body: { mode: "local" } } : { body: { agentsDir: box.workspace, pid: 1 } },
		);
		for (const [failing, status, code] of [
			["/api/status", 401, 3],
			["/api/status", 403, 4],
		] as const) {
			const refusing = await listen((path) => {
				if (path === "/api/mode") return { body: { mode: "local" } };
				return path === failing
					? { status, body: { error: "no" }, location: `${box.canary.url}${path}` }
					: { body: { agentsDir: box.workspace, pid: 1 } };
			});
			const refused = await box.run(["status", "--json"], { SIGNET_DAEMON_URL: refusing.url });
			expect(refused.code, `${failing} ${status}: ${refused.output}`).toBe(code);
			expect(refused.stdout).toBe("");
		}
		for (const [failing, status, running, detail] of [
			["/api/status", 500, true, "/api/status did not return full metadata"],
			["/api/status", 307, true, "/api/status did not return full metadata"],
			["/health", 503, false, "alive and starting"],
		] as const) {
			const partial = await listen((path) => {
				if (path === "/api/mode") return { body: { mode: "local" } };
				return path === failing
					? { status, body: { error: "no" }, location: `${box.canary.url}${path}` }
					: { body: { agentsDir: box.workspace, pid: 1 } };
			});
			const report = await box.run(["status", "--json"], { SIGNET_DAEMON_URL: partial.url });
			expect(report.code, report.output).toBe(0);
			expect(JSON.parse(report.stdout), `${failing} ${status}`).toMatchObject({
				installed: null,
				daemon: { running, probe: { detail: expect.stringContaining(detail) } },
			});
		}
		const named = await box.run(["status", "--json"], { SIGNET_DAEMON_URL: answering.url });
		expect(named.code, named.output).toBe(0);
		expect(JSON.parse(named.stdout)).toMatchObject({ installed: null, files: [], db: { exists: null } });
		expect(readFileSync(database, "utf8")).toBe("not a database");
		expect(box.canary.hits).toEqual([]);
	}, 90_000);

	test("a team host that refuses /api/status is not a status", async () => {
		const box = await sandbox();
		for (const [status, code] of [
			[401, 3],
			[403, 4],
		] as const) {
			const selected = await listen((path) => {
				if (path === "/api/mode") return { body: { mode: "team" } };
				if (path === "/health") return { body: { status: "healthy" } };
				return { status, body: { error: "no" } };
			});
			const result = await box.run(["daemon", "status", "--json"], { SIGNET_DAEMON_URL: selected.url });
			expect(result.code, result.output).toBe(code);
			expect(result.stdout).toBe("");
		}
	}, 60_000);

	test("memory reads fail on a refusal or an answer without their fields, with and without a key", async () => {
		const box = await sandbox();
		const cases = [
			[{ text: "not JSON" }, 1],
			[{ body: { status: "ok" } }, 1],
			[{ body: { error: "not ready", memories: [], results: [], content: "c" } }, 1],
			[{ body: { memories: [null], results: [null], content: null } }, 1],
			[{ body: { memories: [{ id: "m1" }], results: [{ id: "m1" }], id: "m1" } }, 1],
			[{ status: 401, body: { error: "no" } }, 3],
			[{ status: 403, body: { error: "no" } }, 4],
		] as const;
		for (const [answer, code] of cases) {
			const selected = await listen(() => answer);
			for (const args of [
				["memory", "list"],
				["memory", "show", "m1"],
				["search", "x"],
				["recall", "x"],
			]) {
				const credentials: Record<string, string>[] = [{}, { SIGNET_API_KEY: "k" }];
				for (const env of credentials) {
					const result = await box.run([...args, "--json", "--url", selected.url], env);
					expect(result.code, `${args.join(" ")}: ${result.output}`).toBe(code);
					expect(result.stdout).toBe("");
				}
			}
		}
		expect(box.canary.hits).toEqual([]);
	}, 180_000);

	test("a failed liveness answer or key list stops the command", async () => {
		const box = await sandbox();
		const busy = await listen((path) =>
			path === "/health/live" ? { status: 503, body: { error: "busy" } } : { body: { items: [] } },
		);
		const guarded = await box.run(["knowledge", "entities", "--json", "--url", busy.url]);
		expect(guarded.code, guarded.output).toBe(1);
		expect(busy.hits).toEqual(["GET /health/live"]);
		const garbled = await listen(() => ({ text: "not JSON" }));
		const keys = await box.run(["api-key", "list", "--json", "--url", garbled.url]);
		expect(keys.code, keys.output).toBe(1);
		expect(keys.stdout).toBe("");
	}, 60_000);

	test("pause and resume --json print one document on stdout", async () => {
		const box = await sandbox();
		const refusing = await listen((path) =>
			path.startsWith("/api/pipeline/") ? { status: 403, body: { error: "no" } } : { body: {} },
		);
		const confirming = await listen((path) =>
			path === "/api/pipeline/pause"
				? { body: { success: true, paused: true, changed: true, file: null, mode: "paused" } }
				: { body: {} },
		);
		const stopped = `${await reserveClosedPort()}`;
		for (const prefix of [["daemon"], []]) {
			const refused = await box.run([...prefix, "pause", "--json"], { SIGNET_DAEMON_URL: refusing.url });
			expect(refused.code, refused.output).toBe(4);
			expect(JSON.parse(refused.stdout)).toMatchObject({ status: 403 });
			const done = await box.run([...prefix, "pause", "--json"], { SIGNET_DAEMON_URL: confirming.url });
			expect(done.code, done.output).toBe(0);
			expect(JSON.parse(done.stdout)).toMatchObject({ success: true, paused: true });
		}
		const offline = await box.run(["daemon", "resume", "--json"], { SIGNET_PORT: stopped });
		expect(offline.code, offline.output).toBe(0);
		expect(JSON.parse(offline.stdout)).toMatchObject({ success: true, paused: false, changed: false });
	}, 90_000);

	test.skipIf(windows)(
		"a socket answer advertises a link only when the same daemon answers over TCP",
		async () => {
			const box = await sandbox();
			const path = privateSocket(box.root);
			const identity = { status: "healthy", pid: process.pid, agentsDir: box.workspace };
			const tcp = await listen(() => ({ body: identity }));
			let port = await reserveClosedPort();
			await listen(
				(route) => (route === "/api/mode" ? { body: { mode: "local" } } : { body: { ...identity, port, uptime: 1 } }),
				path,
			);
			chmodSync(path, 0o600);
			const unreachable = await box.run(["status", "--socket", path]);
			expect(unreachable.code, unreachable.output).toBe(0);
			expect(unreachable.output).not.toContain("Dashboard:");
			port = tcp.port;
			const verified = await box.run(["status", "--socket", path]);
			expect(verified.output).toContain(`Dashboard: ${tcp.url}`);
		},
		60_000,
	);
});

describe("status of a team daemon shows the network fields or why not (#2383)", () => {
	const teamDaemon =
		(status: Answer): Route =>
		(path, request) => {
			if (path === "/api/mode") return { body: { mode: "team" } };
			if (path === "/health") return { body: { status: "healthy", pid: 1 } };
			if (path === "/api/status") return status;
			if (path === "/api/auth/whoami" && request.headers.authorization)
				return {
					body: {
						authenticated: true,
						mode: "team",
						organization: null,
						user: { username: "u" },
						agents: { defaultRead: null },
						credential: null,
					},
				};
			return undefined;
		};
	const bound = { bindHost: "100.64.0.7", networkMode: "tailscale" };

	test("over HTTP with a key, without one, and for an account that is told less", async () => {
		const box = await sandbox();
		for (const [answer, env, expected] of [
			[{ body: bound }, { SIGNET_API_KEY: "k" }, { ...bound, reason: undefined }],
			[{ body: { status: "running" } }, { SIGNET_API_KEY: "k" }, { bindHost: null, reason: "not_disclosed" }],
		] as const) {
			const selected = await listen(teamDaemon(answer));
			const result = await box.run(["daemon", "status", "--json"], { ...env, SIGNET_DAEMON_URL: selected.url });
			expect(result.code, result.output).toBe(0);
			const report = JSON.parse(result.stdout);
			const fields = report.daemon ?? report;
			expect(fields).toMatchObject(expected.reason ? { bindHost: null, networkMode: null } : { ...bound });
			expect(report.network.reason).toBe(expected.reason);
		}
		expect(box.canary.hits).toEqual([]);
	}, 90_000);

	test.skipIf(process.platform === "win32")(
		"over the host socket",
		async () => {
			const box = await sandbox();
			const directory = join(box.root, "s");
			mkdirSync(directory, { mode: 0o700 });
			const socket = join(directory, "d.sock");
			const selected = await listen(teamDaemon({ body: bound }), socket);
			chmodSync(socket, 0o600);
			const result = await box.run(["daemon", "status", "--json", "--socket", socket]);
			expect(result.code, result.output).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({ transport: "socket", daemon: bound });
			expect(selected.hits).toContain("GET /api/status");
			expect(box.canary.hits).toEqual([]);
		},
		60_000,
	);
});

describe("memory commands ask the selected target (#2560)", () => {
	const answer = (path: string): Answer | undefined => {
		if (path === "/health/live") return { body: {} };
		if (path === "/api/memory/remember") return { body: { id: "m1", embedded: true } };
		if (path === "/api/memory/recall") return { body: { results: [], meta: { totalReturned: 0, noHits: true } } };
		if (path === "/api/memories") return { body: { memories: [] } };
		return undefined;
	};
	const commands = [
		{ args: ["remember", "a fact"], path: "POST /api/memory/remember" },
		{ args: ["recall", "a fact"], path: "POST /api/memory/recall" },
		{ args: ["search", "a fact"], path: "POST /api/memory/recall" },
		{ args: ["memory", "list"], path: "GET /api/memories" },
	];

	test("a saved login URL and --url need no local daemon", async () => {
		const box = await sandbox();
		const selected = await listen(answer);
		const closed = `http://127.0.0.1:${await reserveClosedPort()}`;
		const configDirectory = join(box.root, ".config/signet");
		mkdirSync(configDirectory, { recursive: true });
		writeFileSync(join(configDirectory, "config.yaml"), `daemon:\n  url: ${selected.url}\n`);
		for (const command of commands) {
			for (const [args, env] of [
				[command.args, {}],
				[[...command.args, "--url", selected.url], { SIGNET_DAEMON_URL: closed }],
			] as const) {
				selected.hits.length = 0;
				const result = await box.run(args, env);
				expect(result.code, `${args.join(" ")}: ${result.output}`).toBe(0);
				expect(selected.hits).toContain(command.path);
			}
		}
		expect(box.canary.hits).toEqual([]);
	}, 120_000);

	test("exit 5 is only for a daemon that cannot be reached", async () => {
		const box = await sandbox();
		const failing = await listen(() => ({ status: 500, body: { error: "boom" } }));
		const closed = `http://127.0.0.1:${await reserveClosedPort()}`;
		for (const command of commands) {
			const refused = await box.run(command.args, { SIGNET_DAEMON_URL: failing.url });
			expect(refused.code, refused.output).toBe(1);
			const gone = await box.run(command.args, { SIGNET_DAEMON_URL: closed });
			expect(gone.code, gone.output).toBe(5);
		}
		expect(box.canary.hits).toEqual([]);
	}, 120_000);
});

describe("status shows the selected daemon's address (#2565, #2638)", () => {
	test("link and status", async () => {
		const box = await sandbox();
		const body = { status: "healthy", pid: process.pid, agentsDir: box.workspace, version: "1.0.0", uptime: 1 };
		const selected = await listen((path) => {
			if (path === "/api/mode") return { body: { mode: "local" } };
			if (path === "/health" || path === "/api/status") return { body };
			return undefined;
		});
		const result = await box.run(["status"], { SIGNET_DAEMON_URL: selected.url });
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain(`Dashboard: ${selected.url}`);
		expect(result.output).not.toContain(":3850");
		expect(selected.hits).toContain("GET /api/diagnostics/queue");
		expect(box.canary.hits).toEqual([]);
	}, 60_000);
});

describe("logs come from the selected daemon (#2565)", () => {
	const entry = (message: string) => ({
		timestamp: "2026-05-08T21:05:00.000Z",
		level: "info",
		category: "daemon",
		message,
	});
	const writeLocalLog = (workspace: string) => {
		const directory = join(resolveWorkspaceLayout(workspace).runtime, "logs");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "signet-2026-05-08.log"), `${JSON.stringify(entry("local file line"))}\n`);
	};

	test("list and stream", async () => {
		const box = await sandbox();
		writeLocalLog(box.workspace);
		const selected = await listen((path) => {
			if (path === "/api/logs") return { body: { logs: [entry("listed line")], count: 1 } };
			if (path === "/api/logs/stream") return { text: `data: ${JSON.stringify(entry("streamed line"))}\n\n` };
			return undefined;
		});
		const result = await box.run(["daemon", "logs", "--follow"], { SIGNET_DAEMON_URL: selected.url });
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain("listed line");
		expect(result.output).toContain("streamed line");
		expect(result.output).not.toContain("local file line");
		expect(box.canary.hits).toEqual([]);
	}, 60_000);

	test("a refusal or an unreachable target never shows local files", async () => {
		const box = await sandbox();
		writeLocalLog(box.workspace);
		const selected = await listen(() => ({ status: 403, body: { error: "admin only" } }));
		for (const [url, code] of [
			[selected.url, 4],
			[`http://127.0.0.1:${await reserveClosedPort()}`, 5],
		] as const) {
			const result = await box.run(["daemon", "logs"], { SIGNET_DAEMON_URL: url });
			expect(result.code, result.output).toBe(code);
			expect(result.output).not.toContain("local file line");
		}
		const local = await box.run(["daemon", "logs"], { SIGNET_PORT: String(selected.port) });
		expect(local.output).not.toContain("local file line");
		expect(local.code, local.output).toBe(4);
		expect(box.canary.hits).toEqual([]);
	}, 90_000);

	test("a stopped local workspace reads its files", async () => {
		const box = await sandbox();
		writeLocalLog(box.workspace);
		const result = await box.run(["daemon", "logs"], { SIGNET_PORT: String(await reserveClosedPort()) });
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain("local file line");
		expect(box.canary.hits).toEqual([]);
	}, 60_000);
});

describe("pause and resume ask the selected daemon (#2710, #2565)", () => {
	for (const refusal of refusals) {
		test(`${refusal.name} ends the command and writes nothing`, async () => {
			const box = await sandbox();
			const selected = await listen((path) =>
				path.startsWith("/api/pipeline/") ? refusal.answer : { body: { agentsDir: box.workspace } },
			);
			const targets: Record<string, string>[] = [
				{ SIGNET_DAEMON_URL: selected.url },
				{ SIGNET_PORT: String(selected.port) },
			];
			for (const env of targets) {
				selected.hits.length = 0;
				const result = await box.run(["daemon", "pause"], env);
				expect(result.code, result.output).toBe(refusal.code);
				expect(selected.hits).toContain("POST /api/pipeline/pause");
				expect(box.config()).toBe(config);
			}
			expect(box.canary.hits).toEqual([]);
		}, 90_000);
	}

	test("the selected daemon's confirmation is the whole transition", async () => {
		const box = await sandbox();
		const selected = await listen((path) =>
			path === "/api/pipeline/resume"
				? { body: { success: true, paused: false, changed: true, file: null, mode: "controlled-write" } }
				: undefined,
		);
		const result = await box.run(["daemon", "resume"], { SIGNET_DAEMON_URL: selected.url });
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain("Extraction pipeline resumed");
		expect(selected.hits).toContain("POST /api/pipeline/resume");
		expect(box.canary.hits).toEqual([]);
		expect(box.config()).toBe(config);
	}, 60_000);

	test.skipIf(windows)(
		"start, stop and restart refuse a socket and ask no daemon",
		async () => {
			const box = await sandbox();
			const path = privateSocket(box.root);
			const other = await listen(() => ({ body: { agentsDir: "/another/workspace", pid: 1 } }), path);
			chmodSync(path, 0o600);
			for (const command of ["start", "stop", "restart"])
				for (const args of [["daemon", command], [command]]) {
					const result = await box.run([...args, "--socket", path]);
					expect(result.code, result.output).toBe(1);
					expect(result.stderr).toContain("--path <workspace>");
				}
			expect([...box.canary.hits, ...other.hits]).toEqual([]);
		},
		120_000,
	);

	test("an unreachable named daemon is not replaced by a config edit", async () => {
		const box = await sandbox();
		const result = await box.run(["daemon", "pause"], {
			SIGNET_DAEMON_URL: `http://127.0.0.1:${await reserveClosedPort()}`,
		});
		expect(result.code, result.output).toBe(5);
		expect(box.config()).toBe(config);
		expect(box.canary.hits).toEqual([]);
	}, 60_000);

	test("a stopped local workspace is edited, and a held one is not", async () => {
		const box = await sandbox();
		const env = { SIGNET_PORT: String(await reserveClosedPort()) };
		const lock = acquireWorkspaceStartupLock(box.workspace);
		expect(lock).not.toBeNull();
		try {
			const held = await box.run(["daemon", "pause"], env);
			expect(held.code, held.output).not.toBe(0);
			expect(box.config()).toBe(config);
		} finally {
			lock?.release();
		}
		const stopped = await box.run(["daemon", "pause"], env);
		expect(stopped.code, stopped.output).toBe(0);
		expect(box.config()).toContain("paused: true");
		expect(box.canary.hits).toEqual([]);
	}, 90_000);
});
