import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, maintenanceCall, type MaintenanceClient } from "../index.ts";
import { embeddingProfileFromManifest, importBundle } from "../../../../surfaces/cli/src/lib/portable-files.ts";
import { openPortableInput, writePortableExport } from "../../../../surfaces/cli/src/lib/portable-streams.ts";

const now = "2026-12-13T00:00:00.000Z";
test("normalized hashes survive embedding-inclusive export and reject tampered content", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-normalized-"));
	const source = open(join(root, "source.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	const target = open(join(root, "target.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	const sourceClient: MaintenanceClient = { call: async (op, payload) => maintenanceCall(source, op, payload) };
	const targetClient: MaintenanceClient = { call: async (op, payload) => maintenanceCall(target, op, payload) };
	try {
		const { createHash } = await import("node:crypto");
		for (const handle of [source, target])
			handle.connection().exec(`DROP TABLE vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3]);
			INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,'{"model":"fixture","dimensions":3,"projectionSlot":"active"}','ready','fixed','fixed')`);
		const vector = new Uint8Array(new Float32Array([0.25, 0.5, 0.75]).buffer);
		const rows = [
			["Likes Coffee.", "likes coffee"],
			["a\n  b", "a b"],
			["  trim ", "trim"],
			["ÉCOLE\t  λ!", "école λ"],
		] as const;
		for (const [index, row] of rows.entries()) {
			const [content, basis] = row;
			source
				.connection()
				.query(
					"INSERT INTO memories(id,content,content_hash,agent_id,visibility,created_at,updated_at) VALUES(?,?,?,'alice','private','fixed','fixed')",
				)
				.run(String(index), content, createHash("sha256").update(basis).digest("hex"));
			source.connection().query("UPDATE memories SET embedding_model='fixture' WHERE id=?").run(String(index));
			source
				.connection()
				.query(
					"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES(?,?,?,3,'memory',?,?,'fixed','alice')",
				)
				.run(`e${index}`, createHash("sha256").update(basis).digest("hex"), vector, String(index), content);
		}
		const path = join(root, "bundle.json");
		await writePortableExport(root, sourceClient, path, true, { includeSkills: false, includeEmbeddings: true });
		const input = await openPortableInput(path, true);
		try {
			expect(
				await importBundle(targetClient, input.input, {
					embeddingProfile: embeddingProfileFromManifest(input.metadata().get("manifest.json")),
				}),
			).toMatchObject({ memoriesImported: rows.length, embeddingsRestored: rows.length });
			expect(target.connection().query("SELECT vector FROM embeddings ORDER BY source_id").all()).toEqual(
				source.connection().query("SELECT vector FROM embeddings ORDER BY source_id").all(),
			);
		} finally {
			input.close();
		}
		expect(target.connection().query("SELECT content,content_hash FROM memories ORDER BY id").all()).toEqual(
			source.connection().query("SELECT content,content_hash FROM memories ORDER BY id").all(),
		);
		const bundle: Record<string, string> = JSON.parse(readFileSync(path, "utf8"));
		const records = bundle["memories.jsonl"];
		if (records === undefined) throw new Error("Export omitted memories");
		bundle["memories.jsonl"] = records.replace("Likes Coffee.", "Likes Tea.");
		writeFileSync(path, JSON.stringify(bundle));
		const tampered = await openPortableInput(path, true);
		try {
			await expect(importBundle(targetClient, tampered.input)).rejects.toThrow("content_hash does not match content");
		} finally {
			tampered.close();
		}
	} finally {
		source.close();
		target.close();
		rmSync(root, { recursive: true, force: true });
	}
});
test("twenty thousand memories stream through JSON export, atomic chunks and equal re-export", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-large-"));
	const source = open(join(root, "source.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	const target = open(join(root, "target.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	const sourceClient: MaintenanceClient = { call: async (op, payload) => maintenanceCall(source, op, payload) };
	const targetClient: MaintenanceClient = { call: async (op, payload) => maintenanceCall(target, op, payload) };
	try {
		source.connection().exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<20000)
			INSERT INTO memories(id,content,agent_id,visibility,source_type,created_at,updated_at)
			SELECT printf('m%05d',x),printf('Evidence %d',x),'alice','private','import','fixed','fixed' FROM n`);
		const first = join(root, "first.json");
		const second = join(root, "second.json");
		const manifest = await writePortableExport(root, sourceClient, first, true, { includeSkills: false });
		expect(manifest.stats.memories).toBe(20000);
		const input = await openPortableInput(first, true);
		try {
			expect(await importBundle(targetClient, input.input)).toMatchObject({ memoriesImported: 20000 });
		} finally {
			input.close();
		}
		await writePortableExport(root, targetClient, second, true, { includeSkills: false });
		const firstMap: Record<string, string> = JSON.parse(readFileSync(first, "utf8"));
		const secondMap: Record<string, string> = JSON.parse(readFileSync(second, "utf8"));
		for (const name of ["memories.jsonl", "entities.jsonl", "relations.jsonl"])
			expect(secondMap[name]).toBe(firstMap[name]);
	} finally {
		source.close();
		target.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 120000);

test("streamed JSON file strings preserve escapes and unicode across decoder boundaries", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-strings-"));
	try {
		const content = `${"a".repeat(65529)}😀\n\\"${"λ".repeat(40000)}`;
		const path = join(root, "bundle.json");
		writeFileSync(
			path,
			JSON.stringify({ "manifest.json": '{"version":"1.0"}', "identity/SOUL.md": content, "memories.jsonl": "" }),
		);
		const input = await openPortableInput(path, true);
		try {
			expect(input.metadata().get("identity/SOUL.md")).toBe(content);
		} finally {
			input.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
