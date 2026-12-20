import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnection, runMigrations, type ReaderInput } from "@signet/core-binding";
import {
	expandScopeSlots,
	nativeScopePredicates,
	type ScopePredicateSource,
	scopeSlotSql,
	withRequestScopePredicates,
} from "./statement-scope";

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
	return { principal: { kind: "local" }, requestedReach: { kind: "own", agentId }, projects: null, now };
}

function read(db: ReturnType<typeof fixture>, reader: ReaderInput, resolve?: ScopePredicateSource): readonly unknown[] {
	const slot = scopeSlotSql({ reader, alias: "m", kind: "memory" });
	const statement = expandScopeSlots(
		db,
		`SELECT m.id FROM memories m WHERE m.content LIKE '%?%' AND m.type = ?${slot} AND m.created_at = ? ORDER BY m.id`,
		["fact", now],
		resolve,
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
					now,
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
					now,
				}),
			).toThrow("agent_binding_conflict");
		} finally {
			db.close();
		}
	});

	test("one owner request resolves each exact slot once per connection snapshot", () => {
		const dir = mkdtempSync(join(tmpdir(), "scope-request-"));
		const path = join(dir, "signet.db");
		const db = openConnection(path, { networkFilesystem: false, now, requireWorkspaceLock: false });
		let writer: ReturnType<typeof openConnection> | undefined;
		try {
			runMigrations(db);
			db.prepare(
				"INSERT INTO agents(id, name, created_at, updated_at) VALUES ('agent-a','a',?,?),('agent-b','b',?,?)",
			).run(now, now, now, now);
			db.prepare(
				"INSERT INTO memories(id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES ('a-1','alpha ? one','fact','agent-a','private',?,?,'test')",
			).run(now, now);
			let resolved = 0;
			const counted: ScopePredicateSource = (connection, reader, slots) => {
				resolved++;
				return nativeScopePredicates(connection, reader, slots);
			};
			read(db, own("agent-a"), counted);
			read(db, own("agent-a"), counted);
			expect(resolved).toBe(2);
			resolved = 0;
			withRequestScopePredicates(() => {
				expect(read(db, own("agent-a"), counted)).toEqual(["a-1"]);
				expect(read(db, own("agent-a"), counted)).toEqual(["a-1"]);
				expect(resolved).toBe(1);
				expect(read(db, own("agent-b"), counted)).toEqual([]);
				expect(resolved).toBe(2);
				writer = openConnection(path, { networkFilesystem: false, now, lock: "external" });
				writer.prepare("UPDATE agents SET name='moved' WHERE id='agent-a'").run();
				expect(read(db, own("agent-a"), counted)).toEqual(["a-1"]);
				expect(resolved).toBe(3);
			});
			withRequestScopePredicates(() => read(db, own("agent-a"), counted));
			expect(resolved).toBe(4);
		} finally {
			writer?.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a request resolves its reader once for every slot shape it needs", () => {
		const db = fixture();
		try {
			const batches: number[] = [];
			const counted: ScopePredicateSource = (connection, reader, slots) => {
				batches.push(slots.length);
				return nativeScopePredicates(connection, reader, slots);
			};
			const reader = own("agent-a");
			const memory = scopeSlotSql({ reader, alias: "m", kind: "memory" });
			const current = scopeSlotSql({ reader, alias: "m", kind: "memory", cols: { current: true } });
			const evidence = scopeSlotSql({ reader, alias: "m", kind: "evidence", cols: { memory: "id" } });
			const ids = (sql: string) => {
				const statement = expandScopeSlots(db, sql, [], counted);
				return db
					.prepare(statement.sql)
					.all(...statement.params)
					.map((row) => (typeof row === "object" && row !== null && "id" in row ? row.id : null));
			};
			expect(
				ids(
					`SELECT m.id FROM memories m WHERE 1 = 1${memory} AND m.id IN (SELECT m.id FROM memories m WHERE 1 = 1${current})`,
				),
			).toEqual(["a-1"]);
			expect(batches).toEqual([2]);
			withRequestScopePredicates(() => {
				expect(ids(`SELECT m.id FROM memories m WHERE 1 = 1${evidence}`)).toEqual(["a-1"]);
				expect(ids(`SELECT m.id FROM memories m WHERE 1 = 1${memory}`)).toEqual(["a-1"]);
				expect(ids(`SELECT m.id FROM memories m WHERE 1 = 1${current}`)).toEqual(["a-1"]);
			});
			expect(batches.length).toBe(2);
			expect(batches[1]).toBeGreaterThanOrEqual(3);
			withRequestScopePredicates(() => {
				expect(ids(`SELECT m.id FROM memories m WHERE 1 = 1${current}`)).toEqual(["a-1"]);
				expect(ids(`SELECT m.id FROM memories m WHERE 1 = 1${evidence}`)).toEqual(["a-1"]);
				expect(
					ids(
						`SELECT m.id FROM memories m WHERE 1 = 1${scopeSlotSql({ reader: own("agent-b"), alias: "m", kind: "memory" })}`,
					),
				).toEqual(["b-1"]);
			});
			expect(batches.length).toBe(4);
		} finally {
			db.close();
		}
	});

	test("a request alternating read connections resolves once per connection snapshot", () => {
		const dir = mkdtempSync(join(tmpdir(), "scope-connections-"));
		const path = join(dir, "signet.db");
		const db = openConnection(path, { networkFilesystem: false, now, requireWorkspaceLock: false });
		let other: ReturnType<typeof openConnection> | undefined;
		try {
			runMigrations(db);
			db.prepare("INSERT INTO agents(id, name, created_at, updated_at) VALUES ('agent-a','a',?,?)").run(now, now);
			db.prepare(
				"INSERT INTO memories(id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES ('a-1','alpha ? one','fact','agent-a','private',?,?,'test')",
			).run(now, now);
			other = openConnection(path, { networkFilesystem: false, now, lock: "external" });
			const second = other;
			let resolved = 0;
			const counted: ScopePredicateSource = (connection, reader, slots) => {
				resolved++;
				return nativeScopePredicates(connection, reader, slots);
			};
			withRequestScopePredicates(() => {
				for (const connection of [db, second, db, second, db])
					expect(read(connection, own("agent-a"), counted)).toEqual(["a-1"]);
			});
			expect(resolved).toBe(2);
		} finally {
			other?.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a slot shape that fails to resolve fails only its own request", () => {
		const db = fixture();
		try {
			const reader = own("agent-a");
			const seen: string[] = [];
			const refusing: ScopePredicateSource = (connection, slotReader, slots) => {
				if (slots.some((slot) => slot.alias === "refused")) throw new Error("refused shape");
				return nativeScopePredicates(connection, slotReader, slots);
			};
			const watching: ScopePredicateSource = (connection, slotReader, slots) => {
				seen.push(...slots.map((slot) => slot.alias));
				return nativeScopePredicates(connection, slotReader, slots);
			};
			const expand = (alias: string, resolve?: ScopePredicateSource) =>
				expandScopeSlots(
					db,
					`SELECT 1 FROM memories m WHERE 1 = 1${scopeSlotSql({ reader, alias, kind: "memory" })}`,
					[],
					resolve,
				);
			withRequestScopePredicates(() => expect(read(db, reader)).toEqual(["a-1"]));
			withRequestScopePredicates(() => expect(() => expand("m x")).toThrow("Invalid SQL identifier"));
			withRequestScopePredicates(() => expect(() => expand("refused", refusing)).toThrow("refused shape"));
			withRequestScopePredicates(() => expect(read(db, reader, watching)).toEqual(["a-1"]));
			expect(seen).not.toContain("m x");
			expect(seen).not.toContain("refused");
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
