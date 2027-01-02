import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addImportedSource, loadSourcesConfig, resolveWorkspaceLayout } from "@signet/core";
import { closeDbAccessor, initDbAccessorLite } from "../../db/owner/accessor";
import { createDbOwnerClient, type DbOwnerClient } from "../../db/owner/client";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import { dbOwnerQuery } from "../../db/owner/runtime";
import { appendTranscriptChunk, beginTranscriptUpload, sealTranscriptUpload } from "../../transcripts/import/bytes";
import { createJob } from "../../transcripts/import/store";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { importDocument } from "../imports/document-import-service";
import { removeConfiguredSource } from "./source-removal";
import { SourceRuns } from "./source-runs";

const scope = { agentId: "a", jobId: "job", fileId: "file", generation: 0 };
let root = "";
let owner: DbOwnerClient;
let previousPath: string | undefined;
let previousAgent: string | undefined;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "signet-source-removal-"));
	previousPath = process.env.SIGNET_PATH;
	previousAgent = process.env.SIGNET_AGENT_ID;
	process.env.SIGNET_PATH = root;
	process.env.SIGNET_AGENT_ID = scope.agentId;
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
}, 20_000);

afterEach(async () => {
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	if (previousAgent === undefined) Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
	else process.env.SIGNET_AGENT_ID = previousAgent;
	await closeRegisteredDbOwnerMaintenance();
	await owner.close();
	await closeDbAccessor();
	rmSync(root, { recursive: true, force: true });
}, 20_000);

test("removing an import purges its still staged upload after the settings entry is gone (#2699)", async () => {
	await createJob({
		principal: { kind: "local" },
		jobId: scope.jobId,
		agentId: scope.agentId,
		files: [{ id: scope.fileId, name: "test.jsonl" }],
	});
	const content = Buffer.from("staged evidence\n");
	const checksum = createHash("sha256").update(content).digest("hex");
	await beginTranscriptUpload(scope, content.length);
	await appendTranscriptChunk(scope, 0, content, checksum);
	await sealTranscriptUpload(scope);
	const added = addImportedSource(
		{ fileName: "test.jsonl", contentHash: checksum, format: "jsonl", agentId: "a", importKey: "job:file:0" },
		root,
	);
	if (!added.ok) throw new Error(added.error);

	const removal = await removeConfiguredSource({
		source: added.source,
		agentId: "a",
		agentsDir: root,
		runs: new SourceRuns(),
	});

	expect(removal).toMatchObject({ status: "removed" });
	expect(loadSourcesConfig(root).sources).toEqual([]);
	const left = await dbOwnerQuery(
		{
			sql: "SELECT 1 FROM source_import_files WHERE id = 'file' AND agent_id = 'a' AND storage_state != 'purged'",
			result: "all",
			readonly: true,
		},
		{ operation: "test.import", lane: "read" },
	);
	expect(left).toEqual([]);
}, 20_000);

test("a document uploaded again during its removal keeps its rows or is refused (#2699)", async () => {
	const upload = async () =>
		(
			await importDocument({
				author: LOCAL_AUTHOR,
				principal: { kind: "local" },
				agentId: "a",
				workspaceRoot: root,
				fileName: "notes.md",
				bytes: Buffer.from("# Notes\n\nThe launch is on Friday.\n"),
			})
		).status;
	const rows = (sourceId: string) =>
		dbOwnerQuery<unknown[]>(
			{
				sql: "SELECT 1 FROM memory_artifacts WHERE source_id = ? AND agent_id = 'a' AND COALESCE(is_deleted, 0) = 0",
				params: [sourceId],
				result: "all",
				readonly: true,
			},
			{ operation: "test.import", lane: "read" },
		);
	const first = await upload();
	if (first.status !== "imported") throw new Error(JSON.stringify(first));
	expect(await rows(first.sourceId)).not.toEqual([]);
	const [source] = loadSourcesConfig(root).sources;
	if (!source) throw new Error("Missing source");

	const removal = removeConfiguredSource({ source, agentId: "a", agentsDir: root, runs: new SourceRuns() });
	const during = await upload();

	expect(await removal).toMatchObject({ status: "removed" });
	expect(during).toMatchObject({ status: "failed", retryable: true });
	expect(loadSourcesConfig(root).sources).toEqual([]);
	const again = await upload();
	if (again.status !== "imported") throw new Error(JSON.stringify(again));
	expect(loadSourcesConfig(root).sources.map((entry) => entry.id)).toEqual([again.sourceId]);
	expect(await rows(again.sourceId)).not.toEqual([]);
}, 30_000);
