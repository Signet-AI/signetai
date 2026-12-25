import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	coreCall,
	open,
	openConnection,
	type CoreHandle,
	type IsolationPrincipal,
	type ReaderInput,
} from "@signet/core-binding";

const now = "2026-12-19T12:00:00.000Z";
const later = "2027-06-01T00:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "scope-cache-"));
const closers: (() => void)[] = [];
let sequence = 0;
afterEach(() => {
	for (const close of closers.splice(0).reverse()) close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Db = ReturnType<CoreHandle["connection"]>;
type Arg = string | number | null;
interface Predicate {
	readonly sql: string;
	readonly params: readonly unknown[];
}

const authorityTables = [
	"agents",
	"api_keys",
	"auth_sessions",
	"classification_assignments",
	"classification_audience",
	"compartment_members",
	"compartments",
	"devices",
	"group_members",
	"org_jobs",
	"organization",
	"users",
] as const;

function workspace() {
	const path = join(root, `case-${sequence++}.db`);
	const handle = open(path, { networkFilesystem: false, now, requireWorkspaceLock: true });
	closers.push(() => handle.close());
	const db = handle.connection();
	const exec = (sql: string, ...args: Arg[]) => db.prepare(sql).run(...args);
	exec(
		"UPDATE organization SET claimed_at=?,organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1",
		now,
	);
	for (const [id, role] of [
		["u1", "member"],
		["u2", "member"],
		["boss", "admin"],
	] as const)
		exec(
			"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES(?,?,?,?,0,'active')",
			id,
			id,
			id,
			role,
		);
	exec("INSERT INTO groups(id,name) VALUES('g1','g1')");
	exec("INSERT INTO group_members(group_id,user_id,role) VALUES('g1','u1','member')");
	for (const [id, owner] of [
		["agent-a", "u1"],
		["agent-b", "u2"],
		["org-agent", null],
	] as const)
		exec(
			"INSERT OR REPLACE INTO agents(id,name,read_policy,created_at,updated_at,kind,owner_user_id) VALUES(?,?,'isolated',?,?,?,?)",
			id,
			id,
			now,
			now,
			owner === null ? "organization" : "personal",
			owner,
		);
	exec(
		"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('s1','u1','browser','h',?),('s2','u2','browser','h',?),('s-short','u1','browser','h','2026-12-19T12:30:00.000Z')",
		later,
		later,
	);
	exec(
		"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,legacy,user_id,expires_at) VALUES('k-user','k-user','k-user','h',?,0,'u1',?)",
		now,
		later,
	);
	exec("INSERT INTO devices(id,user_id,name,created_at) VALUES('d1','u1','laptop',?)", now);
	exec(
		"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,role,legacy,user_id,agent_id,expires_at,kind,scope_json,permissions_json,device_id) VALUES('k-device','k-device','k-device','h',?,'agent',0,'u1','agent-a',?,'personal','{}','[\"recall\"]','d1')",
		now,
		later,
	);
	exec(
		"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at,source_key_id,source_key_ceiling_json) VALUES('s-device','u1','browser','h',?,'k-device',?)",
		later,
		JSON.stringify({ permissions: ["recall"], agentId: null, projects: null, expiresAt: later }),
	);
	exec("INSERT INTO classifications(id,name,created_at) VALUES('cls_l1','L1',?),('cls_l2','L2',?)", now, now);
	exec("INSERT INTO classification_audience VALUES('cls_l1','group','g1'),('cls_l2','user','u2')");
	exec("INSERT INTO compartments(key,created_at) VALUES('cls_l1',?),('cls_l2',?)", now, now);
	exec("INSERT INTO compartment_members SELECT id,key FROM compartments WHERE key IN ('cls_l1','cls_l2')");
	const other = openConnection(path, { networkFilesystem: false, now, lock: "external" });
	closers.push(() => other.close());
	return { path, db, other, exec };
}

function user(session: string, extra: Partial<Extract<IsolationPrincipal, { readonly kind: "user" }>> = {}) {
	return {
		kind: "user",
		userId: "u1",
		credential: { kind: "session", id: session },
		role: "member",
		permissions: ["remember", "recall"],
		compliance: false,
		sessionId: session,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
		...extra,
	} satisfies IsolationPrincipal;
}

function reader(principal: IsolationPrincipal, extra: Partial<ReaderInput> = {}): ReaderInput {
	return { principal, requestedReach: { kind: "own", agentId: "agent-a" }, projects: null, now, ...extra };
}

function predicate(db: object, input: ReaderInput): Predicate {
	const [resolved] = coreCall<Predicate[]>(db, "read_scope.scope_predicates", {
		reader: input,
		slots: [{ alias: "m", kind: "memory" }],
	});
	if (resolved === undefined) throw new Error("scope_predicates returned no predicate");
	return resolved;
}

function outcome(db: object, input: ReaderInput): Predicate | string {
	try {
		return predicate(db, input);
	} catch (error) {
		return typeof error === "object" && error !== null ? String(Reflect.get(error, "code")) : String(error);
	}
}

function version(db: Db): unknown {
	return db.prepare("SELECT version FROM authority_version WHERE id=1").get();
}

const sessionReader = reader(user("s1"));
const changes: readonly (readonly [
	(typeof authorityTables)[number],
	ReaderInput,
	string,
	readonly Arg[],
	string | null,
])[] = [
	["agents", sessionReader, "UPDATE agents SET archived_at=? WHERE id='agent-a'", [now], "not_found"],
	[
		"api_keys",
		reader(user("k-user", { credential: { kind: "api_key", id: "k-user" }, sessionId: null })),
		"UPDATE api_keys SET revoked_at=? WHERE id='k-user'",
		[now],
		"unauthorized",
	],
	["auth_sessions", sessionReader, "UPDATE auth_sessions SET revoked_at=? WHERE id='s1'", [now], "unauthorized"],
	[
		"classification_assignments",
		sessionReader,
		"INSERT INTO classification_assignments VALUES('agent','agent-a','agent-a','cls_l2','boss',?)",
		[now],
		"not_found",
	],
	[
		"classification_audience",
		sessionReader,
		"DELETE FROM classification_audience WHERE classification_id='cls_l1'",
		[],
		null,
	],
	[
		"compartment_members",
		sessionReader,
		"INSERT INTO compartment_members SELECT id,'cls_l2' FROM compartments WHERE key='cls_l1'",
		[],
		null,
	],
	["compartments", sessionReader, "INSERT INTO compartments(key,created_at) VALUES('open',?)", [now], null],
	[
		"devices",
		reader(user("s-device", { sourceKeyId: "k-device" })),
		"UPDATE devices SET revoked_at=? WHERE id='d1'",
		[now],
		"unauthorized",
	],
	["group_members", sessionReader, "DELETE FROM group_members WHERE user_id='u1' AND group_id='g1'", [], null],
	[
		"org_jobs",
		sessionReader,
		"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES('job-1','classify','pending',?,'boss',?)",
		[JSON.stringify({ id: "cls_l2", target: { kind: "session", id: "thread", agentId: "agent-a" } }), now],
		null,
	],
	["organization", sessionReader, "UPDATE organization SET claimed_at=NULL WHERE id=1", [], "unauthorized"],
	["users", sessionReader, "UPDATE users SET status='deactivated' WHERE id='u1'", [], "unauthorized"],
];

describe("authority version cache", () => {
	test("every authority table has version triggers and a change case", () => {
		const { db } = workspace();
		const triggered = db
			.prepare(
				"SELECT DISTINCT tbl_name FROM sqlite_master WHERE type='trigger' AND name GLOB 'authority_version_*' ORDER BY tbl_name",
			)
			.all()
			.map((row) => (typeof row === "object" && row !== null ? Reflect.get(row, "tbl_name") : null));
		expect(triggered).toEqual([...authorityTables]);
		expect(changes.map(([table]) => table)).toEqual([...authorityTables]);
	});

	for (const [table, input, sql, args, denied] of changes)
		test(`a committed ${table} change on another connection is never served from the cache`, () => {
			const { db, other } = workspace();
			const before = predicate(db, input);
			expect(predicate(db, input)).toEqual(before);
			const was = version(db);
			other.prepare(sql).run(...args);
			expect(version(db)).not.toEqual(was);
			const after = outcome(db, input);
			if (denied === null) expect(after).not.toEqual(before);
			else expect(after).toBe(denied);
		});

	test("access tracking and content writes keep the version and the cached entry", () => {
		const { db, other } = workspace();
		const before = predicate(db, sessionReader);
		const was = version(db);
		for (const sql of [
			"UPDATE api_keys SET last_used_at='2026-12-19T12:05:00.000Z'",
			"UPDATE auth_sessions SET last_used_at='2026-12-19T12:05:00.000Z'",
			"UPDATE agents SET updated_at='2026-12-19T12:05:00.000Z'",
			"UPDATE org_jobs SET progress_json='{}'",
			"UPDATE devices SET last_seen_at='2026-12-19T12:05:00.000Z'",
			"UPDATE users SET status='active', role='member' WHERE id='u1'",
			"INSERT INTO memories(id,content,type,agent_id,visibility,created_at,updated_at,updated_by) VALUES('m1','alpha','fact','agent-a','private','2026','2026','test')",
			"UPDATE memories SET access_count=access_count+1,last_accessed='2026-12-19T12:05:00.000Z'",
		])
			other.exec(sql);
		expect(version(db)).toEqual(was);
		const schema = other.prepare("PRAGMA schema_version").get();
		const cookie = typeof schema === "object" && schema !== null ? Reflect.get(schema, "schema_version") : null;
		other.exec("DROP TRIGGER authority_version_agents_update");
		other.exec(`PRAGMA schema_version = ${Number(cookie)}`);
		other.prepare("UPDATE agents SET archived_at=? WHERE id='agent-a'").run(now);
		expect(predicate(db, sessionReader)).toEqual(before);
		expect(predicate(other, sessionReader)).toEqual(before);
	});

	test("an in-flight job on a repaired org_jobs table moves the cached scope", () => {
		const { db, other } = workspace();
		other.exec("DROP TABLE org_jobs");
		other.migrate({ now });
		const before = predicate(db, sessionReader);
		const was = version(db);
		other
			.prepare(
				"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES('job-1','classify','pending',?,'boss',?)",
			)
			.run(JSON.stringify({ id: "cls_l2", target: { kind: "session", id: "thread", agentId: "agent-a" } }), now);
		expect(version(db)).not.toEqual(was);
		expect(predicate(db, sessionReader)).not.toEqual(before);
	});

	for (const [label, replacement] of [
		["a missing authority trigger", null],
		[
			"an authority trigger with another body",
			"CREATE TRIGGER authority_version_group_members_delete AFTER DELETE ON group_members BEGIN SELECT 1; END",
		],
		[
			"an authority trigger on another table",
			"CREATE TRIGGER authority_version_group_members_delete AFTER DELETE ON groups BEGIN UPDATE authority_version SET version = random() WHERE id = 1; END",
		],
	] as const)
		test(`${label} disables the cache`, () => {
			const { db, other } = workspace();
			other.exec("DROP TRIGGER authority_version_group_members_delete");
			if (replacement !== null) other.exec(replacement);
			const before = predicate(db, sessionReader);
			expect(predicate(db, sessionReader)).toEqual(before);
			const was = version(db);
			other.exec("DELETE FROM group_members WHERE user_id='u1' AND group_id='g1'");
			expect(version(db)).toEqual(was);
			expect(predicate(db, sessionReader)).not.toEqual(before);
		});

	test("a cached session refuses at its expiry", () => {
		const { db } = workspace();
		const short = reader(user("s-short"));
		const before = predicate(db, short);
		expect(predicate(db, { ...short, now: "2026-12-19T12:29:59.999Z" })).toEqual(before);
		expect(outcome(db, { ...short, now: "2026-12-19T12:30:00.000Z" })).toBe("unauthorized");
		expect(outcome(db, { ...short, now: "2026-12-19T13:00:00.000Z" })).toBe("unauthorized");
		expect(predicate(db, short)).toEqual(before);
	});

	test("readers that differ in any field never share an entry", () => {
		const { db } = workspace();
		const base = predicate(db, sessionReader);
		for (const input of [
			reader(user("s1"), { projects: ["p1"] }),
			reader(user("s1"), { restrictions: { compartments: [] } }),
			reader(user("s1", { allowedProjects: ["p2"] })),
			reader(user("s1"), { requestedReach: { kind: "all" } }),
		])
			expect(predicate(db, input)).not.toEqual(base);
		expect(predicate(db, sessionReader)).toEqual(base);
	});

	test("a cached reader leaves every wrong-scope outcome as it is on a cold cache", () => {
		const wrong = [
			reader(user("s1"), { requestedReach: { kind: "shared", agentId: "agent-a" } }),
			reader(user("s2")),
			reader(user("s1", { boundAgentId: "agent-b" })),
			reader(user("s1", { userId: "u2" })),
		];
		const cold = workspace();
		const expected = wrong.map((input) => outcome(cold.db, input));
		const warm = workspace();
		predicate(warm.db, sessionReader);
		predicate(warm.db, reader(user("s2", { userId: "u2" }), { requestedReach: { kind: "own", agentId: "agent-b" } }));
		expect(wrong.map((input) => outcome(warm.db, input))).toEqual(expected);
		expect(expected).toEqual(["org_policy", "unauthorized", "agent_binding_conflict", "unauthorized"]);
	});

	test("a transaction that began before an authority commit keeps its own snapshot", () => {
		const { db, other } = workspace();
		const before = predicate(db, sessionReader);
		db.exec("BEGIN");
		try {
			db.prepare("SELECT count(*) FROM users").get();
			other.exec("DELETE FROM group_members WHERE user_id='u1' AND group_id='g1'");
			const after = predicate(other, sessionReader);
			expect(after).not.toEqual(before);
			expect(predicate(db, sessionReader)).toEqual(before);
			expect(predicate(other, sessionReader)).toEqual(after);
		} finally {
			db.exec("COMMIT");
		}
		expect(predicate(db, sessionReader)).not.toEqual(before);
	});
});
