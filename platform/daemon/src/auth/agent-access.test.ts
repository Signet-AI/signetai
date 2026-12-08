import { describe, expect, test } from "bun:test";
import {
	bindPrincipalAccess,
	canActAs,
	organizationReadRequest,
	reconcileAgentSources,
	resolveReadAgent,
	resolveWriteAgent,
} from "./agent-access";
import { localPrincipal, type Principal } from "./principal";

const user: Principal = {
	kind: "user",
	userId: "usr_alice",
	role: "member",
	permissions: new Set(["remember", "recall"]),
	compliance: false,
	groupIds: ["grp_eng"],
	credential: { kind: "session", id: "ses_a" },
	sessionId: "ses_a",
	deviceId: null,
	harness: null,
	boundAgentId: null,
	allowedProjects: null,
};
const agents = [
	{ id: "default", kind: "organization", owner_user_id: null, owner_group_id: null, archived_at: null },
	{ id: "alice", kind: "personal", owner_user_id: "usr_alice", owner_group_id: null, archived_at: null },
	{ id: "bob", kind: "personal", owner_user_id: "usr_bob", owner_group_id: null, archived_at: null },
	{ id: "eng", kind: "team", owner_user_id: null, owner_group_id: "grp_eng", archived_at: null },
	{ id: "old", kind: "legacy", owner_user_id: null, owner_group_id: null, archived_at: null },
] as const;
const org = {
	agentModel: "personal",
	personalAgentsSelfService: true,
	organizationAgentId: "default",
	personalAgentId: "alice",
	defaultReadAgentId: null,
	agents,
} as const;

describe("organization act-as boundary", () => {
	test("retained organization stores require explicit administrator writes and are never default or personal targets", () => {
		const retained = {
			id: "retained",
			kind: "organization",
			owner_user_id: null,
			owner_group_id: null,
			archived_at: null,
		} as const;
		const migrated = { ...org, agents: [...agents, retained] };
		const admin: Principal = { ...user, role: "admin" };
		expect(canActAs(user, retained, "default")).toBe(false);
		expect(canActAs(admin, retained, "default")).toBe(true);
		expect(resolveWriteAgent(user, retained.id, migrated)).toMatchObject({ ok: false });
		expect(resolveWriteAgent(admin, retained.id, migrated)).toEqual({ ok: true, value: retained.id });
		expect(resolveWriteAgent(admin, undefined, { ...migrated, agentModel: "single" })).toEqual({
			ok: true,
			value: "default",
		});
		expect(resolveWriteAgent(admin, undefined, migrated)).toEqual({ ok: true, value: "alice" });
		expect(resolveWriteAgent({ ...admin, boundAgentId: retained.id }, undefined, migrated)).toMatchObject({
			ok: false,
		});
		expect(resolveWriteAgent(admin, undefined, { ...migrated, personalAgentId: retained.id })).toMatchObject({
			ok: false,
		});
		expect(
			canActAs(
				{
					...user,
					kind: "legacy",
					userId: null,
					boundAgentId: retained.id,
					credential: { kind: "api_key", id: "old-key" },
				},
				retained,
				"default",
			),
		).toBe(false);
	});
	test("read-only POST transports resolve read reach without requiring peer write ownership", () => {
		for (const path of [
			"/api/assistant/chat",
			"/api/knowledge/expand",
			"/api/knowledge/expand/session",
			"/api/sessions/summaries/expand",
			...[
				"memory_head_read",
				"search_entities",
				"get_entity",
				"list_aspect_claims",
				"search_evidence",
				"validate_proposal",
				"zoom_history",
				"attention_list",
			].map((id) => `/api/dream/tools/${id}`),
		])
			expect(organizationReadRequest("POST", path)).toBe(true);
		for (const path of [
			"/api/dream/tools/apply_ontology_ops",
			"/api/dream/tools/runbook_write",
			"/api/dream/tools/review_evidence",
			"/api/memory/remember",
		])
			expect(organizationReadRequest("POST", path)).toBe(false);
	});
	test("personal ownership, groups, legacy credentials and archived state are enforced", () => {
		for (const agent of agents)
			expect(canActAs(user, agent, "default")).toBe(["default", "alice", "eng"].includes(agent.id));
		const legacy = agents[4];
		if (!legacy) throw new Error("fixture missing");
		expect(canActAs({ ...user, role: "admin" }, legacy, "default")).toBe(true);
		expect(
			canActAs({ ...user, boundAgentId: "old", credential: { kind: "api_key", id: "key_a" } }, legacy, "default"),
		).toBe(true);
		expect(canActAs(user, { ...legacy, archived_at: "now" }, "default")).toBe(false);
		expect(canActAs(localPrincipal(), legacy, "default")).toBe(true);
	});
	test("unassigned legacy key bindings survive ownership mapping without granting another agent", () => {
		const transitional: Principal = {
			...user,
			kind: "legacy",
			userId: null,
			groupIds: [],
			boundAgentId: "bob",
			credential: { kind: "api_key", id: "legacy-key" },
		};
		expect(resolveWriteAgent(transitional, undefined, org)).toEqual({ ok: true, value: "bob" });
		expect(resolveWriteAgent(transitional, "alice", org)).toMatchObject({
			ok: false,
			error: { reason: "agent_binding_conflict" },
		});
		const bob = agents[2];
		if (!bob) throw new Error("Missing fixture agent");
		expect(canActAs({ ...transitional, credential: { kind: "token", id: "token" } }, bob, "default")).toBe(false);
		expect(canActAs({ ...transitional, kind: "user", userId: "usr_alice" }, bob, "default")).toBe(false);
		expect(canActAs(transitional, { ...bob, archived_at: "archived" }, "default")).toBe(false);
	});
	test("organization writes redirect to personal while reads default to organization", () => {
		bindPrincipalAccess(user, org);
		expect(resolveWriteAgent(user, "default", org)).toEqual({ ok: true, value: "alice" });
		expect(resolveWriteAgent(user, undefined, org)).toEqual({ ok: true, value: "alice" });
		expect(resolveReadAgent(user, undefined)).toEqual({ ok: true, value: "default" });
		expect(resolveWriteAgent(user, "bob", org)).toMatchObject({ ok: false, error: { reason: "agent_not_permitted" } });
	});
	test("binding conflicts are rejected before organization redirect", () => {
		expect(resolveWriteAgent({ ...user, boundAgentId: "alice" }, "default", org)).toMatchObject({
			ok: false,
			error: { reason: "agent_binding_conflict" },
		});
	});
	test("agent input aliases cannot silently override one another", () => {
		expect(reconcileAgentSources(["alice", "bob"])).toMatchObject({
			ok: false,
			error: { status: 400, reason: "agent_conflict" },
		});
		expect(reconcileAgentSources([undefined, "alice", "alice"])).toEqual({ ok: true, value: "alice" });
	});
	test("a converted instance uses its organization agent column, never the private default agent", () => {
		const converted = [
			{ id: "default", kind: "personal", owner_user_id: "usr_alice", owner_group_id: null, archived_at: null },
			{ id: "organization", kind: "organization", owner_user_id: null, owner_group_id: null, archived_at: null },
			{ id: "bob", kind: "personal", owner_user_id: "usr_bob", owner_group_id: null, archived_at: null },
		] as const;
		const bob = { ...user, userId: "usr_bob" };
		const settings = {
			...org,
			organizationAgentId: "organization",
			personalAgentId: "bob",
			defaultReadAgentId: null,
			agents: converted,
		};
		bindPrincipalAccess(bob, settings);
		expect(resolveReadAgent(bob, undefined)).toEqual({ ok: true, value: "organization" });
		expect(resolveWriteAgent(bob, undefined, settings)).toEqual({ ok: true, value: "bob" });
		expect(resolveWriteAgent(bob, "default", settings)).toMatchObject({
			ok: false,
			error: { reason: "agent_not_permitted" },
		});
		expect(canActAs(bob, converted[0], "organization")).toBe(false);
		expect(canActAs(bob, converted[1], "organization")).toBe(true);
		expect(canActAs(bob, converted[1], "default")).toBe(false);
		expect(canActAs(bob, converted[1], null)).toBe(false);
	});
});
