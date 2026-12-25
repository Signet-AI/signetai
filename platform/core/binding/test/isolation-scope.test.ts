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
const root = mkdtempSync(join(tmpdir(), "isolation-scope-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Db = ReturnType<CoreHandle["connection"]>;

function workspace(options: { readonly claimed: boolean }): { readonly handle: CoreHandle; readonly db: Db } {
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	const db = handle.connection();
	const exec = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
	if (options.claimed)
		exec(
			"UPDATE organization SET claimed_at=?,organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1",
			now,
		);
	for (const [id, role, compliance, status] of [
		["u1", "member", 0, "active"],
		["u2", "member", 0, "active"],
		["boss", "admin", 1, "active"],
		["gone", "member", 0, "deactivated"],
	] as const)
		exec(
			"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES(?,?,?,?,?,?)",
			id,
			id,
			id,
			role,
			compliance,
			status,
		);
	exec("INSERT INTO groups(id,name) VALUES('g1','g1'),('g2','g2')");
	exec("INSERT INTO group_members(group_id,user_id,role) VALUES('g1','u1','member'),('g2','u2','member')");
	for (const [id, kind, owner, group, archived, policy, policyGroup] of [
		["agent-a", "personal", "u1", null, null, "isolated", null],
		["agent-b", "personal", "u2", null, null, "shared", null],
		["team-a", "team", null, "g1", null, "group", "crew"],
		["org-agent", "organization", null, null, null, "isolated", null],
		["old", "personal", "u1", null, now, "isolated", null],
		["legacy-a", "legacy", null, null, null, "isolated", null],
	] as const)
		exec(
			"INSERT OR REPLACE INTO agents(id,name,read_policy,policy_group,created_at,updated_at,kind,owner_user_id,owner_group_id,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
			id,
			id,
			policy,
			policyGroup,
			now,
			now,
			kind,
			owner,
			group,
			archived,
		);
	for (const [id, user, revoked] of [
		["s1", "u1", null],
		["s2", "u2", null],
		["s-boss", "boss", null],
		["s-revoked", "u1", now],
		["s-gone", "gone", null],
	] as const)
		exec(
			"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,revoked_at) VALUES(?,?,'browser','h',?,?)",
			id,
			user,
			later,
			revoked,
		);
	for (const [id, legacy, user, agent, revoked] of [
		["k-legacy", 1, null, null, null],
		["k-modern", 0, null, null, null],
		["k-bound", 1, null, "agent-a", null],
		["k-revoked", 1, null, null, now],
		["k-user", 0, "u1", null, null],
	] as const)
		exec(
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,legacy,user_id,agent_id,revoked_at) VALUES(?,?,?,'h',?,?,?,?,?)",
			id,
			id,
			id,
			now,
			legacy,
			user,
			agent,
			revoked,
		);
	exec(
		"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,role,legacy) VALUES('k-admin','k-admin','k-admin','h',?,'admin',1)",
		now,
	);
	exec("INSERT INTO classifications(id,name,created_at) VALUES('cls_l1','L1',?),('cls_l2','L2',?)", now, now);
	exec(
		"INSERT INTO classification_audience VALUES('cls_l1','group','g1'),('cls_l2','user','u2'),('cls_l1','user','boss')",
	);
	exec("INSERT INTO compartments(key,created_at) VALUES('cls_l1',?),('cls_l2',?)", now, now);
	exec("INSERT INTO compartment_members SELECT id,key FROM compartments WHERE key IN ('cls_l1','cls_l2')");
	exec("INSERT INTO classification_assignments VALUES('session','s-secret','agent-a','cls_l2','boss',?)", now);
	exec("INSERT INTO classification_assignments VALUES('session','s-org','org-agent','cls_l1','boss',?)", now);
	exec("INSERT INTO classification_assignments VALUES('agent','team-a','team-a','cls_l1','boss',?)", now);
	return { handle, db };
}

type UserPrincipal = Extract<IsolationPrincipal, { readonly kind: "user" }>;
type LegacyPrincipal = Extract<IsolationPrincipal, { readonly kind: "legacy" }>;

function user(userId: string, session: string, extra: Partial<UserPrincipal> = {}): UserPrincipal {
	return {
		kind: "user",
		userId,
		credential: { kind: "session", id: session },
		role: userId === "boss" ? "admin" : "member",
		permissions: ["remember", "recall", "modify", "forget", "recover", "documents"],
		compliance: false,
		sessionId: session,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
		...extra,
	};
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

const local: IsolationPrincipal = { kind: "local" };

function code(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		return typeof error === "object" && error !== null ? String(Reflect.get(error, "code")) : String(error);
	}
	return undefined;
}

interface Scope {
	readonly reach: unknown;
	readonly compartments: "all" | readonly unknown[];
	readonly projects: readonly unknown[] | null;
	readonly inFlightUserId: unknown;
}
interface Predicate {
	readonly sql: string;
	readonly params: readonly unknown[];
}
function resolve(db: Db, input: Omit<ReaderInput, "now">): Scope {
	const reader: ReaderInput = { ...input, now };
	const { sql, params } = scopePredicate(db, { reader, alias: "m", kind: "memory" });
	const values = [...params];
	const take = (count: number) => values.splice(0, count);
	const listed = (pattern: RegExp) => {
		const match = pattern.exec(sql);
		return match === null ? null : take((match[1] ?? "").split("?").length - 1);
	};
	const reach = sql.startsWith(" AND m.agent_id IN (SELECT id FROM agents WHERE archived_at IS NULL)")
		? { kind: "all" }
		: sql.startsWith(" AND m.agent_id = ?")
			? { kind: "own", agentId: take(1)[0] }
			: sql.startsWith(" AND (m.visibility = 'global' OR m.agent_id = ?)")
				? { kind: "shared", agentId: take(1)[0] }
				: (([group, agentId]) => ({ kind: "group", agentId, group }))(take(2));
	const compartments =
		listed(/m\.compartment_id IN \(([?,]+)\)/) ?? (sql.includes("m.compartment_id IS NULL") ? [] : "all");
	const projects = listed(/m\.project IN \(([?,]+)\)/) ?? (sql.includes(" AND 0") ? [] : null);
	return { reach, compartments, projects, inFlightUserId: sql.includes("json_each(") ? take(1)[0] : null };
}
function scopePredicate(
	db: Db,
	{ reader, ...slot }: { readonly reader: ReaderInput; readonly alias: string; readonly kind: string },
): Predicate {
	const [predicate] = coreCall<Predicate[]>(db, "read_scope.scope_predicates", { reader, slots: [slot] });
	if (predicate === undefined) throw new Error("scope_predicates returned no predicate");
	return predicate;
}
function own(principal: IsolationPrincipal, agentId: string, projects: readonly string[] | null = null): ReaderInput {
	return {
		principal,
		requestedReach: { kind: "own", agentId },
		projects: projects === null ? null : [...projects],
		now,
	};
}
function writeAs(handle: CoreHandle, principal: IsolationPrincipal, agentId: string, sessionKey?: string) {
	return isolationCall(handle, "scope.resolveWrite", {
		principal,
		agentId,
		destinations: sessionKey === undefined ? [] : [{ sessionKey }],
		now,
	});
}

describe("U: native core never picks an agent", () => {
	test("scope.resolveWrite without an agent id is agent_required", () => {
		const { handle } = workspace({ claimed: false });
		expect(code(() => writeAs(handle, local, ""))).toBe("agent_required");
	});
	test("reader without an agent id is agent_required", () => {
		const { db } = workspace({ claimed: false });
		expect(code(() => resolve(db, own(local, "")))).toBe("agent_required");
	});
	test("scope predicate without an agent id is agent_required", () => {
		const { db } = workspace({ claimed: false });
		expect(code(() => scopePredicate(db, { reader: own(local, ""), alias: "m", kind: "memory" }))).toBe(
			"agent_required",
		);
	});
	test("admit write without an agent id is agent_required", () => {
		const { db } = workspace({ claimed: false });
		expect(code(() => coreCall(db, "isolation.admit_write", { principal: local, input: { agentId: "" }, now }))).toBe(
			"agent_required",
		);
	});
	test("missing or malformed principal is rejected before any work", () => {
		const { handle } = workspace({ claimed: false });
		expect(
			code(() =>
				Reflect.apply(isolationCall, undefined, [
					handle,
					"scope.resolveWrite",
					{ agentId: "agent-a", destinations: [], now },
				]),
			),
		).toBe("INVALID_REQUEST");
		expect(
			code(() =>
				Reflect.apply(isolationCall, undefined, [
					handle,
					"scope.resolveWrite",
					{ principal: { kind: "anonymous" }, agentId: "agent-a", destinations: [], now },
				]),
			),
		).toBe("INVALID_REQUEST");
	});
});

describe("A: agent-only", () => {
	test("a user writes only agents it can act as", () => {
		const { handle } = workspace({ claimed: true });
		expect(writeAs(handle, user("u1", "s1"), "agent-a")).toEqual({ agentId: "agent-a", compartmentId: null });
		expect(code(() => writeAs(handle, user("u1", "s1"), "agent-b"))).toBe("agent_not_permitted");
		expect(writeAs(handle, user("u1", "s1"), "org-agent").agentId).toBe("org-agent");
		expect(code(() => writeAs(handle, user("u2", "s2"), "team-a"))).toBe("agent_not_permitted");
	});
	test("archived and unknown agents are denied", () => {
		const { handle } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, user("u1", "s1"), "old"))).toBe("agent_not_permitted");
		expect(code(() => writeAs(handle, user("u1", "s1"), "ghost"))).toBe("not_found");
	});
	test("a bound principal cannot target another agent", () => {
		const { handle, db } = workspace({ claimed: true });
		const bound = user("u1", "s1", { boundAgentId: "agent-a" });
		expect(code(() => writeAs(handle, bound, "org-agent"))).toBe("agent_binding_conflict");
		expect(code(() => resolve(db, own(bound, "agent-b")))).toBe("agent_binding_conflict");
		expect(code(() => resolve(db, { principal: bound, requestedReach: { kind: "all" }, projects: null }))).toBe(
			"agent_binding_conflict",
		);
		expect(
			code(() => coreCall(db, "isolation.admit_write", { principal: bound, input: { agentId: "agent-b" }, now })),
		).toBe("agent_binding_conflict");
	});
	test("a principal bound to the organization agent reads its all-agents view", () => {
		const { db } = workspace({ claimed: true });
		const all = { requestedReach: { kind: "all" }, projects: null } as const;
		const bound = resolve(db, { principal: user("u1", "s1", { boundAgentId: "org-agent" }), ...all });
		expect(bound.reach).toEqual({ kind: "all" });
		expect(bound).toEqual(resolve(db, { principal: user("u1", "s1"), ...all }));
	});
	test("a legacy key bound to A cannot write B in local or organization mode", () => {
		for (const claimed of [false, true]) {
			const { handle } = workspace({ claimed });
			const bound = legacy("k-bound", { boundAgentId: "agent-a" });
			expect(code(() => writeAs(handle, bound, "agent-b"))).toBe("agent_binding_conflict");
		}
	});
	test("reading an unknown or archived agent in organization mode is not_found", () => {
		const { db } = workspace({ claimed: true });
		expect(code(() => resolve(db, own(user("u1", "s1"), "ghost")))).toBe("not_found");
		expect(code(() => resolve(db, own(user("u1", "s1"), "old")))).toBe("not_found");
	});
	test("shared and group reach must match stored agent policy", () => {
		const { db } = workspace({ claimed: false });
		const reader = legacy("k-legacy");
		expect(
			resolve(db, { principal: reader, requestedReach: { kind: "shared", agentId: "agent-b" }, projects: null }).reach,
		).toEqual({
			kind: "shared",
			agentId: "agent-b",
		});
		expect(
			code(() =>
				resolve(db, { principal: reader, requestedReach: { kind: "shared", agentId: "agent-a" }, projects: null }),
			),
		).toBe("permission");
		expect(
			code(() =>
				resolve(db, {
					principal: reader,
					requestedReach: { kind: "group", agentId: "team-a", group: "other" },
					projects: null,
				}),
			),
		).toBe("permission");
		expect(
			resolve(db, {
				principal: reader,
				requestedReach: { kind: "group", agentId: "team-a", group: "crew" },
				projects: null,
			}).reach,
		).toEqual({ kind: "group", agentId: "team-a", group: "crew" });
	});
	test("organization mode never widens to shared reach", () => {
		const { db } = workspace({ claimed: true });
		expect(
			code(() =>
				resolve(db, {
					principal: user("u2", "s2"),
					requestedReach: { kind: "shared", agentId: "agent-b" },
					projects: null,
				}),
			),
		).toBe("org_policy");
	});
});

describe("P: principal kinds stay distinct and current", () => {
	test("revoked, expired, deactivated and forged credentials are unauthorized", () => {
		const { handle, db } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, user("u1", "s-revoked"), "agent-a"))).toBe("unauthorized");
		expect(code(() => writeAs(handle, user("gone", "s-gone"), "org-agent"))).toBe("unauthorized");
		expect(code(() => writeAs(handle, user("u1", "s2"), "agent-a"))).toBe("unauthorized");
		expect(code(() => writeAs(handle, user("u1", "missing"), "agent-a"))).toBe("unauthorized");
		expect(code(() => writeAs(handle, legacy("k-revoked"), "org-agent"))).toBe("unauthorized");
		expect(code(() => writeAs(handle, legacy("k-user"), "org-agent"))).toBe("unauthorized");
		db.prepare("UPDATE auth_sessions SET access_expires_at=? WHERE id='s1'").run(now);
		expect(
			code(() =>
				coreCall(db, "isolation.admit_write", { principal: user("u1", "s1"), input: { agentId: "agent-a" }, now }),
			),
		).toBe("unauthorized");
	});
	test("a user principal outside a claimed organization is unauthorized", () => {
		const { handle } = workspace({ claimed: false });
		expect(code(() => writeAs(handle, user("u1", "s1"), "agent-a"))).toBe("unauthorized");
	});
	test("a made-up system job or a job for another agent grants nothing", () => {
		const { handle, db } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, { kind: "systemJob", jobId: "job-x", agentId: "agent-a" }, "agent-a"))).toBe(
			"unauthorized",
		);
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES('job-1','classify','running',?,'boss',?)",
		).run(JSON.stringify({ id: "cls_l1", target: { kind: "agent", id: "agent-a", agentId: "agent-a" } }), now);
		expect(code(() => writeAs(handle, { kind: "systemJob", jobId: "job-1", agentId: "agent-b" }, "agent-b"))).toBe(
			"agent_binding_conflict",
		);
		expect(code(() => writeAs(handle, { kind: "systemJob", jobId: "job-1", agentId: "agent-a" }, "agent-b"))).toBe(
			"agent_binding_conflict",
		);
		expect(writeAs(handle, { kind: "systemJob", jobId: "job-1", agentId: "agent-a" }, "agent-a").agentId).toBe(
			"agent-a",
		);
		db.prepare("UPDATE org_jobs SET status='complete' WHERE id='job-1'").run();
		expect(code(() => writeAs(handle, { kind: "systemJob", jobId: "job-1", agentId: "agent-a" }, "agent-a"))).toBe(
			"unauthorized",
		);
	});
	test("anonymous and host principals cannot write classified destinations", () => {
		const { handle } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, { kind: "hostOperator", uid: 1000, username: "op" }, "team-a"))).toBe(
			"classified_destination",
		);
		expect(code(() => writeAs(handle, legacy("k-legacy"), "org-agent", "s-org"))).toBe("classified_destination");
		expect(code(() => writeAs(handle, legacy("k-legacy", { role: "admin" }), "team-a"))).toBe("agent_not_permitted");
		expect(writeAs(handle, local, "team-a").compartmentId).toEqual(expect.any(Number));
	});
	test("host operator reads only unclassified rows and local reads everything", () => {
		const { db } = workspace({ claimed: true });
		const host = resolve(db, own({ kind: "hostOperator", uid: 1000, username: "op" }, "agent-a"));
		expect(host.compartments).toEqual([]);
		expect(resolve(db, own(local, "agent-a")).compartments).toBe("all");
	});
});

describe("C/O: classification audience is read from the database at operation time", () => {
	test("audience revoked between the early hint and the write denies the write", () => {
		const { handle, db } = workspace({ claimed: true });
		db.prepare("INSERT INTO classification_assignments VALUES('session','s-team','agent-a','cls_l1','boss',?)").run(
			now,
		);
		expect(writeAs(handle, user("u1", "s1"), "agent-a", "s-team").compartmentId).toEqual(expect.any(Number));
		db.prepare("DELETE FROM group_members WHERE user_id='u1' AND group_id='g1'").run();
		expect(
			code(() =>
				coreCall(db, "isolation.admit_write", {
					principal: user("u1", "s1"),
					input: { agentId: "agent-a", sessionKey: "s-team" },
					now,
				}),
			),
		).toBe("classified_destination");
	});
	test("a write into a session classified for another audience is denied", () => {
		const { handle } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, user("u1", "s1"), "agent-a", "s-secret"))).toBe("classified_destination");
		expect(writeAs(handle, user("u1", "s1"), "agent-a", "s-open")).toEqual({
			agentId: "agent-a",
			compartmentId: null,
			sessionKey: "s-open",
		});
	});
	test("audience membership drives readable compartments, not the request", () => {
		const { db } = workspace({ claimed: true });
		const compartment = (key: string) => coreCall<number>(db, "compartments.compartment_for", { ids: [key], now });
		const l1 = compartment("cls_l1");
		const l2 = compartment("cls_l2");
		expect(resolve(db, own(user("u1", "s1"), "agent-a")).compartments).toEqual([l1]);
		expect(resolve(db, own(user("u2", "s2"), "agent-b")).compartments).toEqual([l2]);
		db.prepare("DELETE FROM group_members WHERE user_id='u1' AND group_id='g1'").run();
		expect(resolve(db, own(user("u1", "s1"), "agent-a")).compartments).toEqual([]);
	});
	test("explicit restrictions only narrow", () => {
		const { db } = workspace({ claimed: true });
		const reader = { ...own(user("u1", "s1"), "agent-a"), restrictions: { compartments: [999] } };
		expect(resolve(db, reader).compartments).toEqual([]);
		expect(resolve(db, { ...own(local, "agent-a"), restrictions: { compartments: [7] } }).compartments).toEqual([7]);
	});
	test("pending classification jobs add an in-flight audience check", () => {
		const { db } = workspace({ claimed: true });
		expect(resolve(db, own(user("u1", "s1"), "agent-a")).inFlightUserId).toBeNull();
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES('job-2','classify','pending',?,'boss',?)",
		).run(JSON.stringify({ id: "cls_l2", target: { kind: "session", id: "s-open", agentId: "agent-a" } }), now);
		expect(resolve(db, own(user("u1", "s1"), "agent-a")).inFlightUserId).toBe("u1");
		expect(resolve(db, own(legacy("k-legacy"), "agent-a")).inFlightUserId).toBe("unauthenticated:api_key:k-legacy");
	});
});

describe("E: empty and malformed permissions, projects and legacy empty scope (§11.1)", () => {
	test("null, [] and a list of projects stay distinct and only narrow", () => {
		const { db } = workspace({ claimed: true });
		expect(resolve(db, own(user("u1", "s1"), "agent-a")).projects).toBeNull();
		expect(resolve(db, own(user("u1", "s1"), "agent-a", [])).projects).toEqual([]);
		const scoped = user("u1", "s1", { allowedProjects: ["p1"] });
		expect(resolve(db, own(scoped, "agent-a")).projects).toEqual(["p1"]);
		expect(resolve(db, own(scoped, "agent-a", [])).projects).toEqual([]);
		expect(code(() => resolve(db, own(scoped, "agent-a", ["p2"])))).toBe("project_not_permitted");
		const predicate = scopePredicate(db, {
			reader: own(scoped, "agent-a", []),
			alias: "m",
			kind: "memory",
		});
		expect(predicate.sql).toContain(" AND 0");
	});
	test("legacy empty-scope keys keep base parity per mode", () => {
		const unclaimed = workspace({ claimed: false });
		expect(writeAs(unclaimed.handle, legacy("k-legacy"), "agent-a").agentId).toBe("agent-a");
		expect(writeAs(unclaimed.handle, legacy("k-modern"), "agent-a").agentId).toBe("agent-a");
		const claimed = workspace({ claimed: true });
		expect(writeAs(claimed.handle, legacy("k-legacy"), "org-agent").agentId).toBe("org-agent");
		expect(code(() => writeAs(claimed.handle, legacy("k-modern"), "org-agent"))).toBe("unauthorized");
		claimed.db.prepare("UPDATE organization SET legacy_key_deadline=? WHERE id=1").run("2027-01-01T00:00:00.000Z");
		expect(
			coreCall<readonly string[]>(claimed.db, "isolation.admit_write", {
				principal: legacy("k-legacy"),
				input: { agentId: "org-agent" },
				now,
			}),
		).toEqual([]);
		expect(
			code(() =>
				coreCall(claimed.db, "isolation.admit_write", {
					principal: legacy("k-legacy"),
					input: { agentId: "org-agent" },
					now: later,
				}),
			),
		).toBe("unauthorized");
	});
	test("a legacy non-admin key may not act as an unbound legacy agent in organization mode", () => {
		const { handle } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, legacy("k-legacy"), "legacy-a"))).toBe("agent_not_permitted");
		expect(writeAs(handle, legacy("k-admin", { role: "admin" }), "legacy-a").agentId).toBe("legacy-a");
	});
});

describe("X: conflicting and malformed identifiers", () => {
	test("whitespace, empty and NUL identifiers never become valid principals", () => {
		const { handle } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, user(" u1", "s1"), "agent-a"))).toBe("principal_required");
		expect(code(() => writeAs(handle, user("u1", "s1 "), "agent-a"))).toBe("principal_required");
		expect(code(() => writeAs(handle, user("", "s1"), "agent-a"))).toBe("principal_required");
		expect(code(() => writeAs(handle, legacy("k\u0000legacy"), "org-agent"))).toBe("principal_required");
	});
	test("a trimmed agent id is not reconciled to a valid one", () => {
		const { handle } = workspace({ claimed: true });
		expect(code(() => writeAs(handle, user("u1", "s1"), " agent-a"))).toBe("not_found");
	});
	test("more than 64 write destinations are rejected", () => {
		const { handle } = workspace({ claimed: false });
		expect(
			code(() =>
				isolationCall(handle, "scope.resolveWrite", {
					principal: local,
					agentId: "agent-a",
					destinations: Array.from({ length: 65 }, (_, i) => ({ sessionKey: `s${i}` })),
					now,
				}),
			),
		).toBe("INVALID_REQUEST");
	});
});

describe("W: workspace", () => {
	test("a principal valid in one workspace is unauthorized in another", () => {
		const first = workspace({ claimed: true });
		const second = workspace({ claimed: true });
		second.db.prepare("DELETE FROM auth_sessions WHERE id='s1'").run();
		second.db.prepare("DELETE FROM api_keys WHERE id='k-legacy'").run();
		expect(writeAs(first.handle, user("u1", "s1"), "agent-a").agentId).toBe("agent-a");
		expect(code(() => writeAs(second.handle, user("u1", "s1"), "agent-a"))).toBe("unauthorized");
		expect(writeAs(first.handle, legacy("k-legacy"), "org-agent").agentId).toBe("org-agent");
		expect(code(() => writeAs(second.handle, legacy("k-legacy"), "org-agent"))).toBe("unauthorized");
	});
});

describe("V: authorization runs before replay", () => {
	test("another principal replaying the id conflicts", () => {
		const { handle } = workspace({ claimed: true });
		const project = (principal: IsolationPrincipal) =>
			isolationCall(handle, "index.project", {
				requestId: "r2",
				now,
				principal,
				mode: { kind: "sync", ids: [] },
				store: "embeddings",
				projection: "vec_embeddings",
			});
		expect(project(local).updated).toBe(0);
		expect(code(() => project({ kind: "hostOperator", uid: 1000, username: "op" }))).toBe("REQUEST_ID_CONFLICT");
		expect(code(() => project(user("u1", "s-revoked")))).toBe("unauthorized");
	});
	test("a mutating isolation op authorizes before its receipt lookup", () => {
		const { handle, db } = workspace({ claimed: true });
		db.prepare(
			"INSERT INTO core_request_results(request_id,op,fingerprint,result,epoch,committed_at) VALUES('r3','classification.mutate','stale',x'80',1,?)",
		).run(now);
		const create = (principal: IsolationPrincipal) =>
			isolationCall(handle, "classification.mutate", {
				op: "create",
				requestId: "r3",
				now,
				principal,
				name: "L3",
				color: null,
				description: null,
				audience: [],
				appliers: [],
			});
		expect(code(() => create(user("u1", "s-revoked")))).toBe("unauthorized");
		expect(code(() => create(user("u1", "s1")))).toBe("permission");
		expect(code(() => create(user("boss", "s-boss", { compliance: true, permissions: ["classify", "admin"] })))).toBe(
			"REQUEST_ID_CONFLICT",
		);
	});
	test("a revoked principal is denied instead of its real stored receipt", () => {
		const { handle, db } = workspace({ claimed: true });
		const boss = user("boss", "s-boss", { compliance: true, permissions: ["classify", "admin"] });
		const create = (principal: IsolationPrincipal) =>
			isolationCall(handle, "classification.mutate", {
				op: "create",
				requestId: "r-real",
				now,
				principal,
				name: "Receipt",
				color: null,
				description: null,
				audience: [],
				appliers: [],
			});
		const first = create(boss);
		expect(first.op).toBe("create");
		expect(create(boss)).toEqual(first);
		expect(code(() => create(local))).toBe("REQUEST_ID_CONFLICT");
		db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE id='s-boss'").run(now);
		expect(code(() => create(boss))).toBe("unauthorized");
		expect(db.prepare("SELECT count(*) n FROM classifications WHERE name='Receipt'").get()).toEqual({ n: 1 });
	});
	test("index and FTS maintenance require maintenance authority", () => {
		const { handle } = workspace({ claimed: true });
		const fts = (principal: IsolationPrincipal, requestId: string) =>
			isolationCall(handle, "fts.partition", {
				requestId,
				now,
				principal,
				action: "ensure",
				base: "memories_fts",
				budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 1000, deadlineMs: 1000 },
			});
		expect(code(() => fts(user("u1", "s1"), "f1"))).toBe("permission");
		expect(fts(local, "f2").phase).toEqual(expect.any(String));
		const needsRepair = (principal: IsolationPrincipal) =>
			isolationCall(handle, "index.vectorRepairNeeded", { principal, projection: "vec_embeddings_staging" });
		expect(code(() => needsRepair(user("u1", "s1")))).toBe("unauthorized");
		expect(needsRepair(local)).toBe(false);
	});
	test("classification import requires remember and an actable agent", () => {
		const { handle } = workspace({ claimed: true });
		const doc = (principal: IsolationPrincipal, agentId: string, requestId: string) =>
			isolationCall(handle, "classification.import", {
				op: "import-document",
				requestId,
				now,
				principal,
				jobId: "job-a",
				agentId,
				sourceId: "src",
				duplicateSourceId: null,
				classificationId: null,
			});
		expect(code(() => doc(user("u1", "s1", { permissions: [] }), "agent-a", "i1"))).toBe("permission");
		expect(code(() => doc(user("u1", "s1"), "agent-b", "i2"))).toBe("agent_not_permitted");
		expect(
			code(() => doc(legacy("k-legacy", { role: "readonly", permissions: ["remember"] }), "org-agent", "i3")),
		).toBe("permission");
		expect(code(() => doc(user("u1", "s1"), "agent-a", "i4"))).toBeUndefined();
	});
});

describe("scope predicate", () => {
	test("evidence and derived predicates drop shared reach and project-derived rows", () => {
		const { db } = workspace({ claimed: false });
		const reader: ReaderInput = {
			principal: local,
			requestedReach: { kind: "shared", agentId: "agent-b" },
			projects: null,
			now,
		};
		const memory = scopePredicate(db, {
			reader,
			alias: "m",
			kind: "memory",
		});
		expect(memory.sql).toBe(
			" AND (m.visibility = 'global' OR m.agent_id = ?) AND COALESCE(m.visibility,'global') != 'archived'",
		);
		expect(memory.params).toEqual(["agent-b"]);
		const evidence = scopePredicate(db, {
			reader,
			alias: "t",
			kind: "evidence",
		});
		expect(evidence).toEqual({ sql: " AND t.agent_id = ?", params: ["agent-b"] });
		expect(
			coreCall<Predicate[]>(db, "read_scope.scope_predicates", {
				reader,
				slots: [
					{ alias: "m", kind: "memory" },
					{ alias: "t", kind: "evidence" },
				],
			}),
		).toEqual([memory, evidence]);
		expect(
			scopePredicate(db, {
				reader: { ...reader, projects: ["p"] },
				alias: "t",
				kind: "derived",
			}),
		).toEqual({ sql: " AND 0", params: [] });
	});
});

describe("legacy readers outside an organization", () => {
	test("an unclaimed workspace holds classified rows that legacy readers never see", () => {
		const { handle, db } = workspace({ claimed: false });
		expect(writeAs(handle, local, "team-a").compartmentId).toEqual(expect.any(Number));
		const all = { requestedReach: { kind: "all" }, projects: null } as const;
		expect(resolve(db, { ...all, principal: legacy("k-legacy") }).compartments).toEqual([]);
		expect(resolve(db, { ...all, principal: local, projects: ["p1"] })).toEqual({
			reach: { kind: "all" },
			compartments: "all",
			projects: ["p1"],
			inFlightUserId: null,
		});
	});
});
