import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConnection, runMigrations, type ReaderInput } from "@signet/core-binding";
import {
	expandScopeSlots,
	memoizeScopeSlots,
	nativeScopePredicates,
	type ScopePredicateSource,
	scopeSlotSql,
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

	test("a statement resolves each reader once for all of its slots", () => {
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
			const other = scopeSlotSql({ reader: own("agent-b"), alias: "m", kind: "memory" });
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
			expect(
				ids(
					`SELECT m.id FROM memories m WHERE 1 = 1${memory} UNION SELECT m.id FROM memories m WHERE 1 = 1${other} ORDER BY 1`,
				),
			).toEqual(["a-1", "b-1"]);
			expect(batches).toEqual([2, 1, 1]);
		} finally {
			db.close();
		}
	});

	test("every statement sees an authority change another connection committed", () => {
		const dir = mkdtempSync(join(tmpdir(), "scope-authority-"));
		const path = join(dir, "signet.db");
		const db = openConnection(path, { networkFilesystem: false, now, requireWorkspaceLock: false });
		let writer: ReturnType<typeof openConnection> | undefined;
		try {
			runMigrations(db);
			db.prepare("INSERT INTO agents(id, name, created_at, updated_at) VALUES ('agent-a','a',?,?)").run(now, now);
			db.prepare(
				"INSERT INTO memories(id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES ('a-1','alpha ? one','fact','agent-a','private',?,?,'test')",
			).run(now, now);
			db.prepare("INSERT INTO api_keys(id,prefix,name,key_hash,created_at,legacy) VALUES('k1','k1','k1','h',?,1)").run(
				now,
			);
			const reader: ReaderInput = {
				principal: {
					kind: "legacy",
					credential: { kind: "api_key", id: "k1" },
					role: "agent",
					permissions: ["recall"],
					boundAgentId: null,
					allowedProjects: null,
				},
				requestedReach: { kind: "own", agentId: "agent-a" },
				projects: null,
				now,
			};
			expect(read(db, reader)).toEqual(["a-1"]);
			expect(read(db, reader)).toEqual(["a-1"]);
			writer = openConnection(path, { networkFilesystem: false, now, lock: "external" });
			writer.prepare("UPDATE api_keys SET revoked_at=? WHERE id='k1'").run(now);
			expect(() => read(db, reader)).toThrow("unauthorized");
		} finally {
			writer?.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a memoized read transaction resolves each slot once and fences authority per transaction", () => {
		const dir = mkdtempSync(join(tmpdir(), "scope-memo-"));
		const path = join(dir, "signet.db");
		const db = openConnection(path, { networkFilesystem: false, now, requireWorkspaceLock: false });
		let writer: ReturnType<typeof openConnection> | undefined;
		try {
			runMigrations(db);
			db.prepare(
				"INSERT INTO agents(id, name, created_at, updated_at) VALUES ('agent-a','a',?,?),('agent-b','b',?,?)",
			).run(now, now, now, now);
			const insert = db.prepare(
				"INSERT INTO memories(id, content, type, agent_id, visibility, created_at, updated_at, updated_by) VALUES (?,'alpha ? one','fact',?,'private',?,?,'test')",
			);
			insert.run("a-1", "agent-a", now, now);
			insert.run("b-1", "agent-b", now, now);
			db.prepare("INSERT INTO api_keys(id,prefix,name,key_hash,created_at,legacy) VALUES('k1','k1','k1','h',?,1)").run(
				now,
			);
			const reader: ReaderInput = {
				principal: {
					kind: "legacy",
					credential: { kind: "api_key", id: "k1" },
					role: "agent",
					permissions: ["recall"],
					boundAgentId: null,
					allowedProjects: null,
				},
				requestedReach: { kind: "own", agentId: "agent-a" },
				projects: null,
				now,
			};
			const batches: number[] = [];
			const counted: ScopePredicateSource = (connection, slotReader, slots) => {
				batches.push(slots.length);
				return nativeScopePredicates(connection, slotReader, slots);
			};
			expect(() => memoizeScopeSlots(db)).toThrow("open read transaction");
			db.exec("BEGIN");
			const forget = memoizeScopeSlots(db);
			expect(read(db, reader, counted)).toEqual(["a-1"]);
			expect(read(db, own("agent-b"), counted)).toEqual(["b-1"]);
			writer = openConnection(path, { networkFilesystem: false, now, lock: "external" });
			writer.prepare("UPDATE api_keys SET revoked_at=? WHERE id='k1'").run(now);
			expect(read(db, reader, counted)).toEqual(["a-1"]);
			expect(read(db, own("agent-b"), counted)).toEqual(["b-1"]);
			expect(batches).toEqual([1, 1]);
			forget();
			db.exec("COMMIT");
			expect(() => read(db, reader, counted)).toThrow("unauthorized");
			db.exec("BEGIN");
			const next = memoizeScopeSlots(db);
			try {
				expect(() => read(db, reader, counted)).toThrow("unauthorized");
				expect(read(db, own("agent-b"), counted)).toEqual(["b-1"]);
				db.exec("ROLLBACK");
				expect(() => read(db, own("agent-b"), counted)).toThrow("outlived its read transaction");
			} finally {
				next();
			}
			expect(read(db, own("agent-b"), counted)).toEqual(["b-1"]);
		} finally {
			writer?.close();
			db.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a slot shape that fails to resolve fails only its own statement", () => {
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
			expect(read(db, reader)).toEqual(["a-1"]);
			expect(() => expand("m x")).toThrow("Invalid SQL identifier");
			expect(() => expand("refused", refusing)).toThrow("refused shape");
			expect(read(db, reader, watching)).toEqual(["a-1"]);
			expect(seen).toEqual(["m"]);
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
