import { createHash } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, type CoreHandle } from "../index.ts";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function owner(): CoreHandle {
	const directory = mkdtempSync(join(tmpdir(), "portable-embedding-owner-"));
	directories.push(directory);
	return open(join(directory, "signet.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
}

const now = "2026-12-13T00:00:00.000Z";
const principal = { kind: "workspaceMaintenance", operatorId: "embedding-restore", local: true };
function restore(handle: CoreHandle, model: string, dimensions: number, vector: readonly number[]) {
	const opened = handle.call<{ importId: string }>("offline.importOpen", { now, principal });
	handle.call(
		"offline.importChunk",
		{
			now,
			principal,
			importId: opened.importId,
			requestId: "chunk",
			bundle: {
				embeddingProfile: { model, dimensions },
				memories: [
					{
						id: "m",
						content: "embedded evidence",
						content_hash: createHash("sha256").update("embedded evidence").digest("hex"),
						agent_id: "alice",
						visibility: "private",
						embedding: vector,
					},
				],
				entities: [],
				relations: [],
			},
		},
		"chunk",
	);
	return handle.call<{ embeddingsRestored: number; embeddingsSkipped: number }>(
		"offline.importCommit",
		{ now, principal, importId: opened.importId, requestId: "commit" },
		"commit",
	);
}
test("embedding restore requires the target active model and dimensions", () => {
	for (const [model, dimensions, vector, restored] of [
		["match", 3, [0.25, 0.5, 0.75], 1],
		["other", 3, [0.25, 0.5, 0.75], 0],
		["match", 2, [0.25, 0.5], 0],
	] as const) {
		const handle = owner();
		try {
			handle
				.connection()
				.exec(
					`DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3]); INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,'{"model":"match","dimensions":3,"projectionSlot":"active"}','ready','fixed','fixed')`,
				);
			const result = restore(handle, model, dimensions, vector);
			expect(result.embeddingsRestored).toBe(restored);
			expect(result.embeddingsSkipped).toBe(1 - restored);
			expect(
				handle.connection().query("SELECT count(*) n FROM embeddings WHERE source_id='m' AND agent_id='alice'").get(),
			).toEqual({ n: restored });
		} finally {
			handle.close();
		}
	}
});

test("embedding IDs preserve delimiter-bearing memory identities", () => {
	const handle = owner();
	try {
		handle
			.connection()
			.exec(
				`DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3]); INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,'{"model":"match","dimensions":3}','ready','fixed','fixed')`,
			);
		const { importId } = handle.call<{ importId: string }>("offline.importOpen", { now, principal });
		handle.call(
			"offline.importChunk",
			{
				now,
				principal,
				importId,
				requestId: "chunk",
				bundle: {
					embeddingProfile: { model: "match", dimensions: 3 },
					entities: [],
					relations: [],
					memories: [
						{ id: "a:b", content_hash: createHash("sha256").update("evidence").digest("hex") },
						{ id: "a", content_hash: createHash("sha256").update("evidence").digest("hex") },
					].map((row) => ({
						...row,
						content: "evidence",
						agent_id: "alice",
						visibility: "private",
						embedding: [0.25, 0.5, 0.75],
					})),
				},
			},
			"chunk",
		);
		expect(
			handle.call("offline.importCommit", { now, principal, importId, requestId: "commit" }, "commit"),
		).toMatchObject({ embeddingsRestored: 2 });
		expect(handle.connection().query("SELECT source_id FROM embeddings ORDER BY source_id").all()).toEqual([
			{ source_id: "a" },
			{ source_id: "a:b" },
		]);
	} finally {
		handle.close();
	}
});
