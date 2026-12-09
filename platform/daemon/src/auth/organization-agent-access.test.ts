import { initTestDbAccessor } from "../runtime/testing/db-owner-fixture";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { closeDbAccessor } from "../db/owner/accessor";
import { registerOrganizationRoutes } from "../http/routes/organization-routes";
import { parseAuthConfig } from "./config";
import { createIdentityMiddleware } from "./identity-middleware";
import { ensureSetupToken, organizationQuery, organizationWrite, statement } from "./organization-store";
import { generateSecret } from "./tokens";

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

function sessionCookie(response: Response): string {
	return (
		response.headers
			.getSetCookie()
			.find((cookie) => /^signet_session_[0-9a-f]{16}=/.test(cookie))
			?.split(";")[0]
			?.split("=")[1] ?? ""
	);
}

async function claim() {
	const response = await call(
		"/api/org/claim",
		"POST",
		{
			setupToken: setup,
			organizationName: "Acme",
			admin: { username: "admin", displayName: "Admin", password: "test password" },
		},
		"",
	);
	expect(response.status).toBe(200);
	admin = sessionCookie(response);
	const identity = await (await call("/api/auth/whoami")).json();
	return { userId: identity.user.id as string, organizationAgentId: identity.organization.agentId as string };
}

async function person(username: string) {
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
	const token = sessionCookie(accepted);
	const identity = await (await call("/api/auth/whoami", "GET", undefined, token)).json();
	return { token, userId: identity.user.id as string, agentId: identity.agents.defaultWrite as string };
}

async function teamAgent(name: string, team: string) {
	const response = await call("/api/agents", "POST", { name, kind: "team", newTeam: { name: team } });
	expect(response.status).toBe(201);
	return (await response.json()) as { agentId: string; groupId: string };
}

async function canActAs(token: string, agentId: string): Promise<boolean> {
	const listed = await (await call("/api/agents", "GET", undefined, token)).json();
	return listed.agents.find((agent: { id: string }) => agent.id === agentId)?.canActAs === true;
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "org-agent-access-"));
	process.env.SIGNET_PATH = dir;
	await initTestDbAccessor((await import("@signet/core")).resolveWorkspaceLayout(dir).database, { agentsDir: dir });
	setup = (await ensureSetupToken()) ?? "";
	admin = "";
	app = new Hono();
	app.use("*", createIdentityMiddleware(config, generateSecret()));
	registerOrganizationRoutes(app, config, dir, 3850);
});

afterEach(async () => {
	(await import("./organization-mode-guard")).setOrganizationRequiresTeam(false);
	await (await import("../db/owner/runtime")).closeDbOwner();
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
	if (initialSignetPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = initialSignetPath;
});

test("an administrator creates a team agent and its new team in one step, even alone", async () => {
	await claim();
	expect((await (await call("/api/auth/whoami")).json()).organization.solo).toBe(true);
	const created = await teamAgent("Research assistant", "Research");
	const team = await (await call(`/api/org/groups/${created.groupId}`)).json();
	expect(team.name).toBe("Research");
	const listed = await (await call("/api/agents")).json();
	expect(listed.agents.find((agent: { id: string }) => agent.id === created.agentId)).toMatchObject({
		kind: "team",
		ownerGroupId: created.groupId,
	});
	expect(
		(
			await call("/api/agents", "POST", {
				name: "Both",
				kind: "team",
				ownerGroupId: created.groupId,
				newTeam: { name: "X" },
			})
		).status,
	).toBe(400);
	expect((await call("/api/agents", "POST", { name: "Neither", kind: "team" })).status).toBe(400);
	const bob = await person("bob");
	const denied = await call(
		"/api/agents",
		"POST",
		{ name: "Sneaky", kind: "team", newTeam: { name: "Rogue" } },
		bob.token,
	);
	expect(denied.status).toBe(403);
	const groups = await (await call("/api/org/groups")).json();
	expect(groups.groups.map((group: { name: string }) => group.name)).toEqual(["Everyone", "Research"]);
});

test("agent access lists who can use an agent and why", async () => {
	const root = await claim();
	const bob = await person("bob");
	const carol = await person("carol");
	const payments = await teamAgent("Payments bot", "Platform");
	expect(
		(await call(`/api/org/groups/${payments.groupId}/members/${bob.userId}`, "PUT", { role: "member" })).status,
	).toBe(200);
	const access = await (await call(`/api/org/agents/${payments.agentId}/access`)).json();
	expect(access.agent).toMatchObject({ id: payments.agentId, name: "Payments bot", kind: "team" });
	expect(access.rule).toBe("team");
	expect(access.team).toMatchObject({ id: payments.groupId, name: "Platform" });
	expect(access.people).toEqual([
		expect.objectContaining({ userId: bob.userId, via: "team", team: { id: payments.groupId, name: "Platform" } }),
	]);
	expect(access.people[0].permissions).toContain("remember");
	const everyone = await (await call(`/api/org/agents/${root.organizationAgentId}/access`)).json();
	expect(everyone.rule).toBe("everyone");
	expect(everyone.people.map((row: { userId: string }) => row.userId).sort()).toEqual(
		[root.userId, bob.userId, carol.userId].sort(),
	);
	const personal = await (await call(`/api/org/agents/${bob.agentId}/access`)).json();
	expect(personal.rule).toBe("owner");
	expect(personal.people.map((row: { userId: string }) => row.userId)).toEqual([bob.userId]);
	expect((await call(`/api/org/agents/${payments.agentId}/access`, "GET", undefined, bob.token)).status).toBe(403);
});

test("granting and removing access goes through the agent's team", async () => {
	const root = await claim();
	const bob = await person("bob");
	const carol = await person("carol");
	const payments = await teamAgent("Payments bot", "Platform");
	const ledger = await call("/api/agents", "POST", { name: "Ledger", kind: "team", ownerGroupId: payments.groupId });
	expect(ledger.status).toBe(201);
	const ledgerId = (await ledger.json()).agentId;
	expect(await canActAs(carol.token, payments.agentId)).toBe(false);
	const granted = await call(`/api/org/agents/${payments.agentId}/access`, "POST", { userId: carol.userId });
	expect(granted.status).toBe(200);
	const grant = await granted.json();
	expect(grant).toMatchObject({ granted: true, team: { id: payments.groupId, name: "Platform" } });
	expect(grant.alsoGrants.map((agent: { id: string }) => agent.id)).toEqual([ledgerId]);
	expect(await canActAs(carol.token, payments.agentId)).toBe(true);
	expect(await canActAs(carol.token, ledgerId)).toBe(true);
	expect((await call(`/api/org/agents/${payments.agentId}/access`, "POST", { userId: carol.userId })).status).toBe(200);
	const removed = await call(`/api/org/agents/${payments.agentId}/access/${carol.userId}`, "DELETE");
	expect(removed.status).toBe(200);
	expect(await canActAs(carol.token, payments.agentId)).toBe(false);
	const everyone = await call(`/api/org/agents/${root.organizationAgentId}/access`, "POST", { userId: carol.userId });
	expect(everyone.status).toBe(409);
	expect((await everyone.json()).reason).toBe("everyone_has_access");
	const personal = await call(`/api/org/agents/${bob.agentId}/access`, "POST", { userId: carol.userId });
	expect(personal.status).toBe(409);
	expect((await personal.json()).reason).toBe("personal_agent");
	const notMember = await call(`/api/org/agents/${payments.agentId}/access/${bob.userId}`, "DELETE");
	expect(notMember.status).toBe(409);
	expect((await notMember.json()).reason).toBe("not_through_team");
	expect(
		(await call(`/api/org/agents/${payments.agentId}/access`, "POST", { userId: bob.userId }, carol.token)).status,
	).toBe(403);
});

test("explain says in plain words why a person can or cannot use an agent", async () => {
	const root = await claim();
	const bob = await person("bob");
	const carol = await person("carol");
	const payments = await teamAgent("Payments bot", "Platform");
	await call(`/api/org/groups/${payments.groupId}/members/${bob.userId}`, "PUT", { role: "member" });
	const yes = await (await call(`/api/org/access/${bob.userId}/agents/${payments.agentId}`)).json();
	expect(yes).toMatchObject({ allowed: true, reason: "team_member", team: { id: payments.groupId, name: "Platform" } });
	expect(yes.summary).toBe("bob can use Payments bot because they are in Platform.");
	expect(yes.permissions).toContain("recall");
	const no = await (await call(`/api/org/access/${carol.userId}/agents/${payments.agentId}`)).json();
	expect(no).toMatchObject({ allowed: false, reason: "not_in_team", team: { name: "Platform" } });
	expect(no.summary).toBe("carol cannot use Payments bot. Add them to Platform to give access.");
	const everyone = await (await call(`/api/org/access/${carol.userId}/agents/${root.organizationAgentId}`)).json();
	expect(everyone).toMatchObject({ allowed: true, reason: "organization_agent" });
	const owner = await (await call(`/api/org/access/${bob.userId}/agents/${bob.agentId}`)).json();
	expect(owner).toMatchObject({ allowed: true, reason: "personal_owner" });
	const notOwner = await (await call(`/api/org/access/${carol.userId}/agents/${bob.agentId}`)).json();
	expect(notOwner).toMatchObject({ allowed: false, reason: "not_owner" });
	expect(notOwner.summary).toBe(`carol cannot use bob. It is bob's personal agent, and only its owner can use it.`);
	const effective = await (await call(`/api/org/access/${bob.userId}`)).json();
	expect(effective.teams).toEqual([
		{ id: "everyone", name: "Everyone", role: "member", managedBy: "signet" },
		{ id: payments.groupId, name: "Platform", role: "member", managedBy: "signet" },
	]);
	expect(effective.actAs.find((row: { agentId: string }) => row.agentId === payments.agentId)).toMatchObject({
		why: "group membership",
		team: { id: payments.groupId, name: "Platform" },
	});
	await call(`/api/org/users/${bob.userId}/deactivate`, "POST", { mode: "keep", dryRun: false });
	await Bun.sleep(50);
	const gone = await (await call(`/api/org/access/${bob.userId}/agents/${payments.agentId}`)).json();
	expect(gone).toMatchObject({ allowed: false, reason: "deactivated" });
});

test("hidden agents answer every access operation exactly like unknown agents", async () => {
	await claim();
	const bob = await person("bob");
	const eve = await person("eve");
	const hidden = await teamAgent("HR intake", "HR");
	await call(`/api/org/groups/${hidden.groupId}/members/${bob.userId}`, "PUT", { role: "member" });
	await organizationWrite([
		statement("INSERT INTO classifications(id,name) VALUES('cls_hr_agent','HR only')"),
		statement(
			"INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES('cls_hr_agent','user',?)",
			[bob.userId],
		),
		statement(
			"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent',?,?,'cls_hr_agent')",
			[hidden.agentId, hidden.agentId],
		),
	]);
	const visible = await organizationQuery<{ id: string } | null>(
		statement("SELECT id FROM agents WHERE id=?", [hidden.agentId], "get"),
	);
	expect(visible?.id).toBe(hidden.agentId);
	for (const bearer of [admin, eve.token]) {
		for (const [path, method, body] of [
			["/api/org/agents/TARGET/access", "GET", undefined],
			["/api/org/agents/TARGET/access", "POST", { userId: eve.userId }],
			[`/api/org/agents/TARGET/access/${bob.userId}`, "DELETE", undefined],
			[`/api/org/access/${bob.userId}/agents/TARGET`, "GET", undefined],
		] as const) {
			const absent = await call(path.replace("TARGET", "agent-unknown"), method, body, bearer);
			const denied = await call(path.replace("TARGET", hidden.agentId), method, body, bearer);
			expect({ path, status: denied.status, body: await denied.json() }).toEqual({
				path,
				status: absent.status,
				body: await absent.json(),
			});
		}
	}
	const effective = await (await call(`/api/org/access/${bob.userId}`)).json();
	expect(JSON.stringify(effective)).not.toContain(hidden.agentId);
	expect(JSON.stringify(await (await call(`/api/org/groups/${hidden.groupId}`)).json())).not.toContain(hidden.agentId);
});

test("people and access views are identical with and without a classification the caller cannot read", async () => {
	const root = await claim();
	const alice = await person("alice");
	const bob = await person("bob");
	const carol = await person("carol");
	const cora = await person("cora");
	const eng = await teamAgent("Eng bot", "Eng");
	for (const [userId, role] of [
		[alice.userId, "owner"],
		[bob.userId, "member"],
		[carol.userId, "member"],
	] as const)
		expect((await call(`/api/org/groups/${eng.groupId}/members/${userId}`, "PUT", { role })).status).toBe(200);
	expect((await call(`/api/org/users/${cora.userId}`, "PATCH", { compliance: true })).status).toBe(200);
	await organizationWrite([
		statement("INSERT INTO classifications(id,name) VALUES('cls_shared','Legal')"),
		statement(
			"INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES('cls_shared','user',?),('cls_shared','user',?)",
			[root.userId, carol.userId],
		),
	]);
	const callers = { admin, compliance: cora.token, owner: alice.token, member: bob.token };
	const paths = [
		`/api/org/access/${carol.userId}`,
		`/api/org/access/${alice.userId}`,
		`/api/org/access/${carol.userId}/agents/agent-hidden-hr`,
		`/api/org/access/${carol.userId}/agents/${eng.agentId}`,
		"/api/org/agents/agent-hidden-hr/access",
		`/api/org/agents/${eng.agentId}/access`,
		`/api/org/groups/${eng.groupId}`,
		"/api/org/groups",
		"/api/agents",
		`/api/org/keys?userId=${carol.userId}`,
	];
	const observe = async () => {
		const seen: Record<string, { status: number; body: unknown }> = {};
		for (const [name, bearer] of Object.entries(callers))
			for (const path of paths) {
				const response = await call(path, "GET", undefined, bearer);
				seen[`${name} ${path}`] = { status: response.status, body: await response.json() };
			}
		return seen;
	};
	const without = await observe();
	const shared = await (await call(`/api/org/access/${carol.userId}`)).json();
	expect(shared.readableClassifications).toEqual([
		{ id: "cls_shared", name: "Legal", why: "Audience member directly or through a group" },
	]);
	const now = new Date().toISOString();
	await organizationWrite([
		statement("INSERT INTO classifications(id,name) VALUES('cls_hidden_hr','HR')"),
		statement(
			"INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES('cls_hidden_hr','user',?)",
			[carol.userId],
		),
		statement(
			"INSERT INTO agents (id,name,kind,read_policy,owner_group_id,created_at,updated_at) VALUES ('agent-hidden-hr','HR intake','team','isolated',?,?,?)",
			[eng.groupId, now, now],
		),
		statement(
			"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent','agent-hidden-hr','agent-hidden-hr','cls_hidden_hr')",
		),
	]);
	const withHidden = await observe();
	for (const key of Object.keys(without)) expect({ key, ...withHidden[key] }).toEqual({ key, ...without[key] });
	expect(JSON.stringify(withHidden)).not.toContain("cls_hidden_hr");
});

test("removing access never removes a team owner and no path leaves a team without its last owner", async () => {
	await claim();
	const alice = await person("alice");
	const bob = await person("bob");
	const carol = await person("carol");
	const eng = await teamAgent("Eng bot", "Eng");
	const membership = (userId: string, role: "owner" | "member") =>
		call(`/api/org/groups/${eng.groupId}/members/${userId}`, "PUT", { role });
	const roles = async () =>
		Object.fromEntries(
			(await (await call(`/api/org/groups/${eng.groupId}`)).json()).members.map((row: { id: string; role: string }) => [
				row.id,
				row.role,
			]),
		);
	expect((await membership(alice.userId, "owner")).status).toBe(200);
	expect((await membership(carol.userId, "member")).status).toBe(200);
	for (const bearer of [admin, alice.token]) {
		const refused = await call(`/api/org/agents/${eng.agentId}/access/${alice.userId}`, "DELETE", undefined, bearer);
		expect(refused.status).toBe(409);
		const body = await refused.json();
		expect(body.reason).toBe("team_owner");
		expect(body.error).toContain("Eng");
	}
	const lastOwner = await call(`/api/org/groups/${eng.groupId}/members/${alice.userId}`, "DELETE");
	expect(lastOwner.status).toBe(409);
	expect((await lastOwner.json()).reason).toBe("last_owner");
	const demoted = await membership(alice.userId, "member");
	expect(demoted.status).toBe(409);
	expect((await demoted.json()).reason).toBe("last_owner");
	expect(await roles()).toEqual({ [alice.userId]: "owner", [carol.userId]: "member" });
	const removed = await call(`/api/org/agents/${eng.agentId}/access/${carol.userId}`, "DELETE", undefined, alice.token);
	expect(removed.status).toBe(200);
	expect((await removed.json()).revoked).toBe(true);
	expect((await membership(bob.userId, "owner")).status).toBe(200);
	expect(
		(await call(`/api/org/groups/${eng.groupId}/members/${alice.userId}`, "DELETE", undefined, bob.token)).status,
	).toBe(200);
	expect(await roles()).toEqual({ [bob.userId]: "owner" });
	const leaving = await call(`/api/org/groups/${eng.groupId}/members/${bob.userId}`, "DELETE", undefined, bob.token);
	expect(leaving.status).toBe(409);
	expect((await leaving.json()).reason).toBe("last_owner");
	expect(await roles()).toEqual({ [bob.userId]: "owner" });
	expect((await call(`/api/org/groups/${eng.groupId}`, "DELETE")).status).toBe(200);
});

test("agents a person can use leave out agents classified outside that person's audience", async () => {
	const root = await claim();
	const bob = await person("bob");
	const carol = await person("carol");
	const eng = await teamAgent("Eng bot", "Eng");
	for (const userId of [bob.userId, carol.userId])
		expect((await call(`/api/org/groups/${eng.groupId}/members/${userId}`, "PUT", { role: "member" })).status).toBe(
			200,
		);
	const legal = await call("/api/agents", "POST", { name: "Legal bot", kind: "team", ownerGroupId: eng.groupId });
	const legalId = (await legal.json()).agentId;
	await organizationWrite([
		statement("INSERT INTO classifications(id,name) VALUES('cls_legal','Legal')"),
		statement(
			"INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES('cls_legal','user',?),('cls_legal','user',?)",
			[root.userId, carol.userId],
		),
		statement(
			"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('agent',?,?,'cls_legal')",
			[legalId, legalId],
		),
	]);
	const usable = async (userId: string) =>
		(await (await call(`/api/org/access/${userId}`)).json()).actAs.map((row: { agentId: string }) => row.agentId);
	expect(await usable(carol.userId)).toContain(legalId);
	expect(await usable(bob.userId)).toContain(eng.agentId);
	expect(await usable(bob.userId)).not.toContain(legalId);
	expect(await canActAs(bob.token, legalId)).toBe(false);
	const explained = await (await call(`/api/org/access/${bob.userId}/agents/${legalId}`)).json();
	expect(explained).toMatchObject({ allowed: false, reason: "classified" });
});

test("everyone agents are team agents of the built-in Everyone team that every active person reaches", async () => {
	const root = await claim();
	const groups = await (await call("/api/org/groups")).json();
	expect(groups.groups).toContainEqual(
		expect.objectContaining({ id: "everyone", name: "Everyone", builtIn: "everyone" }),
	);
	const support = await call("/api/agents", "POST", { name: "Support bot", kind: "team", ownerGroupId: "everyone" });
	expect(support.status).toBe(201);
	const docs = await call("/api/agents", "POST", { name: "Docs bot", kind: "team", ownerGroupId: "everyone" });
	expect(docs.status).toBe(201);
	const supportId = ((await support.json()) as { agentId: string }).agentId;
	const docsId = ((await docs.json()) as { agentId: string }).agentId;
	const bob = await person("bob");
	expect(await canActAs(bob.token, supportId)).toBe(true);
	expect(await canActAs(bob.token, docsId)).toBe(true);
	expect(await canActAs(bob.token, root.organizationAgentId)).toBe(true);
	expect(bob.agentId).not.toBe(supportId);
	const everyone = await (await call("/api/org/groups/everyone")).json();
	expect(everyone.members.map((m: { id: string }) => m.id).sort()).toEqual([root.userId, bob.userId].sort());
	const explained = await (await call(`/api/org/access/${bob.userId}/agents/${supportId}`)).json();
	expect(explained).toMatchObject({ allowed: true, reason: "team_member", team: { id: "everyone", name: "Everyone" } });
	const access = await (await call(`/api/org/agents/${supportId}/access`)).json();
	expect(access).toMatchObject({ rule: "team", team: { id: "everyone", name: "Everyone" } });
	expect(access.people.map((row: { userId: string }) => row.userId).sort()).toEqual([root.userId, bob.userId].sort());
	const denied = await call(
		"/api/agents",
		"POST",
		{ name: "Member bot", kind: "team", ownerGroupId: "everyone" },
		bob.token,
	);
	expect(denied.status).toBe(403);
	for (const [path, method, body] of [
		["/api/org/groups/everyone", "PATCH", { name: "All" }],
		["/api/org/groups/everyone", "DELETE", undefined],
		[`/api/org/groups/everyone/members/${bob.userId}`, "DELETE", undefined],
		[`/api/org/groups/everyone/members/${bob.userId}`, "PUT", { role: "owner" }],
	] as const) {
		const refused = await call(path, method, body);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ reason: "everyone_team" });
	}
	for (const [method, path] of [
		["POST", `/api/org/agents/${supportId}/access`],
		["DELETE", `/api/org/agents/${supportId}/access/${bob.userId}`],
	] as const) {
		const refused = await call(path, method, method === "POST" ? { userId: bob.userId } : undefined);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ reason: "everyone_has_access" });
	}
	for (const [path, method, body] of [
		["/api/org/groups", "POST", { name: "everyone" }],
		["/api/agents", "POST", { name: "X", kind: "team", newTeam: { name: "Everyone" } }],
	] as const) {
		const reserved = await call(path, method, body);
		expect(reserved.status).toBe(409);
		expect(await reserved.json()).toMatchObject({ reason: "everyone_team" });
	}
	expect((await call(`/api/org/users/${bob.userId}/deactivate`, "POST", { mode: "keep", dryRun: false })).ok).toBe(
		true,
	);
	const gone = await (await call(`/api/org/access/${bob.userId}/agents/${supportId}`)).json();
	expect(gone).toMatchObject({ allowed: false, reason: "deactivated" });
	const after = await (await call("/api/org/groups/everyone")).json();
	expect(after.members.map((m: { id: string }) => m.id)).toEqual([root.userId]);
	expect((await call(`/api/org/users/${bob.userId}/reactivate`, "POST")).status).toBe(200);
	const back = await (await call("/api/org/groups/everyone")).json();
	expect(back.members.map((m: { id: string }) => m.id).sort()).toEqual([root.userId, bob.userId].sort());
	const agents = await (await call("/api/agents")).json();
	expect(agents.agents.find((agent: { id: string }) => agent.id === root.organizationAgentId)).toMatchObject({
		kind: "organization",
		ownerGroupId: null,
		usedBy: "everyone",
	});
	expect(agents.agents.find((agent: { id: string }) => agent.id === supportId)).toMatchObject({
		kind: "team",
		ownerGroupId: "everyone",
		usedBy: "everyone",
	});
});

test("team rosters are shown only to administrators and the team's own members", async () => {
	const root = await claim();
	const bob = await person("bob");
	const carol = await person("carol");
	const eng = await teamAgent("Eng bot", "Eng");
	expect((await call(`/api/org/groups/${eng.groupId}/members/${bob.userId}`, "PUT", { role: "member" })).status).toBe(
		200,
	);
	const everyone = await call("/api/org/groups/everyone", "GET", undefined, bob.token);
	expect(everyone.status).toBe(200);
	const everyoneBody = await everyone.json();
	expect(everyoneBody).toMatchObject({ id: "everyone", builtIn: "everyone" });
	expect(everyoneBody).not.toHaveProperty("members");
	expect(JSON.stringify(everyoneBody)).not.toContain("carol");
	const teammates = await (await call(`/api/org/groups/${eng.groupId}`, "GET", undefined, bob.token)).json();
	expect(teammates.members.map((m: { id: string }) => m.id)).toContain(bob.userId);
	const outsider = await call(`/api/org/groups/${eng.groupId}`, "GET", undefined, carol.token);
	const absent = await call("/api/org/groups/grp_absent", "GET", undefined, carol.token);
	expect(outsider.status).toBe(404);
	expect(absent.status).toBe(outsider.status);
	const outsiderBody = await outsider.json();
	expect(outsiderBody).toEqual(await absent.json());
	expect(JSON.stringify(outsiderBody)).not.toContain("bob");
	const recallKey = await call("/api/auth/api-keys", "POST", {
		name: "Recall only",
		permissions: ["recall"],
		expiresAt: new Date(Date.now() + 3600_000).toISOString(),
	});
	expect(recallKey.status).toBe(201);
	const limited = await call("/api/org/groups/everyone", "GET", undefined, (await recallKey.json()).secret);
	expect(limited.status).toBe(200);
	expect(await limited.json()).not.toHaveProperty("members");
	const full = await (await call("/api/org/groups/everyone")).json();
	expect(full.members.map((m: { id: string }) => m.id).sort()).toEqual([root.userId, bob.userId, carol.userId].sort());
	expect(
		(await call(`/api/org/groups/${eng.groupId}/members/${carol.userId}`, "PUT", { role: "member" }, bob.token)).status,
	).toBe(403);
	expect(
		(await call(`/api/org/groups/${eng.groupId}/members/${bob.userId}`, "DELETE", undefined, carol.token)).status,
	).toBe(403);
});
