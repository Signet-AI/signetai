import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addObsidianSource, loadSourcesConfig, type SignetSourceEntry } from "@signet/core";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { startNativeMemoryBridge } from "../providers/native-memory/provider";
import type { SourceIndexDeps } from "./source-index";
import { type SourceIndexJob, SourceRuns } from "./source-runs";
import { admitDueSources } from "./source-schedule";

const HOUR_MS = 60 * 60 * 1_000;

let dir = "";
let vault = "";
let previousPath: string | undefined;
let runs = new SourceRuns();
let deps: SourceIndexDeps;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-source-index-"));
	vault = join(dir, "vault");
	mkdirSync(vault, { recursive: true });
	previousPath = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	mkdirSync(join(dir, "memory"), { recursive: true });
	await closeDbAccessor();
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
	runs = new SourceRuns();
	deps = {
		agentsDir: dir,
		runs,
		recordIndexOperation: async () => {},
		startBridge: (sources, options) =>
			startNativeMemoryBridge(sources, { ...options, embeddingConfig: undefined, sourceFileDelayMs: 0 }),
	};
});

afterEach(async () => {
	await runs.stop();
	await closeDbAccessor();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	rmSync(dir, { recursive: true, force: true });
});

function addVault(excludeGlobs: readonly string[] = []): SignetSourceEntry {
	const added = addObsidianSource({ root: vault, name: "Vault", excludeGlobs }, dir);
	if (!added.ok) throw new Error(added.error);
	return added.source;
}

function note(name: string, text = `Body of ${name}.`): void {
	writeFileSync(join(vault, `${name}.md`), `# ${name}\n\n${text}\n`);
}

let polls = 0;
async function poll(source: SignetSourceEntry): Promise<SourceIndexJob | undefined> {
	const before = runs.history("default", source.id);
	admitDueSources(deps, Date.now() + ++polls * HOUR_MS);
	for (let attempt = 0; attempt < 500; attempt++) {
		if (runs.history("default", source.id) !== before) return runs.job("default", source.id);
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for the scheduled run");
}

function contents(source: SignetSourceEntry): readonly (readonly [string, number, string])[] {
	return getDbAccessor().withReadDb((db) =>
		db
			.prepare("SELECT source_path, is_deleted, content FROM memory_artifacts WHERE source_id = ? ORDER BY source_path")
			.all(source.id)
			.map((row: { readonly source_path: string; readonly is_deleted: number; readonly content: string }) => [
				row.source_path.slice(vault.length + 1),
				row.is_deleted,
				row.content.trim(),
			]),
	);
}

test("a scheduled run picks up edits and records when the vault was last indexed", async () => {
	const source = addVault();
	note("Live");
	expect(await poll(source)).toMatchObject({ status: "complete", indexed: 1 });
	expect(loadSourcesConfig(dir).sources[0]?.lastIndexedAt).toBeString();
	note("Live", "Edited text.");
	expect(await poll(source)).toMatchObject({ status: "complete", indexed: 1 });
	expect(contents(source)).toEqual([["Live.md", 0, "# Live\n\nEdited text."]]);
	const documents = getDbAccessor().withReadDb((db) =>
		db.prepare("SELECT 1 FROM entities WHERE source_id = ? AND entity_type = 'source_document'").all(source.id),
	);
	expect(documents).toHaveLength(1);
});

test("a missing vault folder fails the run without marking it indexed or touching its rows", async () => {
	const source = addVault();
	note("Kept");
	await poll(source);
	const indexedAt = loadSourcesConfig(dir).sources[0]?.lastIndexedAt;
	const before = contents(source);
	rmSync(vault, { recursive: true, force: true });
	expect(await poll(source)).toMatchObject({ status: "error", error: `Vault folder is not available: ${vault}` });
	expect(loadSourcesConfig(dir).sources[0]?.lastIndexedAt).toBe(indexedAt);
	expect(contents(source)).toEqual(before);
});
