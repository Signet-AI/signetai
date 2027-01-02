import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	coreCall,
	domainCall,
	isolationCall,
	open,
	type CoreHandle,
	type IsolationPrincipal,
	type ReaderInput,
} from "@signet/core-binding";

import { unwiredDomain } from "./domain-registry-fixture";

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
	const personal = JSON.stringify(["remember", "recall", "modify", "forget", "recover", "documents"]);
	const connector = JSON.stringify(["recall", "remember", "documents", "modify"]);
	for (const [id, role, legacy, user, agent, expires, kind, projects, session, permissions] of [
		["k-legacy", "agent", 1, null, null, null, "legacy", null, null, "[]"],
		["k-admin", "admin", 1, null, null, null, "legacy", null, null, "[]"],
		["k-expired", "agent", 1, null, null, past, "legacy", null, null, "[]"],
		["k-ub", "agent", 0, "u1", "agent-a", null, "personal", '["p1"]', null, personal],
		["k-session", "agent", 0, "u1", null, null, "personal", null, "s1", personal],
		["k-connector", "agent", 0, "boss", null, null, "connector", null, null, connector],
		["k-recall", "agent", 0, "u1", null, null, "personal", null, null, '["recall"]'],
	] as const)
		exec(
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,role,legacy,user_id,agent_id,expires_at,kind,allowed_projects_json,session_id,permissions_json,scope_json) VALUES(?,?,?,'h',?,?,?,?,?,?,?,?,?,?,'{}')",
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
			permissions,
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

test("domain reads admit only a target within the current binding and requested reach", () => {
	const { handle } = workspace(true);
	const bound = keyUser("u1", "k-ub", { boundAgentId: "agent-a", allowedProjects: ["p1"] });
	const admin = user("boss", "s-boss", {
		role: "admin",
		compliance: true,
		permissions: ["recall", "admin"],
	});
	const all: ReaderInput["requestedReach"] = { kind: "all" };
	const ownAgent: ReaderInput["requestedReach"] = { kind: "own", agentId: "agent-a" };
	const invoke = (principal: IsolationPrincipal, requestedReach: ReaderInput["requestedReach"], agentId: string) =>
		domainCall(handle, "head.read", {
			reader: { principal, requestedReach, now, projects: ["p1"] },
			target: { agentId, project: "p1", compartmentId: null, sessionKey: null },
			input: { revision: null, passId: null },
		});
	const denied = (call: () => unknown, code: string) => expect(call).toThrow(expect.objectContaining({ code }));
	denied(() => invoke(bound, ownAgent, "org-agent"), "agent_binding_conflict");
	denied(() => invoke({ kind: "local" }, ownAgent, "agent-b"), "agent_not_permitted");
	if (unwiredDomain(handle, "head.read")) {
		denied(() => invoke(bound, ownAgent, "agent-a"), "UNSUPPORTED");
		denied(() => invoke({ kind: "local" }, all, "agent-b"), "UNSUPPORTED");
		denied(() => invoke(admin, all, "org-other"), "UNSUPPORTED");
	}
});

test.each([
	[999999, "session-a", "session-a", "compartment_mismatch"],
	[101, "session-a", "session-a", "compartment_mismatch"],
	[100, "session-b", "session-a", "permission"],
	[100, "session-a", null, "permission"],
] as const)(
	"domain reads reject target compartment %s and session %s outside reader session %s",
	(compartmentId, sessionKey, readerSession, denied) => {
		const { handle, exec } = workspace(false);
		exec("INSERT INTO compartments(id,key) VALUES (100,'allowed'),(101,'excluded')");
		const invoke = (targetCompartment: number, targetSession: string, session: string | null, compartments: number[]) =>
			domainCall(handle, "head.read", {
				reader: {
					principal: { kind: "local" },
					requestedReach: { kind: "own", agentId: "agent-a" },
					now,
					projects: null,
					sessionKey: session,
					restrictions: { compartments },
				},
				target: { agentId: "agent-a", project: null, compartmentId: targetCompartment, sessionKey: targetSession },
				input: {},
			});
		expect(() => invoke(compartmentId, sessionKey, readerSession, [100, 999999])).toThrow(
			expect.objectContaining({ code: denied }),
		);
		if (unwiredDomain(handle, "head.read")) {
			expect(() => invoke(100, "session-a", "session-a", [100])).toThrow(
				expect.objectContaining({ code: "UNSUPPORTED" }),
			);
		}
	},
);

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

describe("a legacy API key's stored row outside an organization", () => {
	test.each([
		'{"agent":"agent-a","user":5}',
		'{"agent":"agent-a","user":{"id":"u1"}}',
		'{"agent":"agent-a","project":5}',
		'{"agent":["agent-a"],"user":"u1"}',
		"[]",
		"not json",
	])("scope %s does not refuse the key", (scope) => {
		const { db, handle, exec } = workspace(false);
		exec("UPDATE api_keys SET scope_json=? WHERE id='k-legacy'", scope);
		const principal = legacy("k-legacy", { boundAgentId: "agent-a" });
		expect(code(() => writeAs(handle, principal, "agent-a"))).toBe("ok");
		expect(code(() => read(db, own(principal, "agent-a")))).toBe("ok");
		expect(code(() => writeAs(handle, principal, "agent-b"))).toBe("agent_binding_conflict");
	});
	test("an omitted agent claim narrows to the stored agent", () => {
		const { db, handle, exec } = workspace(false);
		exec("UPDATE api_keys SET agent_id='agent-a' WHERE id='k-legacy'");
		expect(code(() => writeAs(handle, legacy("k-legacy"), "agent-a"))).toBe("ok");
		expect(code(() => read(db, own(legacy("k-legacy"), "agent-a")))).toBe("ok");
		expect(code(() => writeAs(handle, legacy("k-legacy"), "agent-b"))).toBe("agent_binding_conflict");
		expect(code(() => read(db, own(legacy("k-legacy"), "agent-b")))).toBe("agent_binding_conflict");
		expect(code(() => writeAs(handle, legacy("k-legacy", { boundAgentId: "agent-b" }), "agent-b"))).toBe(
			"unauthorized",
		);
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

describe("sessions created from a key are bounded by the stored rows", () => {
	function keySessions() {
		const org = workspace(true);
		org.exec(
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,role,legacy,user_id,agent_id,expires_at,kind,allowed_projects_json,scope_json,permissions_json) VALUES('k-src','k-src','k-src','h',?,'agent',0,'u1','agent-a',NULL,'personal','[\"p1\",\"p2\"]','{}','[\"remember\",\"recall\"]')",
			now,
		);
		const ceiling = (agentId: string | null, projects: readonly string[] | null) =>
			JSON.stringify({ permissions: ["remember", "recall"], agentId, projects, expiresAt: later });
		for (const [id, source, keyCeiling, sessionCeiling] of [
			["s-key", "k-src", ceiling(null, ["p1", "p3"]), null],
			["s-ceiling", null, null, ceiling("team-a", ["p2"])],
		] as const)
			org.exec(
				"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at,source_key_id,source_key_ceiling_json,permission_ceiling_json) VALUES(?,'u1','browser','h',?,NULL,?,?,?)",
				id,
				later,
				source,
				keyCeiling,
				sessionCeiling,
			);
		return org;
	}
	test("omitted claims narrow to the key's agent and the intersected projects", () => {
		const { db, handle } = keySessions();
		const principal = user("u1", "s-key");
		expect(code(() => writeAs(handle, principal, "org-agent"))).toBe("agent_binding_conflict");
		expect(code(() => writeAs(handle, principal, "agent-a"))).toBe("ok");
		expect(code(() => read(db, own(principal, "agent-a", ["p2"])))).toBe("project_not_permitted");
		expect(code(() => read(db, own(principal, "agent-a", ["p3"])))).toBe("project_not_permitted");
		expect(code(() => read(db, own(principal, "agent-a", ["p1"])))).toBe("ok");
	});
	test("a stored session ceiling binds a session without a source key", () => {
		const { db, handle } = keySessions();
		const principal = user("u1", "s-ceiling");
		expect(code(() => writeAs(handle, principal, "agent-a"))).toBe("agent_binding_conflict");
		expect(code(() => read(db, own(principal, "team-a", ["p1"])))).toBe("project_not_permitted");
		expect(code(() => read(db, own(principal, "team-a", ["p2"])))).toBe("ok");
	});
	test("claims that disagree with the stored rows are unauthorized", () => {
		const { db, handle } = keySessions();
		expect(code(() => writeAs(handle, user("u1", "s-key", { boundAgentId: "team-a" }), "team-a"))).toBe("unauthorized");
		expect(code(() => read(db, own(user("u1", "s-key", { allowedProjects: ["p2"] }), "agent-a")))).toBe("unauthorized");
		expect(code(() => read(db, own(user("u1", "s-key", { sourceKeyId: "k-ub" }), "agent-a")))).toBe("unauthorized");
		expect(code(() => read(db, own(user("u1", "s1", { sourceKeyId: "k-src" }), "agent-a")))).toBe("unauthorized");
	});
	test("a revoked source key revokes its sessions", () => {
		const { db, exec } = keySessions();
		exec("UPDATE api_keys SET revoked_at=? WHERE id='k-src'", now);
		expect(code(() => read(db, own(user("u1", "s-key"), "agent-a")))).toBe("unauthorized");
	});
});

describe("permissions are narrowed by every stored row that limits them", () => {
	let request = 0;
	function importDoc(handle: CoreHandle, principal: IsolationPrincipal, agentId: string) {
		return isolationCall(handle, "classification.import", {
			op: "import-document",
			requestId: `perm-${request++}`,
			now,
			principal,
			jobId: "job-a",
			agentId,
			sourceId: `src-${request}`,
			duplicateSourceId: null,
			classificationId: null,
		});
	}
	function rebuild(handle: CoreHandle, principal: IsolationPrincipal) {
		return isolationCall(handle, "fts.partition", {
			requestId: `fts-${request++}`,
			now,
			principal,
			action: "rebuild",
			base: "memories_fts",
			budget: { maxRows: 2, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
		});
	}
	function limited() {
		const org = workspace(true);
		for (const [id, source, keyCeiling, sessionCeiling] of [
			["s-recall-key", "k-recall", ["recall", "remember"], null],
			["s-recall-ceiling", null, null, ["recall"]],
		] as const)
			org.exec(
				"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at,source_key_id,source_key_ceiling_json,permission_ceiling_json) VALUES(?,'u1','browser','h',?,NULL,?,?,?)",
				id,
				later,
				source,
				keyCeiling && JSON.stringify({ permissions: keyCeiling, agentId: null, projects: null, expiresAt: later }),
				sessionCeiling && JSON.stringify({ permissions: sessionCeiling, agentId: null, projects: null }),
			);
		return org;
	}
	const everything: UserPrincipal["permissions"] = [
		"remember",
		"recall",
		"modify",
		"forget",
		"recover",
		"documents",
		"admin",
		"classify",
		"audit",
	];
	test("a connector key is bounded by its stored permissions and the member role", () => {
		const { handle, exec } = limited();
		const forged = keyUser("boss", "k-connector", { role: "admin", compliance: true, permissions: everything });
		const create = () =>
			isolationCall(handle, "classification.mutate", {
				op: "create",
				requestId: `create-${request++}`,
				now,
				principal: forged,
				name: `C${request}`,
				color: null,
				description: null,
				audience: [],
				appliers: [],
			});
		expect(code(create)).toBe("permission");
		exec("UPDATE api_keys SET permissions_json=? WHERE id='k-connector'", JSON.stringify(everything));
		expect(code(() => rebuild(handle, forged))).toBe("permission");
		expect(code(() => rebuild(handle, user("boss", "s-boss", { role: "admin", permissions: everything })))).toBe(
			"unauthorized",
		);
	});
	test("a personal key's stored permissions bound the principal", () => {
		const { handle } = limited();
		expect(code(() => importDoc(handle, keyUser("u1", "k-recall"), "agent-a"))).toBe("permission");
		expect(code(() => importDoc(handle, keyUser("u1", "k-session", { sessionId: "s1" }), "agent-a"))).toBe("ok");
	});
	test("a session's key ceiling and stored permission ceiling bound the principal", () => {
		const { handle } = limited();
		expect(code(() => importDoc(handle, user("u1", "s-recall-key"), "agent-a"))).toBe("permission");
		expect(code(() => importDoc(handle, user("u1", "s-recall-ceiling"), "agent-a"))).toBe("permission");
		expect(code(() => importDoc(handle, user("u1", "s1"), "agent-a"))).toBe("ok");
	});
	test("unreadable stored permissions fail closed", () => {
		const { handle, exec } = limited();
		exec("UPDATE api_keys SET permissions_json='[\"recall\",\"root\"]' WHERE id='k-session'");
		expect(code(() => importDoc(handle, keyUser("u1", "k-session", { sessionId: "s1" }), "agent-a"))).toBe(
			"unauthorized",
		);
	});
	for (const [claimed, stored, outcome] of [
		[true, '["recall"]', "permission"],
		[false, '["recall"]', "permission"],
		[true, '["recall","root"]', "permission"],
		[true, '["remember"]', "ok"],
		[true, "[]", "ok"],
		[true, '["root"]', "ok"],
		[true, '{"remember":true}', "ok"],
		[true, "not json", "ok"],
	] as const)
		test(`a legacy key with stored permissions ${stored} is bounded as the key verifier bounds it (claimed: ${claimed})`, () => {
			const { handle, exec } = workspace(claimed);
			exec("UPDATE api_keys SET permissions_json=? WHERE id='k-admin'", stored);
			expect(code(() => importDoc(handle, legacy("k-admin", { boundAgentId: "agent-a" }), "agent-a"))).toBe(outcome);
		});
});

describe("stored session ceilings parse strictly", () => {
	function ceilingSession(ceiling: unknown) {
		const org = workspace(true);
		org.exec(
			"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at,permission_ceiling_json) VALUES('s-c','u1','browser','h',?,NULL,?)",
			later,
			JSON.stringify(ceiling),
		);
		return code(() => read(org.db, own(user("u1", "s-c"), "agent-a")));
	}
	const valid = { permissions: ["recall"], agentId: "agent-a", projects: null };
	test("a well-formed ceiling is accepted", () => {
		expect(ceilingSession(valid)).toBe("ok");
	});
	for (const [name, ceiling] of [
		["a misspelt field", { agentID: "agent-b" }],
		["an unknown field", { ...valid, role: "admin" }],
		["a missing permissions list", { agentId: "agent-a", projects: null }],
		["a missing agent binding", { permissions: ["recall"], projects: null }],
		["a missing project list", { permissions: ["recall"], agentId: null }],
		["an unknown permission", { ...valid, permissions: ["root"] }],
		["an empty agent id", { ...valid, agentId: "" }],
		["an empty project", { ...valid, projects: [""] }],
		["an invalid expiry", { ...valid, expiresAt: "soon" }],
	] as const)
		test(`${name} is unauthorized`, () => {
			expect(ceilingSession(ceiling)).toBe("unauthorized");
		});
});

describe("stored session limits are one native implementation", () => {
	function limitsOf(db: Db, sessionId: string) {
		return coreCall(db, "isolation.session_limits", { sessionId, now });
	}
	function keyed() {
		const org = workspace(true);
		org.exec("INSERT INTO devices(id,user_id,name,created_at) VALUES('d1','u1','laptop',?)", now);
		org.exec(
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,role,legacy,user_id,agent_id,expires_at,kind,allowed_projects_json,scope_json,permissions_json,device_id,parent_key_id) VALUES('k-parent','k-parent','k-parent','h',?,'agent',0,'u1',NULL,?,'personal',NULL,'{}','[\"remember\",\"recall\"]',NULL,NULL),('k-child','k-child','k-child','h',?,'agent',0,'u1','agent-a',?,'personal','[\"p1\",\"p2\"]','{\"project\":\"p2\"}','[\"recall\"]','d1','k-parent')",
			now,
			later,
			now,
			"2027-03-01T00:00:00.000Z",
		);
		org.exec(
			"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at,source_key_id,source_key_ceiling_json) VALUES('s-child','u1','browser','h',?,NULL,'k-child',?)",
			later,
			JSON.stringify({ permissions: ["recall", "remember"], agentId: null, projects: ["p2", "p3"], expiresAt: later }),
		);
		return org;
	}
	test("a key-bound session intersects the ceiling, key, scope and expiry", () => {
		const { db } = keyed();
		expect(limitsOf(db, "s-child")).toEqual({
			limits: {
				sourceKeyId: "k-child",
				permissions: ["recall"],
				agentId: "agent-a",
				projects: ["p2"],
				expiresAt: "2027-03-01T00:00:00.000Z",
				validUntil: "2027-03-01T00:00:00.000Z",
			},
		});
		expect(limitsOf(db, "s1")).toEqual({ limits: null });
		db.prepare("UPDATE api_keys SET expires_at='2027-02-01T00:00:00.000Z' WHERE id='k-parent'").run();
		expect(limitsOf(db, "s-child")).toMatchObject({
			limits: { expiresAt: "2027-03-01T00:00:00.000Z", validUntil: "2027-02-01T00:00:00.000Z" },
		});
	});
	for (const [name, change, denied] of [
		["a revoked source key", "UPDATE api_keys SET revoked_at='2026-01-01' WHERE id='k-child'", "revoked"],
		[
			"an expired source key",
			"UPDATE api_keys SET expires_at='2026-02-01T00:00:00.000Z' WHERE id='k-child'",
			"expired",
		],
		["a revoked key device", "UPDATE devices SET revoked_at='2026-01-01' WHERE id='d1'", "device_revoked"],
		["a revoked parent key", "UPDATE api_keys SET revoked_at='2026-01-01' WHERE id='k-parent'", "invalid_credential"],
		[
			"an expired parent key",
			"UPDATE api_keys SET expires_at='2026-02-01T00:00:00.000Z' WHERE id='k-parent'",
			"invalid_credential",
		],
		["a connector source key", "UPDATE api_keys SET kind='connector' WHERE id='k-child'", "invalid_credential"],
		[
			"a key scope agent mismatch",
			"UPDATE api_keys SET scope_json='{\"agent\":\"agent-b\"}' WHERE id='k-child'",
			"invalid_credential",
		],
		[
			"a ceiling bound to another agent",
			"UPDATE auth_sessions SET source_key_ceiling_json=json_set(source_key_ceiling_json,'$.agentId','agent-b') WHERE id='s-child'",
			"agent_binding_conflict",
		],
		["a missing session", "UPDATE auth_sessions SET id='gone' WHERE id='s-child'", "invalid_credential"],
	] as const)
		test(`${name} is denied as ${denied}`, () => {
			const { db, exec } = keyed();
			exec(change);
			expect(limitsOf(db, "s-child")).toEqual({ denied });
		});
});

describe("B1: an apply job is re-authorized when it starts", () => {
	const applier = user("u1", "s1", {
		permissions: ["remember", "recall", "modify", "forget", "recover", "documents", "classify"],
	});
	let request = 0;
	function mutate(handle: CoreHandle, principal: IsolationPrincipal, body: Record<string, unknown>) {
		return isolationCall(handle, "classification.mutate", { requestId: `b1-${request++}`, now, principal, ...body });
	}
	function enqueued(revoke: (exec: (sql: string, ...args: Arg[]) => unknown) => void) {
		const { handle, db, exec } = workspace(true);
		db.exec("DROP TABLE IF EXISTS vec_embeddings; DROP TABLE IF EXISTS vec_embeddings_staging");
		exec(
			"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,importance,pinned) VALUES('m-a1','alpha','agent-a','global','fact',?,?,0.5,0)",
			now,
			now,
		);
		exec("INSERT INTO classification_appliers VALUES('cls_g1','user','u1')");
		const enqueue = mutate(handle, applier, {
			op: "enqueue",
			id: "cls_g1",
			target: { kind: "memory", agentId: "agent-a", id: "m-a1" },
			remove: false,
		});
		const jobId = String(Reflect.get(Reflect.get(Object(enqueue), "result") ?? {}, "jobId"));
		revoke(exec);
		const job = { kind: "systemJob", jobId, agentId: "agent-a" } as const;
		let execute = "ok";
		for (let turn = 0; turn < 20 && execute === "ok"; turn++) {
			execute = code(() => mutate(handle, job, { op: "execute", jobId }));
			if (db.prepare("SELECT 1 FROM org_jobs WHERE id=? AND status='complete'").get(jobId)) break;
		}
		if (execute !== "ok") mutate(handle, job, { op: "record-error", jobId, error: execute });
		const state = (sql: string) => db.prepare(sql).get(jobId);
		return {
			execute,
			job: state("SELECT status FROM org_jobs WHERE id=?"),
			assignments: db.prepare("SELECT * FROM classification_assignments WHERE target_id='m-a1'").all(),
			memory: db.prepare("SELECT compartment_id FROM memories WHERE id='m-a1'").get(),
		};
	}
	test("an unchanged applier still applies", () => {
		const result = enqueued(() => {});
		expect(result.execute).toBe("ok");
		expect(result.assignments).toHaveLength(1);
	});
	test("an author who left the organization still narrows", () => {
		const result = enqueued((exec) => exec("UPDATE users SET status='deactivated' WHERE id='u1'"));
		expect(result.execute).toBe("ok");
		expect(result.assignments).toHaveLength(1);
	});
	test("an author who left and lost the agent fails the job", () => {
		const result = enqueued((exec) => {
			exec("UPDATE users SET status='deactivated' WHERE id='u1'");
			exec("UPDATE agents SET owner_user_id='u2' WHERE id='agent-a'");
		});
		expect(result.execute).toBe("not_found");
		expect(result.job).toEqual({ status: "failed" });
		expect(result.assignments).toEqual([]);
	});
	function complianceApply(revoke: (exec: (sql: string, ...args: Arg[]) => unknown) => void) {
		const { handle, db, exec } = workspace(true);
		db.exec("DROP TABLE IF EXISTS vec_embeddings; DROP TABLE IF EXISTS vec_embeddings_staging");
		exec(
			"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,importance,pinned) VALUES('m-b1','beta','agent-b','global','fact',?,?,0.5,0)",
			now,
			now,
		);
		exec("INSERT INTO classification_appliers VALUES('cls_g1','user','u1')");
		const boss = user("boss", "s-boss", {
			role: "admin",
			compliance: true,
			permissions: ["remember", "recall", "modify", "forget", "recover", "documents", "admin", "classify", "audit"],
		});
		const enqueue = mutate(handle, boss, {
			op: "enqueue",
			id: "cls_g1",
			target: { kind: "memory", agentId: "agent-b", id: "m-b1" },
			remove: false,
		});
		const jobId = String(Reflect.get(Reflect.get(Object(enqueue), "result") ?? {}, "jobId"));
		revoke(exec);
		const job = { kind: "systemJob", jobId, agentId: "agent-b" } as const;
		let execute = "ok";
		for (let turn = 0; turn < 20 && execute === "ok"; turn++) {
			execute = code(() => mutate(handle, job, { op: "execute", jobId }));
			if (db.prepare("SELECT 1 FROM org_jobs WHERE id=? AND status='complete'").get(jobId)) break;
		}
		if (execute !== "ok") mutate(handle, job, { op: "record-error", jobId, error: execute });
		return {
			execute,
			job: db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId),
			assignments: db.prepare("SELECT applied_by FROM classification_assignments WHERE target_id='m-b1'").all(),
		};
	}
	test("a compliance author who lost compliance falls back to the applier and ownership checks", () => {
		const result = complianceApply((exec) => exec("UPDATE users SET compliance=0, role='member' WHERE id='boss'"));
		expect(result.execute).toBe("not_found");
		expect(result.job).toEqual({ status: "failed" });
		expect(result.assignments).toEqual([]);
	});
	test("a deactivated compliance author still applies", () => {
		const result = complianceApply((exec) => exec("UPDATE users SET status='deactivated' WHERE id='boss'"));
		expect(result.execute).toBe("ok");
		expect(result.job).toEqual({ status: "complete" });
		expect(result.assignments).toEqual([{ applied_by: "boss" }]);
	});
	for (const [name, revoke, error] of [
		[
			"a removed applier",
			(exec: (sql: string, ...args: Arg[]) => unknown) => {
				exec("DELETE FROM classification_appliers WHERE classification_id='cls_g1'");
				exec("INSERT INTO classification_appliers VALUES('cls_g1','user','u2')");
			},
			"permission",
		],
		[
			"a changed agent owner",
			(exec: (sql: string, ...args: Arg[]) => unknown) =>
				exec("UPDATE agents SET owner_user_id='u2' WHERE id='agent-a'"),
			"not_found",
		],
	] as const)
		test(`${name} fails the job without applying`, () => {
			const result = enqueued(revoke);
			expect(result.execute).toBe(error);
			expect(result.job).toEqual({ status: "failed" });
			expect(result.assignments).toEqual([]);
			expect(result.memory).toEqual({ compartment_id: null });
		});
});
