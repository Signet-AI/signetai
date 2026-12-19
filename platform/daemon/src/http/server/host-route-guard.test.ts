import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindLocalEndpoint } from "./local-endpoint";
import { socketFetch } from "../../../../../surfaces/cli/src/lib/socket-transport";
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { loadRouteInventory } from "../../../../../tests/integration/org-mode/route-inventory";
import effects from "../routes/route-effects.json";
import { hostRouteGuard } from "./host-route-guard";
import { localPrincipal, type Principal } from "../../auth/principal";
import type { OrganizationRow } from "../../auth/organization-store";
import { HOST_FEATURES, replaceRemoteHostFeatures } from "./host-features";
import { requireLocalHost } from "./host-route-guard";
import { parseAuthConfig } from "../../auth/config";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { createToken, generateSecret } from "../../auth/tokens";

const organizationFixture: OrganizationRow = {
	id: 1,
	name: "test",
	claimed_at: "now",
	claimed_by: null,
	setup_token_hash: null,
	agent_model: "personal",
	personal_agents_self_service: 1,
	password_login: 1,
	require_sso: 0,
	session_ttl_seconds: 60,
	refresh_ttl_seconds: 60,
	access_ttl_seconds: 60,
	connector_key_ttl_seconds: 60,
	legacy_key_deadline: null,
	oidc_json: null,
	audit_retention_days: 1,
	public_url: null,
	public_url_invalid: false,
};

test("every route registration declares a reviewed effect", async () => {
	expect((await loadRouteInventory()).length).toBeGreaterThan(0);
});

test("host input requires local mode across reviewed routes", async () => {
	for (const organization of [false, true]) {
		const app = new Hono();
		app.use("*", async (c, next) => {
			if (organization) c.set("organization", organizationFixture);
			c.set("authMode", organization ? "team" : "local");
			c.set("principal", localPrincipal());
			c.set("parsedJsonBody", { transcriptPath: "/isolated/host-transcript.jsonl" });
			c.set("jsonBodyParsed", true);
			return next();
		});
		app.use("*", hostRouteGuard);
		app.all("*", (c) => c.json({ reached: true }));
		for (const routes of Object.values(effects)) {
			for (const [route, effect] of Object.entries(routes)) {
				if (effect !== "host" && !effect.startsWith("host-input")) continue;
				const [method, pattern] = route.split(" ");
				if (!method || !pattern) throw new Error("Invalid effect declaration");
				const path = pattern.replace(/\$\{[^}]+\}/g, "probe").replace(/:[^/]+/g, "probe");
				const response = await app.request(path, { method });
				const refused = organization;
				expect({ route, status: response.status }).toEqual({
					route,
					status: refused ? 403 : 200,
				});
				if (refused)
					expect(await response.json()).toEqual({
						error:
							effect === "host"
								? "Run this operation with the CLI on the instance host"
								: "Transcript paths require local auth mode. Send transcript bytes inline or use the session-end upload flow.",
						reason: "host_operation_local_only",
					});
			}
		}
	}
});

test.each(["local", "hybrid", "team"] as const)(
	"the private transport cannot bypass the transcript path mode check (%s)",
	async (mode) => {
		const root = await mkdtemp(join(tmpdir(), ""));
		const app = new Hono();
		app.use("*", async (c, next) => {
			if (mode === "team") c.set("organization", organizationFixture);
			c.set("authMode", mode);
			c.set("principal", { ...localPrincipal(), kind: "user" });
			c.set("parsedJsonBody", { transcriptPath: "/isolated/transcript" });
			c.set("jsonBodyParsed", true);
			return next();
		});
		app.use("*", hostRouteGuard);
		app.all("*", (c) => requireLocalHost(c) ?? c.json({ admitted: true }));
		const endpoint = await bindLocalEndpoint(join(root, "p", "s"), app.fetch);
		try {
			for (const route of await loadRouteInventory()) {
				if (!route.effect.startsWith("host")) continue;
				for (const pattern of route.paths) {
					const path = pattern.replace(/:[^/]+/g, "probe");
					const response = await socketFetch(endpoint.path, `http://localhost${path}`, { method: route.method });
					expect({ route: `${route.method} ${path}`, status: response.status }).toEqual({
						route: `${route.method} ${path}`,
						status: route.effect.startsWith("host-input") && mode !== "local" ? 403 : 200,
					});
					await response.arrayBuffer();
				}
			}
		} finally {
			await endpoint.close();
			await rm(root, { recursive: true, force: true });
		}
	},
);

test("transcript paths fail closed when identity middleware never ran", async () => {
	const app = new Hono();
	app.use("*", hostRouteGuard);
	app.post("/api/hooks/session-end", (c) => c.json({ reached: true }));
	const response = await app.request("/api/hooks/session-end", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ transcriptPath: "/isolated/transcript" }),
	});
	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ reason: "host_operation_local_only" });
});

test("hybrid identity middleware refuses authenticated transcript paths over the private socket", async () => {
	const root = await mkdtemp(join(tmpdir(), ""));
	const app = new Hono();
	app.use("*", createIdentityMiddleware(parseAuthConfig({ mode: "hybrid" }, "/unused"), secret));
	app.use("*", hostRouteGuard);
	app.post("/api/hooks/session-end", (c) => c.json({ reached: true }));
	const endpoint = await bindLocalEndpoint(join(root, "p", "s"), app.fetch);
	try {
		for (const path of [false, true]) {
			const response = await socketFetch(endpoint.path, "http://localhost/api/hooks/session-end", {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
				body: JSON.stringify(path ? { transcriptPath: "/isolated/transcript" } : { transcript: "inline" }),
			});
			expect(response.status).toBe(path ? 403 : 200);
			expect(await response.json()).toMatchObject(path ? { reason: "host_operation_local_only" } : { reached: true });
		}
	} finally {
		await endpoint.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("unreviewed route registrations fail closed in organization mode", async () => {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("organization", organizationFixture);
		c.set("principal", { ...localPrincipal(), kind: "user" });
		return next();
	});
	app.use("*", hostRouteGuard);
	app.post("/api/future-host-operation", (c) => c.json({ executed: true }));
	expect((await app.request("/api/future-host-operation", { method: "POST" })).status).toBe(403);
});

test("every remote host feature retains role and credential permission ceilings", async () => {
	try {
		for (const feature of HOST_FEATURES) {
			for (const allowed of [false, true]) {
				replaceRemoteHostFeatures(allowed ? [feature] : []);
				for (const kind of ["user", "legacy", "local"] as const) {
					for (const role of ["admin", "member"] as const) {
						for (const adminPermission of [false, true]) {
							const app = new Hono();
							app.use("*", async (c, next) => {
								c.set("organization", organizationFixture);
								c.set("principal", {
									...localPrincipal(),
									kind,
									role,
									credential: { kind: "session", id: "fixture" },
									permissions: new Set(adminPermission ? (["admin"] as const) : (["recall"] as const)),
								});
								return next();
							});
							app.get("/", (c) => requireLocalHost(c, feature) ?? c.json({ admitted: true }));
							app.get("/never", (c) => requireLocalHost(c, "never-remote") ?? c.json({ admitted: true }));
							expect((await app.request("/")).status).toBe(
								allowed && kind === "user" && role === "admin" && adminPermission ? 200 : 403,
							);
							expect((await app.request("/never")).status).toBe(403);
						}
					}
				}
			}
		}
	} finally {
		replaceRemoteHostFeatures([]);
	}
});

test("enabled host features require an unrestricted administrator session", async () => {
	const base: Principal = { ...localPrincipal(), kind: "user", credential: { kind: "session", id: "fixture" } };
	const cases: readonly [Partial<Principal>, number][] = [
		[{}, 200],
		[{ boundAgentId: "agent-fixture" }, 403],
		[{ allowedProjects: ["only-project"] }, 403],
		[{ credential: { kind: "api_key", id: "fixture" } }, 403],
		[{ sourceKeyId: "derived-key", boundAgentId: "agent-fixture" }, 403],
		[{ sourceKeyId: "derived-key", allowedProjects: ["only-project"] }, 403],
		[{ sourceKeyId: "derived-key" }, 403],
	];
	replaceRemoteHostFeatures(["git.sync"]);
	try {
		for (const [binding, expected] of cases) {
			const app = new Hono();
			app.use("*", async (c, next) => {
				c.set("organization", organizationFixture);
				c.set("principal", { ...base, ...binding });
				return next();
			});
			app.get("/", (c) => requireLocalHost(c, "git.sync") ?? c.json({ admitted: true }));
			const response = await app.request("/");
			expect(response.status, JSON.stringify(binding)).toBe(expected);
			if (expected === 403) expect(await response.json()).toMatchObject({ reason: "host_operation_local_only" });
		}
	} finally {
		replaceRemoteHostFeatures([]);
	}
});

const transcriptRoutes = Object.values(effects).flatMap((routes) =>
	Object.entries(routes).flatMap(([route, effect]) => {
		const [method, path] = route.split(" ");
		return effect.startsWith("host-input") && method === "POST" && path ? [path] : [];
	}),
);

const secret = generateSecret();
const token = createToken(secret, { sub: "fixture", scope: {}, role: "admin" }, 60);
const cases = [
	{ mode: "local", peer: "127.0.0.1", headers: {}, status: 200 },
	{ mode: "local", peer: "127.0.0.1", headers: { authorization: `Bearer ${token}` }, status: 200 },
	{ mode: "local", peer: "127.0.0.1", headers: { "x-forwarded-for": "198.51.100.1" }, status: 200 },
	{ mode: "hybrid", peer: "127.0.0.1", headers: {}, status: 403 },
	{ mode: "hybrid", peer: "::1", headers: {}, status: 403 },
	{ mode: "hybrid", peer: "::1", headers: { authorization: `Bearer ${token}` }, status: 403 },
	{ mode: "hybrid", peer: "127.0.0.1", headers: { authorization: `Bearer ${token}` }, status: 403 },
	{ mode: "hybrid", peer: "127.0.0.1", headers: { authorization: "Bearer expired-or-forged" }, status: 403 },
	{
		mode: "hybrid",
		peer: "127.0.0.1",
		headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "198.51.100.1" },
		status: 403,
	},
	{ mode: "hybrid", peer: "127.0.0.1", headers: { "x-forwarded-for": "198.51.100.1" }, status: 401 },
	{ mode: "hybrid", peer: "198.51.100.1", headers: { authorization: `Bearer ${token}` }, status: 403 },
	{ mode: "hybrid", peer: "198.51.100.1", headers: {}, status: 401 },
] as const;
test.each(
	cases.map(
		(item) =>
			[
				`${item.mode}, ${item.peer}, ${"authorization" in item.headers ? "with token" : "without token"}, ${"x-forwarded-for" in item.headers ? "forwarded" : "direct"}`,
				item,
			] as const,
	),
)("transcript path admission follows auth mode (%s)", async (name, item) => {
	const app = new Hono();
	app.use("*", createIdentityMiddleware(parseAuthConfig({ mode: item.mode }, "/unused"), secret));
	app.use("*", hostRouteGuard);
	app.post("*", (c) => c.json({ reached: true }));
	for (const path of transcriptRoutes) {
		for (const [key, value] of [
			["transcriptPath", "/isolated/host-transcript.jsonl"],
			["transcript_path", "/isolated/host-transcript.jsonl"],
			["transcriptPath", ["/isolated/host-transcript.jsonl"]],
			["transcriptPath", ""],
			["transcript_path", null],
		] as const) {
			const response = await app.fetch(
				new Request(`http://daemon.invalid${path}`, {
					method: "POST",
					headers: { "content-type": "application/json", ...item.headers },
					body: JSON.stringify({ sessionId: "fixture", [key]: value }),
				}),
				{ incoming: { socket: { remoteAddress: item.peer } } },
			);
			const expected = (value === "" || value === null) && item.status === 403 ? 200 : item.status;
			expect(response.status, JSON.stringify({ name, path, key, value })).toBe(expected);
			if (expected === 403)
				expect(await response.json()).toEqual({
					error:
						"Transcript paths require local auth mode. Send transcript bytes inline or use the session-end upload flow.",
					reason: "host_operation_local_only",
				});
			if (expected !== 403) await response.arrayBuffer();
		}
	}
});

test("the host guard parses hook bodies itself and rejects malformed ones", async () => {
	const app = new Hono();
	app.use("*", hostRouteGuard);
	app.post("*", (c) => c.json({ reached: true }));
	const send = (body: string, type: string) =>
		app.request("/api/hooks/pre-compaction", { method: "POST", headers: { "content-type": type }, body });
	expect(
		(await send(JSON.stringify({ transcriptPath: "/isolated/host-transcript.jsonl" }), "application/json")).status,
	).toBe(403);
	expect((await send("{", "application/json")).status).toBe(400);
	expect((await send("transcriptPath=/isolated/host-transcript.jsonl", "text/plain")).status).toBe(415);
});
