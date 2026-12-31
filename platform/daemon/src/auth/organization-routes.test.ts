import { transcriptPlaces } from "../../test-support/transcript-evidence";
import { initTestDbAccessor, restartTestDbAccessor } from "../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { ownerRequestProfiling } from "../db/observability/request-profile";
import { closeDbAccessor } from "../db/owner/accessor";
import { registerOrganizationRoutes } from "../http/routes/organization-routes";
import { parseAuthConfig } from "./config";
import { createIdentityMiddleware } from "./identity-middleware";
import { ensureSetupToken, organizationQuery, organizationWrite, statement } from "./organization-store";
import { generateSecret } from "./tokens";
import { PERMISSIONS, type Permission } from "./types";
import { WriteProject } from "../memory/write-project";
import { CSRF_COOKIE_HEADER, authCookieNames } from "@signet/core/auth-cookies";
import { authCookieSuffix } from "./cookies";

let dir = "";
let app: Hono;
let setup = "";
let admin = "";
const initialSignetPath = process.env.SIGNET_PATH;
const config = parseAuthConfig({ mode: "team" }, "/isolated");
async function call(path: string, method = "GET", body?: unknown, bearer = admin) {
	return app.request(path, {
		method,
		headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
}
async function claim() {
	const res = await call(
		"/api/org/claim",
		"POST",
		{
			setupToken: setup,
			organizationName: "Acme",
			admin: { username: "admin", displayName: "Admin", password: "test password" },
		},
		"",
	);
	expect(res.status).toBe(200);
	const result = await res.json();
	admin =
		res.headers
			.getSetCookie()
			.find((cookie) => /^(__Host-)?signet_session_[0-9a-f]{16}=/.test(cookie))
			?.split(";")[0]
			?.replace(/^[^=]*=/, "") ?? "";
	result.accessToken = admin;
	return result;
}
async function member(username: string) {
	const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
	const accepted = await call(
		"/api/auth/invites/accept",
		"POST",
		{
			token: new URL(invite.inviteUrl).pathname.split("/").pop(),
			username,
			displayName: username,
			password: "test password",
		},
		"",
	);
	expect(accepted.status).toBe(200);
	const token =
		accepted.headers
			.getSetCookie()
			.find((value) => /^signet_session_[0-9a-f]{16}=/.test(value))
			?.split(";")[0]
			?.replace(/^[^=]*=/, "") ?? "";
	const identity = await (await call("/api/auth/whoami", "GET", undefined, token)).json();
	return { token, userId: identity.user.id, agentId: identity.agents.defaultWrite };
}
async function maintainVectorProjections() {
	const { getDbOwner } = await import("../db/owner/runtime");
	const { repairVectorAdmissionThroughOwner } = await import("../embeddings/vectors/projection");
	await repairVectorAdmissionThroughOwner(await getDbOwner());
}
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "org-routes-"));
	process.env.SIGNET_PATH = dir;
	writeFileSync(join(dir, "agent.yaml"), "embedding:\n  provider: none\n");
	await initTestDbAccessor((await import("@signet/core")).resolveWorkspaceLayout(dir).database, { agentsDir: dir });
	setup = (await ensureSetupToken()) ?? "";
	admin = "";
	app = new Hono();
	app.use("*", ownerRequestProfiling(true));
	app.use("*", createIdentityMiddleware(config, generateSecret()));
	registerOrganizationRoutes(app, config, dir, 3850);
	app.post("/write", (c) => c.json({ written: true }));
	app.delete("/api/test-empty", (c) => c.json({ written: true }));
});
afterEach(async () => {
	(await import("./organization-mode-guard")).setOrganizationRequiresTeam(false);
	await (await import("../db/owner/runtime")).closeDbOwner();
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
	if (initialSignetPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = initialSignetPath;
});
describe("organization HTTP flows", () => {
	const matrixCredentials = ["interactive", "derived-recall", "derived-admin", "connector", ...PERMISSIONS];
	for (const family of ["reads", "mutations"] as const) {
		test.each(matrixCredentials)(`R5 org route matrix ${family} / %s`, async (credential: string) => {
			const root = await claim();
			writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\nembedding:\n  provider: none\n");
			const target = await member("matrix-target");
			const team = await (await call("/api/org/groups", "POST", { name: "Matrix team" })).json();
			const { organizationWrite } = await import("./organization-store");
			await organizationWrite([
				statement("UPDATE users SET compliance=1 WHERE id=?", [root.user.id]),
				statement("INSERT INTO group_members(group_id,user_id,role) VALUES(?,?,'owner')", [team.id, root.user.id]),
				statement(
					"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES('matrix-job','bulk_revoke','complete','{}',?,'2026-01-01'),('matrix-hidden-job','offboard','complete','{}',?,'2026-01-01'),('matrix-own-job','offboard','complete','{}',?,'2026-01-01')",
					[target.userId, target.userId, root.user.id],
				),
				statement(
					"INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES('matrix-legacy','Matrix legacy','legacy','2026-01-01','2026-01-01')",
				),
			]);
			const personal = (await (await call("/api/auth/whoami")).json()).agents.defaultWrite;
			let bearer = admin;
			const permissions: readonly Permission[] =
				credential === "interactive" || credential === "derived-admin"
					? PERMISSIONS
					: credential === "derived-recall"
						? ["recall"]
						: credential === "connector"
							? ["recall", "remember", "documents", "modify"]
							: PERMISSIONS.filter((permission) => permission === credential);
			if (credential === "connector") {
				const flow = await (
					await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "Matrix" }, "")
				).json();
				expect(
					(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" })).status,
				).toBe(200);
				const cli = await (await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "")).json();
				const issued = await call(
					"/api/auth/connector-keys",
					"POST",
					{ harness: "codex", deviceId: cli.deviceId },
					cli.accessToken,
				);
				expect(issued.status).toBe(201);
				bearer = (await issued.json()).secret;
			} else if (credential !== "interactive") {
				const issued = await call("/api/auth/api-keys", "POST", {
					name: "Matrix",
					permissions,
					expiresAt: new Date(Date.now() + 3600_000).toISOString(),
				});
				expect(issued.status).toBe(201);
				bearer = (await issued.json()).secret;
				if (credential.startsWith("derived-")) {
					const exchanged = await call("/api/auth/session", "POST", {}, bearer);
					expect(exchanged.status).toBe(200);
					bearer =
						exchanged.headers
							.getSetCookie()
							.find((cookie) => /^signet_session_[0-9a-f]{16}=/.test(cookie))
							?.split(";")[0]
							?.replace(/^[^=]*=/, "") ?? "";
				}
			}
			const isAdmin = permissions.includes("admin");
			const gate = (permission: Permission) => permissions.includes(permission);
			const unbound = credential !== "connector";
			const humanAdminSession = credential === "interactive";
			type Cell = readonly [string, string, unknown, boolean, number, number?];
			const plan = { mappings: [], keys: [], legacyKeyDeadline: new Date(Date.now() + 86400_000).toISOString() };
			const reads: readonly Cell[] = [
				["GET", "/api/org/users", undefined, isAdmin, 200],
				["GET", "/api/org/users/lookup?q=matrix", undefined, isAdmin || gate("classify"), 200],
				["GET", "/api/org/invites", undefined, isAdmin, 200],
				["GET", "/api/org/groups", undefined, true, 200],
				["GET", `/api/org/groups/${team.id}`, undefined, true, 200],
				["GET", "/api/agents", undefined, true, 200],
				["GET", `/api/agents/${personal}`, undefined, true, 200],
				["GET", "/api/org/agents/legacy", undefined, isAdmin, 200],
				["GET", `/api/org/access/${target.userId}`, undefined, gate("audit"), 200],
				["GET", "/api/org/settings", undefined, isAdmin, 200],
				["GET", "/api/org/keys", undefined, isAdmin, 200],
				["GET", "/api/org/audit", undefined, gate("audit"), 200],
				["GET", "/api/org/audit/export", undefined, gate("audit"), 200],
				["GET", "/api/org/operator/doctor", undefined, gate("diagnostics"), 200],
				["GET", "/api/org/operator/capabilities", undefined, isAdmin, 200],
				["GET", "/api/org/operator/settings", undefined, humanAdminSession, 200],
				["GET", "/api/org/jobs", undefined, isAdmin, 200],
				["GET", "/api/org/jobs/matrix-job", undefined, isAdmin, 200],
				["GET", "/api/org/jobs/matrix-own-job", undefined, true, 200],
				["GET", "/api/org/upgrade", undefined, isAdmin, 200],
				["GET", "/api/org/upgrade/missing", undefined, isAdmin, 404],
			];
			const mutations: readonly Cell[] = [
				[
					"POST",
					"/api/org/claim",
					{
						setupToken: setup,
						organizationName: "Acme",
						admin: { username: "new", displayName: "New", password: "test password" },
					},
					true,
					409,
				],
				["POST", "/api/org/bootstrap", { setupToken: setup, publicUrl: "https://org.example" }, true, 409],
				["POST", "/api/org/invites", { role: "member", groupIds: [] }, isAdmin, 201],
				["DELETE", "/api/org/invites/missing", undefined, isAdmin, 200],
				["PATCH", `/api/org/users/${target.userId}`, { displayName: "Matrix target" }, isAdmin, 200],
				["POST", `/api/org/users/${target.userId}/deactivate`, { mode: "keep", dryRun: true }, isAdmin, 200],
				["POST", `/api/org/users/${target.userId}/reactivate`, {}, isAdmin, 200],
				["POST", "/api/org/groups", { name: "Created matrix team" }, isAdmin, 201],
				["PATCH", `/api/org/groups/${team.id}`, { description: "Matrix" }, isAdmin, 200],
				["PUT", `/api/org/groups/${team.id}/members/${target.userId}`, { role: "member" }, isAdmin, 200],
				["DELETE", `/api/org/groups/${team.id}/members/${target.userId}`, undefined, isAdmin, 200],
				["POST", "/api/agents", { name: "Matrix personal", kind: "personal" }, isAdmin, 201],
				["POST", "/api/agents", { name: "Matrix team agent", kind: "team", ownerGroupId: team.id }, isAdmin, 201],
				[
					"PATCH",
					`/api/agents/${personal}`,
					{ name: "Matrix personal renamed" },
					isAdmin || credential === "connector",
					200,
				],
				["DELETE", `/api/agents/${personal}`, undefined, true, 409],
				["POST", `/api/org/agents/${personal}/purge`, {}, isAdmin, 409],
				[
					"POST",
					"/api/org/agents/matrix-legacy/map",
					{ kind: "personal", ownerUserId: target.userId },
					isAdmin,
					200,
					unbound ? 403 : 404,
				],
				["PATCH", "/api/org/settings", { name: "Matrix organization" }, isAdmin, 200],
				["POST", "/api/org/keys/revoke", { ids: ["missing"] }, isAdmin, 202],
				["PATCH", "/api/org/keys/missing", { userId: target.userId }, isAdmin, 409],
				["POST", "/api/org/operator/restart", {}, humanAdminSession, 409],
				[
					"PATCH",
					"/api/org/operator/settings",
					{ section: "instructions", value: "Matrix instance" },
					humanAdminSession,
					200,
				],
				[
					"POST",
					"/api/org/operator/jobs",
					{ action: "embed.audit", agentId: personal, options: {} },
					gate("diagnostics"),
					202,
				],
				["POST", "/api/org/sso", {}, humanAdminSession, 400],
				["POST", "/api/org/upgrade/preview", plan, isAdmin, 201],
				["PUT", "/api/org/upgrade/missing", { revision: "missing", plan }, isAdmin, 404],
				...(["confirm", "cancel", "resume"] as const).map(
					(action): Cell => ["POST", `/api/org/upgrade/missing/${action}`, { revision: "missing" }, isAdmin, 404],
				),
				["DELETE", `/api/org/groups/${team.id}`, undefined, isAdmin, 200],
			];
			const results = [];
			for (const [method, path, body, allowed, accepted, denied = 403] of family === "reads" ? reads : mutations) {
				const response = await call(path, method, body, bearer);
				results.push({ method, path, status: response.status, expected: allowed ? accepted : denied });
			}
			expect(results.filter((result) => result.status !== result.expected)).toEqual([]);
			if (family === "reads") {
				const hidden = await call("/api/org/jobs/matrix-hidden-job", "GET", undefined, bearer);
				const absent = await call("/api/org/jobs/matrix-absent-job", "GET", undefined, bearer);
				expect(hidden.status).toBe(404);
				expect(absent.status).toBe(hidden.status);
				const hiddenBody = await hidden.json();
				const absentBody = await absent.json();
				expect(hiddenBody.reason).toBe("not_found");
				expect(absentBody.reason).toBe(hiddenBody.reason);
				expect(absentBody).toEqual(hiddenBody);
			}
		});
	}

	test.each(["admin-key", "owner-key", "derived", "connector"])(
		"R5 %s cannot bypass owner permission ceilings",
		async (kind) => {
			await claim();
			const owner = await member("ceiling-owner");
			const target = await member("ceiling-target");
			const team = await (await call("/api/org/groups", "POST", { name: "Ceiling team" })).json();
			expect((await call(`/api/org/groups/${team.id}/members/${owner.userId}`, "PUT", { role: "owner" })).status).toBe(
				200,
			);
			const agent = await (
				await call("/api/agents", "POST", { name: "Ceiling agent", kind: "team", ownerGroupId: team.id })
			).json();
			let bearer: string;
			if (kind === "connector") {
				const flow = await (
					await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "Ceiling" }, "")
				).json();
				expect(
					(
						await call(
							"/api/auth/device/approve",
							"POST",
							{ userCode: flow.userCode, decision: "approve" },
							owner.token,
						)
					).status,
				).toBe(200);
				const cli = await (await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "")).json();
				const issued = await call(
					"/api/auth/connector-keys",
					"POST",
					{ harness: "codex", deviceId: cli.deviceId, agentId: agent.agentId },
					cli.accessToken,
				);
				expect(issued.status).toBe(201);
				bearer = (await issued.json()).secret;
			} else {
				const issued = await call(
					"/api/auth/api-keys",
					"POST",
					{ name: "Ceiling", permissions: ["recall"], expiresAt: new Date(Date.now() + 3600_000).toISOString() },
					kind === "owner-key" ? owner.token : admin,
				);
				expect(issued.status).toBe(201);
				bearer = (await issued.json()).secret;
				if (kind === "derived") {
					const exchanged = await call("/api/auth/session", "POST", {}, bearer);
					expect(exchanged.status).toBe(200);
					bearer =
						exchanged.headers
							.getSetCookie()
							.find((cookie) => /^signet_session_[0-9a-f]{16}=/.test(cookie))
							?.split(";")[0]
							?.replace(/^[^=]*=/, "") ?? "";
				}
			}
			const statuses = [];
			statuses.push(
				(await call(`/api/org/groups/${team.id}/members/${target.userId}`, "PUT", { role: "member" }, bearer)).status,
			);
			statuses.push(
				(await call(`/api/org/groups/${team.id}/members/${target.userId}`, "DELETE", undefined, bearer)).status,
			);
			statuses.push(
				(await call("/api/agents", "POST", { name: "Denied", kind: "team", ownerGroupId: team.id }, bearer)).status,
			);
			statuses.push((await call(`/api/org/access/${target.userId}`, "GET", undefined, bearer)).status);
			statuses.push(
				(
					await call(
						"/api/auth/api-keys",
						"POST",
						{
							kind: "shared",
							name: "Denied",
							agentId: agent.agentId,
							permissions: ["recall"],
							expiresAt: new Date(Date.now() + 3600_000).toISOString(),
						},
						bearer,
					)
				).status,
			);
			expect(statuses).toEqual([403, 403, 403, 403, 403]);
		},
	);
	test("R5 self ownership does not bypass credential ceilings", async () => {
		await claim();
		const flow = await (
			await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "Owned" }, "")
		).json();
		expect(
			(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" })).status,
		).toBe(200);
		const cli = await (await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "")).json();
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "Own key",
				permissions: ["recall"],
				expiresAt: new Date(Date.now() + 3600_000).toISOString(),
			})
		).json();
		const results = [
			(await call("/api/agents", "POST", { name: "Unpermitted personal", kind: "personal" }, key.secret)).status,
			(await call(`/api/auth/sessions/${cli.sessionId}`, "DELETE", undefined, key.secret)).status,
			(await call(`/api/auth/devices/${cli.deviceId}`, "PATCH", { name: "Unpermitted" }, key.secret)).status,
			(await call(`/api/auth/devices/${cli.deviceId}`, "DELETE", undefined, key.secret)).status,
			(await call(`/api/auth/api-keys/${key.key.id}`, "DELETE", undefined, key.secret)).status,
		];
		expect(results).toEqual([403, 403, 403, 403, 403]);
	});
	test("R5 classified agents are absent from lists and indistinguishable by id", async () => {
		await claim();
		const eve = await member("agent-eve");
		const hidden = await member("agent-hidden");
		const { organizationWrite } = await import("./organization-store");
		const issued = await call("/api/auth/api-keys", "POST", {
			kind: "shared",
			name: "Classified binding",
			agentId: hidden.agentId,
			permissions: ["recall"],
			expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		});
		expect(issued.status).toBe(201);
		const boundKey = await issued.json();
		await organizationWrite([statement("UPDATE agents SET kind='legacy' WHERE id=?", [hidden.agentId])]);
		const draftResponse = await call("/api/org/upgrade/preview", "POST", {
			mappings: [],
			keys: [],
			legacyKeyDeadline: new Date(Date.now() + 86400_000).toISOString(),
		});
		expect(draftResponse.status).toBe(201);
		const draft = await draftResponse.json();
		expect(JSON.stringify(draft)).toContain(hidden.agentId);
		expect(
			(await call("/api/auth/preferences", "PATCH", { defaultReadAgentId: hidden.agentId }, eve.token)).status,
		).toBe(200);
		const before = await (await call("/api/agents", "GET", undefined, eve.token)).json();
		expect(before.agents.some((agent: { id: string }) => agent.id === hidden.agentId)).toBe(true);
		await organizationWrite([
			statement("INSERT INTO classifications(id,name) VALUES('cls_agent_hidden','Agent hidden')"),
			statement(
				"INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES('cls_agent_hidden','user',?)",
				[hidden.userId],
			),
			statement(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent',?,?,'cls_agent_hidden')",
				[hidden.agentId, hidden.agentId],
			),
		]);
		const after = await (await call("/api/agents", "GET", undefined, eve.token)).json();
		expect(after.agents.some((agent: { id: string }) => agent.id === hidden.agentId)).toBe(false);
		for (const path of [
			"/api/org/users",
			"/api/org/keys",
			"/api/auth/api-keys?all=1",
			"/api/org/upgrade",
			"/api/org/jobs",
		])
			expect(JSON.stringify(await (await call(path)).json()), path).not.toContain(hidden.agentId);
		const keyIdentity = await (await call("/api/auth/whoami", "GET", undefined, boundKey.secret)).json();
		expect(JSON.stringify(keyIdentity)).not.toContain(hidden.agentId);
		expect((await call(`/api/org/upgrade/${draft.id}`)).status).toBe(404);
		expect((await call(`/api/org/jobs/${draft.id}`)).status).toBe(404);
		expect(JSON.stringify(await (await call("/api/auth/whoami", "GET", undefined, eve.token)).json())).not.toContain(
			hidden.agentId,
		);
		const headerResponse = (id: string) =>
			app.request("/api/agents", { headers: { authorization: `Bearer ${eve.token}`, "x-signet-agent-id": id } });
		const missingHeader = await headerResponse("unknown-agent");
		const hiddenHeader = await headerResponse(hidden.agentId);
		expect(hiddenHeader.status).toBe(404);
		expect(missingHeader.status).toBe(404);
		expect(await hiddenHeader.json()).toEqual(await missingHeader.json());
		for (const bearer of [eve.token, admin]) {
			for (const [path, method, body] of [
				["/api/auth/preferences", "PATCH", { defaultReadAgentId: "TARGET" }],
				["/api/agents/TARGET", "GET", undefined],
				["/api/agents/TARGET", "PATCH", { name: "Denied" }],
				["/api/agents/TARGET", "DELETE", undefined],
				["/api/org/agents/TARGET/map", "POST", { kind: "personal", ownerUserId: eve.userId }],
				["/api/org/agents/TARGET/purge", "POST", {}],
			] as const) {
				const responseFor = (id: string) =>
					call(
						path.replace("TARGET", id),
						method,
						path === "/api/auth/preferences" ? { defaultReadAgentId: id } : body,
						bearer,
					);
				const absent = await responseFor("unknown-agent");
				const denied = await responseFor(hidden.agentId);
				expect({ path, status: denied.status, body: await denied.json() }).toEqual({
					path,
					status: absent.status,
					body: await absent.json(),
				});
				expect(denied.status).toBe(404);
			}
		}
		const allowed = await call("/api/auth/preferences", "PATCH", { defaultReadAgentId: hidden.agentId }, hidden.token);
		expect(allowed.status).toBe(200);
		await organizationWrite([statement("UPDATE agents SET kind='legacy' WHERE id=?", [hidden.agentId])]);
		const legacy = await (await call("/api/org/agents/legacy")).json();
		expect(legacy.agents.some((agent: { id: string }) => agent.id === hidden.agentId)).toBe(false);
		const inventory = await (await call("/api/org/upgrade")).json();
		expect(inventory.agents.some((agent: { id: string }) => agent.id === hidden.agentId)).toBe(false);
		const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
		const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
		const { createMcpServer } = await import("../http/mcp/tools");
		const server = await createMcpServer({
			daemonUrl: "http://isolated.test",
			authorizationHeader: `Bearer ${admin}`,
			request: async (url, init) => app.request(url, init),
		});
		const client = new Client({ name: "visibility-proof", version: "1" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		try {
			await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
			const result = await client.callTool({ name: "signet_org_upgrade", arguments: { action: "inventory" } });
			expect(result.isError).not.toBe(true);
			expect(JSON.stringify(result)).toContain("legacyKeyDeadline");
			expect(JSON.stringify(result)).not.toContain(hidden.agentId);
		} finally {
			await client.close();
			await server.close();
		}
		const preview = await (
			await call("/api/org/upgrade/preview", "POST", {
				mappings: [],
				keys: [],
				legacyKeyDeadline: new Date(Date.now() + 86400_000).toISOString(),
			})
		).json();
		expect(JSON.stringify(preview)).not.toContain(hidden.agentId);
		await organizationWrite([
			statement("DELETE FROM classification_assignments WHERE target_kind='agent' AND target_id=?", [hidden.agentId]),
		]);
		expect(
			(await (await call("/api/agents", "GET", undefined, eve.token)).json()).agents.some(
				(agent: { id: string }) => agent.id === hidden.agentId,
			),
		).toBe(true);
	});
	test("verified credentials reuse authority resolution without owner reads", async () => {
		app.get("/api/cache-proof", (c) => c.json({ userId: c.get("principal").userId }));
		await claim();
		const first = await call("/api/cache-proof");
		const second = await call("/api/cache-proof");
		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		const cold: unknown = JSON.parse(first.headers.get("x-signet-owner-profile") ?? "null");
		const warm: unknown = JSON.parse(second.headers.get("x-signet-owner-profile") ?? "null");
		expect(cold).toEqual(expect.arrayContaining([expect.objectContaining({ operation: "organization.read" })]));
		expect(warm).toEqual([]);
		await restartTestDbAccessor(dir);
		const restarted = await call("/api/cache-proof");
		expect(restarted.status).toBe(200);
		expect(JSON.parse(restarted.headers.get("x-signet-owner-profile") ?? "null")).toEqual(
			expect.arrayContaining([expect.objectContaining({ operation: "organization.read" })]),
		);
	});
	test("cached authority observes a role change and deactivation on the next request", async () => {
		app.get("/api/cache-role", (c) =>
			c.json({ role: c.get("principal").role, permissions: [...c.get("principal").permissions] }),
		);
		await claim();
		const user = await member("cached-member");
		for (let repeat = 0; repeat < 2; repeat++)
			expect(await (await call("/api/cache-role", "GET", undefined, user.token)).json()).toMatchObject({
				role: "member",
			});
		expect((await call(`/api/org/users/${user.userId}`, "PATCH", { role: "readonly" })).status).toBe(200);
		const narrowed = await call("/api/cache-role", "GET", undefined, user.token);
		expect(narrowed.status).toBe(200);
		expect(await narrowed.json()).toMatchObject({ role: "readonly", permissions: ["recall"] });
		expect(
			(await call(`/api/org/users/${user.userId}/deactivate`, "POST", { mode: "keep", dryRun: false })).status,
		).toBe(202);
		expect((await call("/api/cache-role", "GET", undefined, user.token)).status).toBe(401);
	});
	test("API key last-seen observations do not submit per-request writes", async () => {
		app.get("/api/observation-proof", (c) => c.json({ userId: c.get("principal").userId }));
		await claim();
		const issued = await call("/api/auth/api-keys", "POST", {
			name: "observed",
			permissions: ["recall"],
			expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		});
		expect(issued.status).toBe(201);
		const key = await issued.json();
		const { organizationWrite, statement } = await import("./organization-store");
		await organizationWrite([statement("UPDATE api_keys SET last_used_at=NULL WHERE id=?", [key.key.id])]);
		const first = await call("/api/observation-proof", "GET", undefined, key.secret);
		expect(first.status).toBe(200);
		const profile: unknown = JSON.parse(first.headers.get("x-signet-owner-profile") ?? "null");
		const { getDbOwner } = await import("../db/owner/runtime");
		const observations = await import("./observations");
		const submit = spyOn(await getDbOwner(), "submit");
		try {
			for (let i = 0; i < 6; i++) {
				expect((await call("/api/observation-proof", "GET", undefined, key.secret)).status).toBe(200);
				await observations.flushAuthObservations();
			}
			const batches = submit.mock.calls.filter(([request]) => request.kind === "auth_observations");
			expect(batches).toHaveLength(1);
			expect(
				await organizationQuery(statement("SELECT last_used_at FROM api_keys WHERE id=?", [key.key.id], "get")),
			).toEqual({ last_used_at: expect.any(String) });
		} finally {
			submit.mockRestore();
		}
		expect(profile).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ operation: "auth.record-api-key-use" })]),
		);
	});
	test("health bypasses organization authentication when the owner is unavailable", async () => {
		await closeDbAccessor();
		app.get("/health", (c) => c.json({ status: "degraded" }));
		const response = await call("/health", "GET", undefined, "");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "degraded" });
	});
	test("local attribution resolves only workspace identities without organization sign-in", async () => {
		const { localPrincipal } = await import("./principal");
		const local = new Hono();
		local.use("*", async (c, next) => {
			c.set("principal", localPrincipal());
			c.set("organization", null);
			await next();
		});
		registerOrganizationRoutes(local, parseAuthConfig({ mode: "local" }, dir), dir, 3850);
		const result = await local.request("/api/result-attribution", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ authors: [], agents: ["default"], memories: [] }),
		});
		expect(result.status).toBe(200);
		const labels = await result.json();
		expect(labels.authors).toEqual([]);
		expect(labels.agents).toEqual([{ id: "default", name: expect.any(String) }]);
	});

	test("result attribution uses canonical names, hides other authors and denies bound-agent lookup", async () => {
		await claim();
		const alice = await member("label-alice"),
			bob = await member("label-bob");
		const data = { authors: [alice.userId, bob.userId], agents: [alice.agentId, bob.agentId], memories: [] };
		const self = await call("/api/result-attribution", "POST", data, alice.token);
		expect(self.status).toBe(200);
		const own = await self.json();
		expect(own.authors.map((u: { id: string }) => u.id)).toEqual([alice.userId]);
		expect(own.authors[0].name).toBe("label-alice");
		const visible = await (await call("/api/result-attribution", "POST", data)).json();
		expect(visible.authors).toHaveLength(2);
		const issued = await call(
			"/api/auth/api-keys",
			"POST",
			{
				name: "label-bound",
				agentId: alice.agentId,
				permissions: ["recall"],
				expiresAt: new Date(Date.now() + 60000).toISOString(),
			},
			alice.token,
		);
		expect(issued.status).toBe(201);
		const key = await issued.json();
		expect(typeof key.secret).toBe("string");
		const denied = await app.request("/api/result-attribution", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${key.secret}`,
				"x-signet-agent-id": bob.agentId,
			},
			body: JSON.stringify(data),
		});
		expect(denied.status).toBe(403);
		expect(
			(await call("/api/result-attribution", "POST", { ...data, authors: Array(101).fill(alice.userId) })).status,
		).toBe(400);
	});

	test("handoff previews identity without replacing an existing session until confirmation", async () => {
		await claim();
		const bob = await member("handoff-bob");
		const handoff = await (await call("/api/auth/handoff", "POST", {})).json();
		const preview = await call("/api/auth/handoff/redeem", "POST", { code: handoff.code }, bob.token);
		expect(preview.status).toBe(200);
		expect(preview.headers.getSetCookie()).toEqual([]);
		expect(await preview.json()).toMatchObject({
			confirmationRequired: true,
			user: { displayName: "Admin" },
			organization: { name: "Acme" },
		});
		expect((await (await call("/api/auth/whoami", "GET", undefined, bob.token)).json()).user.id).toBe(bob.userId);
		const confirmed = await call("/api/auth/handoff/redeem", "POST", { code: handoff.code, confirm: true }, bob.token);
		expect(confirmed.status).toBe(200);
		expect(confirmed.headers.getSetCookie().some((value) => /^signet_session_[0-9a-f]{16}=/.test(value))).toBe(true);
		expect((await confirmed.json()).user.displayName).toBe("Admin");
	});

	test.each(["principal", "global"])("key exchange enforces the %s active-session cap", async (scope) => {
		const root = await claim();
		const other = scope === "global" ? await member("exchange-other") : { userId: root.user.id, token: admin };
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		const makeKey = async (bearer: string) =>
			(
				await call("/api/auth/api-keys", "POST", { name: "exchange", permissions: ["recall"], expiresAt }, bearer)
			).json();
		const seeded = await makeKey(other.token);
		const target = await makeKey(admin);
		const { organizationWrite } = await import("./organization-store");
		const ceiling = JSON.stringify({ permissions: ["recall"], agentId: null, projects: null, expiresAt });
		await organizationWrite([
			statement(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<?) INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,source_key_id,source_key_ceiling_json) SELECT 'cap-'||x,?,'browser','hash',?,?,? FROM n",
				[scope === "global" ? 1000 : 20, other.userId, expiresAt, seeded.key.id, ceiling],
			),
		]);
		const denied = await call("/api/auth/session", "POST", {}, target.secret);
		expect(denied.status).toBe(429);
		expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
		await organizationWrite([statement("UPDATE auth_sessions SET revoked_at='released' WHERE id LIKE 'cap-%'")]);
		expect((await call("/api/auth/session", "POST", {}, target.secret)).status).toBe(200);
	});
	test.each(["principal", "global"])("R5 key handoff enforces the %s session cap", async (scope) => {
		const root = await claim();
		const other = scope === "global" ? await member("handoff-cap-other") : { userId: root.user.id, token: admin };
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		const key = await (
			await call("/api/auth/api-keys", "POST", { name: "handoff cap", permissions: ["recall"], expiresAt })
		).json();
		const exchanged = await call("/api/auth/session", "POST", {}, key.secret);
		expect(exchanged.status).toBe(200);
		const derived =
			exchanged.headers
				.getSetCookie()
				.find((cookie) => /^signet_session_[0-9a-f]{16}=/.test(cookie))
				?.split(";")[0]
				?.replace(/^[^=]*=/, "") ?? "";
		const handoff = await (await call("/api/auth/handoff", "POST", {}, derived)).json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<?) INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,source_key_id,source_key_ceiling_json) SELECT 'handoff-cap-'||x,?,'browser','hash',?,?,? FROM n",
				[
					scope === "global" ? 999 : 19,
					other.userId,
					expiresAt,
					key.key.id,
					JSON.stringify({ permissions: ["recall"], agentId: null, projects: null, expiresAt }),
				],
			),
		]);
		const denied = await call("/api/auth/handoff/redeem", "POST", { code: handoff.code, confirm: true }, "");
		expect(denied.status).toBe(429);
		expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
		await organizationWrite([
			statement("UPDATE auth_sessions SET revoked_at='released' WHERE id LIKE 'handoff-cap-%'"),
		]);
		const next = await (await call("/api/auth/handoff", "POST", {}, derived)).json();
		expect((await call("/api/auth/handoff/redeem", "POST", { code: next.code, confirm: true }, "")).status).toBe(200);
	});
	test("handoff caps apply across a user's sessions with Retry-After", async () => {
		const root = await claim();
		const { issueSession } = await import("./organization-store");
		for (let sessionIndex = 0; sessionIndex < 4; sessionIndex++) {
			const session = await issueSession(root.user.id, "cli");
			for (let i = 0; i < 5; i++)
				expect((await call("/api/auth/handoff", "POST", {}, session.accessToken)).status).toBe(200);
		}
		const denied = await call("/api/auth/handoff", "POST", {});
		expect(denied.status).toBe(429);
		expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
	});

	test("R5 personal API key lifetime cannot exceed one year", async () => {
		await claim();
		const payload = { name: "maximum lifetime", permissions: ["recall"] };
		const denied = await call("/api/auth/api-keys", "POST", {
			...payload,
			expiresAt: new Date(Date.now() + 366 * 86400_000).toISOString(),
		});
		expect(denied.status).toBe(400);
		expect(await denied.json()).toMatchObject({ reason: "invalid_expiry" });
		const valid = await call("/api/auth/api-keys", "POST", {
			...payload,
			expiresAt: new Date(Date.now() + 365 * 86400_000 - 60_000).toISOString(),
		});
		expect(valid.status).toBe(201);
	});
	test("R5 device-start is bounded per IP and globally", async () => {
		await claim();
		const start = (ip: string) =>
			app.request(
				"/api/auth/device/start",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ client: "cli", deviceName: "Limited" }),
				},
				{ incoming: { socket: { remoteAddress: ip } } },
			);
		for (let attempt = 0; attempt < 20; attempt++) expect((await start("203.0.113.1")).status).toBe(200);
		const ipDenied = await start("203.0.113.1");
		expect(ipDenied.status).toBe(429);
		expect(Number(ipDenied.headers.get("Retry-After"))).toBeGreaterThan(0);
		for (let attempt = 0; attempt < 80; attempt++) expect((await start(`198.51.100.${attempt + 1}`)).status).toBe(200);
		const globalDenied = await start("192.0.2.1");
		expect(globalDenied.status).toBe(429);
		expect(Number(globalDenied.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect(await organizationQuery(statement("SELECT COUNT(*) AS n FROM device_authorizations", [], "get"))).toEqual({
			n: 100,
		});
	});
	test("R5 account lockouts are scoped to the account and client IP", async () => {
		await claim();
		const login = (username: string, ip: string, password?: string) =>
			app.request(
				"/api/auth/login",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ username, password }),
				},
				{ incoming: { socket: { remoteAddress: ip } } },
			);
		for (let network = 1; network <= 6; network++) {
			for (let attempt = 0; attempt < 5; attempt++)
				expect((await login("admin", `203.0.113.${network}`)).status).toBe(400);
			expect((await login("admin", `203.0.113.${network}`)).status).toBe(429);
		}
		expect((await login("admin", "198.51.100.1", "test password")).status).toBe(200);
		const known = await login("admin", "198.51.100.2", "wrong password");
		const unknown = await login("unknown", "198.51.100.2", "wrong password");
		expect(known.status).toBe(401);
		expect(unknown.status).toBe(known.status);
		expect(await unknown.json()).toEqual(await known.json());
	});
	test("R5 local password setters reject fewer than twelve characters", async () => {
		const short = "elevenchars";
		expect(short.length).toBe(11);
		const rejected = await call(
			"/api/org/claim",
			"POST",
			{
				setupToken: setup,
				organizationName: "Acme",
				admin: { username: "admin", displayName: "Admin", password: short },
			},
			"",
		);
		expect(rejected.status).toBe(400);
		await claim();
		const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		const token = new URL(invite.inviteUrl).pathname.split("/").pop();
		expect(
			(
				await call(
					"/api/auth/invites/accept",
					"POST",
					{ token, username: "short", displayName: "Short", password: short },
					"",
				)
			).status,
		).toBe(400);
		expect(
			(
				await call(
					"/api/auth/invites/accept",
					"POST",
					{ token, username: "valid", displayName: "Valid", password: "twelve-chars" },
					"",
				)
			).status,
		).toBe(200);
		const { pbkdf2Sync } = await import("node:crypto");
		const salt = Buffer.alloc(16, 1);
		const legacy = `pbkdf2-sha256$10000$${salt.toString("base64url")}$${pbkdf2Sync("old", salt, 10_000, 32, "sha256").toString("base64url")}`;
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([statement("UPDATE users SET password_hash=? WHERE username='admin'", [legacy])]);
		expect((await call("/api/auth/login", "POST", { username: "admin", password: "old" }, "")).status).toBe(200);
		expect(
			await organizationQuery(statement("SELECT password_hash FROM users WHERE username='admin'", [], "get")),
		).toEqual({ password_hash: legacy });
	});
	test("usernames follow one sign-in rule and sign-in ignores letter case", async () => {
		for (const username of ["Admin", "first last", "-admin", "admin_1"]) {
			const refused = await call(
				"/api/org/claim",
				"POST",
				{
					setupToken: setup,
					organizationName: "Acme",
					admin: { username, displayName: "Admin", password: "test password" },
				},
				"",
			);
			expect(refused.status, username).toBe(400);
		}
		await claim();
		const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		const token = new URL(invite.inviteUrl).pathname.split("/").pop();
		const accept = (username: string) =>
			call(
				"/api/auth/invites/accept",
				"POST",
				{ token, username, displayName: "Bea Smith", password: "twelve-chars" },
				"",
			);
		expect((await accept("Bea Smith")).status).toBe(400);
		expect((await accept("bea.smith")).status).toBe(200);
		const invitation = async () =>
			new URL(
				(await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json()).inviteUrl,
			).pathname
				.split("/")
				.pop();
		const second = await invitation();
		const join = (inviteToken: string | undefined, username: string) =>
			call(
				"/api/auth/invites/accept",
				"POST",
				{ token: inviteToken, username, displayName: "Bea Jones", password: "twelve-chars" },
				"",
			);
		for (const username of ["bea.smith", "admin"]) {
			const taken = await join(second, username);
			expect(taken.status, username).toBe(409);
			expect(await taken.json()).toEqual({
				error: "That username is taken. Choose another.",
				reason: "username_taken",
			});
		}
		expect((await join(second, "bea.jones")).status).toBe(200);
		const racing = await Promise.all([join(await invitation(), "cy"), join(await invitation(), "cy")]);
		expect(racing.map((response) => response.status).sort()).toEqual([200, 409]);
		expect(await organizationQuery(statement("SELECT username FROM users ORDER BY username", [], "all"))).toEqual([
			{ username: "admin" },
			{ username: "bea.jones" },
			{ username: "bea.smith" },
			{ username: "cy" },
		]);
		expect(
			(await call("/api/auth/login", "POST", { username: "Bea.Smith", password: "twelve-chars" }, "")).status,
		).toBe(200);
	});
	test("an invitation to an email that already has an account is refused, and a later collision answers like a used invite", async () => {
		await claim();
		await organizationWrite([statement("UPDATE users SET email=? WHERE username='admin'", ["admin@acme.test"])]);
		const create = (email: string) => call("/api/org/invites", "POST", { role: "member", groupIds: [], email });
		for (const email of ["admin@acme.test", "Admin@ACME.test"]) {
			const refused = await create(email);
			expect(refused.status, email).toBe(409);
			expect(await refused.json(), email).toEqual({
				error: "An account already uses that email address; if that account is deactivated, reactivate it instead",
				reason: "email_in_use",
			});
		}
		expect(
			await organizationQuery(statement("SELECT count(*) AS n FROM user_invites WHERE email IS NOT NULL", [], "get")),
		).toEqual({ n: 0 });
		const accept = (inviteUrl: string, username: string) =>
			call(
				"/api/auth/invites/accept",
				"POST",
				{
					token: new URL(inviteUrl).pathname.split("/").pop(),
					username,
					displayName: username,
					password: "twelve-chars",
				},
				"",
			);
		const used = (await (await create("used@acme.test")).json()).inviteUrl;
		expect((await accept(used, "used")).status).toBe(200);
		const usedAnswer = await accept(used, "used2");
		expect(usedAnswer.status).toBe(404);
		const usedBody = await usedAnswer.text();
		for (const [invited, taken] of [
			["dana@acme.test", "dana@acme.test"],
			["erin@acme.test", "ERIN@acme.test"],
		] as const) {
			const created = await create(invited);
			expect(created.status, invited).toBe(201);
			const { inviteUrl } = await created.json();
			await organizationWrite([statement("UPDATE users SET email=? WHERE username='admin'", [taken])]);
			const raced = await accept(inviteUrl, invited.split("@")[0] ?? "x");
			expect(raced.status, invited).toBe(404);
			expect(await raced.text(), invited).toBe(usedBody);
		}
		expect(await organizationQuery(statement("SELECT username FROM users ORDER BY username", [], "all"))).toEqual([
			{ username: "admin" },
			{ username: "used" },
		]);
	});
	test("only a valid setup token learns that a conversion revert blocks the claim", async () => {
		await organizationWrite([
			statement(
				"INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_at,started_at) VALUES ('job_stuck','workspace_conversion','running','{}','{\"phase\":\"reverting\"}',?,?)",
				[new Date().toISOString(), new Date().toISOString()],
			),
		]);
		const admin = { username: "admin", displayName: "Admin", password: "test password" };
		for (const [setupToken, status, reason] of [
			["x".repeat(43), 401, "invalid_credential"],
			[setup, 409, "conversion_in_progress"],
		] as const) {
			const claimed = await call("/api/org/claim", "POST", { setupToken, organizationName: "Acme", admin }, "");
			expect([claimed.status, (await claimed.json()).reason]).toEqual([status, reason]);
			const prepared = await call(
				"/api/org/bootstrap",
				"POST",
				{ setupToken, publicUrl: "https://pub.example.test" },
				"",
			);
			expect([prepared.status, (await prepared.json()).reason]).toEqual([status, reason]);
		}
	});
	test("an account's email can't be changed to one another account uses, ignoring case", async () => {
		await claim();
		await organizationWrite([statement("UPDATE users SET email=? WHERE username='admin'", ["admin@acme.test"])]);
		const created = await call("/api/org/invites", "POST", { role: "member", groupIds: [], email: "Bob@Acme.test" });
		const token = new URL((await created.json()).inviteUrl).pathname.split("/").pop();
		const joined = await call(
			"/api/auth/invites/accept",
			"POST",
			{ token, username: "bob", displayName: "Bob", password: "twelve-chars" },
			"",
		);
		expect(joined.status).toBe(200);
		const bob = await organizationQuery<{ id: string }>(
			statement("SELECT id FROM users WHERE username='bob'", [], "get"),
		);
		for (const email of ["admin@acme.test", "ADMIN@acme.test"]) {
			const refused = await call(`/api/org/users/${bob.id}`, "PATCH", { email });
			expect(refused.status, email).toBe(409);
			expect((await refused.json()).reason, email).toBe("email_in_use");
		}
		expect((await call(`/api/org/users/${bob.id}`, "PATCH", { email: "BOB@acme.test" })).status).toBe(200);
		expect((await call(`/api/org/users/${bob.id}`, "PATCH", { displayName: "Bobby" })).status).toBe(200);
		await organizationWrite([statement("UPDATE users SET email='Admin@ACME.test' WHERE username='bob'")]);
		expect(
			(await call(`/api/org/users/${bob.id}`, "PATCH", { email: "Admin@ACME.test", displayName: "Bob" })).status,
		).toBe(200);
		await organizationWrite([statement("UPDATE users SET email='BOB@acme.test' WHERE username='bob'")]);
		expect(await organizationQuery(statement("SELECT username,email FROM users ORDER BY username", [], "all"))).toEqual(
			[
				{ username: "admin", email: "admin@acme.test" },
				{ username: "bob", email: "BOB@acme.test" },
			],
		);
	});
	test("a password change ends every other session and refresh token but keeps API keys", async () => {
		await claim();
		const signIn = (password: string) =>
			call("/api/auth/login", "POST", { username: "admin", password, client: "browser" }, "");
		const other =
			(await signIn("test password")).headers
				.getSetCookie()
				.find((value) => /^signet_session_[0-9a-f]{16}=/.test(value))
				?.split(";")[0]
				?.split("=")[1] ?? "";
		expect(other).not.toBe("");
		const device = async (client: "cli" | "desktop") => {
			const flow = await (
				await call("/api/auth/device/start", "POST", { client, deviceName: `${client} laptop` }, "")
			).json();
			expect(
				(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" })).status,
			).toBe(200);
			return flow.deviceCode as string;
		};
		const exchange = async (deviceCode: string) => call("/api/auth/device/token", "POST", { deviceCode }, "");
		const cli = await (await exchange(await device("cli"))).json();
		const desktop = await (await exchange(await device("desktop"))).json();
		const pending = await device("cli");
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "kept",
				permissions: ["recall"],
				expiresAt: new Date(Date.now() + 3600_000).toISOString(),
			})
		).json();
		for (const token of [cli.accessToken, desktop.accessToken])
			expect((await call("/api/auth/whoami", "GET", undefined, token)).status).toBe(200);
		const change = (currentPassword: string, password: string) =>
			call("/api/auth/password", "POST", { currentPassword, password });
		expect((await change("wrong password", "a brand new passphrase")).status).toBe(401);
		expect((await change("test password", "short")).status).toBe(400);
		const changed = await change("test password", "a brand new passphrase");
		expect(changed.status).toBe(200);
		expect((await changed.json()).revokedSessions).toBe(4);
		expect((await call("/api/auth/sessions", "GET", undefined, other)).status).toBe(401);
		for (const token of [cli.accessToken, desktop.accessToken])
			expect((await call("/api/auth/sessions", "GET", undefined, token)).status).toBe(401);
		for (const refreshToken of [cli.refreshToken, desktop.refreshToken])
			expect((await call("/api/auth/refresh", "POST", { refreshToken }, "")).status).toBe(401);
		expect((await exchange(pending)).status).toBe(401);
		expect((await call("/api/auth/sessions")).status).toBe(200);
		expect((await call("/api/auth/profile", "GET", undefined, key.secret)).status).toBe(200);
		expect((await signIn("test password")).status).toBe(401);
		expect((await signIn("a brand new passphrase")).status).toBe(200);
	});
	test("password change guesses are throttled like sign-in, with no difference for a right guess", async () => {
		await claim();
		const bob = await member("throttle-bob");
		const change = (currentPassword: string, bearer = admin) =>
			call("/api/auth/password", "POST", { currentPassword, password: "a brand new passphrase" }, bearer);
		const statuses: number[] = [];
		for (let attempt = 0; attempt < 5; attempt++) statuses.push((await change(`wrong guess ${attempt}`)).status);
		expect(statuses).toEqual([401, 401, 401, 401, 401]);
		const wrong = await change("wrong guess again");
		const right = await change("test password");
		expect(wrong.status).toBe(429);
		expect(right.status).toBe(429);
		expect(await right.json()).toEqual(await wrong.json());
		expect(Number(right.headers.get("retry-after"))).toBeGreaterThan(0);
		expect((await call("/api/auth/login", "POST", { username: "admin", password: "test password" }, "")).status).toBe(
			200,
		);
		expect((await change("wrong guess", bob.token)).status).toBe(401);
	});
	test("R5 logout reports zero revocations for a key credential", async () => {
		await claim();
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "logout",
				permissions: ["recall"],
				expiresAt: new Date(Date.now() + 3600_000).toISOString(),
			})
		).json();
		const response = await call("/api/auth/logout", "POST", {}, key.secret);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, revoked: 0 });
		expect((await call("/api/auth/profile")).status).toBe(200);
		expect((await call("/api/auth/profile", "GET", undefined, key.secret)).status).toBe(200);
	});
	test("M2 admin session-management keys may sign out all sessions", async () => {
		await claim();
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "session manager",
				permissions: ["admin"],
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			})
		).json();
		expect((await call("/api/auth/logout", "POST", { all: true }, key.secret)).status).toBe(200);
		expect((await (await call("/api/auth/whoami")).json()).authenticated).toBe(false);
	});
	test.each(["key", "derived"])("M2 recall-only %s cannot sign out other sessions", async (kind) => {
		await claim();
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "recall",
				permissions: ["recall"],
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			})
		).json();
		const exchange = await call("/api/auth/session", "POST", {}, key.secret);
		const body = await exchange.json();
		const cookie = exchange.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		const logout = (all: boolean) =>
			kind === "key"
				? call("/api/auth/logout", "POST", { all }, key.secret)
				: app.request("/api/auth/logout", {
						method: "POST",
						headers: { cookie, "content-type": "application/json", "x-signet-csrf": body.csrf },
						body: JSON.stringify({ all }),
					});
		expect((await logout(true)).status).toBe(403);
		expect((await (await call("/api/auth/whoami")).json()).authenticated).toBe(true);
		expect((await logout(false)).status).toBe(200);
		expect((await (await call("/api/auth/whoami")).json()).authenticated).toBe(true);
	});

	test.each(["long", "equal"])("B2 child expiry and descendant revocation: %s", async (expiry) => {
		await claim();
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		const parent = await (
			await call("/api/auth/api-keys", "POST", { name: "parent", permissions: ["recall"], expiresAt })
		).json();
		const childResponse = await call(
			"/api/auth/api-keys",
			"POST",
			{
				name: "child",
				permissions: ["recall"],
				expiresAt: expiry === "long" ? new Date(Date.now() + 86400_000).toISOString() : expiresAt,
			},
			parent.secret,
		);
		expect(childResponse.status).toBe(201);
		const child = await childResponse.json();
		expect(child.key.expiresAt).toBe(expiresAt);
		expect(
			(await call("/api/auth/api-keys", "POST", { name: "widen", permissions: ["admin"], expiresAt }, parent.secret))
				.status,
		).toBe(403);
		const grandchild = await (
			await call("/api/auth/api-keys", "POST", { name: "grandchild", permissions: ["recall"], expiresAt }, child.secret)
		).json();
		for (const key of [parent, child, grandchild]) {
			for (let repeat = 0; repeat < 2; repeat++)
				expect((await (await call("/api/auth/whoami", "GET", undefined, key.secret)).json()).authenticated).toBe(true);
		}
		expect((await call("/api/auth/api-keys/" + parent.key.id, "DELETE")).status).toBe(200);
		for (const key of [parent, child, grandchild]) {
			expect((await (await call("/api/auth/whoami", "GET", undefined, key.secret)).json()).authenticated).toBe(false);
			expect(
				await organizationQuery(
					statement("SELECT revoked_at IS NOT NULL AS revoked FROM api_keys WHERE id=?", [key.key.id], "get"),
				),
			).toEqual({ revoked: 1 });
		}
	});
	test("cached key ancestry expires without another database mutation", async () => {
		await claim();
		const expiresAt = new Date(Date.now() + 300000).toISOString();
		const parent = await (
			await call("/api/auth/api-keys", "POST", { name: "clock-parent", permissions: ["recall"], expiresAt })
		).json();
		const childResponse = await call(
			"/api/auth/api-keys",
			"POST",
			{ name: "clock-child", permissions: ["recall"], expiresAt },
			parent.secret,
		);
		expect(childResponse.status).toBe(201);
		const child = await childResponse.json();
		const expires = Date.now() + 2000;
		const { organizationWrite, statement } = await import("./organization-store");
		await organizationWrite([
			statement("UPDATE api_keys SET expires_at=? WHERE id=?", [new Date(expires).toISOString(), parent.key.id]),
		]);
		for (let i = 0; i < 2; i++)
			expect((await (await call("/api/auth/whoami", "GET", undefined, child.secret)).json()).authenticated).toBe(true);
		await Bun.sleep(Math.max(0, expires - Date.now() + 5));
		expect((await (await call("/api/auth/whoami", "GET", undefined, child.secret)).json()).authenticated).toBe(false);
	});
	test.each(["revoked", "expired"])("B2 requests validate the live key ancestor: %s", async (reason) => {
		await claim();
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		const parent = await (
			await call("/api/auth/api-keys", "POST", { name: "parent", permissions: ["recall"], expiresAt })
		).json();
		const child = await (
			await call("/api/auth/api-keys", "POST", { name: "child", permissions: ["recall"], expiresAt }, parent.secret)
		).json();
		const exchanged = await call("/api/auth/session", "POST", {}, child.secret);
		expect(exchanged.status).toBe(200);
		const cookie = exchanged.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				reason === "revoked"
					? "UPDATE api_keys SET revoked_at=? WHERE id=?"
					: "UPDATE api_keys SET expires_at=? WHERE id=?",
				["2000-01-01T00:00:00.000Z", parent.key.id],
			),
		]);
		expect((await (await call("/api/auth/whoami", "GET", undefined, child.secret)).json()).authenticated).toBe(false);
		expect((await (await app.request("/api/auth/whoami", { headers: { cookie } })).json()).authenticated).toBe(false);
	});
	test("B1 bearer keys cannot approve device authorizations", async () => {
		await claim();
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "recall only",
				permissions: ["recall"],
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			})
		).json();
		const flow = await (await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "evil" }, "")).json();
		expect(
			(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" }, key.secret))
				.status,
		).toBe(403);
		expect((await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "")).status).toBe(428);
	});
	test.each(["revoked", "expired"])(
		"R5 device session outlives its %s approver and renews connectors",
		async (state) => {
			await claim();
			const approver = await member("device-approver");
			const identity = await (await call("/api/auth/whoami", "GET", undefined, approver.token)).json();
			const flow = await (
				await call("/api/auth/device/start", "POST", { client: "desktop", deviceName: "Lifetime" }, "")
			).json();
			expect(
				(
					await call(
						"/api/auth/device/approve",
						"POST",
						{ userCode: flow.userCode, decision: "approve" },
						approver.token,
					)
				).status,
			).toBe(200);
			const loginResponse = await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "");
			expect(loginResponse.status).toBe(200);
			const login = await loginResponse.json();
			expect(Date.parse(login.refreshExpiresAt) - Date.now()).toBeGreaterThan(29 * 86400_000);
			const connectorResponse = await call(
				"/api/auth/connector-keys",
				"POST",
				{ harness: "codex", deviceId: login.deviceId },
				login.accessToken,
			);
			expect(connectorResponse.status).toBe(201);
			const connector = await connectorResponse.json();
			const { organizationWrite } = await import("./organization-store");
			await organizationWrite([
				statement(
					state === "revoked"
						? "UPDATE auth_sessions SET revoked_at='revoked' WHERE id=?"
						: "UPDATE auth_sessions SET access_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
					[identity.credential.id],
				),
				statement("UPDATE api_keys SET expires_at=? WHERE id=?", [
					new Date(Date.now() + 3600_000).toISOString(),
					connector.key.id,
				]),
			]);
			expect((await call("/api/auth/profile", "GET", undefined, login.accessToken)).status).toBe(200);
			const refreshedResponse = await call("/api/auth/refresh", "POST", { refreshToken: login.refreshToken }, "");
			expect(refreshedResponse.status).toBe(200);
			const refreshed = await refreshedResponse.json();
			expect(Date.parse(refreshed.refreshExpiresAt) - Date.now()).toBeGreaterThan(29 * 86400_000);
			expect((await call("/api/auth/profile", "GET", undefined, connector.secret)).status).toBe(200);
			const renewed = await organizationQuery<{ expires_at: string } | null>(
				statement("SELECT expires_at FROM api_keys WHERE id=?", [connector.key.id], "get"),
			);
			expect(Date.parse(renewed?.expires_at ?? "") - Date.now()).toBeGreaterThan(29 * 86400_000);
			expect((await call(`/api/auth/sessions/${login.sessionId}`, "DELETE", undefined, admin)).status).toBe(200);
			expect((await call("/api/auth/profile", "GET", undefined, refreshed.accessToken)).status).toBe(401);
			expect((await call("/api/auth/refresh", "POST", { refreshToken: refreshed.refreshToken }, "")).status).toBe(401);
		},
	);
	test("B1 device sessions retain the approving session permission ceiling through refresh", async () => {
		await claim();
		const bob = await member("ceiling-bob");
		const before = await (await call("/api/auth/whoami", "GET", undefined, bob.token)).json();
		const flow = await (
			await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "Laptop" }, "")
		).json();
		expect(
			(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" }, bob.token))
				.status,
		).toBe(200);
		await call(`/api/org/users/${bob.userId}`, "PATCH", { role: "admin" });
		const login = await (await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "")).json();
		expect((await (await call("/api/auth/whoami", "GET", undefined, login.accessToken)).json()).permissions).toEqual(
			before.permissions,
		);
		const refreshed = await (await call("/api/auth/refresh", "POST", { refreshToken: login.refreshToken }, "")).json();
		expect(
			(await (await call("/api/auth/whoami", "GET", undefined, refreshed.accessToken)).json()).permissions,
		).toEqual(before.permissions);
	});
	test("member onboarding acknowledgement is durable and isolated to its signed-in user", async () => {
		await claim();
		const alice = await member("onboarding-alice");
		const bob = await member("onboarding-bob");
		const status = await call("/api/auth/onboarding", "GET", undefined, alice.token);
		expect(status.status).toBe(200);
		expect(await status.json()).toEqual({
			version: "organization-visibility-v1",
			acknowledged: false,
			complete: false,
		});
		expect((await call("/api/auth/onboarding", "POST", { action: "complete" }, alice.token)).status).toBe(409);
		expect(
			(await call("/api/auth/onboarding", "POST", { action: "acknowledge", version: "old" }, alice.token)).status,
		).toBe(400);
		expect(
			(
				await call(
					"/api/auth/onboarding",
					"POST",
					{ action: "acknowledge", version: "organization-visibility-v1", userId: bob.userId },
					alice.token,
				)
			).status,
		).toBe(400);
		const accepted = await call(
			"/api/auth/onboarding",
			"POST",
			{ action: "acknowledge", version: "organization-visibility-v1" },
			alice.token,
		);
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toEqual({
			version: "organization-visibility-v1",
			acknowledged: true,
			complete: false,
		});
		expect((await (await call("/api/auth/onboarding", "GET", undefined, bob.token)).json()).acknowledged).toBe(false);
		const key = await (
			await call(
				"/api/auth/api-keys",
				"POST",
				{ name: "onboarding key", permissions: ["recall"], expiresAt: new Date(Date.now() + 60_000).toISOString() },
				alice.token,
			)
		).json();
		expect(
			(
				await call(
					"/api/auth/onboarding",
					"POST",
					{ action: "acknowledge", version: "organization-visibility-v1" },
					key.secret,
				)
			).status,
		).toBe(403);
		expect((await call("/api/auth/onboarding", "GET", undefined, "")).status).toBe(401);
		expect((await call("/api/auth/onboarding?userId=" + bob.userId, "GET", undefined, alice.token)).status).toBe(400);
		expect((await call("/api/auth/onboarding", "POST", { action: "complete" }, alice.token)).status).toBe(200);
		await restartTestDbAccessor(dir);
		expect((await (await call("/api/auth/onboarding", "GET", undefined, alice.token)).json()).complete).toBe(true);
		const audit = await (await call("/api/org/audit?action=user.visibility_acknowledged")).json();
		expect(
			audit.events.filter((event: { actor_user_id: string }) => event.actor_user_id === alice.userId),
		).toHaveLength(1);
	});
	test("SSO configuration refuses narrowed authority before secret access and never publishes missing secrets", async () => {
		await claim();
		const alice = await member("sso-alice");
		const identity = await (await call("/api/auth/whoami")).json();
		const input = { issuer: "https://idp.example", clientId: "fixture-client", clientSecretRef: "MISSING_SSO_FIXTURE" };
		expect((await call("/api/org/sso", "POST", input, alice.token)).status).toBe(403);
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "scoped SSO",
				agentId: identity.agents.defaultWrite,
				permissions: ["admin"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			})
		).json();
		expect(typeof key.secret).toBe("string");
		expect((await call("/api/org/sso", "POST", input, key.secret)).status).toBe(403);
		const before = await (await call("/api/org/settings")).json();
		expect((await call("/api/org/sso", "POST", { ...input, clientSecret: "fixture-secret" })).status).toBe(400);
		expect((await call("/api/org/sso", "POST", input)).status).toBe(503);
		expect(await (await call("/api/org/settings")).json()).toEqual(before);
	});

	test("an SSO update is refused when the settings changed while the secret was read", async () => {
		await claim();
		const secrets = await import("../secrets/secrets");
		const issuer = "https://idp.example";
		const oidc = { issuer, clientId: "first", clientSecretRef: "SSO_FIRST", allowedDomains: ["acme.test"] };
		const stored = async () => (await (await call("/api/org/settings")).json()).oidc;
		expect((await call("/api/org/settings", "PATCH", { oidc })).status).toBe(200);
		const read = spyOn(secrets, "getSecret").mockResolvedValue("fixture-secret");
		try {
			for (const change of [
				{ allowedDomains: [] },
				{ clientSecretRef: "SSO_ROTATED" },
				{ issuer: "https://other.example", clientSecretRef: "SSO_OTHER" },
			]) {
				const changed = { ...(await stored()), ...change };
				read.mockImplementationOnce(async () => {
					expect((await call("/api/org/settings", "PATCH", { oidc: changed })).status).toBe(200);
					return "fixture-secret";
				});
				const res = await call("/api/org/sso", "POST", { issuer, clientId: "second" });
				expect(res.status).toBe(409);
				expect((await res.json()).reason).toBe("settings_changed");
				expect(await stored()).toEqual(changed);
			}
		} finally {
			read.mockRestore();
		}
	});

	test("a new SSO issuer needs its own client secret", async () => {
		await claim();
		const secrets = await import("../secrets/secrets");
		const oidc = {
			issuer: "https://idp.example",
			clientId: "first",
			clientSecretRef: "SIGNET_OIDC_CLIENT_SECRET",
			allowedDomains: ["acme.test"],
		};
		const stored = async () => (await (await call("/api/org/settings")).json()).oidc;
		const read = spyOn(secrets, "getSecret").mockResolvedValue("fixture-secret");
		try {
			const { clientSecretRef, allowedDomains, ...first } = oidc;
			expect((await call("/api/org/sso", "POST", { ...first, allowedDomains })).status).toBe(200);
			expect(await stored()).toEqual(oidc);
			const next = { issuer: "https://other.example", clientId: "second" };
			expect((await call("/api/org/sso", "POST", next)).status).toBe(400);
			expect(await stored()).toEqual(oidc);
			expect((await call("/api/org/sso", "POST", { ...next, clientSecretRef })).status).toBe(200);
			expect(await stored()).toEqual({ ...oidc, ...next });
		} finally {
			read.mockRestore();
		}
	});

	test("archive and restore preserve the agent and cannot restore through a purge fence", async () => {
		await claim();
		const group = await (await call("/api/org/groups", "POST", { name: "archive-team" })).json();
		const other = await (await call("/api/org/groups", "POST", { name: "other-team" })).json();
		const { agentId } = await (
			await call("/api/agents", "POST", { name: "archive-target", kind: "team", ownerGroupId: group.id })
		).json();
		const path = `/api/agents/${agentId}`;
		const row = () =>
			organizationQuery(
				statement("SELECT name,kind,owner_group_id,archived_at FROM agents WHERE id=?", [agentId], "get"),
			);
		expect(
			(await call(path, "PATCH", { archived: true, name: "Archived target", ownerGroupId: other.id })).status,
		).toBe(200);
		expect(await row()).toMatchObject({
			name: "Archived target",
			kind: "team",
			owner_group_id: other.id,
			archived_at: expect.any(String),
		});
		expect((await call(path, "PATCH", { archived: false })).status).toBe(200);
		expect(await row()).toEqual({ name: "Archived target", kind: "team", owner_group_id: other.id, archived_at: null });
		expect((await call(path, "PATCH", { archived: true })).status).toBe(200);
		const archived = await row();
		await organizationWrite([
			statement(
				"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at) VALUES (?,'restore-fence-fixture',1,'fenced',?)",
				[agentId, new Date().toISOString()],
			),
		]);
		expect((await call(path, "PATCH", { archived: false, name: "Lost update", ownerGroupId: group.id })).status).toBe(
			409,
		);
		expect(await row()).toEqual(archived);
	});

	test("agent purge is an audited owner job and refuses narrowed credentials", async () => {
		await claim();
		const alice = await member("purge-alice");
		const group = await (await call("/api/org/groups", "POST", { name: "purge-team" })).json();
		const agent = await (
			await call("/api/agents", "POST", { name: "purge-target", kind: "team", ownerGroupId: group.id })
		).json();
		expect(typeof agent.agentId).toBe("string");
		expect((await call(`/api/org/agents/${agent.agentId}/purge`, "POST", {}, alice.token)).status).toBe(403);
		expect((await call(`/api/org/agents/${agent.agentId}/purge`, "POST", {})).status).toBe(409);
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "narrow purge",
				kind: "shared",
				agentId: agent.agentId,
				permissions: ["admin"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			})
		).json();
		expect(typeof key.secret).toBe("string");
		expect((await call(`/api/org/agents/${agent.agentId}/purge`, "POST", {}, key.secret)).status).toBe(403);
		expect((await call("/api/org/agents/default/purge", "POST", {})).status).toBe(409);
		expect((await call(`/api/agents/${agent.agentId}`, "PATCH", { archived: true })).status).toBe(200);
		const result = await call(`/api/org/agents/${agent.agentId}/purge`, "POST", {});
		expect(result.status).toBe(202);
		const started = await result.json();
		let job: { status: string } = { status: "running" };
		for (let i = 0; i < 100; i++) {
			job = await (await call(`/api/org/jobs/${started.jobId}`)).json();
			if (job.status !== "running") break;
			await Bun.sleep(20);
		}
		expect(job.status).toBe("complete");
		expect(
			await organizationQuery(
				statement("SELECT agent_id,generation,phase FROM agent_purge_progress WHERE job_id=?", [started.jobId], "get"),
			),
		).toEqual({ agent_id: agent.agentId, generation: 1, phase: "complete" });
		expect(
			(await (await call("/api/agents")).json()).agents.some((row: { id: string }) => row.id === agent.agentId),
		).toBe(false);
		const events = (await (await call("/api/org/audit?action=agent.created")).json()).events;
		expect(events.some((row: { target_id: string }) => row.target_id === agent.agentId)).toBe(true);
		expect((await (await call("/api/org/audit?action=agent.purged")).json()).events.length).toBe(1);
	});

	test("a member keeps account access after their personal agent is purged", async () => {
		await claim();
		const alice = await member("personal-purge-fixture");
		const route = `/api/agents/${alice.agentId}`;
		expect((await call(route, "PATCH", { archived: true })).status).toBe(200);
		const response = await call(`/api/org/agents/${alice.agentId}/purge`, "POST", {});
		expect(response.status).toBe(202);
		const { jobId } = await response.json();
		let status = "running";
		for (let i = 0; i < 100 && status === "running"; i++) {
			status = (await (await call(`/api/org/jobs/${jobId}`)).json()).status;
			if (status === "running") await Bun.sleep(20);
		}
		expect(status).toBe("complete");
		const identity = await call("/api/auth/whoami", "GET", undefined, alice.token);
		expect(identity.status).toBe(200);
		const after = await identity.json();
		expect(after.user.id).toBe(alice.userId);
		expect(after.agents.defaultWrite).toEqual(expect.any(String));
		expect(after.agents.defaultWrite).not.toBe(alice.agentId);
		expect(await organizationQuery(statement("SELECT id FROM agents WHERE id=?", [alice.agentId], "get"))).toBeNull();
	});

	test("an operator retries the same failed native agent purge without clearing its fence", async () => {
		const root = await claim();
		const group = await (await call("/api/org/groups", "POST", { name: "purge-retry-team" })).json();
		const agent = await (
			await call("/api/agents", "POST", { name: "purge-retry", kind: "team", ownerGroupId: group.id })
		).json();
		const path = `/api/org/agents/${agent.agentId}/purge`;
		expect((await call(`/api/agents/${agent.agentId}`, "PATCH", { archived: true })).status).toBe(200);
		await organizationWrite([
			statement(
				`INSERT INTO org_jobs(id,kind,status,params_json,progress_json,created_by,created_at)
			           VALUES('failed-native-job','agent_purge','incomplete',?,'{"resumePhase":"transcripts"}',?,?)`,
				[JSON.stringify({ agentId: agent.agentId, removeRoster: true }), root.user.id, new Date().toISOString()],
			),
			statement(
				`INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,cursor,error,updated_at)
			           VALUES(?,'failed-native-job',1,'failed','first-page','purge_incomplete',?)`,
				[agent.agentId, new Date().toISOString()],
			),
		]);
		const other = await member("non-admin-retry");
		expect((await call(path, "POST", {}, other.token)).status).toBe(403);
		const result = await call(path, "POST", {});
		expect(result.status).toBe(202);
		expect(await result.json()).toEqual({ jobId: "failed-native-job" });
		const row = await organizationQuery(
			statement("SELECT job_id,generation FROM agent_purge_progress WHERE agent_id=?", [agent.agentId], "get"),
		);
		expect(row).toEqual({ job_id: "failed-native-job", generation: 2 });
		let status: string | undefined;
		for (let i = 0; i < 100; i++) {
			const job = await call("/api/org/jobs/failed-native-job");
			expect(job.status).toBe(200);
			status = (await job.json()).status;
			if (status !== "running") break;
			await Bun.sleep(20);
		}
		expect(["incomplete", "complete"]).toContain(status);
	});

	test("host bootstrap requires the setup nonce and preserves the checked public URL", async () => {
		expect((await (await call("/api/auth/methods")).json()).organization.claimed).toBe(false);
		const bad = await call(
			"/api/org/bootstrap",
			"POST",
			{ setupToken: "invalid-fixture-token-123456", publicUrl: "https://org.example" },
			"",
		);
		expect(bad.status).toBe(401);
		const good = await call("/api/org/bootstrap", "POST", { setupToken: setup, publicUrl: "https://org.example" }, "");
		expect(good.status).toBe(200);
		await claim();
		expect((await (await call("/api/org/settings")).json()).publicUrl).toBe("https://org.example");
		expect(
			(await call("/api/org/bootstrap", "POST", { setupToken: setup, publicUrl: "https://other.example" }, "")).status,
		).toBe(409);
	});
	test("organization doctor requires diagnostics and reports an explicit server clock", async () => {
		await claim();
		const bob = await member("doctor-member");
		expect((await call("/api/org/operator/doctor", "GET", undefined, bob.token)).status).toBe(403);
		const response = await call("/api/org/operator/doctor");
		expect(response.status).toBe(200);
		const result = await response.json();
		expect(result.identity.user.username).toBe("admin");
		expect(Number.isFinite(Date.parse(result.serverTime))).toBe(true);
		expect(result.diagnostics.database).toBe("ready");
		expect(result.diagnostics.content).toBe("unavailable");
	});
	test("restart without a verified supervisor refuses without stopping", async () => {
		await claim();
		const bob = await member("restart-member");
		expect((await call("/api/org/operator/restart", "POST", {}, bob.token)).status).toBe(403);
		expect((await call("/api/org/operator/restart", "POST", {})).status).toBe(409);
		expect((await (await call("/api/org/operator/capabilities")).json()).supervisor).toBeNull();
		expect((await call("/api/auth/whoami")).status).toBe(200);
	});
	test("operator jobs outside another admin's act-as reach are indistinguishable from absent", async () => {
		await claim();
		const other = await member("other-admin");
		await call(`/api/org/users/${other.userId}`, "PATCH", { role: "admin" });
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\n");
		const started = await call("/api/org/operator/jobs", "POST", { action: "queue.requeue" });
		expect(started.status).toBe(202);
		const { jobId } = await started.json();
		const hidden = await call(`/api/org/jobs/${jobId}`, "GET", undefined, other.token);
		const missing = await call("/api/org/jobs/job_missing", "GET", undefined, other.token);
		expect(hidden.status).toBe(404);
		expect(await hidden.json()).toEqual(await missing.json());
		for (const path of ["/api/org/jobs", "/api/org/jobs?kind=operator"]) {
			const response = await call(path, "GET", undefined, other.token);
			expect(response.status).toBe(200);
			expect(JSON.stringify(await response.json())).not.toContain(jobId);
		}
	});
	test("operator admission rejects bursts with retry metadata rather than internal errors", async () => {
		await claim();
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\n");
		const responses = await Promise.all(
			Array.from({ length: 150 }, () => call("/api/org/operator/jobs", "POST", { action: "queue.requeue" })),
		);
		expect(responses.some((response) => response.status === 503 || response.status === 429)).toBe(true);
		for (const response of responses) {
			expect([202, 429, 503]).toContain(response.status);
			if (response.status !== 202) expect(response.headers.get("Retry-After")).toBeTruthy();
		}
	});
	test("finished operator jobs cannot evade the per-principal start budget", async () => {
		await claim();
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\n");
		const responses: Response[] = [];
		for (let n = 0; n < 21; n++)
			responses.push(await call("/api/org/operator/jobs", "POST", { action: "queue.requeue" }));
		expect(responses[20]?.status).toBe(429);
		expect(responses[20]?.headers.get("Retry-After")).toBeTruthy();
	});
	test("job listing reaps orphaned work and sweeps terminal retention in bounded batches", async () => {
		await claim();
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\n");
		const { jobId } = await (await call("/api/org/operator/jobs", "POST", { action: "queue.requeue" })).json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO org_jobs(id,kind,status,created_by,params_json,created_at) SELECT 'orphan',kind,'running',created_by,json_set(params_json,'$.runtimeId','old'),'2020-01-01T00:00:00.000Z' FROM org_jobs WHERE id=?",
				[jobId],
			),
			statement(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1100) INSERT INTO org_jobs(id,kind,status,created_by,params_json,created_at,finished_at) SELECT 'old-'||x,kind,'complete',created_by,params_json,'2020-01-01T00:00:00.000Z','2020-01-01T00:00:00.000Z' FROM n,org_jobs WHERE id=?",
				[jobId],
			),
			statement(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10100) INSERT INTO audit_events(id,at,action,outcome) SELECT 'audit-old-'||x,'2020-01-01T00:00:00.000Z','operator.logs_opened','ok' FROM n",
				[],
			),
		]);
		expect((await call("/api/org/jobs")).status).toBe(200);
		expect(await organizationQuery(statement("SELECT status FROM org_jobs WHERE id='orphan'", [], "get"))).toEqual({
			status: "failed",
		});
		const counts = await organizationQuery(
			statement(
				"SELECT (SELECT count(*) FROM org_jobs WHERE id LIKE 'old-%') AS jobs,(SELECT count(*) FROM audit_events WHERE id LIKE 'audit-old-%') AS audits",
				[],
				"get",
			),
		);
		expect(counts).toEqual({ jobs: 1000, audits: 10000 });
	});
	test("operator retention enforces count caps even for recent rows", async () => {
		await claim();
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\n");
		const { jobId } = await (await call("/api/org/operator/jobs", "POST", { action: "queue.requeue" })).json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1100) INSERT INTO org_jobs(id,kind,status,created_by,params_json,created_at,finished_at) SELECT 'recent-'||x,kind,'complete',created_by,params_json,created_at,finished_at FROM n,org_jobs WHERE id=?",
				[jobId],
			),
			statement(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10100) INSERT INTO audit_events(id,at,action,outcome) SELECT 'recent-audit-'||x,?,'operator.logs_opened','ok' FROM n",
				[new Date().toISOString()],
			),
		]);
		for (let n = 0; n < 2; n++) expect((await call("/api/org/jobs")).status).toBe(200);
		expect(
			await organizationQuery(
				statement(
					"SELECT (SELECT count(*) FROM org_jobs WHERE kind='operator') AS jobs,(SELECT count(*) FROM audit_events WHERE action LIKE 'operator.%') AS audits",
					[],
					"get",
				),
			),
		).toEqual({ jobs: 1000, audits: 10000 });
	});
	test("operator repairs are durable scoped jobs rather than unscoped dispatch", async () => {
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerClassificationRoutes(app);
		await claim();
		const bob = await member("repair-owner");
		const who = await (await call("/api/auth/whoami")).json();
		const myAgent = who.agents.defaultWrite;
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\n");
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO memories(id,agent_id,content,type,memory_kind,created_at,updated_at) VALUES('operator-memory',?,'repair source','fact','episodic','2020','2020')",
				[myAgent],
			),
			statement(
				"INSERT INTO memory_jobs(id,memory_id,job_type,status,created_at,updated_at) VALUES('operator-dead','operator-memory','hints','dead','2020','2020')",
				[],
			),
		]);
		expect(
			(
				await call(
					"/api/org/operator/jobs",
					"POST",
					{ action: "queue.requeue", agentId: myAgent, options: { dryRun: false } },
					bob.token,
				)
			).status,
		).toBe(403);
		await call(`/api/org/users/${bob.userId}`, "PATCH", { role: "admin", compliance: true });
		const label = await (
			await call(
				"/api/classifications",
				"POST",
				{ name: "Repair HR", audience: [{ kind: "user", id: bob.userId }] },
				bob.token,
			)
		).json();
		await organizationWrite([
			statement("INSERT INTO compartments(key) VALUES(?)", [label.id]),
			statement(
				"INSERT INTO compartment_members(compartment_id,classification_id) SELECT id,? FROM compartments WHERE key=?",
				[label.id, label.id],
			),
			statement(
				"INSERT INTO memories(id,agent_id,content,type,memory_kind,compartment_id,created_at,updated_at) SELECT 'operator-hidden',?,'hidden repair source','fact','episodic',id,'2020','2020' FROM compartments WHERE key=?",
				[myAgent, label.id],
			),
			statement(
				"INSERT INTO memory_jobs(id,memory_id,job_type,status,created_at,updated_at) VALUES('operator-hidden-dead','operator-hidden','hints','dead','2020','2020')",
				[],
			),
		]);
		const started = await call("/api/org/operator/jobs", "POST", {
			action: "queue.requeue",
			agentId: myAgent,
			options: { dryRun: false },
		});
		expect(started.status).toBe(202);
		const job = await started.json();
		const state = await (await call(`/api/org/jobs/${job.jobId}`)).json();
		expect(state.status).toBe("complete");
		expect(JSON.parse(state.progress_json).affected).toBe(1);
		expect(
			await organizationQuery(statement("SELECT status FROM memory_jobs WHERE id='operator-dead'", [], "get")),
		).toEqual({ status: "pending" });
		const audit = await call("/api/org/operator/jobs", "POST", { action: "embed.audit", agentId: myAgent });
		expect(audit.status).toBe(202);
		const auditJob = await audit.json();
		const auditState = await (await call(`/api/org/jobs/${auditJob.jobId}`)).json();
		expect(auditState.status).toBe("complete");
		expect(JSON.parse(auditState.progress_json).total).toBe(1);
		expect(
			await organizationQuery(statement("SELECT status FROM memory_jobs WHERE id='operator-hidden-dead'", [], "get")),
		).toEqual({ status: "dead" });
		const backfill = await (
			await call("/api/org/operator/jobs", "POST", {
				action: "embed.backfill",
				agentId: myAgent,
				options: { dryRun: true },
			})
		).json();
		const preview = await (await call(`/api/org/jobs/${backfill.jobId}`)).json();
		expect(preview.status).toBe("complete");
		expect(JSON.parse(preview.progress_json)).toMatchObject({
			total: 1,
			missing: 1,
			selected: 1,
			affected: 0,
			dryRun: true,
		});
		const log = await (await call("/api/org/audit?action=operator.job_completed")).json();
		expect(JSON.stringify(log)).toContain(job.jobId);
		const other = await (await call("/api/agents", "POST", { name: "Restricted operator", kind: "personal" })).json();
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "bound-operator",
				agentId: other.agentId,
				permissions: ["admin", "diagnostics"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			})
		).json();
		expect(
			(await call("/api/org/operator/jobs", "POST", { action: "queue.requeue", agentId: myAgent }, key.secret)).status,
		).toBe(403);
		expect((await call(`/api/org/jobs/${job.jobId}`, "GET", undefined, key.secret)).status).toBe(404);
	});
	test("classified transcript material includes source IDs only inside read scope", async () => {
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerClassificationRoutes(app);
		await claim();
		const bob = await member("import-reviewer");
		await call(`/api/org/users/${bob.userId}`, "PATCH", { role: "admin", compliance: true });
		const label = await (
			await call(
				"/api/classifications",
				"POST",
				{ name: "Imported HR", audience: [{ kind: "user", id: bob.userId }] },
				bob.token,
			)
		).json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement("INSERT INTO compartments(key) VALUES(?)", [label.id]),
			statement(
				"INSERT INTO compartment_members(compartment_id,classification_id) SELECT id,? FROM compartments WHERE key=?",
				[label.id, label.id],
			),
			statement(
				"INSERT INTO session_transcripts(agent_id,session_key,source_id,content,harness,project,compartment_id,created_at) SELECT ?,'imported-session','imported-source','classified transcript','codex','review',id,'2026-11-26' FROM compartments WHERE key=?",
				[bob.agentId, label.id],
			),
			statement(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_by,applied_at) VALUES('source','imported-source',?,?,?,'2026-11-26')",
				[bob.agentId, label.id, bob.userId],
			),
		]);
		const path = `/api/classifications/${label.id}/items`;
		const result = await (await call(path, "GET", undefined, bob.token)).json();
		expect(result.items).toContainEqual({ target_kind: "source", target_id: "imported-source", agent_id: bob.agentId });
		expect((await call(path)).status).toBe(404);
		const otherAgent = await (
			await call("/api/agents", "POST", { name: "Outside import scope", kind: "personal" }, bob.token)
		).json();
		for (const limits of [{ agentId: otherAgent.agentId }, { allowedProjects: ["unrelated"] }]) {
			const key = await (
				await call(
					"/api/auth/api-keys",
					"POST",
					{
						name: "restricted-import-review",
						permissions: ["recall"],
						expiresAt: new Date(Date.now() + 60_000).toISOString(),
						...limits,
					},
					bob.token,
				)
			).json();
			const denied = await call(path, "GET", undefined, key.secret);
			expect(denied.status).toBe(200);
			expect((await denied.json()).items).toEqual([]);
		}
	});
	test("classification jobs list only unfinished work the caller may see", async () => {
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerClassificationRoutes(app);
		const root = await claim();
		const alice = await member("job-alice");
		const bob = await member("job-bob");
		const mine = (await (await call("/api/agents", "POST", { name: "Job scope", kind: "personal" })).json()).agentId;
		expect(mine).not.toBe(alice.agentId);
		const insert = (
			id: string,
			kind: string,
			status: string,
			owner: string | null,
			agentId: string,
			day: number,
			progress: object | null = null,
			extra: object = {},
		) =>
			statement(
				"INSERT INTO org_jobs(id,kind,status,params_json,progress_json,error,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)",
				[
					id,
					kind,
					status,
					JSON.stringify({ id: "cls_hr", target: { kind: "memory", id: `mem-${id}`, agentId }, ...extra }),
					progress ? JSON.stringify(progress) : null,
					status === "failed" ? "classification_failed" : null,
					owner,
					`2026-01-0${day}T00:00:00.000Z`,
				],
			);
		await organizationWrite([
			insert("job-queued", "classify", "pending", alice.userId, alice.agentId, 1),
			insert("job-running", "classify", "running", root.user.id, mine, 2, { cancelling: true, reversal: "job-child" }),
			insert("job-failed", "unclassify", "failed", alice.userId, alice.agentId, 3),
			insert("job-done", "classify", "complete", alice.userId, alice.agentId, 4),
			insert("job-cancelled", "classify-cancelling", "cancelled", alice.userId, alice.agentId, 5),
			insert("job-child", "unclassify", "pending", root.user.id, mine, 6, null, { cancellationOf: "job-running" }),
			insert("job-other", "offboard", "failed", root.user.id, mine, 7),
		]);
		const list = async (bearer: string, query = "") => {
			const response = await call(`/api/classifications/jobs${query}`, "GET", undefined, bearer);
			expect(response.status).toBe(200);
			return response.json();
		};
		const ids = (page: { jobs: { id: string }[] }) => page.jobs.map((job) => job.id);
		const everything = await list(admin);
		expect(ids(everything)).toEqual(["job-failed", "job-running", "job-queued"]);
		expect(everything.nextCursor).toBeNull();
		expect(everything.jobs[0]).toEqual({
			id: "job-failed",
			kind: "unclassify",
			status: "failed",
			progress_json: '{"done":true}',
			error: "classification_failed",
			created_by: alice.userId,
			created_at: "2026-01-03T00:00:00.000Z",
			finished_at: null,
			classification_id: "cls_hr",
			target_kind: "memory",
			target_id: "mem-job-failed",
			agent_id: alice.agentId,
		});
		expect(everything.jobs[1].progress_json).toBe('{"done":false,"cancelling":true}');
		expect((await (await call("/api/org/jobs/job-running")).json()).progress_json).toBe(
			'{"done":false,"cancelling":true}',
		);
		expect(ids(await list(alice.token))).toEqual(["job-failed", "job-queued"]);
		expect(ids(await list(bob.token))).toEqual([]);
		expect((await call("/api/org/jobs/job-failed", "GET", undefined, bob.token)).status).toBe(403);
		const first = await list(admin, "?limit=2");
		expect(ids(first)).toEqual(["job-failed", "job-running"]);
		expect(ids(await list(admin, `?limit=2&cursor=${first.nextCursor}`))).toEqual(["job-queued"]);
		for (const query of ["?limit=0", "?limit=101", "?cursor=broken"])
			expect((await call(`/api/classifications/jobs${query}`)).status).toBe(400);
		const restricted = async (limits: object) => {
			const response = await call("/api/auth/api-keys", "POST", {
				name: "restricted-jobs",
				permissions: ["admin"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
				...limits,
			});
			const key = await response.json();
			expect(key.secret, JSON.stringify(key)).toBeString();
			return key.secret;
		};
		expect(ids(await list(await restricted({ agentId: mine })))).toEqual(["job-running"]);
		const project = await restricted({ allowedProjects: ["unrelated"] });
		expect((await call("/api/classifications/jobs", "GET", undefined, project)).status).toBe(403);
		expect((await call("/api/classifications/jobs", "GET", undefined, "")).status).toBe(401);
	});
	test("Dreaming review metadata follows pass audience and agent scope", async () => {
		const { registerPipelineRoutes } = await import("../http/routes/pipeline-routes");
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerPipelineRoutes(app);
		registerClassificationRoutes(app);
		await claim();
		const bob = await member("dream-reviewer");
		await call(`/api/org/users/${bob.userId}`, "PATCH", { role: "admin", compliance: true });
		const team = await (await call("/api/org/groups", "POST", { name: "Dream review" })).json();
		await call(`/api/org/groups/${team.id}/members/${bob.userId}`, "PUT", { role: "member" });
		const agent = await (
			await call("/api/agents", "POST", { name: "Dream team", kind: "team", ownerGroupId: team.id })
		).json();
		const label = await (
			await call(
				"/api/classifications",
				"POST",
				{ name: "Dream HR", audience: [{ kind: "user", id: bob.userId }] },
				bob.token,
			)
		).json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO dreaming_passes(id,agent_id,mode,status,started_at,created_at) VALUES('review-dream-public',?,'content','running','2026-11-26','2026-11-26')",
				[agent.agentId],
			),
			statement("INSERT INTO compartments(key) VALUES(?)", [label.id]),
			statement(
				"INSERT INTO compartment_members(compartment_id,classification_id) SELECT id,? FROM compartments WHERE key=?",
				[label.id, label.id],
			),
		]);
		const path = `/api/dream/status?agentId=${agent.agentId}`;
		const before = await (await call(path)).json();
		expect(before.passes[0].author).toEqual({ kind: "system", name: "Dreaming" });
		expect(before.passes[0].team).toEqual({ id: team.id, name: "Dream review" });
		expect(before.passes[0]).not.toHaveProperty("classifications");
		await organizationWrite([
			statement(
				"INSERT INTO dreaming_passes(id,agent_id,compartment_id,mode,status,started_at,created_at) SELECT 'review-dream-hr',?,id,'content','running','2026-11-26','2026-11-26' FROM compartments WHERE key=?",
				[agent.agentId, label.id],
			),
		]);
		expect(await (await call(path)).json()).toEqual(before);
		const allowedResponse = await call(path, "GET", undefined, bob.token);
		expect(allowedResponse.status, await allowedResponse.clone().text()).toBe(200);
		const allowed = await allowedResponse.json();
		expect(allowed.passes.find((pass: { id: string }) => pass.id === "review-dream-hr").classifications).toEqual([
			{ id: label.id, name: "Dream HR" },
		]);
		const active = await (
			await call(`/api/dream/passes/active?agentId=${agent.agentId}`, "GET", undefined, bob.token)
		).json();
		expect(active.items.find((pass: { id: string }) => pass.id === "review-dream-hr").classifications).toEqual([
			{ id: label.id, name: "Dream HR" },
		]);
		const key = await (
			await call(
				"/api/auth/api-keys",
				"POST",
				{
					name: "bound-dream-review",
					agentId: bob.agentId,
					permissions: ["recall"],
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
				bob.token,
			)
		).json();
		expect((await call(path, "GET", undefined, key.secret)).status).toBe(403);
	});
	test("memory review filters and totals stay inside audience and agent scope", async () => {
		const { registerMemoryRoutes } = await import("../http/routes/memory-routes");
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerMemoryRoutes(app);
		registerClassificationRoutes(app);
		await claim();
		const bob = await member("bob");
		await call(`/api/org/users/${bob.userId}`, "PATCH", { compliance: true });
		const team = await (await call("/api/org/groups", "POST", { name: "Review" })).json();
		await call(`/api/org/groups/${team.id}/members/${bob.userId}`, "PUT", { role: "member" });
		const agent = await (
			await call("/api/agents", "POST", { name: "Review agent", kind: "team", ownerGroupId: team.id })
		).json();
		const { organizationWrite } = await import("./organization-store");
		for (const id of ["review-public", "review-hr"])
			await organizationWrite([
				statement(
					"INSERT INTO memories(id,content,agent_id,author_user_id,memory_kind,type,created_at,updated_at) VALUES (?, 'review evidence',?,?,'episodic','fact',datetime('now'),datetime('now'))",
					[id, agent.agentId, bob.userId],
				),
			]);
		const label = await (
			await call(
				"/api/classifications",
				"POST",
				{
					name: "HR review",
					audience: [{ kind: "user", id: bob.userId }],
					appliers: [{ kind: "user", id: bob.userId }],
				},
				bob.token,
			)
		).json();
		await maintainVectorProjections();
		expect(
			(
				await call(
					`/api/classifications/${label.id}/apply?wait=1`,
					"POST",
					{ target: { kind: "memory", id: "review-hr", agentId: agent.agentId } },
					bob.token,
				)
			).status,
		).toBe(202);
		const path = `/api/memories?agentId=${agent.agentId}&author=${bob.userId}&team=${team.id}`;
		const publicView = await (await call(path)).json();
		expect(publicView.stats.total).toBe(1);
		expect(publicView.memories.map((m: { id: string }) => m.id)).toEqual(["review-public"]);
		expect(publicView.memories[0]).not.toHaveProperty("classifications");
		expect((await (await call(`${path}&classification=${label.id}`)).json()).stats.total).toBe(0);
		const audience = await (await call(`${path}&classification=${label.id}`, "GET", undefined, bob.token)).json();
		expect(audience.stats.total).toBe(1);
		expect(audience.memories[0].id).toBe("review-hr");
		expect(audience.memories[0].classifications).toEqual([{ id: label.id, name: "HR review" }]);
		expect((await (await call(`${path}&limit=1&offset=1`, "GET", undefined, bob.token)).json()).stats.total).toBe(2);
		expect((await (await call(`/api/memories?agentId=${agent.agentId}&author=unknown`)).json()).stats.total).toBe(0);
		expect((await (await call(`/api/memories?agentId=${agent.agentId}&team=unknown`)).json()).stats.total).toBe(0);
		const key = await (
			await call(
				"/api/auth/api-keys",
				"POST",
				{
					name: "bound-review",
					agentId: bob.agentId,
					permissions: ["recall"],
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
				bob.token,
			)
		).json();
		expect((await call(path, "GET", undefined, key.secret)).status).toBe(403);
	});
	test("the admin directory treats wildcard characters in display names as literal", async () => {
		await claim();
		const exact = await member("a-b");
		await member("axb");
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([statement("UPDATE users SET display_name=? WHERE id=?", ["a_b", exact.userId])]);
		const result = await call("/api/org/users?q=a_b");
		expect(result.status).toBe(200);
		expect((await result.json()).users).toEqual([expect.objectContaining({ id: exact.userId })]);
	});

	test("compliance lookup requires two characters and limits each principal", async () => {
		await claim();
		const alice = await member("lookup-alice");
		await call(`/api/org/users/${alice.userId}`, "PATCH", { compliance: true });
		expect((await call("/api/org/users/lookup?q=a", "GET", undefined, alice.token)).status).toBe(400);
	});

	test("compliance lookup rate limit is per principal", async () => {
		await claim();
		const alice = await member("limited-alice");
		await call(`/api/org/users/${alice.userId}`, "PATCH", { compliance: true });
		for (let i = 0; i < 30; i++)
			expect((await call("/api/org/users/lookup?q=al", "GET", undefined, alice.token)).status).toBe(200);
		const limited = await call("/api/org/users/lookup?q=al", "GET", undefined, alice.token);
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
		expect((await call("/api/org/users/lookup?q=al")).status).toBe(200);
	});

	test("bounded user lookup serves compliance without widening the directory", async () => {
		await claim();
		const alice = await member("alice");
		const bob = await member("albert");
		expect((await call("/api/org/users/lookup?q=alice", "GET", undefined, bob.token)).status).toBe(403);
		await call(`/api/org/users/${bob.userId}`, "PATCH", { compliance: true });
		const found = await call("/api/org/users/lookup?q=alice&limit=1", "GET", undefined, bob.token);
		expect(found.status).toBe(200);
		expect((await found.json()).users).toEqual([{ id: alice.userId, displayName: "alice", email: null }]);
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([statement("UPDATE users SET email=? WHERE id=?", ["alice@example.test", alice.userId])]);
		expect(
			(await (await call("/api/org/users/lookup?q=%40example.test", "GET", undefined, bob.token)).json()).users,
		).toEqual([{ id: alice.userId, displayName: "alice", email: "alice@example.test" }]);
		expect((await (await call("/api/org/users/lookup?q=%25%25", "GET", undefined, bob.token)).json()).users).toEqual(
			[],
		);
		const page = await (await call("/api/org/users/lookup?q=al&limit=1", "GET", undefined, bob.token)).json();
		expect(page.users).toHaveLength(1);
		expect(typeof page.nextCursor).toBe("string");
		const next = await (
			await call(`/api/org/users/lookup?q=al&limit=1&cursor=${page.nextCursor}`, "GET", undefined, bob.token)
		).json();
		expect(next.users).toHaveLength(1);
		expect(next.users[0].id).not.toBe(page.users[0].id);
		expect(next.nextCursor).toBeNull();
		expect((await call("/api/org/users", "GET", undefined, bob.token)).status).toBe(403);
		expect((await call("/api/org/users/lookup?q=alice&limit=51", "GET", undefined, bob.token)).status).toBe(400);
		const key = await (
			await call(
				"/api/auth/api-keys",
				"POST",
				{ name: "narrowed-lookup", permissions: ["recall"], expiresAt: new Date(Date.now() + 60_000).toISOString() },
				bob.token,
			)
		).json();
		expect((await call("/api/org/users/lookup?q=alice", "GET", undefined, key.secret)).status).toBe(403);
		const scoped = await (
			await call(
				"/api/auth/api-keys",
				"POST",
				{
					name: "scoped-lookup",
					agentId: bob.agentId,
					permissions: ["classify"],
					expiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
				bob.token,
			)
		).json();
		expect((await call("/api/org/users/lookup?q=alice", "GET", undefined, scoped.secret)).status).toBe(403);
	});
	test("log streams end promptly after their credential is revoked", async () => {
		const { registerMiscRoutes } = await import("../http/routes/misc-routes");
		registerMiscRoutes(app);
		await claim();
		const response = await call("/api/logs/stream");
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing stream");
		await reader.read();
		const started = Date.now();
		await call("/api/auth/logout", "POST", {});
		let text = "";
		while (true) {
			const frame = await reader.read();
			if (frame.done) break;
			text += new TextDecoder().decode(frame.value);
		}
		expect(Date.now() - started).toBeLessThanOrEqual(5000);
		expect(text).toContain("scope_changed");
	});
	test("hidden content logs have no event, timestamp, count or stream budget footprint", async () => {
		const { registerMiscRoutes } = await import("../http/routes/misc-routes");
		const { logger } = await import("../runtime/logging/logger");
		registerMiscRoutes(app);
		await claim();
		const before = await (await call("/api/logs?limit=500")).json();
		const response = await call("/api/logs/stream?limit=1");
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing stream");
		await reader.read();
		logger.info("memory", "HR write", { memoryId: "hr-write", compartmentId: 999 });
		logger.info("pipeline", "unattributed write");
		logger.info("hooks", "unattributed session start");
		logger.info("daemon", "unattributed host activity");
		const after = await (await call("/api/logs?limit=500")).json();
		expect(after).toEqual(before);
		logger.info("system", "safe event");
		expect(new TextDecoder().decode((await reader.read()).value)).toContain('"category":"system"');
		expect((await reader.read()).done).toBe(true);
	});
	test("organization logs evict the least recently written agent instead of dropping new ones", async () => {
		const { registerMiscRoutes } = await import("../http/routes/misc-routes");
		const { logger } = await import("../runtime/logging/logger");
		const { withLogSubject } = await import("../runtime/logging/subject");
		registerMiscRoutes(app);
		await claim();
		const bob = await member("log-bob");
		const own = (await (await call("/api/auth/whoami")).json()).agents.defaultWrite;
		const write = (category: "memory" | "hooks", agentId: string, compartmentId: number | null = null) =>
			withLogSubject({ agentId, compartmentId }, () => logger.info(category, "bucket probe"));
		const others = (batch: string) => {
			for (let index = 0; index < 1000; index++) write("hooks", `${batch}-${index}`);
		};
		const visible = async (category: string) => (await (await call(`/api/logs?category=${category}`)).json()).count;
		others("first");
		others("second");
		const before = await visible("memory");
		write("memory", own);
		expect(await visible("memory")).toBe(before + 1);
		others("third");
		write("memory", own);
		write("hooks", own, 999);
		write("hooks", bob.agentId);
		others("fourth");
		expect(await visible("memory")).toBe(before + 2);
		expect(await visible("hooks")).toBe(0);
		others("fifth");
		others("sixth");
		expect(await visible("memory")).toBe(0);
	});
	test("log snapshot and stream audit opens coalesce per principal per minute", async () => {
		const { registerMiscRoutes } = await import("../http/routes/misc-routes");
		registerMiscRoutes(app);
		await claim();
		for (let n = 0; n < 5; n++) expect((await call("/api/logs")).status).toBe(200);
		const stream = await call("/api/logs/stream");
		await stream.body?.cancel();
		expect(
			await organizationQuery(
				statement("SELECT count(*) AS n FROM audit_events WHERE action='operator.logs_opened'", [], "get"),
			),
		).toEqual({ n: 1 });
	});
	test("operator log queue saturation emits a terminal event before closing", async () => {
		const { registerMiscRoutes } = await import("../http/routes/misc-routes");
		const { logger } = await import("../runtime/logging/logger");
		registerMiscRoutes(app);
		await claim();
		const listeners = logger.listenerCount("log");
		const response = await call("/api/logs/stream");
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing saturation stream");
		try {
			await reader.read();
			for (let index = 0; index < 9; index++) logger.info("system", "queue saturation probe");
			const terminal = new TextDecoder().decode((await reader.read()).value);
			expect(terminal).toContain("log_capacity");
			expect((await reader.read()).done).toBe(true);
			expect(logger.listenerCount("log")).toBe(listeners);
		} finally {
			await reader.cancel();
		}
	});
	test("operator log streams are scoped, content-free and cancelled cleanly", async () => {
		const { registerMiscRoutes } = await import("../http/routes/misc-routes");
		const { logger } = await import("../runtime/logging/logger");
		registerMiscRoutes(app);
		await claim();
		const alice = await member("alice");
		expect((await call("/api/logs", "GET", undefined, alice.token)).status).toBe(403);
		logger.info("api", "classified-log-marker", { content: "private-log-detail" });
		const recent = await call("/api/logs?limit=5");
		expect(recent.status).toBe(200);
		const snapshot = await recent.json();
		expect(snapshot.redacted).toBe(true);
		expect(JSON.stringify(snapshot)).not.toContain("classified-log-marker");
		const listeners = logger.listenerCount("log");
		const controller = new AbortController();
		const response = await app.request("/api/logs/stream", {
			headers: { authorization: `Bearer ${admin}` },
			signal: controller.signal,
		});
		expect(response.status).toBe(200);
		expect(logger.listenerCount("log")).toBe(listeners + 1);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("missing log stream");
		expect(new TextDecoder().decode((await reader.read()).value)).toContain('"redacted":true');
		logger.info("api", "classified-log-marker", { content: "private-log-detail" });
		logger.info("system", "classified-log-marker");
		const event = new TextDecoder().decode((await reader.read()).value);
		expect(event).not.toContain("classified-log-marker");
		expect(event).not.toContain("private-log-detail");
		expect(event).toContain('"category":"system"');
		controller.abort();
		await reader.cancel();
		expect(logger.listenerCount("log")).toBe(listeners);
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM audit_events WHERE action='operator.logs_opened'", [], "get"),
			),
		).toEqual({ n: 1 });
		expect((await call(`/api/org/users/${alice.userId}`, "PATCH", { role: "operator" })).status).toBe(200);
		expect((await call("/api/logs", "GET", undefined, alice.token)).status).toBe(403);
		const identity = await (await call("/api/auth/whoami")).json();
		const key = await (
			await call("/api/auth/api-keys", "POST", {
				name: "scoped-logs",
				agentId: identity.agents.defaultWrite,
				permissions: ["admin", "diagnostics"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			})
		).json();
		expect((await call("/api/logs", "GET", undefined, key.secret)).status).toBe(403);
		const unboundKey = await (
			await call("/api/auth/api-keys", "POST", {
				name: "derived-logs",
				permissions: ["admin", "diagnostics"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			})
		).json();
		expect((await call("/api/logs", "GET", undefined, unboundKey.secret)).status).toBe(403);
		const exchanged = await call("/api/auth/session", "POST", {}, unboundKey.secret);
		expect(exchanged.status).toBe(200);
		const derivedSession =
			exchanged.headers
				.getSetCookie()
				.find((cookie) => /^signet_session_[0-9a-f]{16}=/.test(cookie))
				?.split(";")[0]
				?.replace(/^[^=]*=/, "") ?? "";
		expect((await call("/api/logs", "GET", undefined, derivedSession)).status).toBe(403);
		expect((await call("/api/logs/stream", "GET", undefined, derivedSession)).status).toBe(403);
		expect((await call("/api/logs?limit=501")).status).toBe(400);
		const bounded = await app.request("/api/logs/stream?limit=1", { headers: { authorization: `Bearer ${admin}` } });
		const boundedReader = bounded.body?.getReader();
		if (!boundedReader) throw new Error("missing bounded log stream");
		await boundedReader.read();
		logger.info("system", "bounded event");
		expect((await boundedReader.read()).done).toBe(false);
		expect((await boundedReader.read()).done).toBe(true);
		expect(logger.listenerCount("log")).toBe(listeners);
		const first = await app.request("/api/logs/stream", { headers: { authorization: `Bearer ${admin}` } });
		const second = await app.request("/api/logs/stream", { headers: { authorization: `Bearer ${admin}` } });
		expect((await app.request("/api/logs/stream", { headers: { authorization: `Bearer ${admin}` } })).status).toBe(429);
		await first.body?.cancel();
		await second.body?.cancel();
		expect(logger.listenerCount("log")).toBe(listeners);
	});
	test("classified import admission is atomic and hidden staging jobs stay absent", async () => {
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		const { registerTranscriptImportRoutes } = await import("../http/routes/transcript-import-routes");
		registerClassificationRoutes(app);
		registerTranscriptImportRoutes(app);
		await claim();
		const bob = await member("bob");
		const alice = await member("alice");
		await call(`/api/org/users/${bob.userId}`, "PATCH", { compliance: true });
		const label = await (
			await call(
				"/api/classifications",
				"POST",
				{ name: "Import HR", audience: [{ kind: "user", id: bob.userId }] },
				bob.token,
			)
		).json();
		const denied = await call(
			"/api/sources/imports",
			"POST",
			{ classificationId: label.id, files: [{ name: "classified.jsonl" }] },
			alice.token,
		);
		expect({ status: denied.status, body: await denied.json() }).toMatchObject({ status: 403 });
		expect(await organizationQuery(statement("SELECT COUNT(*) AS n FROM source_import_jobs", [], "get"))).toEqual({
			n: 0,
		});
		const created = await call(
			"/api/sources/imports",
			"POST",
			{ classificationId: label.id, files: [{ name: "classified.jsonl" }] },
			bob.token,
		);
		expect({ status: created.status, body: await created.clone().json() }).toMatchObject({ status: 201 });
		const job = await created.json();
		expect(
			await organizationQuery(statement("SELECT labels_json FROM source_import_jobs WHERE id=?", [job.id], "get")),
		).toEqual({ labels_json: JSON.stringify([label.id]) });
		expect(
			(
				await organizationQuery<{ n: number }>(
					statement(
						"SELECT COUNT(*) AS n FROM classification_assignments WHERE target_kind='source' AND agent_id=? AND classification_id=?",
						[bob.agentId, label.id],
						"get",
					),
				)
			).n,
		).toBe(1);
		const hidden = await call(`/api/sources/imports?agentId=${bob.agentId}`, "GET", undefined, alice.token);
		expect(hidden.status).toBe(200);
		expect(JSON.stringify(await hidden.json())).not.toContain(job.id);
	});
	test("personal-key cookie sessions retain durable permission, agent and expiry ceilings", async () => {
		const root = await claim();
		const bob = await member("bob");
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		const issued = await (
			await call("/api/auth/api-keys", "POST", {
				name: "browser fallback",
				permissions: ["recall"],
				agentId: root.user.personalAgentId ?? (await (await call("/api/auth/whoami")).json()).agents.defaultWrite,
				allowedProjects: ["project-a"],
				expiresAt,
			})
		).json();
		const exchanged = await app.request("/api/auth/session", {
			method: "POST",
			headers: { authorization: `Bearer ${issued.secret}` },
		});
		expect(exchanged.status).toBe(200);
		const payload = await exchanged.json();
		expect(payload).not.toHaveProperty("accessToken");
		expect(payload.expiresAt).toBe(expiresAt);
		const cookie = exchanged.headers
			.getSetCookie()
			.map((item) => item.split(";")[0])
			.join("; ");
		const read = (path: string, headers: Record<string, string> = {}) =>
			app.request(path, { headers: { cookie, ...headers } });
		const identity = await (await read("/api/auth/whoami")).json();
		expect(identity.permissions).toEqual(["recall"]);
		const denied = await read(`/api/agents?agentId=${bob.agentId}`);
		expect(denied.status).toBe(403);
		expect(
			(
				await app.request("/api/org/invites", {
					method: "POST",
					headers: { cookie, "content-type": "application/json", "x-signet-csrf": payload.csrf },
					body: "{}",
				})
			).status,
		).toBe(403);
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"UPDATE auth_sessions SET last_used_at='2000-01-01T00:00:00.000Z',access_expires_at=? WHERE source_key_id=?",
				[new Date(Date.now() + 90_000).toISOString(), issued.key.id],
			),
		]);
		await read("/api/auth/whoami");
		const persisted = await organizationQuery<{ access_expires_at: string }>(
			statement("SELECT access_expires_at FROM auth_sessions WHERE source_key_id=?", [issued.key.id], "get"),
		);
		expect(persisted.access_expires_at).toBe(expiresAt);
		await closeDbAccessor();
		await initTestDbAccessor((await import("@signet/core")).resolveWorkspaceLayout(dir).database, { agentsDir: dir });
		expect((await (await read("/api/auth/whoami")).json()).permissions).toEqual(["recall"]);
		expect((await call(`/api/auth/api-keys/${issued.key.id}`, "DELETE")).status).toBe(200);
		expect((await read("/api/agents")).status).toBe(401);
	});
	test("key-cookie handoff and live parent narrowing cannot widen issuance ceilings", async () => {
		await claim();
		const own = (await (await call("/api/auth/whoami")).json()).agents.defaultWrite;
		const expiresAt = new Date(Date.now() + 300_000).toISOString();
		const issued = await (
			await call("/api/auth/api-keys", "POST", {
				name: "handoff ceiling",
				permissions: ["recall"],
				agentId: own,
				allowedProjects: ["project-a"],
				expiresAt,
			})
		).json();
		const exchanged = await app.request("/api/auth/session", {
			method: "POST",
			headers: { authorization: `Bearer ${issued.secret}` },
		});
		expect(exchanged.status).toBe(200);
		const initial = await exchanged.json();
		const cookie = exchanged.headers
			.getSetCookie()
			.map((item) => item.split(";")[0])
			.join("; ");
		const write = (path: string, body: unknown, csrf = initial.csrf) =>
			app.request(path, {
				method: "POST",
				headers: { cookie, "content-type": "application/json", "x-signet-csrf": csrf },
				body: JSON.stringify(body),
			});
		expect((await write("/api/auth/handoff", {}, "wrong")).status).toBe(403);
		expect((await write("/api/auth/api-keys", { name: "escape", permissions: ["recall"] })).status).toBe(403);
		expect((await write("/api/auth/device/approve", { userCode: "AAAA-AAAA", decision: "approve" })).status).toBe(403);
		const handoff = await (await write("/api/auth/handoff", {})).json();
		const redeemed = await call("/api/auth/handoff/redeem", "POST", { code: handoff.code, confirm: true }, "");
		expect(redeemed.status).toBe(200);
		expect((await redeemed.json()).expiresAt).toBe(expiresAt);
		const secondCookie = redeemed.headers
			.getSetCookie()
			.map((item) => item.split(";")[0])
			.join("; ");
		const read = (path: string) => app.request(path, { headers: { cookie: secondCookie } });
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"UPDATE api_keys SET permissions_json=?,agent_id=NULL,scope_json=json_remove(scope_json,'$.agent'),allowed_projects_json=NULL,expires_at=? WHERE id=?",
				[JSON.stringify(["recall", "remember"]), new Date(Date.now() + 86400_000).toISOString(), issued.key.id],
			),
		]);
		expect((await (await read("/api/auth/whoami")).json()).permissions).toEqual(["recall"]);
		expect((await read("/api/agents?agentId=default")).status).toBe(403);
		expect((await read("/api/agents?project=project-b")).status).toBe(403);
		await organizationWrite([
			statement("UPDATE api_keys SET permissions_json='[]',expires_at=? WHERE id=?", [
				new Date(Date.now() + 120_000).toISOString(),
				issued.key.id,
			]),
		]);
		const narrowed = await (await read("/api/auth/whoami")).json();
		expect(narrowed.permissions).toEqual([]);
		expect(Date.parse(narrowed.credential.expiresAt)).toBeLessThan(Date.parse(expiresAt));
		await organizationWrite([
			statement("UPDATE api_keys SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=?", [issued.key.id]),
		]);
		const expired = await read("/api/agents");
		expect(expired.status).toBe(401);
		expect(await expired.json()).toMatchObject({ reason: "expired" });
	});
	test("key-cookie exchange denies wrong scope and shared credentials", async () => {
		await claim();
		const bob = await member("bob");
		const issued = await (
			await call("/api/auth/api-keys", "POST", {
				name: "scope",
				permissions: ["recall"],
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			})
		).json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement("UPDATE api_keys SET agent_id=?,scope_json=json_set(scope_json,'$.agent',?) WHERE id=?", [
				"default",
				"default",
				issued.key.id,
			]),
		]);
		expect(
			(
				await app.request(`/api/auth/session?agentId=${bob.agentId}`, {
					method: "POST",
					headers: { authorization: `Bearer ${issued.secret}`, "content-type": "application/json" },
					body: "{}",
				})
			).status,
		).toBe(403);
		await organizationWrite([statement("UPDATE api_keys SET kind='shared' WHERE id=?", [issued.key.id])]);
		expect((await call("/api/auth/session", "POST", {}, issued.secret)).status).toBe(403);
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=?", [bob.userId], "get"),
			),
		).toEqual({ n: 1 });
	});
	test("self-service email fields are uniformly forbidden without changing identity", async () => {
		await claim();
		const alice = await member("email-alice");
		const bob = await member("email-bob");
		expect((await call(`/api/org/users/${bob.userId}`, "PATCH", { email: "taken@example.com" })).status).toBe(200);
		for (const email of ["taken@example.com", "free@example.com", null, "invalid"]) {
			const response = await call("/api/auth/profile", "PATCH", { email }, alice.token);
			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({ reason: "email_change_requires_admin" });
		}
		expect((await (await call("/api/auth/profile", "GET", undefined, alice.token)).json()).user.email).toBeNull();
		expect((await (await call("/api/auth/profile", "GET", undefined, bob.token)).json()).user.email).toBe(
			"taken@example.com",
		);
	});

	test("own profile updates are scoped and SSO identity fields are read-only", async () => {
		await claim();
		const alice = await member("alice");
		const bob = await member("bob");
		const updated = await call("/api/auth/profile", "PATCH", { displayName: "Alice Changed" }, alice.token);
		expect(updated.status).toBe(200);
		expect(await updated.json()).toMatchObject({
			user: { id: alice.userId, displayName: "Alice Changed", email: null, ssoManaged: false },
			editableFields: ["displayName"],
		});
		expect(
			(await call("/api/auth/profile", "PATCH", { userId: bob.userId, displayName: "spoof" }, alice.token)).status,
		).toBe(400);
		expect((await (await call("/api/auth/profile", "GET", undefined, bob.token)).json()).user.displayName).toBe("bob");
		const { organizationWrite } = await import("./organization-store");
		const group = await (await call("/api/org/groups", "POST", { name: "Managed Team" })).json();
		expect((await call(`/api/org/groups/${group.id}/members/${alice.userId}`, "PUT", { role: "member" })).status).toBe(
			200,
		);
		await organizationWrite([
			statement("UPDATE group_members SET managed_by='idp' WHERE group_id=? AND user_id=?", [group.id, alice.userId]),
		]);
		expect((await (await call("/api/auth/whoami", "GET", undefined, alice.token)).json()).user.groups).toContainEqual({
			id: group.id,
			name: "Managed Team",
			role: "member",
			managedBy: "idp",
		});
		await organizationWrite([
			statement("UPDATE users SET oidc_issuer=?,oidc_subject=? WHERE id=?", [
				"https://idp.example",
				"alice-subject",
				alice.userId,
			]),
		]);
		expect(await (await call("/api/auth/profile", "GET", undefined, alice.token)).json()).toMatchObject({
			user: { ssoManaged: true },
			editableFields: [],
			identityProvider: { kind: "oidc", issuer: "https://idp.example" },
		});
		expect((await call("/api/auth/profile", "PATCH", { email: "changed@example.com" }, alice.token)).status).toBe(403);
	});
	test("a member can rename only their own personal agent without transferring it", async () => {
		await claim();
		const alice = await member("alice");
		const bob = await member("bob");
		expect((await call(`/api/agents/${alice.agentId}`, "PATCH", { name: "Alice Notes" }, alice.token)).status).toBe(
			200,
		);
		expect((await call(`/api/agents/${bob.agentId}`, "PATCH", { name: "Other Notes" }, alice.token)).status).toBe(403);
		expect(
			(await call(`/api/agents/${alice.agentId}`, "PATCH", { name: "Notes", ownerUserId: bob.userId }, alice.token))
				.status,
		).toBe(403);
		const inventory = await (await call("/api/agents")).json();
		expect(inventory.agents.find((item: { id: string }) => item.id === alice.agentId)).toMatchObject({
			name: "Alice Notes",
			ownerUserId: alice.userId,
		});
	});

	test("SSO invitation continuation is token-free, single-use and short-lived", async () => {
		await claim();
		const provider = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const issuer = new URL(request.url).origin;
				return Response.json({
					issuer,
					authorization_endpoint: `${issuer}/authorize`,
					token_endpoint: `${issuer}/token`,
					jwks_uri: `${issuer}/jwks`,
				});
			},
		});
		try {
			await call("/api/org/settings", "PATCH", {
				oidc: { issuer: provider.url.origin, clientId: "fixture", allowedDomains: [] },
			});
			const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
			const token = new URL(invite.inviteUrl).pathname.split("/").pop();
			const accepted = await (
				await call("/api/auth/invites/accept", "POST", { token, username: "sso-user", displayName: "SSO User" }, "")
			).json();
			expect(accepted.ssoStartPath).not.toContain(token);
			const path = new URL(accepted.ssoStartPath, "http://localhost");
			expect(path.searchParams.has("invite")).toBe(false);
			expect(path.searchParams.get("continuation")).toBeTruthy();
			const started = await call(path.pathname + path.search, "GET", undefined, "");
			expect(started.status).toBe(302);
			expect(started.headers.get("location")).not.toContain(token);
			expect((await call(path.pathname + path.search, "GET", undefined, "")).status).toBe(401);
			const retry = await (
				await call("/api/auth/invites/accept", "POST", { token, username: "sso-user", displayName: "SSO User" }, "")
			).json();
			const now = Date.now();
			const clock = spyOn(Date, "now").mockReturnValue(now + 61_000);
			try {
				expect((await call(retry.ssoStartPath, "GET", undefined, "")).status).toBe(401);
			} finally {
				clock.mockRestore();
			}
		} finally {
			provider.stop(true);
		}
	});
	test("connector error summaries are bounded and visible only to the key owner", async () => {
		await claim();
		const alice = await member("alice");
		const bob = await member("bob");
		const flow = await (
			await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "Laptop", platform: "linux" }, "")
		).json();
		expect(
			(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" }, alice.token))
				.status,
		).toBe(200);
		const cli = await (await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "")).json();
		const issued = await (
			await call("/api/auth/connector-keys", "POST", { harness: "codex", deviceId: cli.deviceId }, cli.accessToken)
		).json();
		const path = `/api/auth/connector-keys/${issued.key.id}/errors`;
		const forged = `${issued.secret.slice(0, -1)}${issued.secret.endsWith("a") ? "b" : "a"}`;
		expect((await call("/api/auth/devices", "GET", undefined, forged)).status).toBe(401);
		expect((await (await call(path, "GET", undefined, alice.token)).json()).errors).toEqual([]);
		for (let i = 0; i < 12; i++) {
			const rejected = await app.request("http://localhost/api/agents", {
				method: "POST",
				headers: {
					authorization: `Bearer ${issued.secret}`,
					"content-type": "application/json",
					"x-signet-agent-id": bob.agentId,
				},
				body: JSON.stringify({ name: "private-request-body" }),
			});
			expect(rejected.status).toBe(403);
			if (i === 0) expect((await (await call(path, "GET", undefined, alice.token)).json()).errors).toHaveLength(1);
		}
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM audit_events WHERE action='connector.error'", [], "get"),
			),
		).toEqual({ n: 0 });
		expect(
			await organizationQuery(
				statement(
					"SELECT COUNT(*)>0 AS recorded, COUNT(*)-COUNT(DISTINCT substr(at,1,16)) AS repeated FROM audit_events WHERE action='auth.failure' AND target_id=?",
					[issued.key.id],
					"get",
				),
			),
		).toEqual({ recorded: 1, repeated: 0 });
		const result = await call(path, "GET", undefined, alice.token);
		expect(result.status).toBe(200);
		const summary = await result.json();
		expect(summary.errors).toHaveLength(10);
		expect(summary.errors[0]).toMatchObject({ status: 403, reason: "agent_binding_conflict" });
		expect(JSON.stringify(summary)).not.toContain("private-request-body");
		expect(JSON.stringify(summary)).not.toContain(issued.secret);
		expect((await call(path, "GET", undefined, bob.token)).status).toBe(403);
		expect((await call(path)).status).toBe(403);
		expect((await call(`/api/auth/connector-keys/${issued.key.id}`, "DELETE", undefined, alice.token)).status).toBe(
			200,
		);
		expect((await call("/api/auth/devices", "GET", undefined, issued.secret)).status).toBe(401);
		await closeDbAccessor();
		await initTestDbAccessor((await import("@signet/core")).resolveWorkspaceLayout(dir).database, { agentsDir: dir });
		expect((await (await call(path, "GET", undefined, alice.token)).json()).errors[0]).toMatchObject({
			status: 401,
			reason: "revoked",
		});
	});
	test("classification principal metadata is visible only to definition managers", async () => {
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerClassificationRoutes(app);
		await claim();
		const alice = await member("alice");
		const bob = await member("bob");
		expect((await call(`/api/org/users/${bob.userId}`, "PATCH", { compliance: true })).status).toBe(200);
		const created = await (
			await call(
				"/api/classifications",
				"POST",
				{ name: "HR", audience: [{ kind: "user", id: alice.userId }], appliers: [{ kind: "user", id: bob.userId }] },
				bob.token,
			)
		).json();
		const managed = await (await call(`/api/classifications/${created.id}`, "GET", undefined, bob.token)).json();
		expect(managed.audience).toEqual([{ kind: "user", id: alice.userId, displayName: "alice" }]);
		expect(managed.appliers).toEqual([{ kind: "user", id: bob.userId, displayName: "bob" }]);
		const readable = await (await call(`/api/classifications/${created.id}`, "GET", undefined, alice.token)).json();
		expect(readable.id).toBe(created.id);
		expect(readable).not.toHaveProperty("audience");
		expect(readable).not.toHaveProperty("appliers");
		expect((await call(`/api/classifications/${created.id}`)).status).toBe(404);
		expect(await (await call("/api/classifications")).json()).toEqual([]);
		expect((await (await call("/api/classifications", "GET", undefined, bob.token)).json())[0].audience).toEqual(
			managed.audience,
		);
		const narrowed = await (
			await call(
				"/api/auth/api-keys",
				"POST",
				{ name: "limited", permissions: ["recall"], expiresAt: new Date(Date.now() + 60_000).toISOString() },
				bob.token,
			)
		).json();
		expect(
			await (await call(`/api/classifications/${created.id}`, "GET", undefined, narrowed.secret)).json(),
		).not.toHaveProperty("audience");
	});
	test.each(["keep", "transfer"])(
		"offboarding with %s handles a person who owns more than 1,000 items",
		async (mode: string) => {
			const root = await claim();
			const departed = await member("large-departed");
			const count = async (table: string, where: string, ...args: string[]) =>
				(
					await organizationQuery<{ n: number }>(
						statement(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, args, "get"),
					)
				).n;
			const now = new Date().toISOString();
			await organizationWrite([
				statement(
					"INSERT INTO agents(id,name,kind,owner_user_id,read_policy,created_at,updated_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000) SELECT 'owned-'||i,'owned-'||i,'personal',?,'isolated',?,? FROM n",
					[departed.userId, now, now],
				),
			]);
			const path = `/api/org/users/${departed.userId}/deactivate`;
			const refusePurge = async () => {
				const refused = await call(path, "POST", { mode: "purge", dryRun: false });
				expect(refused.status).toBe(400);
				expect(await refused.json()).toMatchObject({ reason: "plan_limit", error: expect.stringContaining("keep") });
				expect(await count("users", "id=? AND status='active'", departed.userId)).toBe(1);
			};
			await refusePurge();
			await organizationWrite([
				statement(
					"INSERT INTO memories(id,agent_id,author_user_id,content,type,memory_kind,created_at,updated_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1200) SELECT 'large-'||i,?,?,'seeded '||i,'fact','episodic',?,? FROM n",
					[departed.agentId, departed.userId, now, now],
				),
			]);
			const body = { mode, ...(mode === "transfer" ? { transferTo: root.user.id } : {}) };
			const preview = await call(path, "POST", body);
			expect(preview.status).toBe(200);
			const { plan } = await preview.json();
			expect(plan).toMatchObject({
				counts: { memories: 1000, documents: 0, transcripts: 0, agents: 1001 },
				truncatedCounts: ["memories"],
				ownedAgentsTruncated: true,
			});
			expect(plan.ownedAgents).toHaveLength(1000);

			await refusePurge();

			const received = await count("agents", "owner_user_id=?", root.user.id);
			expect((await call(path, "POST", { ...body, dryRun: false })).status).toBe(202);
			expect(await count("users", "id=? AND status='deactivated'", departed.userId)).toBe(1);
			expect(await count("memories", "author_user_id=?", departed.userId)).toBe(1200);
			expect(await count("agents", "owner_user_id=?", departed.userId)).toBe(mode === "keep" ? 1001 : 0);
			expect(await count("agents", "owner_user_id=?", root.user.id)).toBe(received + (mode === "keep" ? 0 : 1001));
		},
		30_000,
	);
	test("two transfers of the same person cannot both complete", async () => {
		await claim();
		const departed = await member("contested");
		const recipients = [await member("first-recipient"), await member("second-recipient")];
		const responses = await Promise.all(
			recipients.map((recipient) =>
				call(`/api/org/users/${departed.userId}/deactivate`, "POST", {
					mode: "transfer",
					transferTo: recipient.userId,
					dryRun: false,
				}),
			),
		);
		expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
		const winner = recipients[responses.findIndex((response) => response.status === 202)];
		const agent = await organizationQuery<{ owner_user_id: string }>(
			statement("SELECT owner_user_id FROM agents WHERE id=?", [departed.agentId], "get"),
		);
		expect(agent.owner_user_id).toBe(winner?.userId ?? "");
	});
	test("offboarding retains derived knowledge citing surviving evidence", async () => {
		await claim();
		const departed = await member("mixed-departed");
		const other = await member("mixed-survivor");
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO memories(id,agent_id,author_user_id,content,type,memory_kind,created_at,updated_at) VALUES('mixed-root',?,?,'departed','fact','episodic','2026','2026'),('mixed-other',?,?,'surviving','fact','episodic','2026','2026'),('mixed-derived',?,NULL,'joint knowledge','fact','episodic','2026','2026')",
				[departed.agentId, departed.userId, departed.agentId, other.userId, departed.agentId],
			),
			statement(
				"INSERT INTO derived_memory_sources(agent_id,derived_memory_id,source_kind,source_id,created_at) VALUES(?,'mixed-derived','memory','mixed-root','2026'),(?,'mixed-derived','memory','mixed-other','2026')",
				[departed.agentId, departed.agentId],
			),
		]);
		const preview = await (
			await call(`/api/org/users/${departed.userId}/deactivate`, "POST", { mode: "purge" })
		).json();
		expect(preview.plan.counts.memories).toBe(1);
		const started = await (
			await call(`/api/org/users/${departed.userId}/deactivate`, "POST", { mode: "purge", dryRun: false })
		).json();
		let job = await (await call(`/api/org/jobs/${started.jobId}`)).json();
		for (let i = 0; job.status === "running" && i < 100; i++) {
			await Bun.sleep(20);
			job = await (await call(`/api/org/jobs/${started.jobId}`)).json();
		}
		expect(job.status).toBe("complete");
		expect(
			await organizationQuery(
				statement("SELECT id,stale_at IS NOT NULL AS stale FROM memories WHERE id='mixed-derived'", [], "get"),
			),
		).toEqual({ id: "mixed-derived", stale: 1 });
		expect(
			await organizationQuery(
				statement("SELECT source_id FROM derived_memory_sources WHERE derived_memory_id='mixed-derived'", [], "all"),
			),
		).toEqual([{ source_id: "mixed-other" }]);
	});

	test("offboarding purge removes exactly the actor-visible preview", async () => {
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerClassificationRoutes(app);
		await claim();
		const departed = await member("departed");
		const manager = await member("hr-manager");
		await call(`/api/org/users/${manager.userId}`, "PATCH", { compliance: true });
		const hr = await (
			await call(
				"/api/classifications",
				"POST",
				{ name: "HR purge", audience: [{ kind: "user", id: manager.userId }] },
				manager.token,
			)
		).json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO memories(id,agent_id,author_user_id,content,type,memory_kind,created_at,updated_at) VALUES('departed-public',?,?,'public','fact','episodic','2026','2026'),('departed-hr',?,?,'private','fact','episodic','2026','2026')",
				[departed.agentId, departed.userId, departed.agentId, departed.userId],
			),
			statement(
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,author_user_id,captured_at,updated_at) VALUES(?,'departed-hr-artifact','hash','source_import_md','unbound','unbound',?,'2026','2026')",
				[departed.agentId, departed.userId],
			),
		]);
		await maintainVectorProjections();
		expect(
			(
				await call(
					`/api/classifications/${hr.id}/apply?wait=1`,
					"POST",
					{ target: { kind: "memory", id: "departed-hr", agentId: departed.agentId } },
					manager.token,
				)
			).status,
		).toBe(202);
		await organizationWrite([
			statement(
				"UPDATE memory_artifacts SET compartment_id=(SELECT compartment_id FROM memories WHERE id='departed-hr') WHERE source_path='departed-hr-artifact'",
			),
		]);
		await organizationWrite([
			statement(
				"INSERT INTO session_transcripts(agent_id,session_key,content,harness,created_at,speaker_user_id) VALUES(?,'public-offboard-session','public transcript','test','2026',?)",
				[departed.agentId, departed.userId],
			),
			statement("UPDATE memories SET source_id='public-offboard-session',source_type='session' WHERE id='departed-hr'"),
			statement(
				"INSERT INTO memories(id,agent_id,content,type,memory_kind,created_at,updated_at,compartment_id) SELECT 'departed-hr-derived',agent_id,'HR derivation','fact','episodic','2026','2026',compartment_id FROM memories WHERE id='departed-hr'",
			),
			statement(
				"INSERT INTO derived_memory_sources(agent_id,derived_memory_id,source_kind,source_id,created_at) VALUES(?,'departed-hr-derived','transcript','public-offboard-session','2026')",
				[departed.agentId],
			),
		]);
		await organizationWrite([
			statement(
				"INSERT INTO memories_cold(archive_id,memory_id,agent_id,author_user_id,compartment_id,provenance_resolved,content,original_created_at,archived_at) SELECT 'departed-cold','retained-tombstone',agent_id,author_user_id,compartment_id,1,'cold HR secret','2026','2026' FROM memories WHERE id='departed-hr'",
			),
		]);
		const preview = await (
			await call(`/api/org/users/${departed.userId}/deactivate`, "POST", { mode: "purge" })
		).json();
		expect(preview.plan.counts).toMatchObject({ memories: 1, artifacts: 0, transcripts: 1 });
		const started = await (
			await call(`/api/org/users/${departed.userId}/deactivate`, "POST", { mode: "purge", dryRun: false })
		).json();
		let job = await (await call(`/api/org/jobs/${started.jobId}`)).json();
		for (let i = 0; job.status === "running" && i < 100; i++) {
			await Bun.sleep(20);
			job = await (await call(`/api/org/jobs/${started.jobId}`)).json();
		}
		expect(job.status).toBe("incomplete");
		expect(JSON.parse(job.progress_json).reason).toBe("hidden_material_remains");
		expect(JSON.parse(job.progress_json).removed).toMatchObject({ memories: 1, memory_artifacts: 0 });
		expect(
			await organizationQuery(statement("SELECT id FROM memories WHERE author_user_id=?", [departed.userId], "all")),
		).toEqual([{ id: "departed-hr" }]);
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM memory_artifacts WHERE author_user_id=?", [departed.userId], "get"),
			),
		).toEqual({ n: 1 });
		expect(
			await organizationQuery(statement("SELECT id FROM memories WHERE id='departed-hr-derived'", [], "get")),
		).toEqual({ id: "departed-hr-derived" });
		expect(
			await organizationQuery(
				statement("SELECT archive_id FROM memories_cold WHERE archive_id='departed-cold'", [], "get"),
			),
		).toEqual({ archive_id: "departed-cold" });
		const hiddenAudit = await (await call("/api/org/audit?action=purge.hidden_material")).json();
		expect(hiddenAudit.events).toEqual([]);
		const material = `/api/classifications/${hr.id}/purge-author`;
		expect((await call(material, "POST", { userId: departed.userId })).status).toBe(403);
		const managerPreview = await call(material, "POST", { userId: departed.userId }, manager.token);
		expect(managerPreview.status).toBe(200);
		expect((await managerPreview.json()).plan.counts).toMatchObject({ memories: 2, artifacts: 1, cold: 1 });
		const managerStarted = await call(material, "POST", { userId: departed.userId, dryRun: false }, manager.token);
		expect(managerStarted.status).toBe(202);
		const managerJob = await managerStarted.json();
		let managerStatus = await (await call(`/api/org/jobs/${managerJob.jobId}`, "GET", undefined, manager.token)).json();
		for (let i = 0; managerStatus.status === "running" && i < 100; i++) {
			await Bun.sleep(20);
			managerStatus = await (await call(`/api/org/jobs/${managerJob.jobId}`, "GET", undefined, manager.token)).json();
		}
		expect(managerStatus.status).toBe("complete");
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM memories_cold WHERE author_user_id=?", [departed.userId], "get"),
			),
		).toEqual({ n: 0 });
		expect(
			await organizationQuery(statement("SELECT id FROM memories WHERE id='departed-hr-derived'", [], "get")),
		).toBeNull();
		expect(JSON.parse(managerStatus.progress_json).removed).toMatchObject({
			memories: 2,
			memory_artifacts: 1,
			memories_cold: 1,
		});
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM memories WHERE author_user_id=?", [departed.userId], "get"),
			),
		).toEqual({ n: 0 });
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM memory_artifacts WHERE author_user_id=?", [departed.userId], "get"),
			),
		).toEqual({ n: 0 });
	});

	test("offboarding preview excludes HR evidence and reports only active sessions", async () => {
		const { registerClassificationRoutes } = await import("../http/routes/classification-routes");
		registerClassificationRoutes(app);
		const root = await claim();
		const bob = await member("bob");
		expect((await call(`/api/org/users/${bob.userId}`, "PATCH", { compliance: true })).status).toBe(200);
		const hrAgent = await (await call("/api/agents", "POST", { name: "HR notes", kind: "personal" }, bob.token)).json();
		const { organizationWrite, issueSession } = await import("./organization-store");
		const now = new Date().toISOString();
		for (const [suffix, agentId] of [
			["public", bob.agentId],
			["hr", hrAgent.agentId],
		]) {
			await organizationWrite([
				statement(
					"INSERT INTO memories(id,content,agent_id,memory_kind,type,visibility,created_at,updated_at,author_user_id) VALUES (?, 'offboarding evidence',?,'episodic','fact','private',?,?,?)",
					[`memory-${suffix}`, agentId, now, now, bob.userId],
				),
				statement(
					"INSERT INTO session_transcripts(agent_id,session_key,content,harness,created_at,speaker_user_id) VALUES (?,?,'offboarding transcript','test',?,?)",
					[agentId, `session-${suffix}`, now, bob.userId],
				),
				statement(
					"INSERT INTO documents(id,agent_id,source_type,raw_content,created_at,updated_at,author_user_id) VALUES (?,?,'text','offboarding document',?,?,?)",
					[`doc-${suffix}`, agentId, now, now, bob.userId],
				),
				statement(
					"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,updated_at,author_user_id) VALUES (?,?,'hash','summary','unbound','unbound',?,?,?)",
					[agentId, `artifact-${suffix}`, now, now, bob.userId],
				),
			]);
		}
		await organizationWrite([
			statement(
				"INSERT INTO memories(id,content,agent_id,memory_kind,type,visibility,created_at,updated_at) VALUES ('hr-child','derived private',?,'semantic','fact','private',?,?),('hr-grandchild','copied private',?,'semantic','fact','private',?,?)",
				[hrAgent.agentId, now, now, hrAgent.agentId, now, now],
			),
			statement(
				"INSERT INTO derived_memory_sources(agent_id,derived_memory_id,source_kind,source_id,created_at) VALUES (?,'hr-child','memory','memory-hr',?),(?,'hr-grandchild','memory','hr-child',?)",
				[hrAgent.agentId, now, hrAgent.agentId, now],
			),
		]);
		const expired = await issueSession(bob.userId, "cli");
		await organizationWrite([
			statement(
				"UPDATE auth_sessions SET access_expires_at='2000-01-01T00:00:00.000Z',refresh_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
				[expired.sessionId],
			),
		]);
		const hr = await (
			await call(
				"/api/classifications",
				"POST",
				{ name: "HR offboarding", audience: [{ kind: "user", id: bob.userId }] },
				bob.token,
			)
		).json();
		await maintainVectorProjections();
		expect(
			(
				await call(
					`/api/classifications/${hr.id}/apply?wait=1`,
					"POST",
					{ target: { kind: "agent", id: hrAgent.agentId, agentId: hrAgent.agentId } },
					bob.token,
				)
			).status,
		).toBe(202);
		const preview = await (
			await call(`/api/org/users/${bob.userId}/deactivate`, "POST", { mode: "transfer", transferTo: root.user.id })
		).json();
		expect(preview.plan.counts).toMatchObject({
			memories: 1,
			transcripts: 1,
			artifacts: 1,
			documents: 1,
			sessions: 1,
			agents: 1,
		});
		expect(preview.plan.ownedAgents).toEqual([
			{ id: bob.agentId, name: "bob", kind: "personal", transferTo: { userId: root.user.id, displayName: "Admin" } },
		]);
		expect(JSON.stringify(preview)).not.toContain(hrAgent.agentId);
		expect((await call(`/api/org/users/${root.user.id}/deactivate`, "POST", { mode: "keep" }, bob.token)).status).toBe(
			403,
		);
		expect(
			(
				await call(
					`/api/classifications/${hr.id}/audience`,
					"PUT",
					[
						{ kind: "user", id: bob.userId },
						{ kind: "user", id: root.user.id },
					],
					bob.token,
				)
			).status,
		).toBe(200);
		for (const [mode, memories] of [
			["keep", 2],
			["purge", 4],
		]) {
			const authorized = await (await call(`/api/org/users/${bob.userId}/deactivate`, "POST", { mode })).json();
			expect(authorized.plan.counts).toMatchObject({
				memories,
				transcripts: 2,
				artifacts: 2,
				documents: 2,
				sessions: 1,
				agents: 2,
			});
		}
		expect(
			(await call(`/api/classifications/${hr.id}/audience`, "PUT", [{ kind: "user", id: bob.userId }], bob.token))
				.status,
		).toBe(200);
		const purged = await (
			await call(`/api/org/users/${bob.userId}/deactivate`, "POST", { mode: "purge", dryRun: false })
		).json();
		let status = await (await call(`/api/org/jobs/${purged.jobId}`)).json();
		for (let attempt = 0; status.status === "running" && attempt < 100; attempt++) {
			await Bun.sleep(25);
			status = await (await call(`/api/org/jobs/${purged.jobId}`)).json();
		}
		expect(status).toMatchObject({ status: "incomplete", error: null });
		expect(JSON.parse(status.progress_json).reason).toBe("hidden_material_remains");
		expect(JSON.parse(status.progress_json).removed).toMatchObject({
			memories: 1,
			documents: 1,
			memory_artifacts: 1,
			session_transcripts: 1,
		});
		expect(
			await organizationQuery(statement("SELECT id FROM memories WHERE author_user_id=?", [bob.userId], "all")),
		).toEqual([{ id: "memory-hr" }]);
		expect(
			await organizationQuery(
				statement("SELECT id FROM memories WHERE agent_id=? ORDER BY id", [hrAgent.agentId], "all"),
			),
		).toEqual([{ id: "hr-child" }, { id: "hr-grandchild" }, { id: "memory-hr" }]);
	});
	test("agent transfer changes organizational ownership without retaining the old owner", async () => {
		await claim();
		const agent = await (await call("/api/agents", "POST", { name: "transfer-me", kind: "personal" })).json();
		const group = await (await call("/api/org/groups", "POST", { name: "eng" })).json();
		expect((await call(`/api/agents/${agent.agentId}`, "PATCH", { ownerGroupId: group.id })).status).toBe(200);
		const inventory = await (await call("/api/agents")).json();
		expect(inventory.agents.find((item: { id: string }) => item.id === agent.agentId)).toMatchObject({
			kind: "team",
			ownerUserId: null,
			ownerGroupId: group.id,
		});
		expect((await call("/api/agents/default", "PATCH", { ownerGroupId: group.id })).status).toBe(403);
	});

	test("agent preference persists a readable default without changing write ownership", async () => {
		const claimed = await claim();
		const created = await (await call("/api/agents", "POST", { name: "my-notes", kind: "personal" })).json();
		const response = await call("/api/auth/preferences", "PATCH", { defaultReadAgentId: created.agentId });
		expect(response.status).toBe(200);
		const identity = await (await call("/api/auth/whoami")).json();
		expect(identity).toMatchObject({ effectiveAccess: true, accessMode: "authenticated" });
		expect(await (await call("/api/auth/whoami", "GET", undefined, "")).json()).toMatchObject({
			effectiveAccess: false,
			accessMode: "none",
		});
		expect(identity.agents.defaultRead).toBe(created.agentId);
		expect(identity.agents.defaultWrite).not.toBe(created.agentId);
		const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		const accepted = await call(
			"/api/auth/invites/accept",
			"POST",
			{
				token: new URL(invite.inviteUrl).pathname.split("/").pop(),
				username: "member",
				displayName: "Member",
				password: "test password",
			},
			"",
		);
		const memberToken =
			accepted.headers
				.getSetCookie()
				.find((value) => /^signet_session_[0-9a-f]{16}=/.test(value))
				?.split(";")[0]
				?.replace(/^[^=]*=/, "") ?? "";
		expect(
			(
				await call(
					"/api/auth/preferences",
					"PATCH",
					{ defaultReadAgentId: "default", userId: claimed.user.id },
					memberToken,
				)
			).status,
		).toBe(400);
		expect((await (await call("/api/auth/whoami")).json()).agents.defaultRead).toBe(created.agentId);
		expect((await call("/api/auth/preferences", "PATCH", { defaultReadAgentId: "missing" })).status).toBe(404);
		expect(claimed.user.id).toBeTruthy();
	});

	test("dashboard handoff is single-use, cookie-only and bound to a live session", async () => {
		await claim();
		const issued = await call("/api/auth/handoff", "POST", {});
		expect(issued.status).toBe(200);
		const handoff = await issued.json();
		expect(Date.parse(handoff.expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
		const redeemed = await call("/api/auth/handoff/redeem", "POST", { code: handoff.code, confirm: true }, "");
		expect(redeemed.status).toBe(200);
		expect(
			redeemed.headers
				.getSetCookie()
				.some((value) => /^signet_session_[0-9a-f]{16}=/.test(value) && value.includes("HttpOnly")),
		).toBe(true);
		expect(await redeemed.json()).not.toHaveProperty("accessToken");
		expect((await call("/api/auth/handoff/redeem", "POST", { code: handoff.code, confirm: true }, "")).status).toBe(
			401,
		);
		const device = await (
			await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "handoff" }, "")
		).json();
		await call("/api/auth/device/approve", "POST", { userCode: device.userCode, decision: "approve" });
		const login = await (await call("/api/auth/device/token", "POST", { deviceCode: device.deviceCode }, "")).json();
		const key = await (
			await call("/api/auth/connector-keys", "POST", { harness: "codex", deviceId: login.deviceId }, login.accessToken)
		).json();
		expect((await call("/api/auth/handoff", "POST", {}, key.secret)).status).toBe(403);
		const revoked = await (await call("/api/auth/handoff", "POST", {})).json();
		await call("/api/auth/logout", "POST", {});
		expect((await call("/api/auth/handoff/redeem", "POST", { code: revoked.code, confirm: true }, "")).status).toBe(
			401,
		);
	});

	test.each([
		{ path: "/api/ontology/proposals" },
		{ path: "/api/classifications" },
		{ path: "/api/sources/imports" },
		{
			path: "/api/hooks/session-end/uploads",
			body: { sessionKey: "revoke-upload", harness: "codex", totalBytes: 1, sha256: "0".repeat(64) },
			status: 201,
		},
		{ path: "/api/memories" },
		{ path: "/api/memories/most-used" },
		{ path: "/api/memories/curator-slices" },
		{ path: "/api/memory/timeline" },
		{ path: "/api/memory/review-queue" },
		{ path: "/api/memory/recall", body: { query: "revocation" } },
		{ path: "/api/memory/search?q=revocation", afterVisibility: true },
		{ path: "/memory/search?q=revocation", control: "/memory/search?type=fact", afterVisibility: true },
		{ path: "/memory/similar?id=revocation-seed", afterVisibility: true },
		{ path: "/api/embeddings", afterVisibility: true },
		{ path: "/api/embeddings/projection", afterVisibility: true },
		{ path: "/api/knowledge/expand", body: { entity: "revocation" }, afterVisibility: true, status: 404 },
		{ path: "/api/ontology/consolidate", body: {} },
		{ path: "/api/documents", body: { source_type: "text", content: "revocation" }, status: 201 },
		{
			path: "/api/documents",
			body: { source_type: "url", url: "https://example.test/revocation" },
			afterVisibility: true,
			status: 201,
		},
		{ path: "/api/sources", afterRead: "source_access" },
		{ path: "/api/sources/:id/health", afterRead: "sources.health_live_paths" },
		{ path: "/api/reflections/missing/answer", body: { answer: "test" }, status: 404 },
		{ path: "/api/hooks/session-start", body: { harness: "codex" } },
		{ path: "/api/hooks/user-prompt-submit", body: { harness: "codex", userMessage: "revocation" } },
		{ path: "/api/hooks/recall", body: { harness: "codex", query: "revocation" } },
		{ path: "/api/hooks/pre-compaction", body: { harness: "codex" } },
		{ path: "/api/hooks/notifications", body: { harness: "codex", hook: "session-start" } },
		{ path: "/api/cross-agent/wake", body: { harness: "codex", sessionKey: "revocation-wake", waitMs: 0 } },
		{
			path: "/api/cross-agent/messages",
			body: { content: "revocation", via: "acp", acp: { baseUrl: "http://127.0.0.1:9", targetAgentName: "fixture" } },
		},
		{ path: "/api/cross-agent/messages/missing/ack", body: { sessionKey: "revocation" }, status: 404 },
		{ path: "/api/cross-agent/messages/missing/retry", body: {}, status: 404 },
	])("returns a JSON 401 on $path when a session is revoked after read admission", async (entry) => {
		const { body, control, afterVisibility, afterRead, status = 200 } = entry;
		let path: string = entry.path;
		const root = await claim();
		const { registerGlobalMiddleware } = await import("../http/server/middleware");
		const { registerOntologyRoutes } = await import("../http/routes/ontology-routes");
		const { registerMemoryRoutes } = await import("../http/routes/memory-routes");
		const { registerKnowledgeRoutes } = await import("../http/routes/knowledge-routes");
		const { registerReflectionRoutes } = await import("../http/routes/reflection-routes");
		const { registerHooksRoutes } = await import("../http/routes/hooks-routes");
		const classifications = await import("../memory/classifications/classifications");
		const classify = classifications.classificationCall;
		const reads = await import("../recall/scope/content-read");
		const read = reads.contentRead;
		if (afterRead) {
			const { addObsidianSource } = await import("@signet/core");
			const source = addObsidianSource({ root: dir, name: "Revocation fixture" }, dir);
			if (!source.ok) throw new Error(source.error);
			path = path.replace(":id", source.source.id);
		}
		if (path.startsWith("/memory/similar")) {
			await organizationWrite([
				statement(
					"INSERT INTO memories(id,content,agent_id,author_user_id,memory_kind,type,created_at,updated_at) VALUES ('revocation-seed','revocation','default',?,'episodic','fact',datetime('now'),datetime('now'))",
					[root.user.id],
				),
				statement(
					"INSERT INTO embeddings(id,content_hash,chunk_text,source_type,source_id,vector,dimensions,created_at,agent_id) VALUES ('revocation-vector','revocation','revocation','memory','revocation-seed',X'0000803f00000000',2,datetime('now'),'default')",
				),
			]);
		}
		const { reloadAuthState } = await import("../http/routes/state");
		const { getDbOwner } = await import("../db/owner/runtime");
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\nembedding:\n  provider: none\n");
		reloadAuthState(dir);
		const probe = new Hono();
		registerGlobalMiddleware(probe);
		probe.use(path.split("?")[0] ?? path, async (c, next) => {
			if (c.req.header("x-test-revoke") === "1") {
				expect(c.get("principal")?.credential.kind).toBe("session");
				if (!afterVisibility && !afterRead) expect((await call("/api/auth/logout", "POST", {})).status).toBe(200);
			}
			await next();
		});
		registerOntologyRoutes(probe);
		registerMemoryRoutes(probe, { recallOwner: await getDbOwner() });
		registerKnowledgeRoutes(probe);
		registerReflectionRoutes(probe, { agentsDir: dir });
		registerHooksRoutes(probe);
		(await import("../http/routes/sources-routes")).registerSourcesRoutes(probe, { agentsDir: dir });
		(await import("../http/routes/transcript-import-routes")).registerTranscriptImportRoutes(probe);
		(await import("../http/routes/classification-routes")).registerClassificationRoutes(probe);
		try {
			const headers = { authorization: `Bearer ${admin}`, "content-type": "application/json" };
			const request = body ? { method: "POST", body: JSON.stringify(body) } : {};
			expect((await probe.request(control ?? path, { ...request, headers })).status).toBe(status);
			let revoked = false;
			const visibility = afterVisibility
				? spyOn(classifications, "classificationCall").mockImplementation(async (command, owner) => {
						const result = await classify(command, owner);
						if (!revoked && command.op === "classification.read" && command.payload.read.op === "visibility") {
							revoked = true;
							expect((await call("/api/auth/logout", "POST", {})).status).toBe(200);
						}
						return result;
					})
				: undefined;
			const content = afterRead
				? spyOn(reads, "contentRead").mockImplementation(async (reader, query, signal, options) => {
						const result = await read(reader, query, signal, options);
						if (!revoked && query.op === afterRead) {
							revoked = true;
							expect((await call("/api/auth/logout", "POST", {})).status).toBe(200);
						}
						return result;
					})
				: undefined;
			const revokedRequest =
				path === "/api/cross-agent/wake"
					? { ...request, body: JSON.stringify({ ...body, sessionKey: "revoked-wake" }) }
					: request;
			const denied = await Promise.resolve(
				probe.request(path, { ...revokedRequest, headers: { ...headers, "x-test-revoke": "1" } }),
			).finally(() => {
				visibility?.mockRestore();
				content?.mockRestore();
			});
			if (afterVisibility || afterRead) expect(revoked).toBe(true);
			expect(denied.status).toBe(401);
			expect(denied.headers.get("www-authenticate")).toBe("Bearer");
			expect(denied.headers.get("content-type")).toContain("application/json");
			expect(await denied.json()).toEqual({ error: "unauthorized", reason: "unauthorized" });
		} finally {
			(await import("./organization-mode-guard")).setOrganizationRequiresTeam(false);
			reloadAuthState(join(dir, "local-restore"));
		}
	});

	test("R6 POST recalls audit the published resolved agent and result count", async () => {
		await claim();
		const { registerGlobalMiddleware } = await import("../http/server/middleware");
		const { reloadAuthState } = await import("../http/routes/state");
		const { flushReadAudit } = await import("./organization-runtime");
		writeFileSync(join(dir, "agent.yaml"), "auth:\n  mode: team\n");
		reloadAuthState(dir);
		const probe = new Hono();
		registerGlobalMiddleware(probe);
		probe.post("/api/memory/recall", (c) => {
			c.set("readAuditAgent", "default");
			c.set("readAuditCount", 2);
			return c.json({ results: [{ id: "one" }, { id: "two" }] });
		});
		try {
			expect(
				(
					await probe.request("/api/memory/recall", {
						method: "POST",
						headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
						body: JSON.stringify({ query: "test" }),
					})
				).status,
			).toBe(200);
			await flushReadAudit();
			const row = await organizationQuery<{ detail_json: string }>(
				statement(
					"SELECT detail_json FROM audit_events WHERE action='content.read' AND target_id='/api/memory/recall' ORDER BY at DESC LIMIT 1",
					[],
					"get",
				),
			);
			expect(row && JSON.parse(row.detail_json)).toEqual({ agentId: "default", count: 2 });
		} finally {
			(await import("./organization-mode-guard")).setOrganizationRequiresTeam(false);
			reloadAuthState(join(dir, "local-restore"));
		}
	});

	test("R5 restart recovery leaves classification jobs with their owner", async () => {
		await claim();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO org_jobs(id,kind,status) VALUES ('class-job','classification_apply','running'),('off-job','offboard','pending'),('keys-job','bulk_revoke','running')",
			),
		]);
		const { startOrganizationRuntime, stopOrganizationRuntime } = await import("./organization-runtime");
		try {
			await startOrganizationRuntime("http://127.0.0.1", dir);
			expect(await organizationQuery(statement("SELECT id,status FROM org_jobs ORDER BY id", [], "all"))).toEqual([
				{ id: "class-job", status: "running" },
				{ id: "keys-job", status: "failed" },
				{ id: "off-job", status: "failed" },
			]);
		} finally {
			await stopOrganizationRuntime();
		}
	});
	test("R5 read audit retries cannot duplicate or poison their batch", async () => {
		await claim();
		const { auditStatement, organizationWrite } = await import("./organization-store");
		const event = auditStatement(null, "content.read", "route", "/api/memory/recall");
		await organizationWrite([event]);
		await organizationWrite([event]);
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM audit_events WHERE id=?", [event.params?.[0] ?? null], "get"),
			),
		).toEqual({ n: 1 });
	});
	test("R7 retention prunes expired device authorizations", async () => {
		await claim();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO device_authorizations(id,status,expires_at) VALUES ('expired-flow','pending','2000-01-01T00:00:00.000Z')",
			),
		]);
		await (await import("./organization-runtime")).pruneAudit();
		expect(
			await organizationQuery(statement("SELECT id FROM device_authorizations WHERE id='expired-flow'", [], "get")),
		).toBeNull();
	});

	test("R8 invite lookup uses a JSON token rather than a URL secret", async () => {
		await claim();
		const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		const token = new URL(invite.inviteUrl).pathname.split("/").pop();
		expect((await call("/api/auth/invites/lookup", "POST", { token }, "")).status).toBe(200);
		expect((await call(`/api/auth/invites/${token}`, "GET", undefined, "")).status).not.toBe(200);
	});
	test("R8 request logs use the device route template not its code", async () => {
		const { logger } = await import("../runtime/logging/logger");
		const { registerGlobalMiddleware } = await import("../http/server/middleware");
		const probe = new Hono();
		registerGlobalMiddleware(probe);
		probe.get("/api/auth/device/:userCode", (c) => c.json({ ok: true }));
		const calls = spyOn(logger.api, "request");
		try {
			expect((await probe.request("/api/auth/device/TEST-CODE")).status).toBe(200);
			expect(calls.mock.calls.at(-1)?.[1]).toBe("/api/auth/device/:userCode");
		} finally {
			calls.mockRestore();
		}
	});

	test("R7 pending device flow admission is capped", async () => {
		await claim();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) INSERT INTO device_authorizations(id,status,expires_at) SELECT 'pending-'||x,'pending','2099-01-01T00:00:00.000Z' FROM n",
			),
		]);
		const response = await call(
			"/api/auth/device/start",
			"POST",
			{ client: "cli", deviceName: "Laptop", platform: "linux" },
			"",
		);
		expect(response.status).toBe(429);
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM device_authorizations WHERE status='pending'", [], "get"),
			),
		).toEqual({ n: 1000 });
	});

	test("R7 refresh requests are limited per peer before credential work", async () => {
		await claim();
		let response: Response | undefined;
		for (let n = 0; n < 21; n++) response = await call("/api/auth/refresh", "POST", { refreshToken: "invalid" }, "");
		expect(response?.status).toBe(429);
		expect(response?.headers.get("Retry-After")).toBeTruthy();
	});
	test("R7 limiter capacity is bounded and expired peers are evicted", async () => {
		const { AuthRateLimiter } = await import("./rate-limiter");
		const limiter = new AuthRateLimiter(1, 1);
		const now = Date.now;
		try {
			Date.now = () => 1000;
			for (let n = 0; n < 10000; n++) limiter.record(`peer-${n}`);
			expect(limiter.check("new-peer").allowed).toBe(true);
			limiter.record("new-peer");
			expect(limiter.check("peer-0").allowed).toBe(true);
			Date.now = () => 2000;
			expect(limiter.check("new-peer").allowed).toBe(true);
		} finally {
			Date.now = now;
		}
	});

	test("R15 principal binding does not load unrelated personal agents", async () => {
		const root = await claim();
		const { organizationWrite, issueSession, verifySession, readOrganization } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at) VALUES ('foreign-personal','Foreign','personal','usr_foreign',datetime('now'),datetime('now'))",
			),
		]);
		const session = await issueSession(root.user.id, "cli");
		const verified = await verifySession(session.accessToken, undefined, false, await readOrganization());
		const { principalAccess } = await import("./agent-access");
		expect(principalAccess(verified.principal)?.agents.some((agent) => agent.id === "foreign-personal")).toBe(false);
	});

	test("R14 deactivation preserves prior revocation timestamps and reasons", async () => {
		await claim();
		const { organizationWrite, issueSession, id } = await import("./organization-store");
		const userId = id("usr");
		await organizationWrite([
			statement("INSERT INTO users(id,username,display_name,role) VALUES (?,'departing','Departing','member')", [
				userId,
			]),
		]);
		const session = await issueSession(userId, "cli");
		await organizationWrite([
			statement("UPDATE auth_sessions SET revoked_at='2001-01-01T00:00:00.000Z',revoked_reason='manual' WHERE id=?", [
				session.sessionId,
			]),
		]);
		expect((await call(`/api/org/users/${userId}/deactivate`, "POST", { mode: "keep", dryRun: false })).status).toBe(
			202,
		);
		expect(
			await organizationQuery(
				statement("SELECT revoked_at,revoked_reason FROM auth_sessions WHERE id=?", [session.sessionId], "get"),
			),
		).toEqual({ revoked_at: "2001-01-01T00:00:00.000Z", revoked_reason: "manual" });
	});

	test("session revocation and logout clear retry state", async () => {
		const root = await claim();
		const { issueSession, organizationWrite } = await import("./organization-store");
		for (const action of ["revoke", "logout-all"]) {
			const session = await issueSession(root.user.id, "cli");
			await organizationWrite([
				statement("UPDATE auth_sessions SET refresh_retry_json = ? WHERE id = ?", ["[1]", session.sessionId]),
			]);
			const response =
				action === "revoke"
					? await call(`/api/auth/sessions/${session.sessionId}`, "DELETE")
					: await call("/api/auth/logout", "POST", { all: true });
			expect(response.status).toBe(200);
			expect(
				await organizationQuery(
					statement("SELECT refresh_retry_json FROM auth_sessions WHERE id = ?", [session.sessionId], "get"),
				),
			).toEqual({ refresh_retry_json: "[]" });
		}
	});
	test("single-session logout clears retry state", async () => {
		const root = await claim();
		const { issueSession, organizationWrite, readOrganization, verifySession } = await import("./organization-store");
		const { logout } = await import("./organization-operations");
		const session = await issueSession(root.user.id, "cli");
		const { principal } = await verifySession(session.accessToken, undefined, false, await readOrganization());
		await organizationWrite([
			statement("UPDATE auth_sessions SET refresh_retry_json = ? WHERE id = ?", ["[1]", session.sessionId]),
		]);
		await logout(principal, {});
		expect(
			await organizationQuery(
				statement("SELECT refresh_retry_json FROM auth_sessions WHERE id = ?", [session.sessionId], "get"),
			),
		).toEqual({ refresh_retry_json: "[]" });
	});
	test("device exchange and revocation clear retry state", async () => {
		await claim();
		const { organizationWrite } = await import("./organization-store");
		const flow = await (
			await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "Laptop" }, "")
		).json();
		expect(
			(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" })).status,
		).toBe(200);
		const pending = await organizationQuery<{ session_id: string }>(
			statement("SELECT session_id FROM device_authorizations WHERE user_code = ?", [flow.userCode], "get"),
		);
		await organizationWrite([
			statement("UPDATE auth_sessions SET refresh_retry_json = ? WHERE id = ?", ["[1]", pending.session_id]),
		]);
		const response = await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "");
		expect(response.status).toBe(200);
		const cli = await response.json();
		expect(
			await organizationQuery(
				statement("SELECT refresh_retry_json FROM auth_sessions WHERE id = ?", [pending.session_id], "get"),
			),
		).toEqual({ refresh_retry_json: "[]" });
		await organizationWrite([
			statement("UPDATE auth_sessions SET refresh_retry_json = ? WHERE id = ?", ["[1]", cli.sessionId]),
		]);
		expect((await call(`/api/auth/devices/${cli.deviceId}`, "DELETE")).status).toBe(200);
		expect(
			await organizationQuery(
				statement("SELECT refresh_retry_json FROM auth_sessions WHERE id = ?", [cli.sessionId], "get"),
			),
		).toEqual({ refresh_retry_json: "[]" });
	});
	test("R10 concurrent claims have a conflict loser rather than a server error", async () => {
		const payload = {
			setupToken: setup,
			organizationName: "Acme",
			admin: { username: "admin", displayName: "Admin", password: "test password" },
		};
		const responses = await Promise.all([
			call("/api/org/claim", "POST", payload, ""),
			call("/api/org/claim", "POST", payload, ""),
		]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(await organizationQuery(statement("SELECT COUNT(*) AS n FROM users", [], "get"))).toEqual({ n: 1 });
	});
	test("R10 concurrent device exchanges have an unauthorized loser", async () => {
		await claim();
		const flow = await (
			await call("/api/auth/device/start", "POST", { client: "cli", deviceName: "Laptop", platform: "linux" }, "")
		).json();
		expect(
			(await call("/api/auth/device/approve", "POST", { userCode: flow.userCode, decision: "approve" })).status,
		).toBe(200);
		const responses = await Promise.all([
			call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, ""),
			call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, ""),
		]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
	});

	test("R11 a remote hybrid open request has no local principal", async () => {
		const hybrid = new Hono();
		hybrid.use("*", createIdentityMiddleware(parseAuthConfig({ mode: "hybrid" }, dir), generateSecret()));
		hybrid.get("/api/auth/methods", (c) => c.json({ principal: c.get("principal")?.kind ?? null }));
		const response = await hybrid.request(
			"/api/auth/methods",
			{},
			{ incoming: { socket: { remoteAddress: "203.0.113.12" } } },
		);
		expect(await response.json()).toEqual({ principal: null });
		const local = await hybrid.request(
			"/api/auth/methods",
			{},
			{ incoming: { socket: { remoteAddress: "127.0.0.1" } } },
		);
		expect(await local.json()).toEqual({ principal: "local" });
	});

	test("R13 secure sessions use Host prefixed root cookies", async () => {
		const response = await app.request("https://org.test/api/org/claim", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				setupToken: setup,
				organizationName: "Acme",
				admin: { username: "admin", displayName: "Admin", password: "test password" },
			}),
		});
		expect(response.status).toBe(200);
		const cookies = response.headers.getSetCookie();
		expect(
			cookies.some(
				(value) =>
					/^__Host-signet_session_[0-9a-f]{16}=/.test(value) && value.includes("Secure") && value.includes("Path=/"),
			),
		).toBe(true);
		expect(cookies.some((value) => /^__Host-signet_csrf_[0-9a-f]{16}=/.test(value))).toBe(true);
	});

	test("R12 non HTTP public URLs are rejected", async () => {
		await claim();
		expect((await call("/api/org/settings", "PATCH", { publicUrl: "javascript:alert(1)" })).status).toBe(400);
	});
	test("R12 password login cannot be disabled without OIDC", async () => {
		await claim();
		const response = await call("/api/org/settings", "PATCH", { passwordLogin: false });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ reason: "org_policy" });
	});

	test("R9 new password hashes use six hundred thousand iterations", async () => {
		const { passwordHash } = await import("./organization-store");
		expect((await passwordHash("test password")).split("$")[1]).toBe("600000");
	});
	test("R9 an unknown username still performs asynchronous password verification", async () => {
		const { verifyUserPassword } = await import("./organization-store");
		let finished = false;
		const pending = verifyUserPassword("test password", null).then((value) => {
			finished = true;
			return value;
		});
		await Promise.resolve();
		expect(finished).toBe(false);
		expect(await pending).toBe(false);
	});

	test("R4 a personal agent can commit its curated memory head", async () => {
		const root = await claim();
		const record = await organizationQuery<{ personal_agent_id: string }>(
			statement("SELECT personal_agent_id FROM users WHERE id=?", [root.user.id], "get"),
		);
		const { commitCuratedMemoryHead, readCuratedMemoryHead } = await import("../dreaming/head/head");
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement("INSERT INTO dreaming_passes(id,agent_id,mode,status) VALUES (?,?, 'incremental-content','running')", [
				"personal-head-test",
				record.personal_agent_id,
			]),
			statement(
				"INSERT INTO memories(id,content,agent_id,memory_kind,type,visibility,created_at,updated_at,author_user_id) VALUES ('head-evidence','Personal head evidence',?,'episodic','fact','private',datetime('now'),datetime('now'),?)",
				[record.personal_agent_id, root.user.id],
			),
		]);
		await readCuratedMemoryHead(record.personal_agent_id);
		const result = await commitCuratedMemoryHead({
			agentId: record.personal_agent_id,
			passId: "personal-head-test",
			entries: [
				{
					entryId: "personal-entry",
					text: "Personal head evidence",
					support: [{ source_ref: "memory:head-evidence", quote: "Personal head evidence" }],
				},
			],
		});
		expect(result).toMatchObject({ ok: true });
		expect(record.personal_agent_id).toMatch(/^personal-[a-f0-9]{32}$/);
	});

	test("R1 text plain claim cannot bypass the JSON boundary", async () => {
		const response = await app.request("/api/org/claim", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({
				setupToken: setup,
				organizationName: "Acme",
				admin: { username: "admin", displayName: "Admin", password: "test password" },
			}),
		});
		expect(response.status).toBe(415);
		expect(await response.json()).toMatchObject({ reason: "unsupported_media_type" });
		expect(await organizationQuery(statement("SELECT COUNT(*) AS n FROM users", [], "get"))).toEqual({ n: 0 });
	});
	test("R1 foreign Origin cannot claim an organization", async () => {
		const response = await app.request("/api/org/claim", {
			method: "POST",
			headers: { "content-type": "application/json", origin: "https://attacker.invalid" },
			body: JSON.stringify({
				setupToken: setup,
				organizationName: "Acme",
				admin: { username: "admin", displayName: "Admin", password: "test password" },
			}),
		});
		expect(response.status).toBe(403);
		expect(await organizationQuery(statement("SELECT COUNT(*) AS n FROM users", [], "get"))).toEqual({ n: 0 });
	});
	test("R1 an empty JSON mutation body is accepted", async () => {
		await claim();
		expect((await call("/api/test-empty", "DELETE")).status).toBe(200);
	});

	test("A10 a lost rotation survives sixty seconds and restart until the new access token is used", async () => {
		const root = await claim();
		const { issueSession } = await import("./organization-store");
		const session = await issueSession(root.user.id, "cli");
		const first = await (await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "")).json();
		const clock = Date.now;
		const later = clock() + 61_000;
		try {
			Date.now = () => later;
			await restartTestDbAccessor(dir);
			const retry = await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "");
			expect(retry.status).toBe(200);
			const same = await retry.json();
			expect(same.accessToken === first.accessToken && same.refreshToken === first.refreshToken).toBe(true);
			const replayAudit = await organizationQuery(
				statement(
					"SELECT outcome,target_kind,target_id,detail_json FROM audit_events WHERE action = 'session.refresh_replayed' AND target_id = ?",
					[session.sessionId],
					"get",
				),
			);
			expect(replayAudit).toEqual({
				outcome: "ok",
				target_kind: "session",
				target_id: session.sessionId,
				detail_json: "null",
			});
			expect((await call("/api/auth/sessions", "GET", undefined, first.accessToken)).status).toBe(200);
			const reuse = await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "");
			expect(reuse.status).toBe(401);
			expect(await reuse.json()).toMatchObject({ reason: "refresh_reuse" });
			expect((await call("/api/auth/sessions", "GET", undefined, first.accessToken)).status).toBe(401);
			expect(
				await organizationQuery(
					statement("SELECT revoked_reason FROM auth_sessions WHERE id=?", [session.sessionId], "get"),
				),
			).toEqual({ revoked_reason: "refresh_reuse" });
		} finally {
			Date.now = clock;
		}
	});
	test("A10 use of the new refresh token ends the preceding retry grace", async () => {
		const root = await claim();
		const { issueSession } = await import("./organization-store");
		const session = await issueSession(root.user.id, "cli");
		const first = await (await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "")).json();
		expect((await call("/api/auth/refresh", "POST", { refreshToken: first.refreshToken }, "")).status).toBe(200);
		const reuse = await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "");
		expect(reuse.status).toBe(401);
		expect(await reuse.json()).toMatchObject({ reason: "refresh_reuse" });
		expect(
			await organizationQuery(
				statement("SELECT refresh_retry_json FROM auth_sessions WHERE id = ?", [session.sessionId], "get"),
			),
		).toEqual({ refresh_retry_json: "[]" });
	});
	test("A10 an unused rotation has a twenty-four-hour retry bound", async () => {
		const root = await claim();
		const { issueSession } = await import("./organization-store");
		const session = await issueSession(root.user.id, "cli");
		const clock = Date.now;
		const start = clock();
		try {
			Date.now = () => start;
			const first = await (await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "")).json();
			Date.now = () => start + 86400_000 - 1;
			const retry = await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "");
			expect(retry.status).toBe(200);
			const same = await retry.json();
			expect(same.accessToken === first.accessToken && same.refreshToken === first.refreshToken).toBe(true);
			Date.now = () => start + 86400_000;
			const reuse = await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "");
			expect(reuse.status).toBe(401);
			expect(await reuse.json()).toMatchObject({ reason: "refresh_reuse" });
		} finally {
			Date.now = clock;
		}
	});
	test("R14 transfer preserves authorship and reactivation restores writing", async () => {
		const root = await claim();
		const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		const accepted = await call(
			"/api/auth/invites/accept",
			"POST",
			{
				token: new URL(invite.inviteUrl).pathname.split("/").pop(),
				username: "original",
				displayName: "Original",
				password: "test password",
			},
			"",
		);
		const departing = await accepted.json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement(
				"INSERT INTO session_transcripts (agent_id,session_key,content,harness,created_at,speaker_user_id) VALUES (?,?,'User: original evidence','test',?,?)",
				[`personal-${departing.user.id.slice(4)}`, "original-session", new Date().toISOString(), departing.user.id],
			),
		]);
		const preview = await call(`/api/org/users/${departing.user.id}/deactivate`, "POST", {
			mode: "transfer",
			transferTo: root.user.id,
		});
		expect(preview.status).toBe(200);
		expect(
			await organizationQuery(statement("SELECT status FROM users WHERE id = ?", [departing.user.id], "get")),
		).toEqual({ status: "active" });
		const transfer = await call(`/api/org/users/${departing.user.id}/deactivate`, "POST", {
			mode: "transfer",
			transferTo: root.user.id,
			dryRun: false,
		});
		expect(transfer.status).toBe(202);
		expect(
			await organizationQuery(
				statement("SELECT speaker_user_id FROM session_transcripts WHERE session_key = 'original-session'", [], "get"),
			),
		).toEqual({ speaker_user_id: departing.user.id });
		expect(
			await organizationQuery(
				statement("SELECT owner_user_id FROM agents WHERE id = ?", [`personal-${departing.user.id.slice(4)}`], "get"),
			),
		).toEqual({ owner_user_id: root.user.id });
		expect((await call(`/api/org/users/${departing.user.id}/reactivate`, "POST", {})).status).toBe(200);
		const { issueSession } = await import("./organization-store");
		const restored = await issueSession(departing.user.id, "cli");
		expect((await call("/write", "POST", {}, restored.accessToken)).status).toBe(200);
		const current = await organizationQuery<{ personal_agent_id: string }>(
			statement("SELECT personal_agent_id FROM users WHERE id=?", [departing.user.id], "get"),
		);
		expect(current.personal_agent_id).not.toBe(`personal-${departing.user.id.slice(4)}`);
	});
	test("simultaneous refresh retries return the same pair without revoking the session", async () => {
		const root = await claim();
		const { issueSession } = await import("./organization-store");
		const cli = await issueSession(root.user.id, "cli");
		const results = await Promise.all([
			call("/api/auth/refresh", "POST", { refreshToken: cli.refreshToken }, ""),
			call("/api/auth/refresh", "POST", { refreshToken: cli.refreshToken }, ""),
		]);
		expect(results.map((r) => r.status).sort()).toEqual([200, 200]);
		const pairs = await Promise.all(results.map((response) => response.json()));
		expect(pairs[0].accessToken === pairs[1].accessToken && pairs[0].refreshToken === pairs[1].refreshToken).toBe(true);
		const record = await organizationQuery(
			statement("SELECT revoked_reason FROM auth_sessions WHERE id = ?", [cli.sessionId], "get"),
		);
		expect(record).toEqual({ revoked_reason: null });
	});
	test("purge offboarding deletes only authored evidence through the deletion owners", async () => {
		const root = await claim();
		const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
		const accepted = await call(
			"/api/auth/invites/accept",
			"POST",
			{
				token: new URL(invite.inviteUrl).pathname.split("/").pop(),
				username: "departing",
				displayName: "Departing",
				password: "test password",
			},
			"",
		);
		const departing = await accepted.json();
		const { getDbAccessor, runWriteTxAsync } = await import("../db/owner/accessor");
		const { txIngestEnvelope } = await import("../../test-support/memory-fixture");
		const { organizationWrite } = await import("./organization-store");
		await runWriteTxAsync(getDbAccessor(), (db) => {
			for (const [memoryId, owner] of [
				["purge-target", departing.user.id],
				["keep-other", root.user.id],
				["purge-derived", root.user.id],
				["purge-grandchild", root.user.id],
			])
				txIngestEnvelope(db, {
					id: memoryId,
					content: memoryId,
					contentHash: memoryId,
					who: "fixture",
					why: null,
					project: WriteProject.fromSource(null),
					importance: 0.5,
					type: "fact",
					tags: null,
					pinned: 0,
					sourceType: "manual",
					sourceId: null,
					agentId: `personal-${owner.slice(4)}`,
					createdAt: new Date().toISOString(),
					author: { userId: owner, credential: "session:fixture" },
				});
		});
		await organizationWrite([
			statement(
				"INSERT INTO session_transcripts (agent_id,session_key,content,harness,created_at,speaker_user_id) VALUES (?,?,'User: disposable test','test',?,?)",
				[`personal-${departing.user.id.slice(4)}`, "departing-session", new Date().toISOString(), departing.user.id],
			),
			statement(
				"INSERT INTO session_transcripts (agent_id,session_key,content,harness,created_at,speaker_user_id,turn_storage,turn_revision,turn_count,content_bytes) VALUES (?,?,'','test',?,?,1,0,1,21)",
				[`personal-${departing.user.id.slice(4)}`, "departing-rows", new Date().toISOString(), departing.user.id],
			),
			statement(
				"INSERT INTO session_transcript_turns (agent_id,session_key,position,revision,role,content) VALUES (?,'departing-rows',x'80',1,'user',char(10)||'User: disposable rows')",
				[`personal-${departing.user.id.slice(4)}`],
			),
			statement("UPDATE session_transcripts SET turn_revision=1 WHERE session_key='departing-rows'", []),
		]);
		await organizationWrite([
			statement(
				"INSERT INTO derived_memory_sources (agent_id,derived_memory_id,source_kind,source_id,created_at) VALUES (?,'purge-derived','memory','purge-target',?)",
				[`personal-${root.user.id.slice(4)}`, new Date().toISOString()],
			),
			statement(
				"INSERT INTO derived_memory_sources (agent_id,derived_memory_id,source_kind,source_id,created_at) VALUES (?,'purge-grandchild','memory','purge-derived',?)",
				[`personal-${root.user.id.slice(4)}`, new Date().toISOString()],
			),
			statement(
				"INSERT INTO documents (id,source_type,raw_content,created_at,updated_at,author_user_id) VALUES ('purge-doc','text','private',?,?,?)",
				[new Date().toISOString(), new Date().toISOString(), departing.user.id],
			),
			statement(
				"INSERT INTO memory_artifacts (agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,updated_at,author_user_id) VALUES (?,'purge-artifact','hash','summary','unbound','unbound',?,?,?)",
				[
					`personal-${departing.user.id.slice(4)}`,
					new Date().toISOString(),
					new Date().toISOString(),
					departing.user.id,
				],
			),
			statement(
				"INSERT INTO session_claims (agent_id,session_key,claimed_at,expires_at) VALUES (?,'departing-session',?,?)",
				[
					`personal-${departing.user.id.slice(4)}`,
					new Date().toISOString(),
					new Date(Date.now() + 60000).toISOString(),
				],
			),
		]);
		await organizationWrite([
			statement(
				"INSERT INTO session_summaries (id,kind,content,earliest_at,latest_at,created_at,agent_id) VALUES ('purge-dag','session','private',?,?,?,?),('purge-parent','arc','private',?,?,?,?)",
				[
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					`personal-${departing.user.id.slice(4)}`,
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					`personal-${departing.user.id.slice(4)}`,
				],
			),
			statement(
				"INSERT INTO session_summary_memories (summary_id,memory_id) VALUES ('purge-dag','purge-target'),('purge-dag','keep-other')",
				[],
			),
			statement(
				"INSERT INTO session_summary_children (parent_id,child_id,ordinal) VALUES ('purge-parent','purge-dag',0)",
				[],
			),
		]);
		await organizationWrite([
			statement(
				"INSERT INTO session_summaries(id,kind,content,earliest_at,latest_at,created_at,agent_id,session_key) VALUES ('transcript-owned-summary','session','private',?,?,?,?,'departing-session')",
				[
					new Date().toISOString(),
					new Date().toISOString(),
					new Date().toISOString(),
					`personal-${departing.user.id.slice(4)}`,
				],
			),
		]);
		const preview = await (
			await call(`/api/org/users/${departing.user.id}/deactivate`, "POST", { mode: "purge" })
		).json();
		expect(await getDbAccessor().withReadDbAsync((db) => transcriptPlaces(db, "disposable"))).toEqual(
			expect.arrayContaining(["session_transcript_turns:null", "session_transcripts:null"]),
		);
		expect(preview.plan.counts).toMatchObject({
			memories: 3,
			summaries: 3,
			artifacts: 1,
			documents: 1,
			transcripts: 2,
		});
		const beforeMemories = await organizationQuery<{ n: number }>(
			statement("SELECT COUNT(*) AS n FROM memories", [], "get"),
		);
		const started = await call(`/api/org/users/${departing.user.id}/deactivate`, "POST", {
			mode: "purge",
			dryRun: false,
		});
		expect(started.status).toBe(202);
		const job = await started.json();
		let status = await (await call(`/api/org/jobs/${job.jobId}`)).json();
		const deadline = Date.now() + 10_000;
		while (status.status === "running" && Date.now() < deadline) {
			await Bun.sleep(50);
			status = await (await call(`/api/org/jobs/${job.jobId}`)).json();
		}
		expect(status.error).toBeNull();
		expect(status.status).toBe("complete");
		expect(
			await organizationQuery(
				statement("SELECT COUNT(*) AS n FROM session_summaries WHERE id IN ('purge-dag','purge-parent')", [], "get"),
			),
		).toEqual({ n: 0 });
		expect(await organizationQuery(statement("SELECT id FROM documents WHERE id='purge-doc'", [], "get"))).toBeNull();
		expect(
			await organizationQuery(
				statement("SELECT source_path FROM memory_artifacts WHERE source_path='purge-artifact'", [], "get"),
			),
		).toBeNull();
		const progress = JSON.parse(status.progress_json);
		const afterMemories = await organizationQuery<{ n: number }>(
			statement("SELECT COUNT(*) AS n FROM memories", [], "get"),
		);
		expect(beforeMemories.n - afterMemories.n).toBe(preview.plan.counts.memories);
		expect(progress.removed.memories).toBe(preview.plan.counts.memories);
		expect(progress.removed.session_summaries).toBe(preview.plan.counts.summaries);
		expect(progress.residual).toBeDefined();
		expect(Object.values(progress.residual).every((n) => n === 0)).toBe(true);

		expect(
			await organizationQuery(statement("SELECT id FROM memories WHERE id = 'purge-target'", [], "get")),
		).toBeNull();
		expect(await organizationQuery(statement("SELECT id FROM memories WHERE id = 'keep-other'", [], "get"))).toEqual({
			id: "keep-other",
		});
		expect(
			await organizationQuery(
				statement("SELECT session_key FROM session_transcripts WHERE speaker_user_id = ?", [departing.user.id], "all"),
			),
		).toEqual([]);
		expect(await getDbAccessor().withReadDbAsync((db) => transcriptPlaces(db, "disposable"))).toEqual([]);
		expect(
			await organizationQuery(
				statement("SELECT target_id FROM audit_events WHERE action = 'memory.purged'", [], "all"),
			),
		).toEqual(expect.arrayContaining([{ target_id: "purge-target" }, { target_id: "purge-derived" }]));
	});
	test.each([true, false])(
		"R3 pinned evidence reports incomplete and residual instead of success (authored=%s)",
		async (owned: boolean) => {
			const root = await claim();
			const invite = await (await call("/api/org/invites", "POST", { role: "member", groupIds: [] })).json();
			const accepted = await call(
				"/api/auth/invites/accept",
				"POST",
				{
					token: new URL(invite.inviteUrl).pathname.split("/").pop(),
					username: "departing",
					displayName: "Departing",
					password: "test password",
				},
				"",
			);
			const departing = await accepted.json();
			const { getDbAccessor, runWriteTxAsync } = await import("../db/owner/accessor");
			const { txIngestEnvelope } = await import("../../test-support/memory-fixture");
			const { organizationWrite } = await import("./organization-store");
			await runWriteTxAsync(getDbAccessor(), (db) => {
				for (const [memoryId, owner] of [
					["purge-target", departing.user.id],
					["keep-other", root.user.id],
					["purge-derived", root.user.id],
				])
					txIngestEnvelope(db, {
						id: memoryId,
						content: memoryId,
						contentHash: memoryId,
						who: "fixture",
						why: null,
						project: WriteProject.fromSource(null),
						importance: 0.5,
						type: "fact",
						tags: null,
						pinned: memoryId === "purge-target" ? 1 : 0,
						sourceType: !owned && memoryId === "purge-target" ? "session" : "manual",
						sourceId: !owned && memoryId === "purge-target" ? "departing-session" : null,
						agentId: `personal-${owner.slice(4)}`,
						createdAt: new Date().toISOString(),
						author: { userId: !owned && memoryId === "purge-target" ? null : owner, credential: "system" },
					});
			});
			await organizationWrite([
				statement(
					"INSERT INTO session_transcripts (agent_id,session_key,content,harness,created_at,speaker_user_id) VALUES (?,?,'User: disposable test','test',?,?)",
					[`personal-${departing.user.id.slice(4)}`, "departing-session", new Date().toISOString(), departing.user.id],
				),
			]);
			await organizationWrite([
				statement(
					"INSERT INTO derived_memory_sources (agent_id,derived_memory_id,source_kind,source_id,created_at) VALUES (?,'purge-derived','memory','purge-target',?)",
					[`personal-${root.user.id.slice(4)}`, new Date().toISOString()],
				),
				statement(
					"INSERT INTO documents (id,source_type,raw_content,created_at,updated_at,author_user_id) VALUES ('purge-doc','text','private',?,?,?)",
					[new Date().toISOString(), new Date().toISOString(), departing.user.id],
				),
				statement(
					"INSERT INTO memory_artifacts (agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,updated_at,author_user_id) VALUES (?,'purge-artifact','hash','summary','unbound','unbound',?,?,?)",
					[
						`personal-${departing.user.id.slice(4)}`,
						new Date().toISOString(),
						new Date().toISOString(),
						departing.user.id,
					],
				),
				statement(
					"INSERT INTO session_claims (agent_id,session_key,claimed_at,expires_at) VALUES (?,'departing-session',?,?)",
					[
						`personal-${departing.user.id.slice(4)}`,
						new Date().toISOString(),
						new Date(Date.now() + 60000).toISOString(),
					],
				),
			]);
			const started = await call(`/api/org/users/${departing.user.id}/deactivate`, "POST", {
				mode: "purge",
				dryRun: false,
			});
			expect(started.status).toBe(202);
			const job = await started.json();
			let status = await (await call(`/api/org/jobs/${job.jobId}`)).json();
			const deadline = Date.now() + 10_000;
			while (status.status === "running" && Date.now() < deadline) {
				await Bun.sleep(50);
				status = await (await call(`/api/org/jobs/${job.jobId}`)).json();
			}
			expect(status.status).toBe("incomplete");
			expect(JSON.parse(status.progress_json).residual.memories).toBe(1);
			expect(JSON.parse(status.progress_json).removed.retainedPinned).toBeUndefined();
		},
	);
	test("browser login exposes CSRF and expiry but keeps the access secret in HttpOnly cookies", async () => {
		await claim();
		const response = await call("/api/auth/login", "POST", { username: "admin", password: "test password" }, "");
		expect(response.status).toBe(200);
		const result = await response.json();
		expect(result.accessToken).toBeUndefined();
		expect(result.expiresAt).toBeString();
		expect(result.csrf).toBeString();
		expect(
			response.headers
				.getSetCookie()
				.some((cookie) => /^signet_session_[0-9a-f]{16}=/.test(cookie) && cookie.includes("HttpOnly")),
		).toBe(true);
	});
	test("admin shared-key issuance does not require joining the owning group", async () => {
		await claim();
		const group = await (await call("/api/org/groups", "POST", { name: "Engineering" })).json();
		const created = await call("/api/agents", "POST", { name: "CI", kind: "team", ownerGroupId: group.id });
		expect(created.status).toBe(201);
		const agent = await created.json();
		const key = await call("/api/auth/api-keys", "POST", {
			name: "CI automation",
			kind: "shared",
			agentId: agent.agentId,
			permissions: ["recall"],
			expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		});
		expect(key.status).toBe(201);
	});
	test("empty personal-key permissions never regain the user's admin permissions", async () => {
		await claim();
		const issued = await call("/api/auth/api-keys", "POST", {
			name: "no authority",
			permissions: [],
			expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		});
		expect(issued.status).toBe(201);
		const key = await issued.json();
		const who = await (await call("/api/auth/whoami", "GET", undefined, key.secret)).json();
		expect(who.permissions).toEqual([]);
		expect((await call("/api/org/users", "GET", undefined, key.secret)).status).toBe(403);
	});
	test("idp-managed groups reject manual changes and settings reject embedded secrets", async () => {
		await claim();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement("INSERT INTO groups (id,name,managed_by) VALUES ('grp_idp','Provider group','idp')"),
		]);
		const root = await (await call("/api/auth/whoami")).json();
		expect((await call(`/api/org/groups/grp_idp/members/${root.user.id}`, "PUT", { role: "member" })).status).toBe(409);
		expect(
			(
				await call("/api/org/settings", "PATCH", {
					oidc: {
						issuer: "https://issuer.example",
						clientId: "client",
						clientSecret: "not-allowed",
						allowedDomains: [],
					},
				})
			).status,
		).toBe(400);
	});
	test("claim, invite, device approval, connector provisioning, revocation", async () => {
		await claim();
		const invited = await call("/api/org/invites", "POST", { email: "alice@acme.test", role: "member", groupIds: [] });
		expect(invited.status).toBe(201);
		const invite = await invited.json();
		const accepted = await call(
			"/api/auth/invites/accept",
			"POST",
			{
				token: new URL(invite.inviteUrl).pathname.split("/").pop(),
				username: "alice",
				displayName: "Alice",
				password: "test password",
			},
			"",
		);
		expect(accepted.status).toBe(200);
		const alice = await accepted.json();
		alice.accessToken = accepted.headers
			.getSetCookie()
			.find((cookie) => /^signet_session_[0-9a-f]{16}=/.test(cookie))
			?.split(";")[0]
			?.replace(/^[^=]*=/, "");
		const started = await call(
			"/api/auth/device/start",
			"POST",
			{ client: "cli", deviceName: "Laptop", platform: "linux" },
			"",
		);
		expect(started.status).toBe(200);
		const flow = await started.json();
		expect((await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "")).status).toBe(428);
		expect(
			(
				await call(
					"/api/auth/device/approve",
					"POST",
					{ userCode: flow.userCode, decision: "approve" },
					alice.accessToken,
				)
			).status,
		).toBe(200);
		const polled = await call("/api/auth/device/token", "POST", { deviceCode: flow.deviceCode }, "");
		expect(polled.status).toBe(200);
		const cli = await polled.json();
		const keyed = await call(
			"/api/auth/connector-keys",
			"POST",
			{ harness: "hermes-agent", deviceId: cli.deviceId },
			cli.accessToken,
		);
		expect(keyed.status).toBe(201);
		const key = await keyed.json();
		const { organizationWrite } = await import("./organization-store");
		const nearingExpiry = new Date(Date.now() + 86_400_000).toISOString();
		await organizationWrite([
			statement("UPDATE api_keys SET expires_at = ? WHERE id = ?", [nearingExpiry, key.key.id]),
		]);
		const who = await call("/api/auth/whoami", "GET", undefined, key.secret);
		expect(who.status).toBe(200);
		expect(await who.json()).toMatchObject({
			user: { username: "alice" },
			credential: { harness: "hermes-agent", keyKind: "connector" },
		});
		const renewed = await organizationQuery<{ expires_at: string }>(
			statement("SELECT expires_at FROM api_keys WHERE id = ?", [key.key.id], "get"),
		);
		expect(Date.parse(renewed.expires_at)).toBeGreaterThan(Date.parse(nearingExpiry));
		await organizationWrite([
			statement("UPDATE auth_sessions SET revoked_at = ? WHERE id = ?", [new Date().toISOString(), cli.sessionId]),
			statement("UPDATE api_keys SET expires_at = ? WHERE id = ?", [nearingExpiry, key.key.id]),
		]);
		expect((await call("/api/auth/whoami", "GET", undefined, key.secret)).status).toBe(200);
		expect(
			await organizationQuery(statement("SELECT expires_at FROM api_keys WHERE id = ?", [key.key.id], "get")),
		).toEqual({ expires_at: nearingExpiry });
		const { issueSession } = await import("./organization-store");
		const pendingSession = await issueSession(alice.user.id, "cli");
		await organizationWrite([
			statement("UPDATE auth_sessions SET refresh_retry_json = ? WHERE id = ?", ["[1]", pendingSession.sessionId]),
		]);
		const plan = await call(`/api/org/users/${alice.user.id}/deactivate`, "POST", { mode: "keep" });
		expect(plan.status).toBe(200);
		const job = await call(`/api/org/users/${alice.user.id}/deactivate`, "POST", { mode: "keep", dryRun: false });
		expect(job.status).toBe(202);
		expect(
			await organizationQuery(
				statement("SELECT refresh_retry_json FROM auth_sessions WHERE id = ?", [pendingSession.sessionId], "get"),
			),
		).toEqual({ refresh_retry_json: "[]" });
		const revoked = await call("/api/auth/connector-keys", "GET", undefined, key.secret);
		expect(revoked.status).toBe(401);
		expect(await organizationQuery(statement("SELECT COUNT(*) AS n FROM audit_events", [], "get"))).toMatchObject({
			n: expect.any(Number),
		});
	});
	test("refresh rotation detects old refresh reuse and revokes the new access token", async () => {
		const root = await claim();
		const { issueSession } = await import("./organization-store");
		const session = await issueSession(root.user.id, "cli");
		const refreshed = await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "");
		expect(refreshed.status).toBe(200);
		const current = await refreshed.json();
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement("UPDATE auth_sessions SET refresh_retry_json = '[]' WHERE id = ?", [session.sessionId]),
			statement("UPDATE audit_events SET at = ? WHERE action = 'session.refreshed' AND target_id = ?", [
				new Date(Date.now() - 61_000).toISOString(),
				session.sessionId,
			]),
		]);
		const reused = await call("/api/auth/refresh", "POST", { refreshToken: session.refreshToken }, "");
		expect(reused.status).toBe(401);
		expect(await reused.json()).toMatchObject({ reason: "refresh_reuse" });
		expect((await call("/api/auth/sessions", "GET", undefined, current.accessToken)).status).toBe(401);
	});
	test("connector request aliases and actor spoofing fail before a write", async () => {
		const root = await claim();
		const { issueSession } = await import("./organization-store");
		const { organizationWrite } = await import("./organization-store");
		await organizationWrite([
			statement("INSERT INTO devices(id,user_id,name) VALUES ('dev_a',?,'Laptop')", [root.user.id]),
		]);
		const session = await issueSession(root.user.id, "cli", "dev_a");
		const key = await (
			await call("/api/auth/connector-keys", "POST", { harness: "codex", deviceId: "dev_a" }, session.accessToken)
		).json();
		expect((await call("/write", "POST", { agentId: "other" }, key.secret)).status).toBe(403);
		expect((await call("/write", "POST", { fromAgentId: "other" }, key.secret)).status).toBe(403);
		expect(
			(
				await call(
					"/write",
					"POST",
					{ sessionKey: `agent:personal-${root.user.id}:main`, fromSessionKey: "agent:other:main" },
					key.secret,
				)
			).status,
		).toBe(400);
		expect((await call("/write?scope=all", "POST", {}, key.secret)).status).toBe(403);
		expect(
			(
				await app.request("/write?agentId=other", {
					method: "POST",
					headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" },
					body: JSON.stringify({ agentId: key.key.agentId }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await app.request("/write", {
					method: "POST",
					headers: { authorization: `Bearer ${key.secret}`, "x-signet-actor": "spoof" },
				})
			).status,
		).toBe(403);
	});
});

test("effective access reports only the target user's direct and group classification audiences", async () => {
	const root = await claim();
	const { organizationWrite } = await import("./organization-store");
	await organizationWrite([
		statement("INSERT INTO groups(id,name) VALUES ('grp_access','Access')"),
		statement("INSERT INTO group_members(group_id,user_id,role) VALUES ('grp_access',?,'member')", [root.user.id]),
		statement(
			"INSERT INTO classifications(id,name) VALUES ('cls_direct','Direct'),('cls_group','Group'),('cls_hidden','Hidden')",
		),
		statement(
			"INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES ('cls_direct','user',?),('cls_group','group','grp_access')",
			[root.user.id],
		),
	]);
	const response = await call(`/api/org/access/${root.user.id}`);
	expect(response.status).toBe(200);
	const result = await response.json();
	expect(result.readableClassifications.map((item: { id: string }) => item.id).sort()).toEqual([
		"cls_direct",
		"cls_group",
	]);
	expect(result.readableClassifications.every((item: { why: string }) => item.why.length > 0)).toBe(true);
	await organizationWrite([statement("DELETE FROM group_members WHERE group_id='grp_access'")]);
	const revoked = await (await call(`/api/org/access/${root.user.id}`)).json();
	expect(revoked.readableClassifications.map((item: { id: string }) => item.id)).toEqual(["cls_direct"]);
});
describe("instance-scoped browser cookies", () => {
	const origin = "http://127.0.0.1:3871";
	type Instance = { readonly app: Hono; readonly names: ReturnType<typeof authCookieNames> };
	function instance(): Instance {
		const secret = generateSecret();
		const other = new Hono();
		other.use("*", createIdentityMiddleware(config, secret));
		registerOrganizationRoutes(other, config, dir, 3850);
		other.delete("/api/test-empty", (c) => c.json({ written: true }));
		other.get("/", (c) => c.text("dashboard"));
		other.get("/assets/app.js", (c) => c.text("bundle"));
		return { app: other, names: authCookieNames(authCookieSuffix(secret) ?? "", false) };
	}
	function setCookies(response: Response): Map<string, string> {
		return new Map(
			response.headers.getSetCookie().map((value) => {
				const pair = value.split(";")[0] ?? "";
				const index = pair.indexOf("=");
				return [pair.slice(0, index), pair.slice(index + 1)] as const;
			}),
		);
	}
	function request(
		target: Instance,
		path: string,
		init: { method?: string; cookie?: string; csrf?: string; body?: unknown },
	) {
		return target.app.request(`${origin}${path}`, {
			method: init.method ?? "GET",
			headers: {
				"content-type": "application/json",
				origin,
				...(init.cookie ? { cookie: init.cookie } : {}),
				...(init.csrf ? { "x-signet-csrf": init.csrf } : {}),
			},
			...(init.body ? { body: JSON.stringify(init.body) } : {}),
		});
	}
	async function signIn(target: Instance) {
		const response = await request(target, "/api/auth/login", {
			method: "POST",
			body: { username: "admin", password: "test password" },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get(CSRF_COOKIE_HEADER)).toBe(target.names.csrf);
		const set = setCookies(response);
		expect([...set.keys()].sort()).toEqual([target.names.csrf, target.names.session].sort());
		const session = set.get(target.names.session) ?? "";
		const csrf = decodeURIComponent(set.get(target.names.csrf) ?? "");
		return {
			session,
			csrf,
			cookie: `${target.names.session}=${session}; ${target.names.csrf}=${encodeURIComponent(csrf)}`,
		};
	}
	async function authenticated(target: Instance, cookie: string): Promise<boolean> {
		const response = await request(target, "/api/auth/whoami", { cookie });
		expect(response.status).toBe(200);
		return (await response.json()).authenticated === true;
	}
	test("each instance names its session and CSRF cookies from its own secret", async () => {
		await claim();
		const a = instance();
		const b = instance();
		expect(a.names.session).not.toBe(b.names.session);
		expect(a.names.csrf).not.toBe(b.names.csrf);
		expect(a.names.session).not.toBe("signet_session");
		expect(instance().names.session).not.toBe(a.names.session);
		expect(authCookieSuffix(Buffer.from("fixed secret"))).toBe(authCookieSuffix(Buffer.from("fixed secret")));
		expect(authCookieSuffix(null)).toBeNull();
		const signedIn = await signIn(a);
		expect(await authenticated(a, signedIn.cookie)).toBe(true);
		expect(await authenticated(b, signedIn.cookie)).toBe(false);
		expect(
			(await request(b, "/api/test-empty", { method: "DELETE", cookie: signedIn.cookie, csrf: signedIn.csrf })).status,
		).toBe(401);
	});
	test("cookie writes keep the CSRF double submit under scoped names", async () => {
		await claim();
		const a = instance();
		const signedIn = await signIn(a);
		expect((await request(a, "/api/test-empty", { method: "DELETE", cookie: signedIn.cookie })).status).toBe(403);
		expect(
			(await request(a, "/api/test-empty", { method: "DELETE", cookie: signedIn.cookie, csrf: "wrong" })).status,
		).toBe(403);
		expect(
			(await request(a, "/api/test-empty", { method: "DELETE", cookie: signedIn.cookie, csrf: signedIn.csrf })).status,
		).toBe(200);
	});
	test("legacy unscoped cookies are ignored and left alone", async () => {
		await claim();
		const a = instance();
		const signedIn = await signIn(a);
		const legacy = `signet_session=${signedIn.session}; signet_csrf=${encodeURIComponent(signedIn.csrf)}`;
		const whoami = await request(a, "/api/auth/whoami", { cookie: legacy });
		expect(whoami.status).toBe(200);
		expect((await whoami.json()).authenticated).toBe(false);
		expect(whoami.headers.getSetCookie()).toEqual([]);
		expect(
			(await request(a, "/api/test-empty", { method: "DELETE", cookie: legacy, csrf: signedIn.csrf })).status,
		).toBe(401);
	});
	test("another instance's session under this instance's cookie name is rejected by the session table", async () => {
		await claim();
		const a = instance();
		const signedIn = await signIn(a);
		const [, sessionId = "", secret = ""] = /^sig_ses_ses_([a-f0-9]{32})_(.+)$/.exec(signedIn.session) ?? [];
		expect(sessionId).toHaveLength(32);
		for (const token of [`sig_ses_ses_${"0".repeat(32)}_${secret}`, `sig_ses_ses_${sessionId}_${"A".repeat(43)}`]) {
			const cookie = `${a.names.session}=${token}; ${a.names.csrf}=${encodeURIComponent(signedIn.csrf)}`;
			const response = await request(a, "/api/auth/profile", { cookie });
			expect(response.status).toBe(401);
			expect(await response.json()).toMatchObject({ reason: "invalid_credential" });
			expect((await request(a, "/api/test-empty", { method: "DELETE", cookie, csrf: signedIn.csrf })).status).toBe(401);
		}
	});
	test("a malformed, unknown or revoked session cookie leaves sign-in reachable", async () => {
		await claim();
		const a = instance();
		const revoked = await signIn(a);
		expect(
			(await request(a, "/api/auth/logout", { method: "POST", cookie: revoked.cookie, csrf: revoked.csrf, body: {} }))
				.status,
		).toBe(200);
		for (const value of ["garbage", `sig_ses_ses_${"0".repeat(32)}_${"A".repeat(43)}`, revoked.session]) {
			const cookie = `${a.names.session}=${value}`;
			const whoami = await request(a, "/api/auth/whoami", { cookie });
			expect(whoami.status).toBe(200);
			expect(await whoami.json()).toMatchObject({ authenticated: false, accessMode: "none" });
			expect((await request(a, "/api/auth/methods", { cookie })).status).toBe(200);
			for (const page of ["/", "/assets/app.js"]) expect((await request(a, page, { cookie })).status).toBe(200);
			expect((await request(a, "/api/auth/profile", { cookie })).status).toBe(401);
			const login = await request(a, "/api/auth/login", {
				method: "POST",
				cookie,
				body: { username: "admin", password: "test password" },
			});
			expect(login.status).toBe(200);
			expect(setCookies(login).get(a.names.session)).toStartWith("sig_ses_");
		}
	});
	test("sign-out clears only this instance's cookies", async () => {
		await claim();
		const a = instance();
		const b = instance();
		const first = await signIn(a);
		const second = await signIn(b);
		const both = `${first.cookie}; ${second.cookie}`;
		const out = await request(b, "/api/auth/logout", { method: "POST", cookie: both, csrf: second.csrf, body: {} });
		expect(out.status).toBe(200);
		const cleared = out.headers.getSetCookie();
		expect(cleared.map((value) => value.split("=")[0]).sort()).toEqual([b.names.csrf, b.names.session].sort());
		expect(cleared.every((value) => /Max-Age=0/.test(value))).toBe(true);
		expect(await authenticated(a, both)).toBe(true);
		expect((await request(b, "/api/auth/profile", { cookie: second.cookie })).status).toBe(401);
	});
});
