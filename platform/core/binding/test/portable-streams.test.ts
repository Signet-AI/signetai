import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, maintenanceCall, type MaintenanceClient } from "../index.ts";
import { importBundle } from "../../../../surfaces/cli/src/lib/portable-files.ts";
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
		}
		const path = join(root, "bundle.json");
		await writePortableExport(root, sourceClient, path, true, { includeSkills: false, includeEmbeddings: true });
		const input = await openPortableInput(path, true);
		try {
			expect(await importBundle(targetClient, input.input)).toMatchObject({ memoriesImported: rows.length });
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
