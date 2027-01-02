import { afterEach, beforeEach, expect, test } from "bun:test";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rename } from "node:fs/promises";
import {
	getSourceRemovalsPath,
	loadSourcesConfig,
	resolveWorkspaceLayout,
	saveSourcesConfig,
	type SignetSourceEntry,
} from "@signet/core";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { closeDbAccessor, getDbAccessor, initDbAccessorLite } from "../../db/owner/accessor";
import { createDbOwnerClient, type DbOwnerClient } from "../../db/owner/client";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import { dbOwnerQuery } from "../../db/owner/runtime";
import { stageTranscriptImport } from "../../transcripts/import/admission";
import { withTranscriptImportOperationLock } from "../../transcripts/import/operation-lock";
import { removeConfiguredSource, type SourceRemoval } from "../lifecycle/source-removal";
import { SourceRuns } from "../lifecycle/source-runs";
import { DbOwnedImportAdmissionLedger } from "./admission-ledger";
import { importDocument } from "./document-import-service";
import { documentOutcome } from "./inbox";
import { createManualInboxAdmission } from "./manual-inbox-admission";
import {
	type ManualInboxWorkerHandle,
	type ManualInboxWorkerOptions,
	startManualInboxWorker,
} from "./manual-inbox-worker";

const AGENT = "a";
const NOTE = "# Notes\n\nThe launch is on Friday.\n";
let root = "";
let owner: DbOwnerClient;
const releases: (() => void)[] = [];
let worker: ManualInboxWorkerHandle | undefined;
let runs: SourceRuns;
let previousPath: string | undefined;
let previousAgent: string | undefined;

beforeEach(async () => {
	runs = new SourceRuns(async (_ms, signal) => {
		await once(signal, "abort");
	});
	root = mkdtempSync(join(tmpdir(), "signet-inbox-removal-"));
	previousPath = process.env.SIGNET_PATH;
	previousAgent = process.env.SIGNET_AGENT_ID;
	process.env.SIGNET_PATH = root;
	process.env.SIGNET_AGENT_ID = AGENT;
	const dbPath = resolveWorkspaceLayout(root).database;
	mkdirSync(dirname(dbPath), { recursive: true });
	owner = createDbOwnerClient({ dbPath });
	await owner.initialize(root);
	initDbAccessorLite(
		dbPath,
		"builtin:sqlite-vec",
		() => owner.health(),
		() => owner.retireWrites(),
	);
	registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath, owner }));
	mkdirSync(files(), { recursive: true });
}, 20_000);

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	await worker?.stop();
	worker = undefined;
	await runs.stop();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	if (previousAgent === undefined) Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
	else process.env.SIGNET_AGENT_ID = previousAgent;
	await closeRegisteredDbOwnerMaintenance();
	await owner.close();
	await closeDbAccessor();
	rmSync(root, { recursive: true, force: true });
}, 20_000);

const layout = () => resolveWorkspaceLayout(root);
const files = () => layout().files;
const dropped = (name = "notes.md") => join(files(), name);
const drop = (name = "notes.md") => writeFileSync(dropped(name), NOTE);
const ledger = () => new DbOwnedImportAdmissionLedger(getDbAccessor(), { agentId: AGENT });
const sources = () => loadSourcesConfig(root).sources;

async function start(
	options: Partial<ManualInboxWorkerOptions> = {},
	afterClaim: () => void = () => {},
): Promise<ManualInboxWorkerHandle> {
	const admission = createManualInboxAdmission({ root, layout: layout(), ledger: ledger() });
	await admission.enable();
	worker = startManualInboxWorker({
		root,
		inboxPath: files(),
		pollMs: 10,
		settleMs: 0,
		admission: {
			...admission,
			claim: async (input) => {
				const row = await admission.claim(input);
				afterClaim();
				return row;
			},
		},
		dispatchDocument: async (row) => {
			if (!row.bytes) throw new Error("missing bytes");
			const result = await importDocument({
				author: LOCAL_AUTHOR,
				principal: { kind: "local" },
				fileName: row.fileName,
				bytes: row.bytes,
				agentId: AGENT,
				workspaceRoot: root,
			});
			return documentOutcome(result.status);
		},
		...options,
	});
	return worker;
}

async function until(condition: () => boolean): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("the inbox did not get there");
		await Bun.sleep(10);
	}
}

async function keptOrGone(inbox: ManualInboxWorkerHandle, name = "notes.md"): Promise<void> {
	const seen = inbox.status().scanned;
	await until(() => !existsSync(dropped(name)) || inbox.status().scanned >= seen + 3);
}

async function importOnce(): Promise<SignetSourceEntry> {
	drop();
	const inbox = await start();
	await until(() => !existsSync(dropped()));
	await inbox.stop();
	const [source] = sources();
	if (!source) throw new Error("not imported");
	return source;
}

const remove = (source: SignetSourceEntry): Promise<SourceRemoval> =>
	removeConfiguredSource({ source, agentId: AGENT, agentsDir: root, runs });

function holdPurges(): () => void {
	const gate = Promise.withResolvers<void>();
	void withTranscriptImportOperationLock("transcript-import", () => gate.promise);
	releases.push(gate.resolve);
	return gate.resolve;
}

async function setOriginalPath(key: string, path: string): Promise<void> {
	await dbOwnerQuery(
		{
			sql: "UPDATE import_admission_ledger SET original_path = ? WHERE key = ? AND agent_id = ?",
			params: [path, key, AGENT],
			result: "run",
		},
		{ operation: "test.inbox", lane: "write" },
	);
}

async function expectImportedAgain(name = "notes.md"): Promise<void> {
	await until(() => !existsSync(dropped(name)));
	expect(sources()).toHaveLength(1);
	const [source] = sources();
	const rows = await dbOwnerQuery<readonly unknown[]>(
		{
			sql: "SELECT original_path FROM import_admission_ledger WHERE source_id = ? AND agent_id = ? AND status IN ('imported','duplicate')",
			params: [source?.id ?? "", AGENT],
			result: "all",
			readonly: true,
		},
		{ operation: "test.inbox", lane: "read" },
	);
	expect(rows).toHaveLength(1);
	const artifacts = await dbOwnerQuery<readonly unknown[]>(
		{
			sql: "SELECT 1 FROM memory_artifacts WHERE source_id = ? AND agent_id = ? AND COALESCE(is_deleted, 0) = 0",
			params: [source?.id ?? "", AGENT],
			result: "all",
			readonly: true,
		},
		{ operation: "test.inbox", lane: "read" },
	);
	expect(artifacts.length).toBeGreaterThan(0);
}

test("a file dropped while its removal runs is kept, then imported (#2744)", async () => {
	const source = await importOnce();
	const release = holdPurges();
	const removal = remove(source);
	drop();
	const inbox = await start();
	await keptOrGone(inbox);
	expect(existsSync(dropped())).toBe(true);

	release();
	expect(await removal).toMatchObject({ status: "removed" });
	await expectImportedAgain();
}, 40_000);

test("a file dropped while its removal waits for a retry is kept, then imported (#2744)", async () => {
	const source = await importOnce();
	const [row] = await ledger().list("imported");
	if (!row) throw new Error("no ledger row");
	const outside = join(root, "outside.md");
	copyFileSync(row.originalPath, outside);
	await setOriginalPath(row.key, outside);
	expect(await remove(source)).toMatchObject({ status: "pending" });
	drop();
	const inbox = await start();
	await keptOrGone(inbox);
	expect(existsSync(dropped())).toBe(true);

	await setOriginalPath(row.key, row.originalPath);
	expect(await remove(source)).toMatchObject({ status: "removed" });
	await expectImportedAgain();
}, 40_000);

test("a removal that starts after the file was claimed keeps the file (#2744)", async () => {
	const source = await importOnce();
	let release = (): void => {};
	let removal: Promise<SourceRemoval> | undefined;
	drop();
	const inbox = await start({}, () => {
		if (removal) return;
		release = holdPurges();
		removal = remove(source);
	});
	await keptOrGone(inbox);
	expect(existsSync(dropped())).toBe(true);

	release();
	expect(await removal).toMatchObject({ status: "removed" });
	await expectImportedAgain();
}, 40_000);

test("a removal cannot start between the check and the delete (#2744)", async () => {
	const source = await importOnce();
	let during: SourceRemoval | undefined;
	drop();
	await start({
		renameFile: async (from, to) => {
			during = await remove(source);
			await rename(from, to);
		},
	});
	await until(() => !existsSync(dropped()));
	expect(during).toMatchObject({ status: "busy" });
	expect(sources().map((entry) => entry.id)).toEqual([source.id]);
}, 40_000);

test("the same content under another name during a removal is kept, then imported (#2744)", async () => {
	const source = await importOnce();
	const release = holdPurges();
	const removal = remove(source);
	drop("copy.md");
	const inbox = await start();
	await keptOrGone(inbox, "copy.md");
	expect(existsSync(dropped("copy.md"))).toBe(true);

	release();
	expect(await removal).toMatchObject({ status: "removed" });
	await expectImportedAgain("copy.md");
}, 40_000);

test("a source taken out of the settings before its purge ends keeps the file until then (#2744)", async () => {
	const source = await importOnce();
	const release = holdPurges();
	const removal = remove(source);
	saveSourcesConfig({ version: 1, sources: [] }, root);
	drop();
	const inbox = await start();
	await keptOrGone(inbox);
	expect(existsSync(dropped())).toBe(true);
	expect(sources()).toEqual([]);
	await inbox.stop();

	release();
	expect(await removal).toMatchObject({ status: "removed" });
	await start();
	await expectImportedAgain();
}, 40_000);

test.each([
	["with its retained original", false],
	["without its retained original", true],
])(
	"a file whose source is missing %s is imported again (#2744)",
	async (_case, loseOriginal) => {
		await importOnce();
		const [row] = await ledger().list("imported");
		if (!row) throw new Error("no ledger row");
		saveSourcesConfig({ version: 1, sources: [] }, root);
		if (loseOriginal) rmSync(dirname(row.originalPath), { recursive: true });
		drop();
		await start();
		await expectImportedAgain();
		expect(existsSync(row.originalPath)).toBe(true);
	},
	40_000,
);

test("a file stays while the pending removals cannot be read (#2744)", async () => {
	const source = await importOnce();
	const removals = getSourceRemovalsPath(root);
	mkdirSync(dirname(removals), { recursive: true });
	writeFileSync(removals, "[{");
	drop();
	const inbox = await start();
	await keptOrGone(inbox);
	expect(existsSync(dropped())).toBe(true);

	rmSync(removals);
	await until(() => !existsSync(dropped()));
	expect(sources().map((entry) => entry.id)).toEqual([source.id]);
}, 40_000);

test("a file whose source now belongs to another agent stays (#2744)", async () => {
	const source = await importOnce();
	const moved = { ...source, writeIdentity: { agentId: "b", authorUserId: null, authorCredential: "local" } };
	saveSourcesConfig({ version: 1, sources: [moved] }, root);
	drop();
	const inbox = await start();
	await keptOrGone(inbox);
	expect(existsSync(dropped())).toBe(true);
	expect(sources()).toEqual([moved]);
}, 40_000);

test("a file dropped again while its source exists is removed, and new after a removal (#2595)", async () => {
	const source = await importOnce();
	drop();
	const inbox = await start();
	await until(() => !existsSync(dropped()));
	await inbox.stop();
	expect(sources().map((entry) => entry.id)).toEqual([source.id]);

	expect(await remove(source)).toMatchObject({ status: "removed" });
	expect(sources()).toEqual([]);
	drop();
	await start();
	await expectImportedAgain();
}, 40_000);

test("a transcript whose source is missing is imported again (#2744)", async () => {
	const content = `${JSON.stringify({ role: "user", content: "The launch is on Friday." })}\n`;
	const inbox = await start({
		dispatchTranscript: async (row) => {
			if (!row.bytes) throw new Error("missing bytes");
			const staged = await stageTranscriptImport({
				author: LOCAL_AUTHOR,
				principal: { kind: "local" },
				agentId: AGENT,
				fileName: row.fileName,
				bytes: row.bytes,
				workspaceRoot: root,
			});
			return { outcome: "imported", sourceId: staged.sourceId };
		},
	});
	writeFileSync(dropped("talk.jsonl"), content);
	await until(() => !existsSync(dropped("talk.jsonl")));
	const [first] = sources();
	if (!first) throw new Error("not imported");

	saveSourcesConfig({ version: 1, sources: [] }, root);
	writeFileSync(dropped("talk.jsonl"), content);
	inbox.nudge();
	await until(() => !existsSync(dropped("talk.jsonl")));
	expect(sources().map((entry) => entry.id)).toEqual([first.id]);
}, 40_000);
