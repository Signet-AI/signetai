import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DomainWriteHeader, domainCall, open } from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const header = (requestId: string, agentId = "writer", project: string | null = "alpha"): DomainWriteHeader => ({
	requestId,
	now,
	deadlineMs: 5000,
	actor: { kind: "principal", principal: { kind: "local" } },
	target: { kind: "agent", scope: { agentId, project, compartmentId: null, sessionKey: null } },
});

function seed(db: ReturnType<ReturnType<typeof open>["connection"]>) {
	const insert = db.prepare(
		`INSERT INTO memories(id,content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted)
		 VALUES (?, ?, ?, ?, 'global', 'fact', ?, ?, ?, ?)`,
	);
	for (const row of [
		["in-scope", "writer", "alpha", 2, 0],
		["other-agent", "another", "alpha", 2, 0],
		["other-project", "writer", "beta", 2, 0],
		["deleted", "writer", "alpha", 2, 1],
	] as const) {
		const [id, agent, project, version, deleted] = row;
		insert.run(id, id, agent, project, now, now, version, deleted);
	}
}

const ids = ["in-scope", "other-agent", "other-project", "deleted"];

test("records scoped access once across owner restart and refuses changed request contents", () => {
	const dir = mkdtempSync(join(tmpdir(), "memory-access-"));
	const path = join(dir, "signet.db");
	try {
		const first = open(path, { networkFilesystem: false, now });
		const input = { memoryIds: [...ids, "in-scope"] };
		try {
			seed(first.connection());
			expect(domainCall(first, "memory.recordAccess", { ...header("access"), input })).toEqual({ changed: 1 });
		} finally {
			first.close();
		}
		const second = open(path, { networkFilesystem: false, now });
		try {
			expect(domainCall(second, "memory.recordAccess", { ...header("access"), input })).toEqual({ changed: 1 });
			expect(() =>
				domainCall(second, "memory.recordAccess", { ...header("access"), input: { memoryIds: ["in-scope"] } }),
			).toThrow(/request id|REQUEST_ID_CONFLICT/i);
			expect(() => domainCall(second, "memory.recordAccess", { ...header("access", "another"), input })).toThrow();
			expect(
				second.connection().prepare("SELECT id,access_count,last_accessed FROM memories ORDER BY id").all(),
			).toEqual([
				{ id: "deleted", access_count: 0, last_accessed: null },
				{ id: "in-scope", access_count: 1, last_accessed: "2026-12-27 00:00:00" },
				{ id: "other-agent", access_count: 0, last_accessed: null },
				{ id: "other-project", access_count: 0, last_accessed: null },
			]);
		} finally {
			second.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("sets model metadata for live memories in the exact partition at the witnessed version", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		const request = (requestId: string, version: number, model: string | null) =>
			domainCall(handle, "memory.setEmbeddingModel", {
				...header(requestId),
				input: { memories: ids.map((id) => ({ id, version })), model },
			});
		expect(request("stale", 1, "model-old")).toEqual({ changed: 0 });
		expect(request("commit", 2, "model-current")).toEqual({ changed: 1 });
		expect(db.prepare("SELECT id,embedding_model,version FROM memories ORDER BY id").all()).toEqual([
			{ id: "deleted", embedding_model: null, version: 2 },
			{ id: "in-scope", embedding_model: "model-current", version: 2 },
			{ id: "other-agent", embedding_model: null, version: 2 },
			{ id: "other-project", embedding_model: null, version: 2 },
		]);
		expect(request("reset", 2, null)).toEqual({ changed: 1 });
		expect(request("reset", 2, null)).toEqual({ changed: 1 });
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id='in-scope'").get()).toEqual({
			embedding_model: null,
		});
	} finally {
		handle.close();
	}
});

test("applies only a current embedding witness to the exact live memory version and partition", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.prepare("UPDATE memories SET content_hash = 'body-hash'").run();
		const dimensions = 3;
		db.exec(`DROP TABLE vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)`);
		const profileId = JSON.stringify({
			profile: "custom:ollama:fixture",
			provider: "ollama",
			model: "fixture",
			dimensions,
		});
		db.prepare(
			"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,?,'ready',?,?)",
		).run(JSON.stringify({ fingerprint: profileId, model: "fixture", dimensions, provider: "ollama" }), now, now);
		const base = {
			memory: { id: "in-scope", version: 2 },
			model: "fixture",
			contentHash: "body-hash",
			storeId: "embeddings",
			profileId,
			vector: Array.from({ length: dimensions }, (_, index) => (index === 0 ? 1 : 0)),
			dimensions,
		};
		const write = (requestId: string, item = base) =>
			domainCall(handle, "memory.applyEmbedding", {
				...header(requestId),
				input: { items: [item] },
			});
		for (const [name, item] of [
			["wrong agent", { ...base, memory: { id: "other-agent", version: 2 } }],
			["wrong project", { ...base, memory: { id: "other-project", version: 2 } }],
			["deleted", { ...base, memory: { id: "deleted", version: 2 } }],
			["stale version", { ...base, memory: { id: "in-scope", version: 1 } }],
			["stale hash", { ...base, contentHash: "old-hash" }],
			["stale profile", { ...base, profileId: profileId.replace("custom:", "stale:") }],
			["inactive store", { ...base, storeId: "embeddings_staging" }],
		] as const) {
			expect(write(name, item)).toEqual({ written: 0, selected: 1, crossAgentHashConflicts: 0 });
		}
		expect(db.prepare("SELECT id FROM embeddings").all()).toEqual([]);
		const saved = write("current");
		expect(saved).toEqual({ written: 1, selected: 1, crossAgentHashConflicts: 0 });
		expect(write("current")).toEqual(saved);
		expect(db.prepare("SELECT source_id,dimensions,agent_id FROM embeddings").all()).toEqual([
			{ source_id: "in-scope", dimensions, agent_id: "writer" },
		]);
		expect(db.prepare("SELECT count(*) AS count FROM vec_embeddings").get()).toEqual({ count: 1 });
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id='in-scope'").get()).toEqual({
			embedding_model: "fixture",
		});
	} finally {
		handle.close();
	}
});
