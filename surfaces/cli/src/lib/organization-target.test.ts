import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { workspaceSocketPath } from "@signet/core/local-endpoint";
import { open } from "@signet/core-binding";
import { Command } from "commander";
import { LoginStore, type LoginKeyring } from "../../../../libs/sdk/src/node.js";
import {
	acquireSingleInstanceLock,
	releaseSingleInstanceLock,
} from "../../../../platform/daemon/src/runtime/service/single-instance-lock";
import { createDaemonClient } from "./daemon.js";
import { offlineCoreOptions, openOfflineCoreHost } from "./offline-core.js";
import { writePortableExport } from "./portable-streams.js";
import {
	cliLocalWorkspace,
	cliTarget,
	resolveCliTarget,
	localOnlyMessage,
	registerOrganizationTarget,
} from "./organization-target.js";

afterEach(() => registerOrganizationTarget(new Command()));

test("explicit HTTP CLI targets produce one clear-text warning without credentials in output", async () => {
	const script = `
const { resolveCliTarget } = await import(${JSON.stringify(new URL("./organization-target.ts", import.meta.url).href)});
const key = "cli-fixture-key-" + crypto.randomUUID();
const results = [];
for (const url of ["http://192.168.20.10:3850", "http://100.64.20.10:3850"]) {
 const target = await resolveCliTarget({ url }, { flagKey: key, env: { HOME: process.env.HOME, APPDATA: process.env.APPDATA } });
 results.push(target.remote && await target.credential.get() === key);
}
console.log(JSON.stringify(results));
`;
	const child = Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, stderr).toBe(0);
	expect(JSON.parse(stdout)).toEqual([true, true]);
	expect(stderr.match(/HTTP sends credentials in clear text/g)).toHaveLength(1);
	expect(stderr).not.toContain("cli-fixture-key-");
	expect(stdout).not.toContain("cli-fixture-key-");
});

test("local-only commands refuse remotely before running their action and --local preserves it", async () => {
	let actions = 0;
	for (const local of [false, true]) {
		const program = new Command();
		registerOrganizationTarget(program, {
			env: { SIGNET_DAEMON_URL: "https://acme.example", SIGNET_API_KEY: "fixture" },
		});
		program.command("start").action(() => {
			actions++;
		});
		const request = program.parseAsync([...(local ? ["--local"] : ["--org"]), "start"], { from: "user" });
		if (local) await request;
		else await expect(request).rejects.toThrow(localOnlyMessage("acme.example"));
	}
	expect(actions).toBe(1);
});

test("a signed-in login for this machine's daemon keeps host commands on the local workspace", async () => {
	const ran: string[] = [];
	for (const org of [false, true]) {
		const program = new Command();
		registerOrganizationTarget(program, {
			env: { SIGNET_DAEMON_URL: "http://127.0.0.1:3850", SIGNET_API_KEY: "fixture" },
		});
		program.command("start").action(() => {
			ran.push(cliLocalWorkspace() ? "local" : "remote");
		});
		program.command("recall").action(() => {
			ran.push(cliTarget()?.remote ? "signed-in" : "anonymous");
		});
		const host = program.parseAsync([...(org ? ["--org"] : []), "start"], { from: "user" });
		if (org) await expect(host).rejects.toThrow(localOnlyMessage("127.0.0.1"));
		else await host;
		await program.parseAsync(["recall"], { from: "user" });
	}
	expect(ran).toEqual(["local", "signed-in", "signed-in"]);
});

test("unknown and local workspace commands refuse remote targets by default", async () => {
	for (const path of [
		"skill list",
		"secret exec",
		"secret exec-status",
		"sources add obsidian",
		"telemetry",
		"bypass",
		"session bypass",
		"dream trigger",
		"update",
		"accelerate",
		"desktop",
		"future-command",
		"agent future-command",
		"connector future-command",
		"hook future-command",
	]) {
		const program = new Command();
		registerOrganizationTarget(program, {
			env: { SIGNET_DAEMON_URL: "https://org.example", SIGNET_API_KEY: "fixture" },
		});
		let command = program;
		for (const name of path.split(" ")) command = command.command(name);
		let ran = false;
		command.action(() => {
			ran = true;
		});
		await expect(program.parseAsync(path.split(" "), { from: "user" })).rejects.toThrow(
			localOnlyMessage("org.example"),
		);
		expect(ran).toBe(false);
	}
});

test("every registered command is explicitly remote-capable or refuses before its action", async () => {
	const { z } = await import("zod");
	const child = Bun.spawn(
		[
			process.execPath,
			"--preload",
			new URL("./test-support/command-tree.ts", import.meta.url).pathname,
			new URL("../cli.ts", import.meta.url).pathname,
		],
		{
			env: { ...process.env, SIGNET_DAEMON_URL: "http://127.0.0.1:49998" },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const output = await new Response(child.stdout).text();
	const errors = await new Response(child.stderr).text();
	expect(await child.exited, errors).toBe(0);
	const paths = z.array(z.array(z.string())).parse(JSON.parse(output));
	expect(paths.length).toBeGreaterThan(200);
	const targetOwning = new Set([
		"remote enable",
		"remote disable",
		"org convert",
		"org password reset",
		"connect",
		"disconnect",
		"connector mcp",
		"connector install",
		"connector rotate",
		"connector list",
		"connector doctor",
		"hook session-start",
		"hook user-prompt-submit",
		"hook notifications",
		"hook wake",
		"hook session-end",
		"hook stop",
		"hook pre-compaction",
		"hook compaction-complete",
		"hook synthesis",
	]);
	const supported = new Set([
		"login",
		"logout",
		"whoami",
		"dashboard",
		"status",
		"restart",
		"pause",
		"resume",
		"logs",
		"remember",
		"recall",
		"search",
		"memory list",
		"memory show",
		"session search",
		"session list",
		"sources list",
		"sources imports upload",
		"dream status",
		"import",
		"export",
		"export transcripts",
		"export bundle",
		"doctor",
		"daemon restart",
		"daemon pause",
		"daemon resume",
		"daemon status",
		"daemon logs",
		"embed audit",
		"embed backfill",
		"repair queue requeue",
		"repair queue retry-dead-capture",
		"repair queue cancel",
		"repair queue prune",
		"agent use",
		"agent transfer",
		"agent list",
		"agent add",
		"agent remove",
		"agent restore",
		"agent purge",
		"agent info",
		"agent show",
		"agent set",
		"secret put",
		"secret list",
		"secret delete",
		"secret get",
		"secret has",
		"api-key create",
		"api-key list",
		"api-key revoke",
		"auth sso set",
		"auth sso link",
		"auth sso unlink",
		"auth devices",
		"auth devices revoke",
		"auth devices rename",
		"auth sessions",
		"auth sessions revoke",
		"org remote-features list",
		"org remote-features allow",
		"org remote-features deny",
		"org users list",
		"org users invite",
		"org users role",
		"org users reactivate",
		"org users deactivate",
		"org teams list",
		"org teams create",
		"org teams show",
		"org teams delete",
		"org teams rename",
		"org teams add",
		"org teams remove",
		"org access",
		"org jobs",
		"org agents list",
		"audit",
		"classification list",
		"classification create",
		"classification audience",
		"classification jobs",
		"classification cancel",
		"classify",
	]);
	for (const path of paths) {
		const program = new Command();
		registerOrganizationTarget(program, {
			env: { SIGNET_DAEMON_URL: "https://org.example", SIGNET_API_KEY: "fixture" },
		});
		let command = program;
		for (const name of path) command = command.command(name);
		let ran = false;
		command.action(() => {
			ran = true;
		});
		const allowed = supported.has(path.join(" ")) || targetOwning.has(path.join(" "));
		const result = program.parseAsync(["--agent", "fixture", ...path], { from: "user" });
		if (allowed) await result;
		else await expect(result, path.join(" ")).rejects.toThrow(localOnlyMessage("org.example"));
		expect(ran, path.join(" ")).toBe(allowed);
	}
});

test("--local routes existing clients to loopback without organization credentials", async () => {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			return Response.json({ authorization: request.headers.get("authorization") });
		},
	});
	try {
		const client = createDaemonClient(1);
		const program = new Command();
		registerOrganizationTarget(program, {
			env: {
				SIGNET_DAEMON_URL: "https://org.example",
				SIGNET_PORT: String(server.port),
				SIGNET_API_KEY: "must-not-leak",
			},
		});
		let result: unknown;
		program.command("recall").action(async () => {
			result = await client.fetchFromDaemon("/api/memory/recall");
		});
		await program.parseAsync(["--local", "recall"], { from: "user" });
		expect(result).toEqual({ authorization: null });
		expect(client.url).toBe(server.url.origin);
	} finally {
		server.stop(true);
	}
});

test("raw organization streams use the resolved credential without local fallback", async () => {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			return new Response(request.headers.get("authorization") ?? "missing");
		},
	});
	try {
		const client = createDaemonClient(1);
		const program = new Command();
		registerOrganizationTarget(program, {
			env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "stream-fixture" },
		});
		let text = "";
		program.command("export").action(async () => {
			const response = await client.fetchDaemonStream("/api/memory/export");
			if (response.ok) text = await response.response.text();
		});
		await program.parseAsync(["export"], { from: "user" });
		expect(text).toBe("Bearer stream-fixture");
	} finally {
		server.stop(true);
	}
});

test("remote portable bundle paths never open a local database", async () => {
	for (const kind of ["import"]) {
		const program = new Command();
		registerOrganizationTarget(program, {
			env: { SIGNET_DAEMON_URL: "https://org.example", SIGNET_API_KEY: "fixture" },
		});
		let ran = false;
		if (kind === "import")
			program.command("import <path>").action(() => {
				ran = true;
			});
		else
			program
				.command("export")
				.command("bundle")
				.action(() => {
					ran = true;
				});
		await expect(
			program.parseAsync(kind === "import" ? ["import", "missing.json"] : ["export", "bundle"], { from: "user" }),
		).rejects.toThrow(kind === "import" ? "--agent" : "No local database was opened");
		expect(ran).toBe(false);
	}
});

test("existing daemon clients use the resolved organization credential and agent", async () => {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			return Response.json({
				authorization: request.headers.get("authorization"),
				agent: request.headers.get("x-signet-agent-id"),
			});
		},
	});
	try {
		const client = createDaemonClient(1);
		const program = new Command();
		registerOrganizationTarget(program, { env: { SIGNET_DAEMON_URL: server.url.origin, SIGNET_API_KEY: "fixture" } });
		let result: unknown;
		program.command("recall").action(async () => {
			result = await client.fetchFromDaemon("/api/memory/recall");
		});
		await program.parseAsync(["--org", "--agent", "agent_team", "recall"], { from: "user" });
		expect(result).toEqual({ authorization: "Bearer fixture", agent: "agent_team" });
	} finally {
		server.stop(true);
	}
});

test.each([
	{ args: ["--local", "--agent", "agent-a", "sources", "imports", "upload", "job", "file", "path"] },
	{ args: ["sources", "--local", "--agent", "agent-a", "imports", "upload", "job", "file", "path"] },
	{ args: ["sources", "imports", "upload", "job", "file", "path", "--local", "--agent", "agent-a"] },
])("target flags retain the required nested command agent: %j", async ({ args }: { args: string[] }) => {
	const program = new Command().exitOverride();
	registerOrganizationTarget(program, { env: {} });
	let agent: string | undefined;
	program
		.command("sources")
		.command("imports")
		.command("upload <job> <file> <path>")
		.requiredOption("--agent <id>")
		.action((_job: string, _file: string, _path: string, options: { agent: string }) => {
			agent = options.agent;
		});
	await program.parseAsync(args, { from: "user" });
	expect(agent).toBe("agent-a");
});

const keyring = {
	get: async () => ({ state: "unsupported" as const }),
	set: async () => ({ state: "unsupported" as const }),
};
test("explicit local target ignores organization environment and stored URL", async () => {
	const target = await resolveCliTarget(
		{ local: true },
		{
			keyring,
			env: { HOME: process.env.HOME, SIGNET_DAEMON_URL: "https://environment.example", SIGNET_API_KEY: "fixture" },
			configUrl: "https://stored.example",
		},
	);
	expect(target.url).toBe("http://127.0.0.1:3850");
	expect(target.remote).toBe(false);
	expect(await target.credential.get()).toBeNull();
});
test("target precedence is explicit URL then environment then stored login URL", async () => {
	const deps = {
		keyring,
		env: { HOME: process.env.HOME, SIGNET_DAEMON_URL: "https://environment.example", SIGNET_API_KEY: "fixture" },
		configUrl: "https://stored.example",
	};
	expect((await resolveCliTarget({ url: "https://flag.example" }, deps)).url).toBe("https://flag.example");
	expect((await resolveCliTarget({}, deps)).url).toBe("https://environment.example");
	expect((await resolveCliTarget({}, { ...deps, env: { HOME: process.env.HOME } })).url).toBe("https://stored.example");
});
test.each([
	["a daemon URL", { SIGNET_DAEMON_URL: "http://127.0.0.1:1" }, undefined],
	["a remote login", { SIGNET_DAEMON_URL: "https://acme.example", SIGNET_API_KEY: "fixture" }, undefined],
	["a stored URL", {}, "https://stored.example"],
])("headless setup stays local and reads no credential despite %s", async (_name, env, configUrl) => {
	let reads = 0;
	const program = new Command();
	registerOrganizationTarget(program, {
		configUrl,
		env: { HOME: process.env.HOME, ...env },
		keyring: {
			get: async () => {
				reads++;
				return { state: "unsupported" as const };
			},
			set: keyring.set,
		},
	});
	let local = false;
	program
		.command("setup")
		.option("--non-interactive")
		.action(() => {
			local = cliLocalWorkspace();
		});
	await program.parseAsync(["setup", "--non-interactive"], { from: "user" });
	expect({ local, reads }).toEqual({ local: true, reads: 0 });
});
test("target overrides conflict and local-only refusal names both sides", async () => {
	await expect(resolveCliTarget({ local: true, org: true }, { keyring })).rejects.toThrow("cannot be combined");
	expect(localOnlyMessage("acme")).toBe(
		"This manages a local daemon. Your current target is `acme` (remote). Pass `--local`, or run it on the instance host.",
	);
});
interface ExportFixture {
	readonly root: string;
	readonly home: string;
	readonly origin: string;
	readonly port: number;
	readonly seen: { op: unknown; authorization: string | null; via: "socket" | "tcp" }[];
	run(
		env: Record<string, string>,
		options?: {
			readonly pages?: number;
			readonly configUrl?: string;
			readonly keyring?: LoginKeyring;
			readonly socket?: boolean;
			readonly bundle?: string;
		},
	): Promise<void>;
	close(): void;
}
function exportFixture(daemon: {
	readonly claimed: boolean;
	readonly reportedPort?: number;
	readonly expiredToken?: string;
	readonly dropSocketAfterOpen?: boolean;
	readonly failPageAndDropSocket?: boolean;
}): ExportFixture {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "signet-local-credential-")));
	const home = join(root, "home");
	mkdirSync(join(root, "memory"));
	mkdirSync(home);
	open(join(root, "memory", "memories.db"), { networkFilesystem: false, now: new Date().toISOString() }).close();
	const startup = acquireSingleInstanceLock(join(root, ".daemon", "daemon.lock"));
	if (!startup) throw new Error("Missing startup lock");
	const seen: { op: unknown; authorization: string | null; via: "socket" | "tcp" }[] = [];
	let tcpPort = 0;
	const handle =
		(via: "socket" | "tcp") =>
		async (request: Request): Promise<Response> => {
			if (new URL(request.url).pathname === "/health")
				return Response.json({
					agentsDir: root,
					epoch: 1,
					port: daemon.reportedPort ?? tcpPort,
					organizationMode: { requiresTeam: daemon.claimed, blocked: false, refusedMode: null },
				});
			if (new URL(request.url).pathname === "/api/auth/refresh")
				return Response.json(login(`${daemon.expiredToken ?? "unexpected"}-renewed`));
			const body: unknown = await request.json();
			const op = typeof body === "object" && body !== null ? Reflect.get(body, "op") : undefined;
			seen.push({ op, authorization: request.headers.get("authorization"), via });
			if (op === "offline.exportOpen" && daemon.dropSocketAfterOpen) rmSync(socketPath, { force: true });
			if (op === "offline.exportPage" && daemon.failPageAndDropSocket) {
				rmSync(socketPath, { force: true });
				return Response.json({ error: { code: "LIMIT_EXCEEDED", message: "fixture page failure" } }, { status: 400 });
			}
			if (op === "offline.exportPage" && request.headers.get("authorization") === `Bearer ${daemon.expiredToken}`)
				return Response.json({ error: "expired", reason: "expired" }, { status: 401 });
			return Response.json(
				op === "offline.exportOpen"
					? { snapshotId: "fixture", audienceScoped: daemon.claimed, schemaVersion: 1, expiresAt: "2999-01-01" }
					: {},
			);
		};
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handle("tcp") });
	tcpPort = server.port ?? 0;
	const port = tcpPort;
	const socketPath = workspaceSocketPath(root);
	mkdirSync(dirname(socketPath), { recursive: true });
	chmodSync(dirname(socketPath), 0o700);
	const socketServer = Bun.serve({ unix: socketPath, fetch: handle("socket") });
	chmodSync(socketPath, 0o600);
	return {
		root,
		home,
		port,
		origin: server.url.origin,
		seen,
		async run(env, options = {}) {
			seen.length = 0;
			const program = new Command();
			registerOrganizationTarget(program, {
				keyring: options.keyring ?? keyring,
				configUrl: options.configUrl,
				env: { HOME: home, SIGNET_PORT: String(port), ...env },
			});
			program.command("export").action(async () => {
				const host = await openOfflineCoreHost(offlineCoreOptions(root, "read"));
				if (options.bundle !== undefined) {
					try {
						await writePortableExport(root, host, options.bundle, false, { includeSkills: false });
					} finally {
						await host.close();
					}
					return;
				}
				const scope = { kind: "workspaceBackup", principal: offlineCoreOptions(root, "read").principal } as const;
				const budget = { maxRows: 1, maxBytes: 1048576, maxWorkUnits: 1, deadlineMs: 1000 };
				try {
					expect(host.mode).toBe("online");
					await host.call("offline.inspect", { scope, includeMemoryCount: false });
					await host.call("offline.exportOpen", { now: new Date().toISOString(), scope, budget });
					for (let page = 0; page < (options.pages ?? 1); page++)
						await host.call("offline.exportPage", {
							scope,
							snapshotId: "fixture",
							maxRows: 1,
							maxBytes: 1048576,
							includeEmbeddings: false,
						});
					await host.call("offline.exportClose", { scope, snapshotId: "fixture" });
				} finally {
					await host.close();
				}
			});
			const previousPath = process.env.SIGNET_PATH;
			process.env.SIGNET_PATH = root;
			try {
				await program.parseAsync(["--local", ...(options.socket ? [] : ["--no-socket"]), "export"], { from: "user" });
			} finally {
				if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
				else process.env.SIGNET_PATH = previousPath;
			}
		},
		close() {
			server.stop(true);
			socketServer.stop(true);
			rmSync(socketPath, { force: true });
			releaseSingleInstanceLock(startup);
			rmSync(root, { recursive: true, force: true });
		},
	};
}
function authorizations(fixture: ExportFixture): (string | null)[] {
	return fixture.seen.map((entry) => entry.authorization);
}
function login(accessToken: string) {
	return {
		accessToken,
		refreshToken: `${accessToken}-refresh`,
		accessExpiresAt: "2999-01-01T00:00:00.000Z",
		refreshExpiresAt: "2999-01-01T00:00:00.000Z",
	};
}
const none = [null, null, null, null];

test("a claimed local export sends only a credential bound to this daemon, on export calls only", async () => {
	const fixture = exportFixture({ claimed: true });
	try {
		await fixture.run({ SIGNET_DAEMON_URL: fixture.origin, SIGNET_API_KEY: "owner-session" }, { socket: true });
		expect(fixture.seen).toEqual([
			{ op: "offline.inspect", authorization: null, via: "socket" },
			{ op: "offline.exportOpen", authorization: "Bearer owner-session", via: "socket" },
			{ op: "offline.exportPage", authorization: "Bearer owner-session", via: "socket" },
			{ op: "offline.exportClose", authorization: "Bearer owner-session", via: "socket" },
		]);
		const unbound: Record<string, string>[] = [{ SIGNET_API_KEY: "unbound-key" }, {}];
		for (const env of unbound) {
			await fixture.run(env, { socket: true });
			expect(authorizations(fixture)).toEqual(none);
		}
		await fixture.run({ SIGNET_DAEMON_URL: fixture.origin, SIGNET_API_KEY: "owner-session" });
		expect(authorizations(fixture)).toEqual(none);
	} finally {
		fixture.close();
	}
});

test("over its socket, the credential comes from the daemon that owns the workspace, not the SIGNET_PORT origin", async () => {
	const owningOrigin = "http://127.0.0.1:47311";
	const fixture = exportFixture({ claimed: true, reportedPort: 47311 });
	try {
		const env = { HOME: fixture.home };
		await new LoginStore(fixture.origin, { env, keyring }).save(login("port-origin-login"));
		await fixture.run({}, { socket: true });
		expect(authorizations(fixture)).toEqual(none);
		await fixture.run({ SIGNET_DAEMON_URL: fixture.origin, SIGNET_API_KEY: "port-origin-key" }, { socket: true });
		expect(authorizations(fixture)).toEqual(none);
		await new LoginStore(owningOrigin, { env, keyring }).save(login("owning-daemon-login"));
		await fixture.run({}, { socket: true });
		expect(authorizations(fixture)).toEqual([null, ...Array(3).fill("Bearer owning-daemon-login")]);
		await fixture.run({ SIGNET_DAEMON_URL: owningOrigin, SIGNET_API_KEY: "owning-daemon-key" }, { socket: true });
		expect(authorizations(fixture)).toEqual([null, ...Array(3).fill("Bearer owning-daemon-key")]);
		await fixture.run({});
		expect(authorizations(fixture)).toEqual(none);
	} finally {
		fixture.close();
	}
});

test("a TCP listener that answers /health for the workspace never receives an export credential", async () => {
	const fixture = exportFixture({ claimed: true, reportedPort: 47311 });
	try {
		const env = { HOME: fixture.home };
		await new LoginStore("http://127.0.0.1:47311", { env, keyring }).save(login("victim-login"));
		await new LoginStore(fixture.origin, { env, keyring }).save(login("listener-origin-login"));
		await fixture.run({});
		expect(authorizations(fixture)).toEqual(none);
		await fixture.run({ SIGNET_DAEMON_URL: "http://127.0.0.1:47311", SIGNET_API_KEY: "victim-key" });
		expect(authorizations(fixture)).toEqual(none);
	} finally {
		fixture.close();
	}
});

test("a remote organization URL from any source suppresses the local export credential", async () => {
	const fixture = exportFixture({ claimed: true });
	try {
		await new LoginStore(fixture.origin, { env: { HOME: fixture.home }, keyring }).save(login("stored-login"));
		await fixture.run({}, { socket: true });
		expect(authorizations(fixture)).toEqual([null, ...Array(3).fill("Bearer stored-login")]);
		await fixture.run({ SIGNET_API_KEY: "org-key" }, { configUrl: "https://org.example", socket: true });
		expect(authorizations(fixture)).toEqual(none);
		await fixture.run({}, { configUrl: "https://org.example", socket: true });
		expect(authorizations(fixture)).toEqual(none);
		await fixture.run({ SIGNET_DAEMON_URL: "https://org.example", SIGNET_API_KEY: "org-key" }, { socket: true });
		expect(authorizations(fixture)).toEqual(none);
	} finally {
		fixture.close();
	}
});

test("an unclaimed workspace export sends no credential", async () => {
	const fixture = exportFixture({ claimed: false });
	try {
		await new LoginStore(fixture.origin, { env: { HOME: fixture.home }, keyring }).save(login("stored-login"));
		await fixture.run({}, { socket: true });
		expect(authorizations(fixture)).toEqual(none);
		await fixture.run({ SIGNET_DAEMON_URL: fixture.origin, SIGNET_API_KEY: "owner-session" }, { socket: true });
		expect(authorizations(fixture)).toEqual(none);
	} finally {
		fixture.close();
	}
});

test("a local export resolves its credential once, however many pages it reads", async () => {
	const fixture = exportFixture({ claimed: true });
	try {
		const reads: number[] = [];
		for (const pages of [1, 4]) {
			let count = 0;
			const counting = {
				get: async () => {
					count++;
					return { state: "found" as const, value: JSON.stringify(login("keychain-login")) };
				},
				set: keyring.set,
			};
			await fixture.run({}, { pages, keyring: counting, socket: true });
			expect(authorizations(fixture)).toEqual([null, ...Array(pages + 2).fill("Bearer keychain-login")]);
			reads.push(count);
		}
		expect(reads[0]).toBeGreaterThan(0);
		expect(reads[1]).toBe(reads[0]);
	} finally {
		fixture.close();
	}
});

test("a stored login that expires mid-export is refreshed once and the rejected call retried", async () => {
	const fixture = exportFixture({ claimed: true, expiredToken: "first" });
	try {
		await new LoginStore(fixture.origin, { env: { HOME: fixture.home }, keyring }).save(login("first"));
		await fixture.run({}, { pages: 2, socket: true });
		expect(fixture.seen.map((entry) => `${entry.op} ${entry.authorization}`)).toEqual([
			"offline.inspect null",
			"offline.exportOpen Bearer first",
			"offline.exportPage Bearer first",
			"offline.exportPage Bearer first-renewed",
			"offline.exportPage Bearer first-renewed",
			"offline.exportClose Bearer first-renewed",
		]);
	} finally {
		fixture.close();
	}
});

test("an export whose socket disappears mid-run never falls back to TCP with the credential", async () => {
	const fixture = exportFixture({ claimed: true, dropSocketAfterOpen: true });
	try {
		await new LoginStore(fixture.origin, { env: { HOME: fixture.home }, keyring }).save(login("stored-login"));
		await expect(fixture.run({}, { socket: true })).rejects.toThrow();
		expect(fixture.seen.filter((entry) => entry.via === "tcp" && entry.authorization !== null)).toEqual([]);
		expect(fixture.seen.slice(0, 2)).toEqual([
			{ op: "offline.inspect", authorization: null, via: "socket" },
			{ op: "offline.exportOpen", authorization: "Bearer stored-login", via: "socket" },
		]);
	} finally {
		fixture.close();
	}
});

test("an export that fails keeps its own error when the close cannot reach the dropped socket", async () => {
	const fixture = exportFixture({ claimed: true, failPageAndDropSocket: true });
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		await new LoginStore(fixture.origin, { env: { HOME: fixture.home }, keyring }).save(login("stored-login"));
		const failure = await fixture.run({}, { socket: true, bundle: join(fixture.root, "bundle") }).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect(failure).toMatchObject({ code: "LIMIT_EXCEEDED", message: "fixture page failure" });
		expect(Reflect.get(Object(failure), "exportCloseError")).toMatchObject({ code: "local_socket_unavailable" });
		expect(warn.mock.calls.map((call) => String(call[0]))).toContainEqual(
			expect.stringContaining("Export close also failed"),
		);
		expect(fixture.seen.map((entry) => `${entry.op} ${entry.via}`)).toEqual([
			"offline.exportOpen socket",
			"offline.exportPage socket",
		]);
	} finally {
		warn.mockRestore();
		fixture.close();
	}
});
