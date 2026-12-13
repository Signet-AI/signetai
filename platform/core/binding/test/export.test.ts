import { open as openCore, maintenanceCall, type CoreHandle, type MaintenanceClient } from "../index.ts";

import type { Connection as Database } from "../index.ts";
import { afterEach, describe, expect, test, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectExportData,
	importBundle as applyBundle,
	serializeExportData,
} from "../../../../surfaces/cli/src/lib/portable-files.ts";
const owners = new WeakMap<Database, CoreHandle>();
function client(db: Database): MaintenanceClient {
	const handle = owners.get(db);
	if (!handle) throw new Error("Missing core fixture owner");
	return { call: async (op, payload) => maintenanceCall(handle, op, payload) };
}
function importBundle(
	db: Database,
	...args: Parameters<typeof applyBundle> extends [unknown, ...infer Rest] ? Rest : never
) {
	return applyBundle(client(db), ...args);
}

const fixtures: Array<{ readonly root: string; readonly handle: CoreHandle }> = [];
afterEach(() => {
	for (const fixture of fixtures.splice(0)) {
		fixture.handle.close();
		rmSync(fixture.root, { recursive: true, force: true });
	}
});
function open(): Database {
	const root = mkdtempSync(join(tmpdir(), "portable-workspace-"));
	const handle = openCore(join(root, "signet.db"), {
		now: "2026-12-12T00:00:00.000Z",
		networkFilesystem: false,
		requireWorkspaceLock: true,
	});
	fixtures.push({ root, handle });
	const db = handle.connection();
	owners.set(db, handle);
	return db;
}

function insert(
	db: Database,
	id: string,
	content: string,
	agent: string,
	scope: string | null,
	visibility: string,
): void {
	db.prepare(
		`INSERT INTO memories (id, content, agent_id, scope, visibility, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
	).run(id, content, agent, scope, visibility);
}

async function exported(db: Database): Promise<ReadonlyMap<string, string>> {
	const dir = mkdtempSync(join(tmpdir(), "signet-export-"));
	try {
		return serializeExportData(await collectExportData(dir, client(db), { includeSkills: false }));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("portable bundle identity", () => {
	test("refuses offline portable-bundle writes into a claimed organization", async () => {
		const db = open();
		db.exec("INSERT OR REPLACE INTO organization(id,name,claimed_at) VALUES(1,'Claimed','now')");
		await expect(
			importBundle(db, { entities: JSON.stringify({ id: "restored", name: "Restored", agent_id: "alice" }) }),
		).rejects.toThrow("org_policy");
		expect(db.prepare("SELECT COUNT(*) AS n FROM entities WHERE id='restored'").get()).toEqual({ n: 0 });
		db.close();
	});
	test("offline bundle import inherits assignments and preserves source authors", async () => {
		const db = open();
		db.exec(
			"INSERT INTO classifications(id,name) VALUES('cls_hr','HR'); INSERT INTO classification_assignments VALUES('agent','alice','alice','cls_hr','carol','now')",
		);
		expect(
			await importBundle(db, {
				memories: JSON.stringify({
					id: "classified",
					content: "bundlesecret",
					agent_id: "alice",
					visibility: "private",
					author_user_id: "alice",
				}),
			}),
		).toMatchObject({ memoriesImported: 1 });
		expect(db.prepare("SELECT compartment_id,author_user_id FROM memories WHERE id='classified'").get()).toEqual({
			compartment_id: expect.any(Number),
			author_user_id: "alice",
		});
		expect(db.prepare("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'bundlesecret'").get()).toEqual({
			n: 0,
		});
		db.close();
	});
	test("round-trips agent, scope, and visibility for memories and entities", async () => {
		const source = open();
		insert(source, "m1", "alice private note", "alice", "project-x", "private");
		insert(source, "m2", "shared fact", "default", null, "global");
		source
			.prepare(
				"INSERT INTO entities (id, name, entity_type, agent_id, created_at, updated_at) VALUES ('e1', 'Thing', 'concept', 'alice', '2026-01-01', '2026-01-01')",
			)
			.run();
		const files = await exported(source);

		const target = open();
		const result = await importBundle(target, {
			memories: files.get("memories.jsonl"),
			entities: files.get("entities.jsonl"),
			relations: files.get("relations.jsonl"),
		});

		expect(result).toEqual({
			embeddingsRestored: 0,
			embeddingsSkipped: 0,
			memoriesImported: 2,
			memoriesSkipped: 0,
			entitiesImported: 1,
			relationsImported: 0,
		});
		expect(target.prepare("SELECT id, agent_id, scope, visibility FROM memories ORDER BY id").all()).toEqual([
			{ id: "m1", agent_id: "alice", scope: "project-x", visibility: "private" },
			{ id: "m2", agent_id: "default", scope: null, visibility: "global" },
		]);
		expect(target.prepare("SELECT agent_id FROM entities WHERE id = 'e1'").get()).toEqual({ agent_id: "alice" });
	});

	test("fails closed on a row without identity and writes nothing", async () => {
		const db = open();
		const memories = [
			JSON.stringify({ id: "m1", content: "ok", agent_id: "alice", visibility: "global" }),
			JSON.stringify({ id: "m2", content: "legacy" }),
		].join("\n");

		await expect(importBundle(db, { memories })).rejects.toThrow("memories.jsonl line 2 has no agent_id");
		expect(db.prepare("SELECT COUNT(*) AS n FROM memories").get()).toEqual({ n: 0 });
	});

	test("fails closed on an entity without identity", async () => {
		const db = open();
		await expect(importBundle(db, { entities: JSON.stringify({ id: "e1", name: "Thing" }) })).rejects.toThrow(
			"entities.jsonl line 1 has no agent_id",
		);
	});

	test("never rewrites an existing memory", async () => {
		const db = open();
		insert(db, "m1", "original", "alice", null, "private");

		const result = await importBundle(db, {
			memories: JSON.stringify({ id: "m1", content: "replacement", agent_id: "mallory", visibility: "global" }),
		});

		expect(result.memoriesSkipped).toBe(1);
		expect(db.prepare("SELECT content, agent_id, visibility, version FROM memories WHERE id = 'm1'").get()).toEqual({
			content: "original",
			agent_id: "alice",
			visibility: "private",
			version: 1,
		});
	});

	test("invalid JSON and missing visibility never apply earlier valid rows", async () => {
		const db = open();
		try {
			const valid = JSON.stringify({ id: "first", content: "valid", agent_id: "alice", visibility: "private" });
			await expect(importBundle(db, { memories: `${valid}\n{not json}` })).rejects.toThrow("line 2 is not valid JSON");
			await expect(
				importBundle(db, {
					memories: `${valid}\n${JSON.stringify({ id: "second", content: "missing visibility", agent_id: "alice" })}`,
				}),
			).rejects.toThrow("line 2 has no visibility");
			expect(db.query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
		} finally {
			db.close();
		}
	});
	test("rejects unsupported visibility values", async () => {
		const db = open();
		await expect(
			importBundle(db, { memories: JSON.stringify({ id: "m1", content: "x", agent_id: "a", visibility: "public" }) }),
		).rejects.toThrow("unsupported visibility");
	});
});
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"skill export skips symlinks with warnings and preserves regular files",
	async () => {
		const db = open();
		const dir = mkdtempSync(join(tmpdir(), "skill-links-"));
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const skill = join(dir, "skills", "safe");
			mkdirSync(skill, { recursive: true });
			writeFileSync(join(skill, "SKILL.md"), "# Safe skill");
			writeFileSync(join(skill, "unreadable.md"), "unreadable");
			chmodSync(join(skill, "unreadable.md"), 0);
			writeFileSync(join(skill, "invalid.md"), Buffer.from([0xff]));
			mkdirSync(join(skill, "unreadable-directory"));
			chmodSync(join(skill, "unreadable-directory"), 0);
			writeFileSync(join(dir, "outside.md"), "must not export");
			symlinkSync(join(dir, "outside.md"), join(skill, "linked-file.md"));
			symlinkSync(skill, join(skill, "linked-directory"), "dir");
			const data = await collectExportData(dir, client(db));
			expect(data.skills).toEqual([{ name: "safe", files: [{ path: "SKILL.md", content: "# Safe skill" }] }]);
			expect(warn.mock.calls).toHaveLength(5);
			expect(warn.mock.calls.flat().join(" ")).toContain("linked-file.md");
			expect(warn.mock.calls.flat().join(" ")).toContain("linked-directory");
		} finally {
			warn.mockRestore();
			chmodSync(join(dir, "skills", "safe", "unreadable-directory"), 0o700);
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
