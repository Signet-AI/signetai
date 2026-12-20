import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolationCall, open, type CoreHandle, type ProjectionQuery, type ReaderInput } from "@signet/core-binding";

const now = "2026-01-01T00:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "signet-umap-test-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0)) handle.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const reader: ReaderInput = {
	principal: { kind: "local" },
	requestedReach: { kind: "own", agentId: "default" },
	projects: null,
	now: new Date().toISOString(),
};

function setupDb(): { readonly handle: CoreHandle; readonly db: ReturnType<CoreHandle["connection"]> } {
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	return { handle, db: handle.connection() };
}

function memory(
	db: ReturnType<CoreHandle["connection"]>,
	id: string,
	fields: { readonly content: string; readonly type?: string; readonly tags?: string; readonly at?: string },
	vector: Uint8Array | string = new Uint8Array(8),
): void {
	const at = fields.at ?? now;
	db.prepare(
		"INSERT INTO memories (id, content, type, tags, agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'default', ?, ?)",
	).run(id, fields.content, fields.type ?? "fact", fields.tags ?? null, at, at);
	db.prepare(
		"INSERT INTO embeddings (id, content_hash, source_id, source_type, agent_id, vector, dimensions, chunk_text, created_at) VALUES (?, ?, ?, 'memory', 'default', ?, 2, '', ?)",
	).run(`e-${id}`, `h-${id}`, id, vector, at);
}

function project(handle: CoreHandle, query: ProjectionQuery): { count: number; total: number; hasMore: boolean } {
	const response = isolationCall(handle, "content.read", { reader, read: { op: "projection_rows", query } });
	if (response.op !== "projection_rows") throw new Error(`unexpected ${response.op}`);
	return { count: response.result.rows.length, total: response.result.total, hasMore: response.result.hasMore };
}

describe("hasMore pagination regression", () => {
	it("returns hasMore=false when last page is not full (over-fetch by 1)", () => {
		const { handle, db } = setupDb();
		for (let i = 0; i < 5; i++) memory(db, `mem-${i}`, { content: `memory ${i}` });

		const result = project(handle, { limit: 3, offset: 0 });
		expect(result.count).toBe(3);
		expect(result.hasMore).toBe(true);

		const page2 = project(handle, { limit: 3, offset: 3 });
		expect(page2.count).toBe(2);
		expect(page2.hasMore).toBe(false);

		const allAtOnce = project(handle, { limit: 5, offset: 0 });
		expect(allAtOnce.count).toBe(5);
		expect(allAtOnce.hasMore).toBe(false);
	});

	it("escapes LIKE metacharacters in projection query filter", () => {
		const { handle, db } = setupDb();
		memory(db, "mem-percent", { content: "contains percent sign" });

		const result = project(handle, { limit: 10, filters: { query: "%" } });
		expect(result.count).toBe(0);
		expect(result.total).toBe(0);
	});

	it("escapes LIKE metacharacters in projection tag filters", () => {
		const { handle, db } = setupDb();
		memory(db, "mem-tagged", { content: "tagged memory", tags: "work,urgent" });

		const result = project(handle, { limit: 10, filters: { tags: ["%"] } });
		expect(result.count).toBe(0);
		expect(result.total).toBe(0);
	});

	it("detects hasMore=true when malformed vectors are discarded and more pages exist", () => {
		const { handle, db } = setupDb();
		const base = Date.parse(now);
		for (let i = 0; i < 6; i++)
			memory(
				db,
				`mem-${i}`,
				{ content: `memory ${i}`, at: new Date(base + i * 1000).toISOString() },
				i === 3 ? "not-a-blob" : new Uint8Array(8),
			);

		const page1 = project(handle, { limit: 2, offset: 0 });
		expect(page1.total).toBe(5);
		expect(page1.count).toBe(2);
		expect(page1.hasMore).toBe(true);

		const page2 = project(handle, { limit: 2, offset: 2 });
		expect(page2.total).toBe(5);
		expect(page2.count).toBe(2);
		expect(page2.hasMore).toBe(true);

		const allRows = project(handle, { limit: 10, offset: 0 });
		expect(allRows.count).toBe(5);
		expect(allRows.hasMore).toBe(false);
	});
});
