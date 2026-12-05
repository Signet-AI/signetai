import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignetApiError } from "../../../libs/sdk/src/index.js";
import { OrgDaemon } from "./daemon";
import { record, request, success, text } from "./http";
import { enableRemote, type HostTransport, type RemoteSetupError } from "../../../surfaces/cli/src/commands/remote";
import {
	bodyText,
	cli,
	convert,
	convertOverSocket,
	personalDaemon,
	seedPersonalWorkspace,
	socketRequest,
	waitConverted,
} from "./conversion-support";
import { claimSolo, connectProxy, fakeTailscale, tailnetHost, tlsProxy } from "./remote-fixture";

const hostCli = (daemon: OrgDaemon, args: readonly string[]) => cli(daemon, args);

function socketHost(daemon: OrgDaemon): HostTransport {
	const call = async (method: string, path: string, body?: object) => {
		const reply = await socketRequest(daemon, path, method, body);
		if (reply.status < 200 || reply.status >= 300) throw new SignetApiError(reply.status, reply.body);
		return reply.body;
	};
	return {
		get: (path: string) => call("GET", path),
		post: (path: string, body?: unknown) => call("POST", path, typeof body === "object" && body !== null ? body : {}),
	} as HostTransport;
}

interface Host {
	readonly daemon: OrgDaemon;
	readonly log: string;
	readonly state: string;
	readonly serveRequests: string[];
	readonly serveOrigin: string;
	stop(): void;
}

async function tailnetDaemon(personal = false): Promise<Host> {
	let log = "";
	let state = "";
	let serveRequests: string[] = [];
	let serveOrigin = "";
	const stops: (() => void)[] = [];
	const prepare = async (daemon: OrgDaemon) => {
		if (!personal) daemon.env.XDG_RUNTIME_DIR = await mkdtemp(join(tmpdir(), ""));
		const fake = await fakeTailscale(join(daemon.root, "host"));
		const serve = await tlsProxy(daemon);
		const tunnel = await connectProxy(serve.port);
		stops.push(
			() => tunnel.stop(),
			() => serve.stop(),
		);
		serveRequests = serve.requests;
		serveOrigin = serve.origin;
		log = fake.log;
		state = fake.state;
		Object.assign(daemon.env, {
			PATH: `${fake.bin}:${daemon.env.PATH ?? ""}`,
			NODE_EXTRA_CA_CERTS: serve.cert,
			HTTPS_PROXY: tunnel.url,
			NO_PROXY: "127.0.0.1,localhost",
		});
	};
	const daemon = personal ? await personalDaemon(prepare) : await OrgDaemon.create(prepare);
	return {
		daemon,
		log,
		state,
		serveRequests,
		serveOrigin,
		stop: () => {
			for (const stop of stops) stop();
		},
	};
}

test("remote enable on a local-mode workspace prints the convert command and changes nothing", async () => {
	const host = await tailnetDaemon(true);
	const { daemon } = host;
	try {
		const before = await readFile(join(daemon.workspace, "agent.yaml"), "utf8");
		const result = await hostCli(daemon, ["remote", "enable"]);
		expect(result.code, result.stderr + result.stdout).toBe(2);
		expect(result.stderr).toContain("signet org convert");
		const direct = await socketRequest(daemon, "/api/org/remote/enable", "POST", {});
		expect(direct.status).toBe(409);
		expect(record(direct.body).reason).toBe("local_mode");
		expect(String(record(direct.body).error)).toContain("signet org convert");
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toBe(before);
		expect(await Bun.file(host.log).exists()).toBe(false);
		expect(record(success(await request(daemon.origin, "/api/auth/whoami"), "whoami")).mode).toBe("local");
	} finally {
		host.stop();
		await daemon.dispose();
	}
}, 60_000);

test("the daemon drives tailscale serve idempotently, refuses funnel and foreign handlers, and admits only the host", async () => {
	const host = await tailnetDaemon();
	const { daemon } = host;
	try {
		const { admin, bearer } = await claimSolo(daemon);
		const backend = `http://127.0.0.1:${daemon.port}`;
		const browserHeaders = { origin: daemon.origin, "sec-fetch-site": "same-origin" };

		for (const [label, credential, headers] of [
			["device bearer over loopback TCP", { bearer }, {}],
			["browser cookie without a same-origin request", admin, {}],
			["browser through a forwarding proxy", admin, { ...browserHeaders, "x-forwarded-for": "100.100.7.8" }],
			["browser at a foreign Host", admin, { ...browserHeaders, host: "evil.example", origin: "http://evil.example" }],
		] as const) {
			const refused = await request(daemon.origin, "/api/org/remote/enable", credential, "POST", {}, headers);
			expect(refused.status, label).toBe(403);
		}
		expect(await Bun.file(host.log).exists()).toBe(false);

		const status = await request(daemon.origin, "/api/org/remote", admin, "GET", undefined, browserHeaders);
		expect(status.status, JSON.stringify(status.body)).toBe(200);
		expect(record(status.body)).toMatchObject({ enabled: false, publicUrl: null });
		expect(record(record(status.body).tailscale)).toMatchObject({
			available: true,
			host: tailnetHost,
			handler: "absent",
		});

		const enabled = await hostCli(daemon, ["remote", "enable", "--json"]);
		expect(enabled.code, enabled.stderr + enabled.stdout).toBe(0);
		expect(JSON.parse(enabled.stdout)).toMatchObject({
			enabled: true,
			publicUrl: `https://${tailnetHost}`,
			exposure: "tailscale-serve",
			serve: "configured",
			joinCommand: `signet setup --join https://${tailnetHost}`,
		});
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toMatch(/trustedProxies:[\s\S]*127\.0\.0\.1/);
		expect(record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl).toBe(
			`https://${tailnetHost}`,
		);
		expect(host.serveRequests).toContain("POST /api/org/remote/probe");

		const remoteRefusal = await request(
			daemon.origin,
			"/api/org/remote/disable",
			{ bearer },
			"POST",
			{},
			{
				"x-forwarded-for": "100.100.7.8",
				"x-forwarded-proto": "https",
				"x-forwarded-host": tailnetHost,
			},
		);
		expect(remoteRefusal.status).toBe(403);

		const again = await socketRequest(daemon, "/api/org/remote/enable", "POST", {});
		expect(again.status, JSON.stringify(again.body)).toBe(200);
		expect(record(again.body)).toMatchObject({ serve: "unchanged", publicUrl: `https://${tailnetHost}` });
		const calls = (await readFile(host.log, "utf8")).trim().split("\n");
		expect(calls.filter((call) => call.startsWith("serve --bg"))).toEqual([`serve --bg --https=443 ${backend}`]);
		expect(calls.some((call) => call.includes("funnel"))).toBe(false);

		const configured = await readFile(host.state, "utf8");
		await writeFile(
			host.state,
			JSON.stringify({ ...JSON.parse(configured), AllowFunnel: { [`${tailnetHost}:443`]: true } }),
		);
		const funnel = await hostCli(daemon, ["remote", "enable"]);
		expect(funnel.code).toBe(1);
		expect(funnel.stderr).toContain("Funnel");
		await writeFile(
			host.state,
			JSON.stringify({ Web: { [`${tailnetHost}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } } } }),
		);
		const foreign = await hostCli(daemon, ["remote", "enable", "--json"]);
		expect(foreign.code).toBe(1);
		expect(foreign.stderr).toContain("won't replace another app's handler");
		expect(foreign.stderr).toContain("tailscale_handler_taken");
		const foreignOff = await hostCli(daemon, ["remote", "disable", "--json"]);
		expect(JSON.parse(foreignOff.stdout)).toEqual({ enabled: false, serve: "foreign", publicUrl: null });
		await writeFile(host.state, configured);

		const disabled = await hostCli(daemon, ["remote", "disable", "--json"]);
		expect(disabled.code, disabled.stderr).toBe(0);
		expect(JSON.parse(disabled.stdout)).toEqual({ enabled: false, serve: "removed", publicUrl: null });
		expect(
			record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl,
		).toBeNull();
		const twice = await hostCli(daemon, ["remote", "disable", "--json"]);
		expect(twice.code, twice.stderr).toBe(0);
		expect(JSON.parse(twice.stdout)).toEqual({ enabled: false, serve: "absent", publicUrl: null });
		const final = (await readFile(host.log, "utf8")).trim().split("\n");
		expect(final.filter((call) => call === "serve --https=443 off")).toHaveLength(1);
		expect(final.some((call) => call.includes("funnel"))).toBe(false);
	} finally {
		host.stop();
		await daemon.dispose();
	}
}, 240_000);

async function cookieWhoami(origin: string, cookie: string): Promise<{ authenticated: unknown; setCookies: string[] }> {
	const response = await fetch(`${origin}/api/auth/whoami`, {
		headers: { accept: "application/json", cookie },
		tls: { rejectUnauthorized: false },
	});
	const body = record(await response.json());
	return { authenticated: body.authenticated, setCookies: response.headers.getSetCookie() };
}

function cookiePair(setCookies: readonly string[]): string {
	return setCookies.map((cookie) => cookie.split(";")[0]).join("; ");
}

test("enabling remote access keeps the loopback browser signed in and gives the HTTPS origin its own cookies", async () => {
	const host = await tailnetDaemon();
	const { daemon } = host;
	try {
		const password = "loopback browser password";
		const claimed = await request(daemon.origin, "/api/org/claim", {}, "POST", {
			setupToken: await daemon.setupToken(),
			organizationName: "Solo",
			admin: { username: "solo", displayName: "Solo", password },
		});
		success(claimed, "POST /api/org/claim");
		const loopback = cookiePair(claimed.headers.getSetCookie());
		expect(loopback).toMatch(/^signet_session_[0-9a-f]{16}=/);
		expect((await cookieWhoami(daemon.origin, loopback)).authenticated).toBe(true);

		const enabled = await request(
			daemon.origin,
			"/api/org/remote/enable",
			{ cookie: loopback, csrf: text(record(claimed.body).csrf) },
			"POST",
			{},
			{
				origin: daemon.origin,
				"sec-fetch-site": "same-origin",
			},
		);
		expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
		expect(record(enabled.body).publicUrl).toBe(`https://${tailnetHost}`);

		const after = await cookieWhoami(daemon.origin, loopback);
		expect(after.authenticated).toBe(true);
		expect(after.setCookies.some((cookie) => cookie.startsWith("__Host-"))).toBe(false);

		const login = await fetch(`${host.serveOrigin}/api/auth/login`, {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/json" },
			body: JSON.stringify({ username: "solo", password }),
			tls: { rejectUnauthorized: false },
		});
		expect(login.status).toBe(200);
		const secureSet = login.headers.getSetCookie();
		expect(secureSet.length).toBeGreaterThan(0);
		for (const cookie of secureSet) {
			expect(cookie).toMatch(/^__Host-signet_(session|csrf)_[0-9a-f]{16}=/);
			expect(cookie).toContain("Secure");
		}
		const secure = cookiePair(secureSet);
		expect((await cookieWhoami(host.serveOrigin, secure)).authenticated).toBe(true);

		expect((await cookieWhoami(host.serveOrigin, loopback)).authenticated).toBe(false);
		expect((await cookieWhoami(daemon.origin, secure)).authenticated).toBe(false);
	} finally {
		host.stop();
		await daemon.dispose();
	}
}, 240_000);

test("remote enable on a personal workspace chains convert, the host check and enable", async () => {
	const host = await tailnetDaemon(true);
	const { daemon } = host;
	try {
		await seedPersonalWorkspace(daemon);
		const env: NodeJS.ProcessEnv = { ...daemon.env, SIGNET_DAEMON_URL: daemon.origin };
		const declined = await enableRemote(
			{ json: true },
			{ env, interactive: true, confirm: async () => false, convert: async () => {}, print: () => {} },
		).catch((error: RemoteSetupError) => error);
		expect(declined).toMatchObject({ exitCode: 2, reason: "local_mode" });
		const unpiped = await enableRemote(
			{ json: true, yes: true },
			{ env, interactive: false, convert: async () => {}, print: () => {} },
		).catch((error: RemoteSetupError) => error);
		expect(unpiped).toMatchObject({ exitCode: 2, reason: "password_required" });
		expect(await Bun.file(host.log).exists()).toBe(false);

		const steps: string[] = [];
		const enabled = await enableRemote(
			{ yes: true, passwordStdin: true },
			{
				env,
				interactive: false,
				print: (line) => steps.push(line),
				host: async () => socketHost(daemon),
				convert: async (options) => {
					expect(options).toMatchObject({ passwordStdin: true, nonInteractive: true });
					const converted = await convert(daemon);
					expect(converted.code, converted.stderr).toBe(0);
				},
			},
		);
		expect(steps).toEqual([
			"Step 1 of 3: turning this Signet into an organization…",
			"Step 2 of 3: checking this machine's sign-in…",
			"Step 3 of 3: enabling remote access…",
		]);
		expect(enabled).toMatchObject({ enabled: true, publicUrl: `https://${tailnetHost}`, serve: "configured" });
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toMatch(/trustedProxies:[\s\S]*127\.0\.0\.1/);
		expect(record(success(await request(daemon.origin, "/api/auth/methods"), "methods")).mode).toBe("team");
		expect((await waitConverted(daemon)).phase).toBe("complete");
	} finally {
		host.stop();
		await daemon.dispose();
	}
}, 300_000);

const tailnetHeaders = {
	host: tailnetHost,
	origin: `https://${tailnetHost}`,
	"x-forwarded-for": "100.100.7.8",
	"x-forwarded-proto": "https",
	"x-forwarded-host": tailnetHost,
};

function signetHandlers(state: string, backend: string): string[] {
	const config = record(JSON.parse(state || "{}"));
	return Object.entries(record(config.Web)).flatMap(([where, web]) =>
		Object.values(record(record(web).Handlers))
			.filter((handler) => record(handler).Proxy === backend)
			.map(() => where),
	);
}

test("revert tears down Signet's remote exposure first and local mode refuses forwarded requests", async () => {
	const host = await tailnetDaemon(true);
	const { daemon } = host;
	const backend = `http://127.0.0.1:${daemon.port}`;
	try {
		const jobId = await convertOverSocket(daemon);
		const enabled = await socketRequest(daemon, "/api/org/remote/enable", "POST", {});
		expect(enabled.status, bodyText(enabled)).toBe(200);
		expect(signetHandlers(await readFile(host.state, "utf8"), backend)).toEqual([`${tailnetHost}:443`]);

		await writeFile(`${host.state}.fail`, "serve --https=443 off");
		const refused = await socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {});
		expect(refused.status, bodyText(refused)).toBe(503);
		expect(record(refused.body).reason).toBe("remote_teardown_failed");
		expect(record((await request(daemon.origin, "/api/mode")).body).mode).toBe("team");
		const unchanged = record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion);
		expect(unchanged.phase).toBe("complete");
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(401);
		await rm(`${host.state}.fail`);

		const reverted = await socketRequest(daemon, `/api/org/convert/${jobId}/revert`, "POST", {});
		expect(reverted.status, bodyText(reverted)).toBe(200);
		expect(record(reverted.body)).toMatchObject({ phase: "reverted", mode: "local", modeApplied: true });
		expect(signetHandlers(await readFile(host.state, "utf8"), backend)).toEqual([]);
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).not.toContain("trustedProxies");

		for (const [method, path, body] of [
			["GET", "/api/memories?limit=1", undefined],
			["POST", "/api/memory/remember", { content: "planted by a tailnet peer", agentId: "default" }],
			["GET", "/health", undefined],
		] as const) {
			const forwarded = await request(daemon.origin, path, {}, method, body, tailnetHeaders);
			expect(forwarded.status, `${method} ${path}`).toBe(403);
			expect(record(forwarded.body).reason).toBe("local_mode_loopback_only");
		}
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(200);

		const status = await socketRequest(daemon, "/api/org/remote");
		expect(status.status, bodyText(status)).toBe(200);
		expect(record(status.body)).toMatchObject({ enabled: false, publicUrl: null });
		expect(record(record(status.body).tailscale)).toMatchObject({ handler: "absent", exposures: [] });
		const cliStatus = await hostCli(daemon, ["remote", "status", "--json"]);
		expect(cliStatus.code, cliStatus.stderr).toBe(0);
		const cliDisable = await hostCli(daemon, ["remote", "disable", "--json"]);
		expect(cliDisable.code, cliDisable.stderr).toBe(0);
		expect(JSON.parse(cliDisable.stdout)).toMatchObject({ enabled: false, serve: "absent", publicUrl: null });
	} finally {
		host.stop();
		await daemon.dispose();
	}
}, 600_000);

test("remote disable removes a leftover exposure on a local-mode workspace", async () => {
	const host = await tailnetDaemon(true);
	const { daemon } = host;
	const backend = `http://127.0.0.1:${daemon.port}`;
	try {
		await writeFile(
			host.state,
			JSON.stringify({
				TCP: { "443": { HTTPS: true } },
				Web: { [`${tailnetHost}:443`]: { Handlers: { "/": { Proxy: backend } } } },
			}),
		);
		const config = join(daemon.workspace, "agent.yaml");
		await writeFile(
			config,
			(await readFile(config, "utf8")).replace("mode: local", "mode: local\n  trustedProxies: [127.0.0.1, ::1]"),
		);
		const status = await hostCli(daemon, ["remote", "status", "--json"]);
		expect(status.code, status.stderr).toBe(0);
		expect(record(JSON.parse(status.stdout).tailscale)).toMatchObject({ handler: "signet" });
		const disabled = await hostCli(daemon, ["remote", "disable", "--json"]);
		expect(disabled.code, disabled.stderr).toBe(0);
		expect(JSON.parse(disabled.stdout)).toMatchObject({ enabled: false, serve: "removed", publicUrl: null });
		expect(signetHandlers(await readFile(host.state, "utf8"), backend)).toEqual([]);
		expect(await readFile(config, "utf8")).not.toContain("trustedProxies");
	} finally {
		host.stop();
		await daemon.dispose();
	}
}, 120_000);

test("remote enable refuses Funnel or serve entries on any port that reach Signet", async () => {
	const host = await tailnetDaemon();
	const { daemon } = host;
	const backend = `http://127.0.0.1:${daemon.port}`;
	try {
		await claimSolo(daemon);
		const cases = [
			[
				"funnel on 8443",
				{
					TCP: { "8443": { HTTPS: true } },
					Web: { [`${tailnetHost}:8443`]: { Handlers: { "/": { Proxy: backend } } } },
					AllowFunnel: { [`${tailnetHost}:8443`]: true },
				},
				"tailscale_funnel_on",
			],
			[
				"serve on 10000 by localhost name",
				{
					TCP: { "10000": { HTTPS: true } },
					Web: { [`${tailnetHost}:10000`]: { Handlers: { "/signet": { Proxy: `localhost:${daemon.port}` } } } },
				},
				"tailscale_exposed_elsewhere",
			],
			[
				"raw TCP forward",
				{ TCP: { "5432": { TCPForward: `127.0.0.1:${daemon.port}` } } },
				"tailscale_exposed_elsewhere",
			],
		] as const;
		for (const [label, state, reason] of cases) {
			await writeFile(host.state, JSON.stringify(state));
			const status = await socketRequest(daemon, "/api/org/remote");
			expect(status.status, label).toBe(200);
			const exposures = record(record(status.body).tailscale).exposures;
			expect(Array.isArray(exposures) ? exposures.length : -1, label).toBe(1);
			const refused = await socketRequest(daemon, "/api/org/remote/enable", "POST", {});
			expect(refused.status, `${label}: ${bodyText(refused)}`).toBe(409);
			expect(record(refused.body).reason, label).toBe(reason);
			expect(await readFile(host.state, "utf8"), label).toBe(JSON.stringify(state));
		}
		expect((await readFile(host.log, "utf8")).includes("serve --bg")).toBe(false);
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).not.toContain("trustedProxies");

		await writeFile(
			host.state,
			JSON.stringify({
				TCP: { "8443": { HTTPS: true } },
				Web: { [`${tailnetHost}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } } },
				AllowFunnel: { [`${tailnetHost}:8443`]: true },
			}),
		);
		const unrelated = await socketRequest(daemon, "/api/org/remote/enable", "POST", {});
		expect(unrelated.status, bodyText(unrelated)).toBe(200);
		expect(signetHandlers(await readFile(host.state, "utf8"), backend)).toEqual([`${tailnetHost}:443`]);
		expect(JSON.parse(await readFile(host.state, "utf8")).AllowFunnel).toEqual({ [`${tailnetHost}:8443`]: true });
	} finally {
		host.stop();
		await daemon.dispose();
	}
}, 240_000);

test("a failed remote enable persists nothing and removes the serve handler it created", async () => {
	const host = await tailnetDaemon();
	const { daemon } = host;
	const backend = `http://127.0.0.1:${daemon.port}`;
	let serving = true;
	try {
		const { bearer } = await claimSolo(daemon);
		const config = join(daemon.workspace, "agent.yaml");
		const before = await readFile(config, "utf8");
		const bad = await socketRequest(daemon, "/api/org/remote/enable", "POST", {
			publicUrl: "https://does-not-exist.invalid",
		});
		expect(bad.status, bodyText(bad)).toBe(503);
		expect(record(bad.body).reason).toBe("public_url_unverified");
		expect(await readFile(config, "utf8")).toBe(before);
		expect(
			record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl,
		).toBeNull();
		expect(await Bun.file(host.log).exists()).toBe(false);

		host.stop();
		serving = false;
		const unreachable = await socketRequest(daemon, "/api/org/remote/enable", "POST", {});
		expect(unreachable.status, bodyText(unreachable)).toBe(503);
		expect(record(unreachable.body).reason).toBe("public_url_unverified");
		expect(await readFile(config, "utf8")).toBe(before);
		expect(signetHandlers(await readFile(host.state, "utf8"), backend)).toEqual([]);
		const calls = (await readFile(host.log, "utf8")).trim().split("\n");
		const configured = calls.indexOf(`serve --bg --https=443 ${backend}`);
		expect(configured).toBeGreaterThan(-1);
		expect(calls.slice(configured)).toContain("serve --https=443 off");
		expect(
			record(success(await request(daemon.origin, "/api/org/settings", { bearer }), "settings")).publicUrl,
		).toBeNull();
		const status = await socketRequest(daemon, "/api/org/remote");
		expect(record(status.body)).toMatchObject({ enabled: false, publicUrl: null });
	} finally {
		if (serving) host.stop();
		await daemon.dispose();
	}
}, 240_000);
