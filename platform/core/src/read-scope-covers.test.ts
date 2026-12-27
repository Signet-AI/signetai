import { openConnection, type Connection as Database } from "@signet/core-binding";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AgentReach, type ReadScope, readAudienceCoversSql, readScopeSql } from "./read-scope";

let db: Database;
const labels = ["l1", "l2", "l3"] as const;
const compartments: Readonly<Record<number, readonly string[]>> = { 1: ["l1"], 2: ["l2"], 3: ["l1", "l2"] };

beforeAll(() => {
	db = openConnection(":memory:", {
		networkFilesystem: false,
		repair: true,
		lock: "file",
		now: new Date().toISOString(),
	});
	db.exec(`
		CREATE TABLE agents(id TEXT PRIMARY KEY,archived_at TEXT,policy_group TEXT);
		CREATE TABLE memories(id TEXT PRIMARY KEY,agent_id TEXT,visibility TEXT,project TEXT,compartment_id INTEGER,source_id TEXT,superseded_by TEXT);
		CREATE TABLE compartment_members(compartment_id INTEGER,classification_id TEXT);
		CREATE TABLE org_jobs(id TEXT PRIMARY KEY,kind TEXT,status TEXT,params_json TEXT,started_at TEXT);
		CREATE TABLE classification_assignments(agent_id TEXT,target_kind TEXT,target_id TEXT,classification_id TEXT);
		CREATE TABLE classification_audience(classification_id TEXT,principal_kind TEXT,principal_id TEXT);
		CREATE TABLE group_members(group_id TEXT,user_id TEXT);
		INSERT INTO agents VALUES ('a1',NULL,'g'),('a2',NULL,'g');
	`);
	for (const [id, members] of Object.entries(compartments))
		for (const label of members) db.query("INSERT INTO compartment_members VALUES (?,?)").run(Number(id), label);
	for (let mask = 0; mask < 8; mask++)
		for (const [index, label] of labels.entries())
			if (mask & (1 << index))
				db.query("INSERT INTO classification_audience VALUES (?,'user',?)").run(label, `u${mask}`);
	for (const agent of ["a1", "a2"])
		for (const visibility of ["global", "private", "archived"])
			for (const project of [null, "x"])
				for (const compartment of [null, 1, 3])
					for (const inFlight of [false, true]) {
						const id = `${agent}-${visibility}-${project ?? "none"}-${compartment ?? 0}-${inFlight ? "f" : "s"}`;
						db.query("INSERT INTO memories VALUES (?,?,?,?,?,NULL,NULL)").run(
							id,
							agent,
							visibility,
							project,
							compartment,
						);
						if (inFlight)
							db.query("INSERT INTO org_jobs(id,kind,status,params_json) VALUES (?,'classify','pending',?)").run(
								`job-${id}`,
								JSON.stringify({ id: "l3", target: { kind: "memory", id, agentId: agent } }),
							);
					}
});
afterAll(() => db.close());

function partitionScopes(): ReadScope[] {
	const result: ReadScope[] = [];
	for (const agentId of ["a1", "a2"]) {
		const reach: AgentReach = { kind: "own", agentId };
		for (const compartments of [[], [1], [2], [3]]) result.push({ reach, compartments, projects: null });
		result.push({ reach, compartments: "all", projects: null });
	}
	for (const reach of [{ kind: "all" } as const, { kind: "shared", agentId: "a1" } as const]) {
		result.push({ reach, compartments: "all", projects: null });
		result.push({ reach, compartments: "all", projects: ["x"], inFlightUserId: "u0" });
		for (const compartments of [[1], [3], [1, 2]]) result.push({ reach, compartments, projects: null });
	}
	return result;
}

function scopes(): ReadScope[] {
	const reaches: AgentReach[] = [{ kind: "all" }];
	for (const agentId of ["a1", "a2"])
		reaches.push({ kind: "own", agentId }, { kind: "shared", agentId }, { kind: "group", agentId, group: "g" });
	const result: ReadScope[] = [];
	for (const reach of reaches)
		for (const projects of [null, [], ["x"]])
			for (let mask = 0; mask < 8; mask++) {
				const held = new Set<string>(labels.filter((_, index) => mask & (1 << index)));
				const readable = Object.entries(compartments)
					.filter(([, members]) => members.every((label) => held.has(label)))
					.map(([id]) => Number(id));
				result.push({ organizationMode: true, reach, projects, compartments: readable, inFlightUserId: `u${mask}` });
			}
	return result;
}

test("supersede covering relation equals audience inclusion under the canonical read predicate", () => {
	const ids = db
		.query("SELECT id FROM memories ORDER BY id")
		.all()
		.map((row) => String(Object(row).id));
	const audiences = new Map(ids.map((id) => [id, new Set<number>()]));
	for (const [index, scope] of scopes().entries()) {
		const predicate = readScopeSql("memories", scope);
		for (const row of db.query(`SELECT id FROM memories WHERE 1${predicate.sql}`).all(...predicate.args))
			audiences.get(String(Object(row).id))?.add(index);
	}
	const mismatches: string[] = [];
	let covering = 0;
	for (const row of db
		.query(
			`SELECT p.id AS predecessor,s.id AS superseder,${readAudienceCoversSql("p", "s")} AS covers FROM memories p CROSS JOIN memories s`,
		)
		.all()) {
		const pair = Object(row);
		const narrow = audiences.get(String(pair.predecessor)) ?? new Set<number>();
		const wide = audiences.get(String(pair.superseder)) ?? new Set<number>();
		const included = [...narrow].every((reader) => wide.has(reader));
		if (included) covering++;
		if ((pair.covers === 1) !== included) mismatches.push(`${pair.predecessor} -> ${pair.superseder}`);
	}
	expect(mismatches).toEqual([]);
	expect(covering).toBeGreaterThan(ids.length);
	expect(covering).toBeLessThan(ids.length * ids.length);
});

test("a covered predecessor is never current for any read scope shape that can read it", () => {
	db.exec(
		`CREATE TEMP TABLE linked AS SELECT p.id||'>'||s.id AS id,p.id AS original_id,p.agent_id,p.visibility,p.project,p.compartment_id,p.source_id,s.id AS superseded_by FROM memories p JOIN memories s ON s.id<>p.id AND ${readAudienceCoversSql("p", "s")}`,
	);
	try {
		const shapes = [
			...scopes(),
			...scopes().map(({ inFlightUserId: _ignored, organizationMode: _mode, ...scope }) => scope),
			...partitionScopes(),
		];
		const stale: string[] = [];
		let checked = 0;
		for (const scope of shapes) {
			const cols = { memory: "original_id" };
			const readable = readScopeSql("linked", scope, cols);
			const current = readScopeSql("linked", scope, { ...cols, current: true });
			checked += Number(
				Object(db.query(`SELECT COUNT(*) AS n FROM linked WHERE 1${readable.sql}`).get(...readable.args)).n,
			);
			for (const row of db.query(`SELECT id FROM linked WHERE 1${current.sql}`).all(...current.args))
				stale.push(`${JSON.stringify(scope)} ${String(Object(row).id)}`);
		}
		expect(stale.slice(0, 5)).toEqual([]);
		expect(checked).toBeGreaterThan(0);
	} finally {
		db.exec("DROP TABLE linked");
	}
});
