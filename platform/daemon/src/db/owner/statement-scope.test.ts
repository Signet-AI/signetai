import { describe, expect, test } from "bun:test";
import { openConnection, runMigrations, type ReaderInput } from "@signet/core-binding";
import { expandScopeSlots, scopeSlotSql } from "./statement-scope";

const now = "2026-12-19T12:00:00.000Z";

function fixture() {
	const db = openConnection(":memory:", { networkFilesystem: false, now });
	runMigrations(db);
	db.prepare("INSERT INTO agents(id, name, created_at, updated_at) VALUES ('agent-a','a',?,?),('agent-b','b',?,?)").run(
		now,
		now,
		now,
		now,
	);
	const insert = db.prepare(
		"INSERT INTO memories(id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES (?, ?, 'fact', ?, 'private', ?, ?, 'test')",
	);
	insert.run("a-1", "alpha ? one", "agent-a", now, now);
	insert.run("b-1", "alpha ? two", "agent-b", now, now);
	return db;
}

function own(agentId: string): ReaderInput {
	return { principal: { kind: "local" }, requestedReach: { kind: "own", agentId }, projects: null };
}

function read(db: ReturnType<typeof fixture>, reader: ReaderInput): readonly unknown[] {
	const slot = scopeSlotSql({ reader, alias: "m", kind: "memory" });
	const statement = expandScopeSlots(
		db,
		`SELECT m.id FROM memories m WHERE m.content LIKE '%?%' AND m.type = ?${slot} AND m.created_at = ? ORDER BY m.id`,
		["fact", now],
	);
	return db
		.prepare(statement.sql)
		.all(...statement.params)
		.map((row) => (typeof row === "object" && row !== null && "id" in row ? row.id : null));
}

describe("statement scope slots", () => {
	test("a slot expands to the native reader predicate with its parameters in place", () => {
		const db = fixture();
		try {
			expect(read(db, own("agent-a"))).toEqual(["a-1"]);
			expect(read(db, own("agent-b"))).toEqual(["b-1"]);
		} finally {
			db.close();
		}
	});

	test("a reader without an agent or principal is denied instead of widening", () => {
		const db = fixture();
		try {
			expect(() => read(db, own(""))).toThrow();
			expect(() =>
				read(db, {
					principal: {
						kind: "user",
						userId: "ghost",
						credential: { kind: "session", id: "missing" },
						role: "member",
						permissions: ["recall"],
						compliance: false,
						sessionId: "missing",
						sourceKeyId: null,
						boundAgentId: null,
						allowedProjects: null,
					},
					requestedReach: { kind: "own", agentId: "agent-a" },
					projects: null,
				}),
			).toThrow();
			expect(() =>
				read(db, {
					principal: {
						kind: "legacy",
						credential: { kind: "token", id: "bound" },
						role: "member",
						permissions: ["recall"],
						boundAgentId: "agent-a",
						allowedProjects: null,
					},
					requestedReach: { kind: "own", agentId: "agent-b" },
					projects: null,
				}),
			).toThrow("agent_binding_conflict");
		} finally {
			db.close();
		}
	});

	test("statements without slots are unchanged", () => {
		const db = fixture();
		try {
			expect(expandScopeSlots(db, "SELECT ?", [1])).toEqual({ sql: "SELECT ?", params: [1] });
		} finally {
			db.close();
		}
	});
});
