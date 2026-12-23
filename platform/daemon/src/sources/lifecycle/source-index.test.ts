import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addObsidianSource, loadSourcesConfig, type SignetSourceEntry } from "@signet/core";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { startNativeMemoryBridge } from "../providers/native-memory/provider";
import { admitSourceIndex, type SourceIndexDeps } from "./source-index";
import { removeConfiguredSource } from "./source-removal";
import { type SourceIndexJob, SourceRuns } from "./source-runs";
import { admitDueSources } from "./source-schedule";

const HOUR_MS = 60 * 60 * 1_000;
const LONG = "This paragraph is long enough for the chunker to produce one source chunk embedding for the note.";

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

function addVault(excludeGlobs: readonly string[] = [], root = vault): SignetSourceEntry {
	const added = addObsidianSource({ root, name: "Vault", excludeGlobs }, dir);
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
	for (let attempt = 0; attempt < 5_000; attempt++) {
		if (runs.history("default", source.id) !== before) return runs.job("default", source.id);
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for the scheduled run");
}

async function reindex(source: SignetSourceEntry): Promise<SourceIndexJob | undefined> {
	const before = runs.history("default", source.id);
	const current = loadSourcesConfig(dir).sources.find((entry) => entry.id === source.id);
	if (current) admitSourceIndex(current, deps);
	for (let attempt = 0; attempt < 5_000; attempt++) {
		if (runs.history("default", source.id) !== before) return runs.job("default", source.id);
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for the requested run");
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

const embedded: SourceIndexDeps["startBridge"] = (sources, options) =>
	startNativeMemoryBridge(sources, {
		...options,
		workerOwnedIndexing: false,
		sourceFileDelayMs: 0,
		embeddingConfig: { provider: "native", model: "test", dimensions: 3, base_url: "", profile: "test" },
		fetchEmbedding: async () => [1, 2, 3],
	});

function derived(source: SignetSourceEntry, name: string): Readonly<Record<string, number>> {
	const path = join(vault, `${name}.md`);
	return getDbAccessor().withReadDb((db) => {
		const count = (sql: string, ...params: readonly string[]): number =>
			Number(Reflect.get(Object(db.prepare(sql).get(...params)), "n"));
		return {
			search: count(
				"SELECT COUNT(*) AS n FROM memory_artifacts_fts WHERE memory_artifacts_fts MATCH ?",
				`content:"${name}"`,
			),
			chunks: count("SELECT COUNT(*) AS n FROM embeddings WHERE source_id LIKE ?", `${source.id}:${name}.md#%`),
			entities: count("SELECT COUNT(*) AS n FROM entities WHERE source_id = ? AND source_path = ?", source.id, path),
		};
	});
}

test("deleted, renamed, and newly excluded notes lose their text, search entry, chunks, and structure (#2552)", async () => {
	deps = { ...deps, startBridge: embedded };
	const source = addVault();
	for (const name of ["Kept", "Gone", "Before", "Private"]) note(name, LONG);
	await poll(source);
	for (const name of ["Kept", "Gone", "Before", "Private"])
		expect(derived(source, name)).toEqual({ search: 1, chunks: 1, entities: 1 });

	rmSync(join(vault, "Gone.md"));
	renameSync(join(vault, "Before.md"), join(vault, "After.md"));
	addVault(["Private.md"]);
	expect(await poll(source)).toMatchObject({ status: "complete" });
	expect(contents(source)).toEqual([
		["After.md", 0, `# Before\n\n${LONG}`],
		["Before.md", 1, ""],
		["Gone.md", 1, ""],
		["Kept.md", 0, `# Kept\n\n${LONG}`],
		["Private.md", 1, ""],
	]);
	expect(derived(source, "Kept")).toEqual({ search: 1, chunks: 1, entities: 1 });
	expect(derived(source, "Gone")).toEqual({ search: 0, chunks: 0, entities: 0 });
	expect(derived(source, "Private")).toEqual({ search: 0, chunks: 0, entities: 0 });
	expect(derived(source, "Before")).toEqual({ search: 1, chunks: 0, entities: 0 });

	note("Gone", "Back again.");
	await poll(source);
	expect(contents(source)).toContainEqual(["Gone.md", 0, "# Gone\n\nBack again."]);
});

const incompleteScans: Readonly<Record<string, () => (() => void) | undefined>> = {
	"the vault is an empty mount point": () => {
		rmSync(vault, { recursive: true, force: true });
		mkdirSync(vault);
		return undefined;
	},
	"the scan stops at its file budget": () => {
		rmSync(join(vault, "C.md"));
		deps = {
			...deps,
			startBridge: (sources, options) =>
				startNativeMemoryBridge(sources, {
					...options,
					embeddingConfig: undefined,
					sourceFileDelayMs: 0,
					maxFilesPerScan: 1,
				}),
		};
		return undefined;
	},
	"a folder cannot be read": () => {
		rmSync(join(vault, "C.md"));
		chmodSync(join(vault, "nested"), 0o000);
		return () => chmodSync(join(vault, "nested"), 0o755);
	},
	"a note cannot be read": () => {
		rmSync(join(vault, "C.md"));
		chmodSync(join(vault, "B.md"), 0o000);
		return () => chmodSync(join(vault, "B.md"), 0o644);
	},
};

test.each(Object.keys(incompleteScans))("nothing is removed when %s", async (reason) => {
	const source = addVault();
	mkdirSync(join(vault, "nested"));
	for (const name of ["A", "B", "C", "nested/D"]) note(name);
	await poll(source);
	const before = contents(source);
	expect(before).toHaveLength(4);
	const restore = incompleteScans[reason]?.();
	try {
		await poll(source);
		expect(contents(source)).toEqual(before);
	} finally {
		restore?.();
	}
});

test("a resumed scan removes nothing and the next full scan does", async () => {
	const source = addVault();
	for (const name of ["A", "B", "C"]) note(name);
	await poll(source);
	const before = contents(source);
	const { startBridge } = deps;
	deps = {
		...deps,
		startBridge: (sources, options) =>
			startNativeMemoryBridge(sources, {
				...options,
				embeddingConfig: undefined,
				sourceFileDelayMs: 0,
				maxFilesPerScan: 1,
			}),
	};
	await poll(source);
	rmSync(join(vault, "C.md"));
	deps = { ...deps, startBridge };
	await poll(source);
	expect(contents(source)).toEqual(before);
	await poll(source);
	expect(contents(source).map(([path, deleted]) => [path, deleted])).toEqual([
		["A.md", 0],
		["B.md", 0],
		["C.md", 1],
	]);
});

test("a cancelled run removes nothing", async () => {
	const source = addVault();
	for (const name of ["A", "B", "C"]) note(name);
	await poll(source);
	const before = contents(source);
	rmSync(join(vault, "A.md"));
	deps = {
		...deps,
		startBridge: (sources, options) =>
			startNativeMemoryBridge(sources, { ...options, embeddingConfig: undefined, sourceFileDelayMs: 100 }),
	};
	admitDueSources(deps, Date.now() + ++polls * HOUR_MS);
	await Bun.sleep(100);
	const hold = runs.hold("default", source.id);
	expect(await hold.drained(5_000)).toBe(true);
	hold.release();
	expect(contents(source)).toEqual(before);
});

test("the first run after a restart clears text left on rows that were removed by an older version", async () => {
	const source = addVault();
	note("Kept");
	note("Old");
	await poll(source);
	rmSync(join(vault, "Old.md"));
	getDbAccessor().withWriteTx((db) => {
		db.prepare("UPDATE memory_artifacts SET is_deleted = 1 WHERE source_path = ?").run(join(vault, "Old.md"));
	});
	runs = new SourceRuns();
	deps = { ...deps, runs };
	await poll(source);
	expect(contents(source)).toEqual([
		["Kept.md", 0, "# Kept\n\nBody of Kept."],
		["Old.md", 1, ""],
	]);
});

test("removing a vault mid-scan forgets its scan position, so adding it again indexes every note", async () => {
	const source = addVault();
	for (const name of ["A", "B", "C"]) note(name);
	const { startBridge } = deps;
	deps = {
		...deps,
		startBridge: (sources, options) =>
			startNativeMemoryBridge(sources, {
				...options,
				embeddingConfig: undefined,
				sourceFileDelayMs: 0,
				maxFilesPerScan: 1,
			}),
	};
	await poll(source);
	expect(contents(source)).toHaveLength(1);
	expect(await removeConfiguredSource({ source, agentId: "default", agentsDir: dir, runs })).toMatchObject({
		status: "removed",
	});
	const remembered = getDbAccessor().withReadDb((db) => [
		...db.prepare("SELECT source_key FROM source_sync_checkpoints").all(),
		...db.prepare("SELECT source_key FROM native_source_sync_state").all(),
	]);
	expect(remembered).toEqual([]);
	deps = { ...deps, startBridge };
	const again = addVault();
	await poll(again);
	expect(contents(again).map(([path]) => path)).toEqual(["A.md", "B.md", "C.md"]);
});

test("a vault whose removed notes exceed one database reply is still reconciled", async () => {
	const source = addVault();
	note("Kept");
	await poll(source);
	const folder = Array.from({ length: 15 }, (_, depth) => `${depth}`.padEnd(200, "x")).join("/");
	getDbAccessor().withWriteTx((db) => {
		const insert = db.prepare(
			`INSERT INTO memory_artifacts (agent_id, source_path, source_sha256, source_kind, source_id, session_id, session_token,
			 harness, captured_at, content, updated_at)
			 VALUES ('default', ?, 'hash', 'source_obsidian_markdown', ?, 's', 't', 'obsidian', '2026-01-01', 'text', '2026-01-01')`,
		);
		for (let index = 0; index < 450; index++) insert.run(join(vault, folder, `${index}.md`), source.id);
	});
	expect(await poll(source)).toMatchObject({ status: "complete" });
	const rows = contents(source);
	expect(rows.filter(([, deleted]) => deleted === 0)).toEqual([["Kept.md", 0, "# Kept\n\nBody of Kept."]]);
	expect(rows.filter(([, deleted, text]) => deleted === 1 && text === "")).toHaveLength(450);
}, 60_000);

function limitedTo(maxFilesPerScan: number): SourceIndexDeps["startBridge"] {
	return (sources, options) =>
		startNativeMemoryBridge(sources, {
			...options,
			embeddingConfig: undefined,
			sourceFileDelayMs: 0,
			maxFilesPerScan,
		});
}

const lastIndexedAt = (): string | undefined => loadSourcesConfig(dir).sources[0]?.lastIndexedAt;

test("a scan that stops at its file limit settles as partial, and later scans finish the vault", async () => {
	const source = addVault();
	for (const name of ["A", "B", "C"]) note(name);
	deps = { ...deps, startBridge: limitedTo(2) };
	expect(await poll(source)).toMatchObject({
		status: "paused",
		partial: true,
		pauseReason: "this scan reached its file limit; the next scan continues",
		indexed: 2,
	});
	expect(lastIndexedAt()).toBeUndefined();
	expect(await poll(source)).toMatchObject({ status: "complete", indexed: 1 });
	expect(lastIndexedAt()).toBeString();
	expect(contents(source).map(([path]) => path)).toEqual(["A.md", "B.md", "C.md"]);
});

const refusals: Readonly<Record<string, () => () => void>> = {
	unreadable: () => {
		chmodSync(join(vault, "B.md"), 0o000);
		return () => chmodSync(join(vault, "B.md"), 0o644);
	},
	oversized: () => {
		note("B", "x".repeat(5 * 1024 * 1024));
		return () => note("B");
	},
};

test.each(Object.keys(refusals))("a scan with an %s note settles as partial and removes nothing", async (kind) => {
	const source = addVault();
	for (const name of ["A", "B", "C"]) note(name);
	await poll(source);
	const before = contents(source);
	const indexedAt = lastIndexedAt();
	rmSync(join(vault, "C.md"));
	const restore = refusals[kind]?.();
	expect(await poll(source)).toMatchObject({
		status: "paused",
		partial: true,
		pauseReason: "1 item could not be read; nothing was removed",
	});
	expect(lastIndexedAt()).toBe(indexedAt);
	expect(contents(source)).toEqual(before);
	restore?.();
	expect(await poll(source)).toMatchObject({ status: "complete" });
	expect(contents(source).map(([path, deleted]) => [path, deleted])).toEqual([
		["A.md", 0],
		["B.md", 0],
		["C.md", 1],
	]);
});

const emptied: Readonly<Record<string, () => void>> = {
	"nothing at all": () => {},
	"only its settings folder": () => mkdirSync(join(vault, ".obsidian")),
	"only files that are not notes": () => writeFileSync(join(vault, "photo.png"), "png"),
};

test.each(Object.keys(emptied))("a vault folder with %s keeps every note until the vault is back", async (left) => {
	deps = { ...deps, startBridge: embedded };
	const source = addVault();
	for (const name of ["Alpha", "Beta"]) note(name, LONG);
	await poll(source);
	const before = contents(source);
	const indexedAt = lastIndexedAt();
	renameSync(vault, `${vault}-away`);
	mkdirSync(vault);
	emptied[left]?.();
	expect(await poll(source)).toMatchObject({
		status: "paused",
		pauseReason: "the vault folder has no notes; nothing was removed",
	});
	expect(contents(source)).toEqual(before);
	expect(derived(source, "Alpha")).toEqual({ search: 1, chunks: 1, entities: 1 });
	expect(lastIndexedAt()).toBe(indexedAt);
	rmSync(vault, { recursive: true, force: true });
	renameSync(`${vault}-away`, vault);
	expect((await poll(source))?.status).toBe("complete");
	expect(contents(source)).toEqual(before);
});

test("a note that is still on disk is never removed, even when the scan did not return it", async () => {
	const source = addVault();
	for (const name of ["Alpha", "Linked"]) note(name);
	await poll(source);
	const before = contents(source);
	renameSync(join(vault, "Linked.md"), join(dir, "Linked.md"));
	symlinkSync(join(dir, "Linked.md"), join(vault, "Linked.md"));
	await poll(source);
	expect(contents(source)).toEqual(before);
});

test.each(["", " \n\n"])("a note emptied to %j loses its old text until it has text again", async (blank) => {
	deps = { ...deps, startBridge: embedded };
	const source = addVault();
	for (const name of ["Alpha", "Beta"]) note(name, LONG);
	await poll(source);
	const before = contents(source);
	writeFileSync(join(vault, "Beta.md"), blank);
	await poll(source);
	expect(contents(source)).toContainEqual(["Beta.md", 1, ""]);
	expect(derived(source, "Beta")).toEqual({ search: 0, chunks: 0, entities: 0 });
	expect(derived(source, "Alpha")).toEqual({ search: 1, chunks: 1, entities: 1 });
	note("Beta", LONG);
	await poll(source);
	expect(contents(source)).toEqual(before);
	expect(derived(source, "Beta")).toEqual({ search: 1, chunks: 1, entities: 1 });
});

test("a note that disappears and comes back unchanged is indexed again by the next scan", async () => {
	deps = { ...deps, startBridge: embedded };
	const source = addVault();
	for (const name of ["Alpha", "Beta"]) note(name, LONG);
	await poll(source);
	const before = contents(source);
	renameSync(join(vault, "Beta.md"), join(dir, "Beta.md"));
	await poll(source);
	expect(contents(source)).toContainEqual(["Beta.md", 1, ""]);
	expect(derived(source, "Beta")).toEqual({ search: 0, chunks: 0, entities: 0 });
	renameSync(join(dir, "Beta.md"), join(vault, "Beta.md"));
	await poll(source);
	expect(contents(source)).toEqual(before);
	expect(derived(source, "Beta")).toEqual({ search: 1, chunks: 1, entities: 1 });
});

function shared(): { readonly owner: string | null; readonly live: boolean; readonly text: string } | undefined {
	return getDbAccessor().withReadDb((db) => {
		const row = Object(
			db
				.prepare("SELECT source_id, is_deleted, content FROM memory_artifacts WHERE source_path = ?")
				.get(join(vault, "nested", "Shared.md")),
		);
		return "content" in row
			? { owner: row.source_id, live: row.is_deleted === 0, text: String(row.content).trim() }
			: undefined;
	});
}

function chunksOf(source: SignetSourceEntry): number {
	return getDbAccessor().withReadDb((db) =>
		Number(
			Reflect.get(
				Object(
					db.prepare("SELECT COUNT(*) AS n FROM embeddings WHERE source_id LIKE ?").get(`${source.id}:%Shared.md#%`),
				),
				"n",
			),
		),
	);
}

const SHARED = `# nested/Shared\n\n${LONG}`;

async function overlappingVaults(): Promise<{
	readonly parent: SignetSourceEntry;
	readonly nested: SignetSourceEntry;
}> {
	deps = { ...deps, startBridge: embedded };
	mkdirSync(join(vault, "nested"));
	note("Top", LONG);
	note("nested/Shared", LONG);
	note("nested/Other", LONG);
	const parent = addVault();
	const nested = addVault([], join(vault, "nested"));
	await reindex(parent);
	await reindex(nested);
	expect(shared()).toEqual({ owner: parent.id, live: true, text: SHARED });
	return { parent, nested };
}

test("a note excluded from the parent vault stays indexed for the nested vault that covers it", async () => {
	const { parent, nested } = await overlappingVaults();
	addVault(["nested/**"]);
	await reindex(parent);
	expect(shared()).toEqual({ owner: parent.id, live: true, text: SHARED });
	expect([chunksOf(parent), chunksOf(nested)]).toEqual([0, 1]);
	await reindex(nested);
	expect(shared()).toEqual({ owner: nested.id, live: true, text: SHARED });
	await reindex(parent);
	expect(shared()).toEqual({ owner: nested.id, live: true, text: SHARED });
	addVault(["Shared.md"], join(vault, "nested"));
	await reindex(nested);
	expect(shared()).toEqual({ owner: nested.id, live: false, text: "" });
	expect([chunksOf(parent), chunksOf(nested)]).toEqual([0, 0]);
});

test("two vaults that both cover a note do not take it from each other", async () => {
	const { parent, nested } = await overlappingVaults();
	const written = (): readonly unknown[] =>
		getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT source_path, source_id, updated_at FROM memory_artifacts ORDER BY source_path").all(),
		);
	const before = written();
	for (const source of [nested, parent, nested]) await reindex(source);
	expect(written()).toEqual(before);
	expect(shared()?.owner).toBe(parent.id);
});

test("removing the parent vault leaves the nested vault's notes indexed after its next scan", async () => {
	const { parent, nested } = await overlappingVaults();
	expect(await removeConfiguredSource({ source: parent, agentId: "default", agentsDir: dir, runs })).toMatchObject({
		status: "removed",
	});
	await reindex(nested);
	expect(shared()).toEqual({ owner: nested.id, live: true, text: SHARED });
	expect([chunksOf(parent), chunksOf(nested)]).toEqual([0, 1]);
	expect(contents(parent)).toEqual([]);
});

test("only the nested vault decides that its missing notes are gone", async () => {
	const { parent, nested } = await overlappingVaults();
	renameSync(join(vault, "nested"), join(dir, "away"));
	mkdirSync(join(vault, "nested"));
	await reindex(parent);
	expect(await reindex(nested)).toMatchObject({ status: "paused" });
	expect(shared()).toEqual({ owner: parent.id, live: true, text: SHARED });
	rmSync(join(vault, "nested"), { recursive: true, force: true });
	renameSync(join(dir, "away"), join(vault, "nested"));
	rmSync(join(vault, "nested", "Shared.md"));
	await reindex(parent);
	expect(shared()?.live).toBe(true);
	await reindex(nested);
	expect(shared()).toEqual({ owner: parent.id, live: false, text: "" });
	expect([chunksOf(parent), chunksOf(nested)]).toEqual([0, 0]);
});
