import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, maintenanceCall, type MaintenanceClient } from "../index.ts";
import { embeddingProfileFromManifest, importBundle } from "../../../../surfaces/cli/src/lib/portable-files.ts";
import { openPortableInput, writePortableExport } from "../../../../surfaces/cli/src/lib/portable-streams.ts";

const now = "2026-12-13T00:00:00.000Z";
test("a roughly fifty-megabyte embedding bundle round-trips through bounded chunks", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-large-vectors-"));
	const source = open(join(root, "source.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	const target = open(join(root, "target.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	const sourceClient: MaintenanceClient = { call: async (op, payload) => maintenanceCall(source, op, payload) };
	const targetClient: MaintenanceClient = { call: async (op, payload) => maintenanceCall(target, op, payload) };
	try {
		for (const handle of [source, target])
			handle.connection().exec(`DROP TABLE vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[1536]);
			INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at)
			VALUES(1,'{"model":"fixture","dimensions":1536,"projectionSlot":"active"}','ready','fixed','fixed')`);
		const db = source.connection();
		const memory = db.prepare(
			"INSERT INTO memories(id,content,content_hash,embedding_model,agent_id,visibility,source_type,created_at,updated_at) VALUES(?,?,?,'fixture','alice','private','import','fixed','fixed')",
		);
		const embedding = db.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES(?,?,?,1536,'memory',?,?,'fixed','alice')",
		);
		const vector = new Float32Array(Array.from({ length: 1536 }, (_, i) => Math.sin(i + 1) * 0.9));
		db.transaction(() => {
			for (let i = 0; i < 1700; i++) {
				const id = `m${String(i).padStart(5, "0")}`;
				const hash = createHash("sha256").update(`evidence ${i}`).digest("hex");
				memory.run(id, `Evidence ${i}`, hash);
				embedding.run(`e${i}`, hash, new Uint8Array(vector.buffer), id, `Evidence ${i}`);
			}
		})();
		const first = join(root, "first");
		const second = join(root, "second");
		await writePortableExport(root, sourceClient, first, false, { includeSkills: false, includeEmbeddings: true });
		const bytes = statSync(join(first, "memories.jsonl")).size;
		expect(bytes).toBeGreaterThan(45_000_000);
		const input = await openPortableInput(first, false);
		try {
			const profile = embeddingProfileFromManifest(input.metadata().get("manifest.json"));
			expect(await importBundle(targetClient, input.input, { embeddingProfile: profile })).toMatchObject({
				memoriesImported: 1700,
				embeddingsRestored: 1700,
				embeddingsSkipped: 0,
			});
		} finally {
			input.close();
		}
		await writePortableExport(root, targetClient, second, false, { includeSkills: false, includeEmbeddings: true });
		expect(readFileSync(join(second, "memories.jsonl"))).toEqual(readFileSync(join(first, "memories.jsonl")));
		expect(target.connection().query("SELECT count(*) n FROM embeddings").get()).toEqual({ n: 1700 });
		expect(target.connection().query("SELECT count(*) n FROM vec_embeddings").get()).toEqual({ n: 1700 });
		console.log(
			JSON.stringify({
				proof: "large-embedding-roundtrip",
				bytes,
				memories: 1700,
				embeddingsRestored: 1700,
				equal: true,
			}),
		);
	} finally {
		source.close();
		target.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 120000);
