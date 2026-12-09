import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runMigrations } from "../../../../core/binding/test/migrations/fixture.ts";
import type { ReadDb } from "../../db/owner/accessor";
import {
	countAllUnembeddedMemories,
	countUnembeddedMemories,
	listAllUnembeddedMemories,
	listStaleEmbeddingRows,
	listUnembeddedMemories,
} from "./coverage";

function insertEmbedding(db: Database, args: { id: string; sourceId: string; contentHash: string }): void {
	db.prepare(
		`INSERT INTO embeddings
		 (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at)
		 VALUES (?, ?, ?, 3, 'memory', ?, 'chunk', datetime('now'))`,
	).run(args.id, args.contentHash, Buffer.from(new Float32Array([0.1, 0.2, 0.3]).buffer), args.sourceId);
}

function insertRepairBackoff(
	db: Database,
	args: { memoryId: string; contentHash: string; model: string; retryAt: string },
): void {
	db.prepare(
		`INSERT INTO embedding_repair_backoff
		 (memory_id, content_hash, model, attempts, retry_at, updated_at)
		 VALUES (?, ?, ?, 1, ?, ?)`,
	).run(args.memoryId, args.contentHash, args.model, args.retryAt, args.retryAt);
}

describe("embedding coverage queries", () => {
	let db: Database;

	beforeEach(() => {
		db = createMigrationDb(":memory:");
		runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);
	});

	afterEach(() => {
		db.close();
	});

	it("only treats a same-hash memory as covered when its source has the target agent", () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, agent_id, scope, type, created_at, updated_at, updated_by)
			 VALUES ('mem-a', 'same', 'hash-same', 'agent-a', 'scope-a', 'fact', ?, ?, 'test')`,
		).run(now, now);
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, agent_id, scope, type, created_at, updated_at, updated_by)
			 VALUES ('mem-b', 'same', 'hash-same', 'agent-b', 'scope-b', 'fact', ?, ?, 'test')`,
		).run(now, now);
		insertEmbedding(db, { id: "emb-a", sourceId: "mem-a", contentHash: "hash-same" });

		expect(countUnembeddedMemories(db, "agent-a")).toBe(0);
		expect(listUnembeddedMemories(db, 10, "agent-a")).toHaveLength(0);
		expect(countUnembeddedMemories(db, "agent-b")).toBe(1);
		expect(listUnembeddedMemories(db, 10, "agent-b").map((row) => row.id)).toEqual(["mem-b"]);
		const readDb = db as unknown as ReadDb;
		expect(countAllUnembeddedMemories(readDb)).toBe(1);
		expect(listAllUnembeddedMemories(readDb, 10).map((row) => row.id)).toEqual(["mem-b"]);
	});

	it("requires a parent vector even when another parent has the same hash", () => {
		db.exec(
			"INSERT INTO memories(id,content,content_hash,created_at,updated_at) VALUES('parent-a','equal','equal','now','now'),('parent-b','equal','equal','now','now')",
		);
		insertEmbedding(db, { id: "embedding-a", sourceId: "parent-a", contentHash: "equal" });
		expect(listStaleEmbeddingRows(db, "test", 10).map((row) => row.id)).toEqual(["parent-b"]);
	});

	it("still flags stale source-linked embeddings when the content hash changed", () => {
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO memories (id, content, content_hash, embedding_model, type, created_at, updated_at, updated_by)
			 VALUES ('mem-stale', 'new content', 'hash-new', 'text-embedding-3-small', 'fact', ?, ?, 'test')`,
		).run(now, now);
		insertEmbedding(db, { id: "emb-stale", sourceId: "mem-stale", contentHash: "hash-old" });

		const rows = listStaleEmbeddingRows(db, "text-embedding-3-small", 10);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.id).toBe("mem-stale");
	});

	it("does not let an expired NULL-hash failure bypass an active failure", () => {
		const now = "2025-01-01T00:00:00.000Z";
		db.prepare(
			`INSERT INTO memories (id, content, agent_id, scope, type, created_at, updated_at, updated_by)
			 VALUES ('mem-null-hash', 'legacy content', 'agent-a', 'scope-a', 'fact', ?, ?, 'test')`,
		).run(now, now);
		insertRepairBackoff(db, {
			memoryId: "mem-null-hash",
			contentHash: "old-content-hash",
			model: "model-a",
			retryAt: "2020-01-01T00:00:00.000Z",
		});
		insertRepairBackoff(db, {
			memoryId: "mem-null-hash",
			contentHash: "current-content-hash",
			model: "model-a",
			retryAt: "2999-01-01T00:00:00.000Z",
		});

		const readDb = db as unknown as ReadDb;
		expect(listUnembeddedMemories(readDb, 10, "agent-a", "model-a", now)).toHaveLength(0);
		expect(listAllUnembeddedMemories(readDb, 10, "model-a", now)).toHaveLength(0);
	});
});
