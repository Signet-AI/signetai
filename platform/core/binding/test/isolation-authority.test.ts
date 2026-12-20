import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	coreCall,
	isolationCall,
	open,
	type CoreHandle,
	type IsolationPrincipal,
	type ReaderInput,
} from "@signet/core-binding";

const now = "2026-12-19T12:00:00.000Z";
const later = "2027-06-01T00:00:00.000Z";
const past = "2026-01-01T00:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "isolation-authority-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Db = ReturnType<CoreHandle["connection"]>;
type Arg = string | number | null;

function workspace(claimed: boolean) {
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	const db = handle.connection();
	const exec = (sql: string, ...args: Arg[]) => db.prepare(sql).run(...args);
	if (claimed)
		exec(
			"UPDATE organization SET claimed_at=?,organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1",
			now,
		);
	for (const [id, role, compliance] of [
		["u1", "member", 0],
		["u2", "member", 0],
		["boss", "admin", 1],
		["demoted", "member", 0],
	] as const)
		exec(
			"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES(?,?,?,?,?,'active')",
			id,
			id,
			id,
			role,
			compliance,
		);
	exec("INSERT INTO groups(id,name) VALUES('g1','g1'),('g2','g2')");
	exec("INSERT INTO group_members(group_id,user_id,role) VALUES('g1','u1','member'),('g2','u2','member')");
	for (const [id, kind, owner, group] of [
		["agent-a", "personal", "u1", null],
		["agent-b", "personal", "u2", null],
		["team-a", "team", null, "g1"],
		["team-open", "team", null, "g1"],
		["org-agent", "organization", null, null],
		["org-other", "organization", null, null],
		["legacy-a", "legacy", null, null],
	] as const)
		exec(
			"INSERT OR REPLACE INTO agents(id,name,read_policy,policy_group,created_at,updated_at,kind,owner_user_id,owner_group_id,archived_at) VALUES(?,?,'isolated',NULL,?,?,?,?,?,NULL)",
			id,
			id,
			now,
			now,
			kind,
			owner,
			group,
		);
	for (const [id, user, expires] of [
		["s1", "u1", later],
		["s2", "u2", later],
		["s-boss", "boss", later],
		["s-dem", "demoted", later],
		["s-expired", "u1", past],
	] as const)
		exec(
			"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at) VALUES(?,?,'browser','h',?,NULL)",
			id,
			user,
			expires,
		);
	for (const [id, role, legacy, user, agent, expires, kind, projects, session] of [
		["k-legacy", "agent", 1, null, null, null, "legacy", null, null],
		["k-admin", "admin", 1, null, null, null, "legacy", null, null],
		["k-expired", "agent", 1, null, null, past, "legacy", null, null],
		["k-ub", "agent", 0, "u1", "agent-a", null, "personal", '["p1"]', null],
		["k-session", "agent", 0, "u1", null, null, "personal", null, "s1"],
		["k-connector", "agent", 0, "boss", null, null, "connector", null, null],
	] as const)
		exec(
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,role,legacy,user_id,agent_id,expires_at,kind,allowed_projects_json,session_id) VALUES(?,?,?,'h',?,?,?,?,?,?,?,?,?)",
			id,
			id,
			id,
			now,
			role,
			legacy,
			user,
			agent,
			expires,
			kind,
			projects,
			session,
		);
	exec("INSERT INTO classifications(id,name,created_at) VALUES('cls_g1','G1',?),('cls_u2','U2',?)", now, now);
	exec("INSERT INTO classification_audience VALUES('cls_g1','group','g1'),('cls_u2','user','u2')");
	exec("INSERT INTO classification_assignments VALUES('agent','team-a','team-a','cls_g1','boss',?)", now);
	return { handle, db, exec };
}

type UserPrincipal = Extract<IsolationPrincipal, { readonly kind: "user" }>;
type LegacyPrincipal = Extract<IsolationPrincipal, { readonly kind: "legacy" }>;

function user(userId: string, session: string, extra: Partial<UserPrincipal> = {}): UserPrincipal {
	return {
		kind: "user",
		userId,
		credential: { kind: "session", id: session },
		role: "member",
		permissions: ["remember", "recall", "modify", "forget", "recover", "documents"],
		compliance: false,
		sessionId: session,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
		...extra,
	};
}
function keyUser(userId: string, key: string, extra: Partial<UserPrincipal> = {}): UserPrincipal {
	return user(userId, key, { credential: { kind: "api_key", id: key }, sessionId: null, ...extra });
}
function legacy(id: string, extra: Partial<LegacyPrincipal> = {}): LegacyPrincipal {
	return {
		kind: "legacy",
		credential: { kind: "api_key", id },
		role: "agent",
		permissions: ["remember", "recall"],
		boundAgentId: null,
		allowedProjects: null,
		...extra,
	};
}
const token: LegacyPrincipal = legacy("forged", {
	credential: { kind: "token", id: "forged" },
	role: "admin",
	permissions: ["remember", "recall", "admin"],
});
const host: IsolationPrincipal = { kind: "hostOperator", uid: 1000, username: "op" };

function code(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return typeof error === "object" && error !== null ? String(Reflect.get(error, "code")) : String(error);
	}
	return "ok";
}
function own(principal: IsolationPrincipal, agentId: string, projects: readonly string[] | null = null): ReaderInput {
	return {
		principal,
		requestedReach: { kind: "own", agentId },
		projects: projects === null ? null : [...projects],
		now,
	};
}
function all(principal: IsolationPrincipal): ReaderInput {
	return { principal, requestedReach: { kind: "all" }, projects: null, now };
}
function read(db: Db, reader: ReaderInput) {
	return coreCall(db, "read_scope.scope_predicates", { reader, slots: [{ alias: "m", kind: "memory" }] });
}
function writeAs(handle: CoreHandle, principal: IsolationPrincipal, agentId: string) {
	return isolationCall(handle, "scope.resolveWrite", { principal, agentId, destinations: [], now });
}
function visibility(handle: CoreHandle, principal: IsolationPrincipal) {
	return isolationCall(handle, "classification.read", { reader: all(principal), read: { op: "visibility" } });
}

describe("F1: native read reach admits what the organization read gates admit", () => {
	test("an agent classified outside the reader's audience is not_found", () => {
		const { db } = workspace(true);
		expect(code(() => read(db, own(user("u2", "s2"), "team-a")))).toBe("not_found");
		expect(code(() => read(db, own(legacy("k-legacy"), "team-a")))).toBe("not_found");
		expect(code(() => read(db, own(user("u1", "s1"), "team-a")))).toBe("ok");
		expect(code(() => read(db, own(host, "team-a")))).toBe("ok");
	});
	test("an agent under an in-flight classification outside the reader's audience is not_found", () => {
		const { db, exec } = workspace(true);
		exec(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES('job-1','classify','pending',?,'boss',?)",
			JSON.stringify({ id: "cls_u2", target: { kind: "agent", id: "team-open", agentId: "team-open" } }),
			now,
		);
		expect(code(() => read(db, own(user("u1", "s1"), "team-open")))).toBe("not_found");
		expect(code(() => read(db, own(user("u2", "s2"), "team-open")))).toBe("ok");
	});
	test("the organization reads other agents it cannot act as, as the read routes allow", () => {
		const { db } = workspace(true);
		for (const agent of ["agent-a", "team-open", "org-other"])
			expect(code(() => read(db, own(user("u2", "s2"), agent)))).toBe("ok");
		expect(code(() => read(db, own(legacy("k-legacy"), "agent-a")))).toBe("ok");
	});
});

describe("F2: agent admission uses the current role", () => {
	test("a demoted admin loses admin reach, including on replay", () => {
		const { handle, exec } = workspace(true);
		const doc = (principal: IsolationPrincipal, requestId: string) =>
			isolationCall(handle, "classification.import", {
				op: "import-document",
				requestId,
				now,
				principal,
				jobId: "job-a",
				agentId: "legacy-a",
				sourceId: "src",
				duplicateSourceId: null,
				classificationId: null,
			});
		const boss = user("boss", "s-boss", { role: "admin" });
		expect(code(() => doc(boss, "i1"))).toBe("ok");
		exec("UPDATE users SET role='member' WHERE id='boss'");
		expect(code(() => doc(boss, "i1"))).toBe("agent_not_permitted");
		expect(code(() => doc(boss, "i2"))).toBe("agent_not_permitted");
	});
	test("a claimed admin role never exceeds the stored role or a connector key's member role", () => {
		const { handle } = workspace(true);
		expect(code(() => writeAs(handle, user("demoted", "s-dem", { role: "admin" }), "legacy-a"))).toBe(
			"agent_not_permitted",
		);
		expect(code(() => writeAs(handle, user("demoted", "s-dem", { role: "admin" }), "org-other"))).toBe(
			"agent_not_permitted",
		);
		expect(code(() => writeAs(handle, keyUser("boss", "k-connector", { role: "admin" }), "legacy-a"))).toBe(
			"agent_not_permitted",
		);
		expect(code(() => writeAs(handle, user("boss", "s-boss", { role: "admin" }), "legacy-a"))).toBe("ok");
	});
	test("a legacy key's claimed role never exceeds its stored role", () => {
		const { handle } = workspace(true);
		expect(code(() => writeAs(handle, legacy("k-legacy", { role: "admin" }), "legacy-a"))).toBe("agent_not_permitted");
		expect(code(() => writeAs(handle, legacy("k-admin", { role: "admin" }), "legacy-a"))).toBe("ok");
	});
});

describe("F3: expired sessions and keys are unauthorized on every native path", () => {
	test("reads, write admission and classification reads", () => {
		const org = workspace(true);
		expect(code(() => read(org.db, own(user("u1", "s-expired"), "agent-a")))).toBe("unauthorized");
		expect(code(() => writeAs(org.handle, user("u1", "s-expired"), "agent-a"))).toBe("unauthorized");
		expect(code(() => visibility(org.handle, user("u1", "s-expired")))).toBe("unauthorized");
		const unclaimed = workspace(false);
		expect(code(() => read(unclaimed.db, own(legacy("k-expired"), "agent-a")))).toBe("unauthorized");
		expect(code(() => writeAs(unclaimed.handle, legacy("k-expired"), "agent-a"))).toBe("unauthorized");
		expect(code(() => read(unclaimed.db, own(legacy("k-legacy"), "agent-a")))).toBe("ok");
	});
	test("an expired session gets no predicate for any slot of a batch", () => {
		const { db } = workspace(true);
		const slots = [
			{ alias: "m", kind: "memory" },
			{ alias: "t", kind: "evidence" },
			{ alias: "m2", kind: "memory" },
		];
		const batch = (sessionId: string) =>
			coreCall<unknown[]>(db, "read_scope.scope_predicates", { reader: own(user("u1", sessionId), "agent-a"), slots });
		expect(batch("s1")).toHaveLength(3);
		expect(code(() => batch("s-expired"))).toBe("unauthorized");
	});
	test("a read without a valid clock fails closed", () => {
		const { db } = workspace(true);
		const reader = { principal: user("u1", "s1"), requestedReach: { kind: "own", agentId: "agent-a" }, projects: null };
		expect(
			code(() => coreCall(db, "read_scope.scope_predicates", { reader, slots: [{ alias: "m", kind: "memory" }] })),
		).toBe("INVALID_REQUEST");
		expect(code(() => read(db, { ...own(user("u1", "s1"), "agent-a"), now: "yesterday" }))).toBe("INVALID_REQUEST");
	});
});

describe("F4: token principals", () => {
	test("are refused in a claimed organization", () => {
		const { db, handle } = workspace(true);
		expect(code(() => read(db, all(token)))).toBe("unauthorized");
		expect(code(() => writeAs(handle, token, "legacy-a"))).toBe("unauthorized");
	});
	test("keep working outside an organization", () => {
		const { db, handle } = workspace(false);
		expect(code(() => read(db, all(token)))).toBe("ok");
		expect(code(() => writeAs(handle, token, "agent-a"))).toBe("ok");
	});
});

describe("F5: a user API key's stored binding and projects bound the principal", () => {
	test("omitted claims narrow to the key row", () => {
		const { db, handle } = workspace(true);
		const principal = keyUser("u1", "k-ub");
		expect(code(() => writeAs(handle, principal, "org-agent"))).toBe("agent_binding_conflict");
		expect(code(() => writeAs(handle, principal, "agent-a"))).toBe("ok");
		expect(code(() => read(db, own(principal, "agent-a", ["p2"])))).toBe("project_not_permitted");
		expect(code(() => read(db, own(principal, "agent-a", ["p1"])))).toBe("ok");
	});
	test("claims that disagree with the key row are unauthorized", () => {
		const { db, handle } = workspace(true);
		expect(code(() => writeAs(handle, keyUser("u1", "k-ub", { boundAgentId: "team-a" }), "team-a"))).toBe(
			"unauthorized",
		);
		expect(
			code(() => read(db, own(keyUser("u1", "k-ub", { boundAgentId: "agent-a", allowedProjects: ["p2"] }), "agent-a"))),
		).toBe("unauthorized");
	});
});

describe("principal fields are validated", () => {
	test("empty allowed project entries are rejected", () => {
		const { db, handle } = workspace(true);
		expect(code(() => read(db, own(user("u1", "s1", { allowedProjects: [""] }), "agent-a")))).toBe("INVALID_REQUEST");
		expect(code(() => writeAs(handle, legacy("k-legacy", { allowedProjects: [""] }), "org-agent"))).toBe(
			"INVALID_REQUEST",
		);
	});
	test("a session id that does not belong to the credential is unauthorized", () => {
		const { db, handle } = workspace(true);
		expect(code(() => read(db, own(user("u1", "s1", { sessionId: "s2" }), "agent-a")))).toBe("unauthorized");
		expect(code(() => writeAs(handle, keyUser("u1", "k-session", { sessionId: "s-expired" }), "agent-a"))).toBe(
			"unauthorized",
		);
		expect(code(() => writeAs(handle, keyUser("u1", "k-session", { sessionId: "s1" }), "agent-a"))).toBe("ok");
	});
});
