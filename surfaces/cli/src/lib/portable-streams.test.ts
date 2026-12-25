import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maintenanceCall, open, type MaintenanceClient } from "@signet/core-binding";
import { importBundle } from "./portable-files";
import { openPortableInput, writePortableExport } from "./portable-streams";

test("truncated records roll back instead of acknowledging the manifest totals", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-truncated-"));
	const handle = open(join(root, "signet.db"), {
		networkFilesystem: false,
		now: new Date().toISOString(),
		requireWorkspaceLock: true,
	});
	try {
		const bundle = join(root, "bundle");
		mkdirSync(bundle);
		writeFileSync(
			join(bundle, "manifest.json"),
			JSON.stringify({ version: "1.0", stats: { memories: 2, entities: 0, relations: 0, skills: 0 } }),
		);
		writeFileSync(
			join(bundle, "memories.jsonl"),
			JSON.stringify({ id: "partial", content: "evidence", agent_id: "a", visibility: "private" }),
		);
		const input = await openPortableInput(bundle, false);
		const client: MaintenanceClient = { call: async (op, payload) => maintenanceCall(handle, op, payload) };
		try {
			await expect(importBundle(client, input.input)).rejects.toThrow("manifest.stats.memories");
		} finally {
			input.close();
		}
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test.each([true, false])("unsupported hard links produce a structured filesystem limitation: json=%s", async (json) => {
	const root = mkdtempSync(join(tmpdir(), "portable-link-"));
	const handle = open(join(root, "signet.db"), { networkFilesystem: false, now: new Date().toISOString() });
	const link = spyOn(fs, "linkSync").mockImplementation(() => {
		throw Object.assign(new Error("operation unsupported"), { code: "ENOTSUP" });
	});
	try {
		const client: MaintenanceClient = { call: async (op, payload) => maintenanceCall(handle, op, payload) };
		await expect(writePortableExport(root, client, join(root, "bundle.json"), json, {})).rejects.toMatchObject({
			code: "EXPORT_PUBLISH_UNSUPPORTED",
			message: expect.stringContaining("filesystem does not support hard links"),
		});
		expect(existsSync(join(root, "bundle.json"))).toBe(false);
		expect(fs.readdirSync(root).some((name) => name.endsWith(".partial"))).toBe(false);
	} finally {
		link.mockRestore();
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test.each([true, false])("directory manifest publication preserves a racing file: existing=%s", async (existing) => {
	const root = mkdtempSync(join(tmpdir(), "portable-manifest-race-"));
	const handle = open(join(root, "signet.db"), { networkFilesystem: false, now: new Date().toISOString() });
	const output = join(root, "bundle");
	const manifest = join(output, "manifest.json");
	if (existing) mkdirSync(output);
	try {
		const client: MaintenanceClient = {
			async call(op, payload) {
				if (op === "offline.exportClose") writeFileSync(manifest, "racing writer", { flag: "wx" });
				return maintenanceCall(handle, op, payload);
			},
		};
		await expect(writePortableExport(root, client, output, false, {})).rejects.toMatchObject({ code: "EEXIST" });
		expect(fs.readFileSync(manifest, "utf8")).toBe("racing writer");
		expect(fs.readdirSync(output)).toEqual(["manifest.json"]);
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("directory export accepts empty directories and creates missing parents but refuses existing data", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-directory-"));
	const handle = open(join(root, "signet.db"), { networkFilesystem: false, now: new Date().toISOString() });
	try {
		const client: MaintenanceClient = { call: async (op, payload) => maintenanceCall(handle, op, payload) };
		const empty = join(root, "empty");
		mkdirSync(empty);
		for (const output of [empty, join(root, "missing", "parents", "bundle")]) {
			await writePortableExport(root, client, output, false, {});
			expect(existsSync(join(output, "manifest.json"))).toBe(true);
			await expect(writePortableExport(root, client, output, false, {})).rejects.toThrow("already exists");
			expect(existsSync(join(output, "manifest.json"))).toBe(true);
		}
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("incomplete directory exports are refused before importing records", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-incomplete-"));
	try {
		writeFileSync(join(root, "memories.jsonl"), '{"id":"partial","content":"partial"}');
		await expect(openPortableInput(root, false)).rejects.toThrow("manifest.json");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("single-file exports publish only after the last page completes", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-publish-"));
	const handle = open(join(root, "signet.db"), { networkFilesystem: false, now: new Date().toISOString() });
	const output = join(root, "bundle.json");
	try {
		const client: MaintenanceClient = {
			async call(op, payload) {
				if (op === "offline.exportPage") expect(existsSync(output)).toBe(false);
				return maintenanceCall(handle, op, payload);
			},
		};
		await writePortableExport(root, client, output, true, {});
		expect(existsSync(output)).toBe(true);
		const source = await openPortableInput(output, true);
		expect(source.metadata().has("manifest.json")).toBe(true);
		source.close();
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("import cleanup reports both failures without hiding the primary error", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-abort-"));
	const handle = open(join(root, "signet.db"), {
		networkFilesystem: false,
		now: new Date().toISOString(),
		requireWorkspaceLock: true,
	});
	try {
		const client: MaintenanceClient = {
			async call(op, payload) {
				if (op === "offline.importChunk") throw new Error("primary chunk failure");
				if (op === "offline.importAbort") throw new Error("cleanup failure");
				return maintenanceCall(handle, op, payload);
			},
		};
		await expect(importBundle(client, { memories: '{"id":"a","content":"evidence","agent_id":"a"}' })).rejects.toThrow(
			"primary chunk failure; import abort failed: cleanup failure",
		);
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("native import diagnostics name the original file line after earlier chunks", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-lines-"));
	const handle = open(join(root, "signet.db"), {
		networkFilesystem: false,
		now: new Date().toISOString(),
		requireWorkspaceLock: true,
	});
	try {
		const client: MaintenanceClient = { call: async (op, payload) => maintenanceCall(handle, op, payload) };
		const records = Array.from({ length: 1000 }, (_, index) =>
			JSON.stringify({ id: `r-${index}`, content: "evidence", agent_id: "a", visibility: "private" }),
		);
		records.push("", JSON.stringify({ id: "bad", content: " ", agent_id: "a", visibility: "private" }));
		await expect(importBundle(client, { memories: records.join("\n") })).rejects.toThrow("memories.jsonl line 1002");
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("metadata has a total byte bound independent of file count", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-metadata-"));
	try {
		mkdirSync(join(root, "identity"));
		writeFileSync(join(root, "manifest.json"), '{"version":"1.0"}');
		for (let i = 0; i < 5; i++) writeFileSync(join(root, "identity", `${i}.md`), "x".repeat(8 * 1024 * 1024));
		const source = await openPortableInput(root, false);
		try {
			expect(() => source.metadata()).toThrow("total metadata");
		} finally {
			source.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.each([true, false])(
	"an authority change mid-export restarts it without duplicating rows: json=%s",
	async (json) => {
		const root = mkdtempSync(join(tmpdir(), "portable-authority-restart-"));
		const handle = open(join(root, "signet.db"), { networkFilesystem: false, now: new Date().toISOString() });
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const now = new Date().toISOString();
			for (const id of ["restart-a", "restart-b"])
				handle
					.connection()
					.prepare(
						"INSERT INTO memories(id,content,type,agent_id,visibility,created_at,updated_at,updated_by) VALUES(?,?,'fact','default','global',?,?,'test')",
					)
					.run(id, `content ${id}`, now, now);
			let pages = 0;
			const opened: string[] = [];
			const client: MaintenanceClient = {
				async call(op, payload) {
					if (op === "offline.exportOpen") opened.push(op);
					if (op === "offline.exportPage") {
						pages++;
						if (pages === 2) throw Object.assign(new Error("permissions changed"), { code: "AUTHORITY_CHANGED" });
						const page = maintenanceCall(handle, op, payload);
						return pages === 1 ? { ...page, complete: false, nextCursor: "restart-cursor" } : page;
					}
					const result = maintenanceCall(handle, op, payload);
					if (op === "offline.exportClose" && pages === 2) throw new Error("owner connection lost during close");
					return result;
				},
			};
			const output = join(root, json ? "bundle.json" : "bundle");
			await writePortableExport(root, client, output, json, {});
			expect(opened).toHaveLength(2);
			const memories = json
				? String(JSON.parse(fs.readFileSync(output, "utf8"))["memories.jsonl"])
				: fs.readFileSync(join(output, "memories.jsonl"), "utf8");
			const ids = memories
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line).id)
				.sort();
			expect(ids).toEqual(["restart-a", "restart-b"]);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("Export close also failed: owner connection lost"));
			expect(warn).toHaveBeenCalledWith("export restarted: permissions changed during export (1/2)");
		} finally {
			warn.mockRestore();
			handle.close();
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("an export that keeps losing authority stops after bounded restarts", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-authority-limit-"));
	const handle = open(join(root, "signet.db"), { networkFilesystem: false, now: new Date().toISOString() });
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		let opens = 0;
		const client: MaintenanceClient = {
			async call(op, payload) {
				if (op === "offline.exportOpen") opens++;
				if (op === "offline.exportPage")
					throw Object.assign(new Error("permissions changed"), { code: "AUTHORITY_CHANGED" });
				return maintenanceCall(handle, op, payload);
			},
		};
		await expect(writePortableExport(root, client, join(root, "bundle.json"), true, {})).rejects.toMatchObject({
			code: "AUTHORITY_CHANGED",
			message: "export failed: permissions changed three times; run the export again",
		});
		expect(opens).toBe(3);
		expect(warn.mock.calls).toEqual([
			["export restarted: permissions changed during export (1/2)"],
			["export restarted: permissions changed during export (2/2)"],
		]);
		expect(existsSync(join(root, "bundle.json"))).toBe(false);
	} finally {
		warn.mockRestore();
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});
