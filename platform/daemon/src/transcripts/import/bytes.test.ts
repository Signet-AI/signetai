import { LOCAL_AUTHOR, SYSTEM_AUTHOR } from "../../auth/audit-owner";
import type {} from "../../auth/identity-middleware";
import { closeDbAccessor, initDbAccessorLite } from "../../db/owner/accessor";
import { constants, mkdtempSync } from "node:fs";
import { openContainedTranscriptFile, resolveManagedTranscriptPath } from "./safe-fs";
import { addImportedSource, loadSourcesConfig } from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { rm, mkdir, writeFile, access, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient, type DbOwnerClient } from "../../db/owner/client";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import {
	dbOwnerCleanTurnRows,
	dbOwnerQuery,
	dbOwnerReadTranscript,
	dbOwnerTransaction,
	dbOwnerTranscriptBulkCommit,
} from "../../db/owner/runtime";
import { prepareTranscriptRetry, createJob, createOwnerTranscriptImportStore } from "./store";
import { startTranscriptImportWorker } from "./worker";
import {
	appendTranscriptChunk,
	beginTranscriptUpload,
	readTranscriptBytes,
	sealTranscriptUpload,
	transcriptUpload,
	TRANSCRIPT_CHUNK_BYTES,
	TRANSCRIPT_READ_BYTES,
	uploadTranscriptStream,
	purgeTranscriptBytes,
	cleanupCancelledTranscriptImport,
} from "./bytes";
import { migrateTranscriptImports } from "./migration";
import { buildCompletedTranscriptCommit, canonicalTranscriptLine } from "./commit";
import { Hono } from "hono";
import { z } from "zod";
import { registerTranscriptImportRoutes } from "../../http/routes/transcript-import-routes";
import { beginSourceDeletion } from "../../sources/lifecycle/deletion-lock";

let oldPath: string | undefined, oldAgent: string | undefined;
let root: string;
let owner: DbOwnerClient;
const scope = { agentId: "a", jobId: "job", fileId: "file", generation: 0 };
const checksum = (value: Uint8Array): string => createHash("sha256").update(value).digest("hex");
const testTempRoot = process.env.RUNNER_TEMP ?? tmpdir();
async function failure(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return "unexpected success";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}
const options = { operation: "test.import", lane: "write" } as const;
beforeEach(async () => {
	root = mkdtempSync(join(testTempRoot, "signet-import-bytes-"));
	oldPath = process.env.SIGNET_PATH;
	oldAgent = process.env.SIGNET_AGENT_ID;
	process.env.SIGNET_PATH = root;
	process.env.SIGNET_AGENT_ID = "a";
	const path = join(root, "test.db");
	owner = createDbOwnerClient({ dbPath: path });
	await owner.start();
	await owner.initialize(root);
	initDbAccessorLite(
		path,
		"builtin:sqlite-vec",
		() => owner.health(),
		() => owner.retireWrites(),
	);
	registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: path, owner }));
	await createJob({
		principal: { kind: "local" },
		jobId: scope.jobId,
		agentId: scope.agentId,
		files: [{ id: scope.fileId, name: "test.jsonl" }],
	});
}, 20_000);
afterEach(async () => {
	if (oldPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = oldPath;
	if (oldAgent === undefined) delete process.env.SIGNET_AGENT_ID;
	else process.env.SIGNET_AGENT_ID = oldAgent;
	await closeRegisteredDbOwnerMaintenance();
	await owner?.close();
	await closeDbAccessor();
	for (let attempt = 0; ; attempt++) {
		try {
			await rm(root, { recursive: true, force: true });
			break;
		} catch (error) {
			if (attempt === 5 || !(error instanceof Error) || !("code" in error) || error.code !== "EBUSY") throw error;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
}, 20_000);

test("owner persists chunks across restart, rejects cross-agent access and seals exact bytes", async () => {
	expect(await dbOwnerQuery({ sql: "PRAGMA synchronous", result: "get", readonly: false }, options)).toEqual({
		synchronous: 2,
	});
	const first = Buffer.alloc(TRANSCRIPT_CHUNK_BYTES, 65);
	const last = Buffer.from("\r\nmalformed\n");
	await beginTranscriptUpload(scope, first.length + last.length);
	await appendTranscriptChunk(scope, 0, first, checksum(first));
	expect(
		await failure(appendTranscriptChunk({ ...scope, agentId: "b" }, first.length, last, checksum(last))),
	).toContain("not found");
	await closeRegisteredDbOwnerMaintenance();
	await owner.close();
	owner = createDbOwnerClient({ dbPath: join(root, "test.db") });
	await owner.start();
	await owner.initialize(root);
	registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(root, "test.db"), owner }));
	expect((await transcriptUpload(scope)).upload_offset).toBe(first.length);
	expect(await appendTranscriptChunk(scope, 0, first, checksum(first))).toBe(first.length);
	expect(
		await failure(
			appendTranscriptChunk(scope, 0, Buffer.alloc(first.length, 66), checksum(Buffer.alloc(first.length, 66))),
		),
	).toContain("Upload offset conflict");
	await appendTranscriptChunk(scope, first.length, last, checksum(last));
	const sealed = await sealTranscriptUpload(scope);
	expect(sealed.content_hash).toBe(checksum(Buffer.concat([first, last])));
	expect(await readTranscriptBytes(scope, first.length)).toEqual(last);
	expect(await failure(appendTranscriptChunk(scope, 0, first, checksum(first)))).toContain("Upload offset conflict");
	expect(await failure(readTranscriptBytes({ ...scope, agentId: "b" }, 0))).toContain("unavailable");
}, 20_000);

test("concurrent identical first PATCHes declare once and replay without conflicts", async () => {
	const app = new Hono();
	registerTranscriptImportRoutes(app);
	const bytes = Buffer.alloc(1024 * 1024, 73);
	const send = (body: Buffer) =>
		app.request("/api/sources/imports/job/files/file?agentId=a", {
			method: "PATCH",
			headers: {
				"upload-length": String(bytes.length),
				"upload-offset": "0",
				"upload-generation": "0",
				"upload-checksum": checksum(body),
			},
			body,
		});
	const responses = await Promise.all(Array.from({ length: 4 }, () => send(bytes)));
	expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
	for (const response of responses) expect(await response.json()).toEqual({ offset: bytes.length, generation: 0 });
	expect((await send(Buffer.alloc(bytes.length, 74))).status).toBe(409);
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT count(*) AS n FROM source_import_chunks", result: "get", readonly: true },
			options,
		),
	).toEqual({ n: 16 });
}, 20_000);

test("sealing batches chunk reads across the owner boundary while preserving exact hashes", async () => {
	const bytes = Buffer.alloc(1024 * 1024, 71);
	const count = 64;
	await beginTranscriptUpload(scope, bytes.length * count);
	const expected = createHash("sha256");
	for (let part = 0; part < count; part++) {
		expected.update(bytes);
		await appendTranscriptChunk(scope, part * bytes.length, bytes, checksum(bytes));
	}
	const calls = spyOn(owner, "submit");
	try {
		const sealed = await sealTranscriptUpload(scope);
		expect(sealed.content_hash).toBe(expected.digest("hex"));
		expect(calls.mock.calls.length).toBe(Math.ceil((bytes.length * count) / TRANSCRIPT_READ_BYTES) + 3);
	} finally {
		calls.mockRestore();
	}
	expect(await readTranscriptBytes(scope, 17, TRANSCRIPT_READ_BYTES)).toEqual(
		bytes.subarray(17, 17 + TRANSCRIPT_READ_BYTES),
	);
	await dbOwnerTransaction(
		[
			{
				sql: "UPDATE source_import_chunks SET checksum = 'corrupt' WHERE byte_offset = ?",
				params: [TRANSCRIPT_CHUNK_BYTES],
				result: "run",
			},
		],
		options,
	);
	expect(await failure(readTranscriptBytes(scope, 0, TRANSCRIPT_READ_BYTES))).toContain("checksum mismatch");
}, 60_000);

test("owner rolls back evidence when ledger write fails and preserves imported outcome on replay", async () => {
	await dbOwnerTransaction(
		[
			{ sql: "UPDATE source_import_jobs SET state = 'running', lease_token = 'lease' WHERE id = 'job'", result: "run" },
			{
				sql: "INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES ('r','job','file','s','a',1,1,0,1,'hash','pending')",
				result: "run",
			},
			{
				sql: "CREATE TRIGGER fail_attempt BEFORE INSERT ON source_import_record_attempts BEGIN SELECT RAISE(ABORT, 'test ledger failure'); END",
				result: "run",
			},
		],
		options,
	);
	const commit = buildCompletedTranscriptCommit(
		{
			source: "signet",
			id: "one",
			harness: "h",
			agent_id: "a",
			session_key: "session",
			project: null,
			timestamp: "2024-01-01T00:00:00Z",
			message_count: 1,
			messages: [{ role: "user", content: "original" }],
		},
		{ agentId: "a", sourceId: "s", sourceRecordId: "r" },
	);
	const input = {
		author: LOCAL_AUTHOR,
		agentId: "a",
		jobId: "job",
		generation: 0,
		leaseToken: "lease",
		sourceId: "s",
		harness: "h",
		commits: [commit],
	};
	expect(await failure(dbOwnerTranscriptBulkCommit(input, options))).toContain("test ledger failure");
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT count(*) AS n FROM session_transcripts", result: "get", readonly: true },
			options,
		),
	).toEqual({ n: 0 });
	await dbOwnerTransaction([{ sql: "DROP TRIGGER fail_attempt", result: "run" }], options);
	expect(await dbOwnerTranscriptBulkCommit(input, options)).toMatchObject([{ outcome: "imported" }]);
	expect(await dbOwnerTranscriptBulkCommit(input, options)).toMatchObject([{ outcome: "imported" }]);
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT count(*) AS n FROM source_import_record_attempts", result: "get", readonly: true },
			options,
		),
	).toEqual({ n: 1 });
}, 20_000);

test.each([1, 4, 120])(
	"owner restart preserves turn publication for %i turns",
	async (turnCount) => {
		const dbPath = join(root, "test.db");
		const marker = join(root, "import-marker");
		const gate = join(root, "import-gate");
		const reconnect = async () => {
			await closeRegisteredDbOwnerMaintenance();
			await owner.close();
			owner = createDbOwnerClient({ dbPath });
			await owner.start();
			await owner.initialize(root);
			registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath, owner }));
		};
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = marker;
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS = "30000";
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE = gate;
		try {
			await reconnect();
		} finally {
			delete process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED;
			delete process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_PAUSE_MS;
			delete process.env.SIGNET_DB_OWNER_TEST_COMMIT_RESULT_GATE;
		}
		await dbOwnerTransaction(
			[
				{ sql: "UPDATE source_import_jobs SET state='running', lease_token='lease' WHERE id='job'", result: "run" },
				{
					sql: "INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES ('r','job','file','s','a',1,1,0,1,'hash','pending')",
					result: "run",
				},
			],
			options,
		);
		const body = turnCount === 1 ? "tiny" : "x".repeat(512 * 1024 - 32);
		const commit = buildCompletedTranscriptCommit(
			{
				source: "signet",
				id: "owner-loss",
				harness: "claude",
				agent_id: "a",
				session_key: "same",
				project: null,
				timestamp: "2024-01-01T00:00:00Z",
				message_count: turnCount,
				messages: Array.from({ length: turnCount }, (_, index) => ({
					role: index % 2 === 0 ? "user" : "assistant",
					content: `${index}:${body}`,
				})),
			},
			{ author: LOCAL_AUTHOR, agentId: "a", sourceId: "s", sourceRecordId: "r" },
		);
		const input = {
			author: LOCAL_AUTHOR,
			agentId: "a",
			jobId: "job",
			generation: 0,
			leaseToken: "lease",
			sourceId: "s",
			harness: "claude",
			commits: [commit],
		};
		await writeFile(gate, "");
		const interrupted = failure(dbOwnerTranscriptBulkCommit(input, { ...options, deadlineMs: 30_000 }));
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline && (await Bun.file(marker).text()) !== "result-wait\n") await Bun.sleep(10);
		expect(await Bun.file(marker).text()).toBe("result-wait\n");
		const kill = () => {
			const pid = owner.health().pid;
			if (!pid) throw new Error("Missing owner under test");
			process.kill(pid, "SIGKILL");
		};
		kill();
		expect(await interrupted).not.toBe("unexpected success");
		await reconnect();
		const read = (sql: string) => dbOwnerQuery({ sql, result: "get", readonly: true }, { ...options, lane: "read" });
		const state = () =>
			read(
				"SELECT r.status,t.turn_storage,t.turn_count,t.content,t.turn_staging IS NOT NULL AS staged, (SELECT count(*) FROM session_transcript_turns WHERE part=0) AS turns FROM source_import_records r JOIN session_transcripts t ON t.agent_id=r.agent_id AND t.session_key=r.canonical_key WHERE r.id='r'",
			);
		expect(await state()).toEqual(
			turnCount === 1
				? { status: "imported", turn_storage: 1, turn_count: 1, content: "", staged: 0, turns: 1 }
				: { status: "pending", turn_storage: 2, turn_count: 0, content: "", staged: 1, turns: 0 },
		);
		const metadata = async () => {
			const request = { action: "metadata", agentId: "a", sessionKey: commit.canonicalKey } as const;
			const reply = await dbOwnerReadTranscript(owner, request, { operation: "test.head" });
			return reply.action === "metadata" ? reply.metadata : undefined;
		};
		expect((await metadata())?.pin.bytes).toBe(turnCount === 1 ? Buffer.byteLength(`User: 0:${body}`) : undefined);
		const clean = async () => {
			while (!(await dbOwnerCleanTurnRows(owner, null)).done) {}
		};
		if (turnCount === 4) {
			await clean();
			expect(await read("SELECT count(*) AS n FROM session_transcripts")).toEqual({ n: 0 });
		}
		const startedAt = performance.now();
		expect(await dbOwnerTranscriptBulkCommit(input, { ...options, deadlineMs: 30_000 })).toMatchObject([
			{ outcome: "imported" },
		]);
		console.log(`import owner call (${turnCount} turns): ${Math.round(performance.now() - startedAt)} ms`);
		kill();
		await reconnect();
		expect(await dbOwnerTranscriptBulkCommit(input, options)).toMatchObject([{ outcome: "imported" }]);
		expect(await state()).toEqual({
			status: "imported",
			turn_storage: 1,
			turn_count: turnCount,
			content: "",
			staged: 0,
			turns: turnCount,
		});
		expect(await read("SELECT count(*) AS n FROM source_import_record_attempts")).toEqual({ n: 1 });
	},
	60_000,
);

test("maintenance waits for a staged import instead of clearing its stage", async () => {
	await dbOwnerTransaction(
		[
			{ sql: "UPDATE source_import_jobs SET state='running', lease_token='lease' WHERE id='job'", result: "run" },
			{
				sql: "INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES ('r','job','file','s','a',1,1,0,1,'hash','pending')",
				result: "run",
			},
		],
		options,
	);
	const commit = buildCompletedTranscriptCommit(
		{
			source: "signet",
			id: "staged",
			harness: "claude",
			agent_id: "a",
			session_key: "staged",
			project: null,
			timestamp: "2024-01-01T00:00:00Z",
			message_count: 60,
			messages: Array.from({ length: 60 }, (_, index) => ({ role: "user", content: `${index}${"x".repeat(200_000)}` })),
		},
		{ author: LOCAL_AUTHOR, agentId: "a", sourceId: "s", sourceRecordId: "r" },
	);
	const input = {
		author: LOCAL_AUTHOR,
		agentId: "a",
		jobId: "job",
		generation: 0,
		leaseToken: "lease",
		sourceId: "s",
		harness: "claude",
		commits: [commit],
	};
	const imported = owner.submit({ kind: "transcript_bulk_commit", input }, { ...options, deadlineMs: 30_000 });
	const cleanups = Array.from({ length: 8 }, () =>
		owner.submit<{ done: boolean }>(
			{ kind: "transcript_turn_cleanup", after: null },
			{ operation: "test.cleanup", lane: "maintenance", deadlineMs: 30_000 },
		),
	);
	expect(await imported.result).toMatchObject([{ outcome: "imported" }]);
	const whole = await imported.metrics;
	if (!whole) throw new Error("Import metrics missing");
	for (const cleanup of cleanups) {
		expect((await cleanup.result).done).toBe(true);
		const step = await cleanup.metrics;
		if (!step) throw new Error("Cleanup metrics missing");
		expect({ whole, step, apart: step.finishedAt <= whole.startedAt || step.startedAt >= whole.finishedAt }).toEqual({
			whole,
			step,
			apart: true,
		});
	}
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT turn_storage,turn_count,turn_staging FROM session_transcripts", result: "get", readonly: true },
			{ ...options, lane: "read" },
		),
	).toEqual({ turn_storage: 1, turn_count: 60, turn_staging: null });
}, 60_000);

test("a re-import leaves the stored conversation alone and reports changed content as a conflict", async () => {
	await dbOwnerTransaction(
		[
			{ sql: "UPDATE source_import_jobs SET state='running', lease_token='lease' WHERE id='job'", result: "run" },
			...Array.from({ length: 3 }, (_, index) => ({
				sql: "INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES (?,'job','file','s','a',?,?,?,1,'hash','pending')",
				params: [`r${index}`, index + 1, index + 1, index],
				result: "run" as const,
			})),
		],
		options,
	);
	const apply = (record: number, content: string) =>
		dbOwnerTranscriptBulkCommit(
			{
				author: LOCAL_AUTHOR,
				agentId: "a",
				jobId: "job",
				generation: 0,
				leaseToken: "lease",
				sourceId: "s",
				harness: "claude",
				commits: [
					buildCompletedTranscriptCommit(
						{
							source: "signet",
							id: "amend",
							harness: "claude",
							agent_id: "a",
							session_key: "amend",
							project: null,
							timestamp: "2024-01-01T00:00:00Z",
							message_count: 2,
							messages: [
								{ role: "user", content },
								{ role: "assistant", content: "anchor" },
							],
						},
						{ author: LOCAL_AUTHOR, agentId: "a", sourceId: "s", sourceRecordId: `r${record}` },
					),
				],
			},
			options,
		);
	const head = () =>
		dbOwnerQuery<{ turn_revision: number; content_hash: string }>(
			{
				sql: "SELECT turn_revision,content_hash FROM session_transcripts WHERE agent_id='a'",
				result: "get",
				readonly: true,
			},
			{ ...options, lane: "read" },
		);
	expect(await apply(0, "original")).toMatchObject([{ outcome: "imported" }]);
	const before = await head();
	expect(await apply(1, "original")).toMatchObject([{ outcome: "duplicate" }]);
	expect(await head()).toEqual(before);
	expect(await apply(2, "amended")).toMatchObject([{ outcome: "conversation_identity_conflict" }]);
	expect(await head()).toEqual(before);
	expect(
		await dbOwnerQuery(
			{
				sql: "SELECT p.content FROM session_transcript_turns p JOIN session_transcripts h USING(agent_id,session_key) WHERE p.revision<=h.turn_revision AND (p.retired IS NULL OR p.retired>h.turn_revision) ORDER BY p.position,p.part",
				result: "all",
				readonly: true,
			},
			{ ...options, lane: "read" },
		),
	).toEqual([{ content: "\nUser: original" }, { content: "\nAssistant: anchor" }]);
}, 20_000);

test("HTTP chunk upload, finalize and raw export work on the host platform", async () => {
	const previousAgent = process.env.SIGNET_AGENT_ID;
	const previousPath = process.env.SIGNET_PATH;
	process.env.SIGNET_AGENT_ID = "a";
	process.env.SIGNET_PATH = root;
	try {
		const app = new Hono();
		registerTranscriptImportRoutes(app);
		const content = Buffer.from("malformed but retained\r\n");
		const url = "/api/sources/imports/job/files/file";
		const uploaded = await app.request(url, {
			method: "PATCH",
			headers: { "upload-length": String(content.length), "upload-offset": "0", "upload-checksum": checksum(content) },
			body: content,
		});
		expect(uploaded.status).toBe(200);
		process.env.SIGNET_PATH = join(root, "selected-later");
		const finalized = await app.request(`${url}/finalize`, { method: "POST" });
		process.env.SIGNET_PATH = root;
		expect(finalized.status).toBe(201);
		expect(loadSourcesConfig(root).sources).toHaveLength(1);
		expect(loadSourcesConfig(join(root, "selected-later")).sources).toHaveLength(0);
		const exported = await app.request(`${url}/content`);
		expect(exported.status).toBe(200);
		expect(Buffer.from(await exported.arrayBuffer())).toEqual(content);
		const denied = await app.request(`${url}/content?agentId=b`);
		expect(denied.status).toBe(403);
	} finally {
		if (previousAgent === undefined) delete process.env.SIGNET_AGENT_ID;
		else process.env.SIGNET_AGENT_ID = previousAgent;
		if (previousPath === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previousPath;
	}
}, 20_000);

test("worker imports mixed harnesses and malformed evidence without filesystem copies", async () => {
	const record = (id: number) =>
		JSON.stringify({
			source: "signet",
			id: String(id),
			harness: id % 2 ? "claude" : "codex",
			agent_id: "foreign",
			session_key: String(id),
			project: null,
			timestamp: "2024-01-01T00:00:00Z",
			message_count: 1,
			messages: [{ role: "tool", content: "  original\\n" }],
		});
	const content = Buffer.from(`${Array.from({ length: 60 }, (_, i) => record(i)).join("\n")}\nmalformed\n`);
	await beginTranscriptUpload(scope, content.length);
	await appendTranscriptChunk(scope, 0, content, checksum(content));
	await sealTranscriptUpload(scope);
	await dbOwnerTransaction(
		[
			{ sql: "UPDATE source_import_files SET state = 'ready', source_id = 's' WHERE id = 'file'", result: "run" },
			{
				sql: "UPDATE source_import_jobs SET state = 'queued', error = 'import worker stopped' WHERE id = 'job'",
				result: "run",
			},
		],
		options,
	);
	const worker = startTranscriptImportWorker({ store: createOwnerTranscriptImportStore(), agentId: "a", pollMs: 10 });
	try {
		const deadline = Date.now() + 10_000;
		let state: unknown;
		while (Date.now() < deadline) {
			state = await dbOwnerQuery<{ state: string; error: string | null }>(
				{
					sql: "SELECT state,total,imported,rejected,pending,error FROM source_import_jobs WHERE id = 'job'",
					result: "get",
					readonly: true,
				},
				options,
			);
			if (
				typeof state === "object" &&
				state !== null &&
				"state" in state &&
				state.state === "completed_with_rejections"
			)
				break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(state).toEqual({
			state: "completed_with_rejections",
			total: 61,
			imported: 60,
			rejected: 1,
			pending: 0,
			error: null,
		});
		expect(
			await dbOwnerQuery(
				{
					sql: "SELECT count(*) AS n FROM session_transcripts WHERE agent_id = 'a' AND source_id = 's'",
					result: "get",
					readonly: true,
				},
				options,
			),
		).toEqual({ n: 60 });
	} finally {
		await worker.stop();
	}
}, 20_000);

test("pause and cancel fence stale commits; cancellation resumes bounded cleanup", async () => {
	const store = createOwnerTranscriptImportStore();
	const run = (operation: "control" | "finalize", payload: Record<string, unknown>) =>
		store.run({ kind: "source_import", operation, jobId: "job", agentId: "a", payload });
	const content = Buffer.alloc(2 * TRANSCRIPT_CHUNK_BYTES, 65);
	await beginTranscriptUpload(scope, content.length + 1);
	await appendTranscriptChunk(scope, 0, content, checksum(content));
	await dbOwnerTransaction(
		[{ sql: "UPDATE source_import_jobs SET state = 'running', lease_token = 'lease' WHERE id = 'job'", result: "run" }],
		options,
	);
	await run("control", { control: "pause" });
	expect(await failure(run("finalize", { generation: 0, leaseToken: "lease" }))).toContain("precondition");
	expect(
		await dbOwnerQuery(
			{
				sql: "SELECT state,generation,lease_token FROM source_import_jobs WHERE id = 'job'",
				result: "get",
				readonly: true,
			},
			options,
		),
	).toEqual({ state: "paused", generation: 1, lease_token: null });
	await run("control", { control: "cancel" });
	await purgeTranscriptBytes(scope, () => false);
	expect(await failure(readTranscriptBytes(scope, 0))).toContain("unavailable");
	await cleanupCancelledTranscriptImport("a", "job");
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT cleanup_state FROM source_import_jobs WHERE id = 'job'", result: "get", readonly: true },
			options,
		),
	).toEqual({ cleanup_state: "complete" });
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT count(*) AS n FROM source_import_chunks", result: "get", readonly: true },
			options,
		),
	).toEqual({ n: 0 });
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT reserved_bytes FROM source_import_capacity", result: "get", readonly: true },
			options,
		),
	).toEqual({ reserved_bytes: 0 });
}, 20_000);

test("finalize refuses pending records and rejection audit retains its source", async () => {
	await dbOwnerTransaction(
		[
			{
				sql: "UPDATE source_import_jobs SET state = 'running', lease_token = 'lease', total = 1, pending = 1 WHERE id = 'job'",
				result: "run",
			},
			{ sql: "UPDATE source_import_files SET state = 'completed' WHERE id = 'file'", result: "run" },
			{
				sql: "INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES ('r','job','file','s','a',1,1,0,1,'hash','pending')",
				result: "run",
			},
		],
		options,
	);
	const store = createOwnerTranscriptImportStore();
	const operation = { kind: "source_import", jobId: "job", agentId: "a" } as const;
	expect(
		await failure(store.run({ ...operation, operation: "finalize", payload: { generation: 0, leaseToken: "lease" } })),
	).toContain("precondition");
	await store.run({
		...operation,
		operation: "reject",
		payload: { recordId: "r", sourceId: "s", generation: 0, leaseToken: "lease", code: "malformed" },
	});
	await dbOwnerTransaction([{ sql: "DELETE FROM source_import_records WHERE id = 'r'", result: "run" }], options);
	expect(
		await dbOwnerQuery(
			{
				sql: "SELECT source_id,outcome FROM source_import_record_attempts WHERE record_id = 'r'",
				result: "get",
				readonly: true,
			},
			options,
		),
	).toEqual({ source_id: "s", outcome: "rejected" });
}, 20_000);

function http(): Hono {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("author", SYSTEM_AUTHOR);
		await next();
	});
	registerTranscriptImportRoutes(app);
	return app;
}

test("HTTP validates bounded manifests and preserves duplicate mode on Windows", async () => {
	const app = http();
	for (const files of [
		[],
		Array.from({ length: 26 }, () => ({ name: "x" })),
		[{ name: "" }],
		[{ name: "x".repeat(1025) }],
	]) {
		expect(
			(
				await app.request("/api/sources/imports", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ files }),
				})
			).status,
		).toBe(400);
	}
	const response = await app.request("/api/sources/imports", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ files: [{ name: "x" }], duplicateMode: "reimport" }),
	});
	expect(response.status).toBe(201);
	expect(await response.json()).toMatchObject({ duplicateMode: "reimport", state: "staging" });
}, 20_000);

test("concurrent chunks cannot replace bytes; interrupted reset is retryable", async () => {
	const content = Buffer.alloc(TRANSCRIPT_CHUNK_BYTES, 65);
	await beginTranscriptUpload(scope, content.length + 1);
	const results = await Promise.allSettled([
		appendTranscriptChunk(scope, 0, content, checksum(content)),
		appendTranscriptChunk(scope, 0, content, checksum(content)),
	]);
	expect(results.some((result) => result.status === "fulfilled")).toBe(true);
	expect((await transcriptUpload(scope)).upload_offset).toBe(content.length);
	await purgeTranscriptBytes(scope, () => false);
	const reset = await http().request("/api/sources/imports/job/files/file/reset", { method: "POST" });
	expect(reset.status).toBe(200);
	expect(await reset.json()).toMatchObject({ upload_generation: 1, upload_offset: 0, storage_state: "uploading" });
	expect(await failure(appendTranscriptChunk(scope, 0, content, checksum(content)))).toContain(
		"Upload offset conflict",
	);
}, 20_000);

test("a reset upload exports its current generation without a special read header", async () => {
	const app = http();
	expect((await app.request("/api/sources/imports/job/files/file/reset", { method: "POST" })).status).toBe(200);
	const content = Buffer.from("new generation\n"),
		resetScope = { ...scope, generation: 1 };
	await beginTranscriptUpload(resetScope, content.length);
	await appendTranscriptChunk(resetScope, 0, content, checksum(content));
	expect(
		(
			await app.request("/api/sources/imports/job/files/file/finalize", {
				method: "POST",
				headers: { "upload-generation": "1" },
			})
		).status,
	).toBe(201);
	const exported = await app.request("/api/sources/imports/job/files/file/content");
	expect(await exported.text()).toBe(content.toString());
}, 20_000);

test("failed streamed upload retains its durable prefix and cancel prevents finalization", async () => {
	const content = Buffer.alloc(1024 ** 2, 65);
	async function* broken() {
		yield content;
		throw new Error("transport interrupted");
	}
	expect(await failure(uploadTranscriptStream(scope, content.length + 1, broken()))).toContain("transport interrupted");
	expect((await transcriptUpload(scope)).upload_offset).toBe(content.length);
	const cancelled = await http().request("/api/sources/imports/job/cancel", { method: "POST" });
	expect(cancelled.status).toBe(200);
	expect((await http().request("/api/sources/imports/job/files/file/finalize", { method: "POST" })).status).toBe(409);
}, 20_000);

test("retry prepares only recoverable rejections and never reopens cancelled jobs", async () => {
	await dbOwnerTransaction(
		[
			{
				sql: "UPDATE source_import_jobs SET state = 'completed_with_rejections', rejected = 2,total = 2 WHERE id = 'job'",
				result: "run",
			},
			{
				sql: "UPDATE source_import_files SET state = 'completed',storage_state = 'sealed' WHERE id = 'file'",
				result: "run",
			},
			...["temporary", "malformed"].map((code, i) => ({
				sql: "INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status,rejection_code) VALUES (?,'job','file','s','a',?,?,?,1,'hash','rejected',?)",
				params: [String(i), i + 1, i + 1, i, code],
				result: "run" as const,
			})),
		],
		options,
	);
	const app = http();
	await app.request("/api/sources/imports/job/retry", { method: "POST" });
	expect(await prepareTranscriptRetry("job", "a", 1)).toBe(true);
	expect(
		await dbOwnerQuery(
			{ sql: "SELECT pending,rejected FROM source_import_jobs WHERE id = 'job'", result: "get", readonly: true },
			options,
		),
	).toEqual({ pending: 1, rejected: 1 });
	await app.request("/api/sources/imports/job/cancel", { method: "POST" });
	const retry = await app.request("/api/sources/imports/job/retry", { method: "POST" });
	expect(await retry.json()).toMatchObject({ changed: false });
}, 20_000);

test("export preserves array messages, filters scope and streams records larger than the IPC limit", async () => {
	const messages = [
		{ role: "tool", content: `  exact\n${"x".repeat(1100 * 1024)}` },
		{ role: "unknown", content: "" },
	];
	await dbOwnerTransaction(
		[
			{
				sql: "INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at) VALUES ('export','a','','h','2026-01-01')",
				result: "run",
			},
		],
		options,
	);
	const content = JSON.stringify(messages);
	for (let offset = 0; offset < content.length; offset += 64 * 1024)
		await dbOwnerTransaction(
			[
				{
					sql: "UPDATE session_transcripts SET content = content || ? WHERE session_key = 'export' AND agent_id = 'a'",
					params: [content.slice(offset, offset + 64 * 1024)],
					result: "run",
				},
			],
			options,
		);
	const exported = await http().request("/api/sources/imports/export/transcripts?limit=1&json=true");
	expect(exported.status).toBe(200);
	expect(await exported.json()).toMatchObject([{ agent_id: "a", message_count: 2, messages }]);
	expect((await http().request("/api/sources/imports/export/transcripts?agentId=b")).status).toBe(403);
}, 20_000);

async function importUploaded(upload: Buffer): Promise<unknown> {
	await beginTranscriptUpload(scope, upload.length);
	for (let offset = 0; offset < upload.length; offset += TRANSCRIPT_CHUNK_BYTES) {
		const chunk = upload.subarray(offset, offset + TRANSCRIPT_CHUNK_BYTES);
		await appendTranscriptChunk(scope, offset, chunk, checksum(chunk));
	}
	await sealTranscriptUpload(scope);
	await dbOwnerTransaction(
		[
			{ sql: "UPDATE source_import_files SET state = 'ready', source_id = 's' WHERE id = 'file'", result: "run" },
			{ sql: "UPDATE source_import_jobs SET state = 'queued' WHERE id = 'job'", result: "run" },
		],
		options,
	);
	const worker = startTranscriptImportWorker({ store: createOwnerTranscriptImportStore(), agentId: "a", pollMs: 10 });
	try {
		let state: unknown;
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			state = await dbOwnerQuery(
				{
					sql: "SELECT state,total,imported,rejected,pending FROM source_import_jobs WHERE id = 'job'",
					result: "get",
					readonly: true,
				},
				options,
			);
			if (JSON.stringify(state).includes("completed")) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		return state;
	} finally {
		await worker.stop();
	}
}

test("an imported conversation is exported with the messages it was imported with", async () => {
	const messages = [
		{ role: "system", content: "You are terse." },
		{ role: "user", content: "run this:\n    if x:\n        y()\n\nAssistant: not really, I typed this" },
		{ role: "tool", content: "  col1   col2\n  a      b\n" },
		{ role: "unknown", content: "  no role \r\n" },
		{ role: "assistant", content: "" },
		{ role: "user", content: `é🎈 ${"long line ".repeat(120_000)}\nTool: typed` },
		{ role: "assistant", content: "done" },
	];
	const conversation = (id: string, said: readonly unknown[]) => ({
		source: "signet",
		id,
		harness: "h",
		agent_id: "a",
		session_key: id,
		project: null,
		timestamp: "2026-01-01T00:00:00Z",
		message_count: said.length,
		messages: said,
	});
	const single = [{ role: "unknown", content: "[note] keep  \n  this " }];
	const upload = [conversation("many", messages), conversation("single", single)];
	expect(await importUploaded(Buffer.from(upload.map((line) => `${JSON.stringify(line)}\n`).join("")))).toMatchObject({
		state: "completed",
		imported: 2,
	});
	const exported = z
		.array(z.object({ messages: z.array(z.object({ role: z.string(), content: z.string() })) }))
		.parse(await (await http().request("/api/sources/imports/export/transcripts?json=true")).json());
	expect(exported.map((line) => line.messages).sort((a, b) => b.length - a.length)).toEqual([messages, single]);
}, 30_000);

test("a transcript with an extra summary kind survives a round trip", async () => {
	await dbOwnerTransaction(
		[
			{
				sql: "INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at) VALUES ('kept','a','User: keep me','h','2026-01-01')",
				result: "run",
			},
		],
		options,
	);
	const app = new Hono();
	registerTranscriptImportRoutes(app);
	const line = await (await app.request("/api/sources/imports/export/transcripts?agentId=a")).text();

	const state = await importUploaded(Buffer.from(`${JSON.stringify({ ...JSON.parse(line), kind: "summary" })}\n`));

	expect(state).toEqual({ state: "completed", total: 1, imported: 1, rejected: 0, pending: 0 });
}, 20_000);

test("the export holds importable transcripts only and logs what it left out", async () => {
	for (const [key, content] of [
		["plain", "hello without roles"],
		["roles", "User: hi\nAssistant: there"],
		["blank", ""],
	])
		await dbOwnerTransaction(
			[
				{
					sql: "INSERT INTO session_transcripts (session_key,agent_id,content,harness,created_at) VALUES (?,'a',?,'h','2026-01-01')",
					params: [key ?? "", content ?? ""],
					result: "run",
				},
			],
			options,
		);
	const app = new Hono();
	registerTranscriptImportRoutes(app);
	const logged: unknown[] = [];
	const capture = (entry: { readonly message: string; readonly data?: unknown }): void => {
		if (entry.message === "Export left out conversations with no message text") logged.push(entry.data);
	};
	logger.on("log", capture);
	const narrowed = await (
		await app.request("/api/sources/imports/export/transcripts?agentId=a&messagesOnly=true&json=true")
	).json();
	expect(narrowed).toMatchObject([{ session_key: "roles" }]);
	expect(narrowed).toHaveLength(1);
	expect(logged).toEqual([{ skipped: 2 }]);

	const exported = Buffer.from(
		await (await app.request("/api/sources/imports/export/transcripts?agentId=a")).arrayBuffer(),
	);
	const lines = exported.toString("utf8").trim().split("\n");
	logger.off("log", capture);
	expect(lines).toHaveLength(2);
	expect(logged).toEqual([{ skipped: 2 }, { skipped: 1 }]);
	expect(exported.toString("utf8")).toContain('"messages":[{"role":"unknown","content":"hello without roles"}]');

	expect(await importUploaded(exported)).toEqual({
		state: "completed",
		total: 2,
		imported: 2,
		rejected: 0,
		pending: 0,
	});
}, 20_000);

test("upload offsets remain exact beyond 4 GiB without allocating a giant fixture", async () => {
	const offset = 5 * 1024 ** 3,
		length = 12 * 1024 ** 3;
	await dbOwnerTransaction(
		[
			{
				sql: "UPDATE source_import_files SET upload_size = ?, upload_offset = ? WHERE id = 'file'",
				params: [length, offset],
				result: "run",
			},
		],
		options,
	);
	const chunk = Buffer.alloc(TRANSCRIPT_CHUNK_BYTES, 97);
	expect(await appendTranscriptChunk(scope, offset, chunk, checksum(chunk))).toBe(offset + chunk.length);
	expect(await readTranscriptBytes(scope, offset)).toEqual(chunk);
}, 20_000);

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"legacy migration verifies bytes, retires canonical files, and repairs counters idempotently",
	async () => {
		const record = {
			source: "signet",
			id: "legacy",
			harness: "h",
			agent_id: "a",
			session_key: "old",
			project: null,
			timestamp: "2024-01-01T00:00:00Z",
			message_count: 1,
			messages: [{ role: "tool", content: "  exact\n" }],
		} as const;
		const content = Buffer.from(`${JSON.stringify(record)}\n`);
		const managed = "imports/transcripts/legacy/source.jsonl";
		await mkdir(join(root, "imports/transcripts/legacy"), { recursive: true });
		await mkdir(join(root, "transcripts"), { recursive: true });
		await writeFile(join(root, managed), content);
		const commit = buildCompletedTranscriptCommit(record, {
			agentId: "a",
			sourceId: "s",
			sourceRecordId: "r",
			sourcePath: managed,
		});
		const canonical = join(
			root,
			"transcripts",
			`${createHash("sha256").update("a\0h").digest("hex").slice(0, 24)}.jsonl`,
		);
		await writeFile(canonical, canonicalTranscriptLine(commit));
		await dbOwnerTransaction(
			[
				{
					sql: "UPDATE source_import_files SET source_id = 's',storage_state = 'legacy',state = 'completed',managed_path = ?,content_hash = ?,size_bytes = ?,checkpoint_byte_offset = ?,checkpoint_ordinal = 1,record_count = 1 WHERE id = 'file'",
					params: [managed, checksum(content), content.length, content.length],
					result: "run",
				},
				{
					sql: "UPDATE source_import_jobs SET state = 'completed',total = 99,imported = 0 WHERE id = 'job'",
					result: "run",
				},
				{
					sql: "INSERT INTO source_import_records (id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES ('r','job','file','s','a',1,1,0,?,?,'imported')",
					params: [content.length, checksum(content.subarray(0, -1))],
					result: "run",
				},
				{ sql: "INSERT INTO source_import_migrations (agent_id) VALUES ('a')", result: "run" },
			],
			options,
		);
		await migrateTranscriptImports(root, "a", () => true);
		await migrateTranscriptImports(root, "a", () => true);
		expect(await readTranscriptBytes(scope, 0)).toEqual(content);
		expect(await failure(access(join(root, managed)))).toContain("ENOENT");
		expect(await failure(access(canonical))).toContain("ENOENT");
		expect(
			await dbOwnerQuery(
				{ sql: "SELECT total,imported FROM source_import_jobs WHERE id = 'job'", result: "get", readonly: true },
				options,
			),
		).toEqual({ total: 1, imported: 1 });
	},
	20_000,
);

test("replacement cannot register a Source while its deletion lease is active", async () => {
	const content = Buffer.from('{"sessionKey":"replacement-race"}\n');
	const existing = addImportedSource(
		{ fileName: "existing.jsonl", contentHash: checksum(content), format: "jsonl", agentId: "a" },
		root,
	);
	if (!existing.ok) throw new Error(`Could not seed existing Source: ${existing.error}`);
	const releaseDeletion = beginSourceDeletion(existing.source.id);
	expect(releaseDeletion).toBeDefined();
	if (releaseDeletion === undefined) throw new Error("Could not acquire the Source deletion lease");

	try {
		await createJob({
			principal: { kind: "local" },
			jobId: "replace-job",
			agentId: "a",
			duplicateMode: "replace",
			files: [{ id: "replace-file", name: "replacement.jsonl" }],
		});
		const url = "/api/sources/imports/replace-job/files/replace-file";
		const uploaded = await http().request(url, {
			method: "PATCH",
			headers: {
				"upload-length": String(content.length),
				"upload-offset": "0",
				"upload-generation": "0",
				"upload-checksum": checksum(content),
			},
			body: content,
		});
		expect(uploaded.status).toBe(200);

		const finalized = await http().request(`${url}/finalize`, { method: "POST" });
		expect(finalized.status).toBe(409);
		expect(loadSourcesConfig(root).sources.find((source) => source.id === existing.source.id)?.generation).toBe(
			existing.source.generation,
		);
	} finally {
		releaseDeletion();
	}
}, 20_000);

test("binding failure cannot publish a Source and legacy cancellation still reconciles", async () => {
	const content = Buffer.from("retained evidence\n");
	await beginTranscriptUpload(scope, content.length);
	await appendTranscriptChunk(scope, 0, content, checksum(content));
	await dbOwnerTransaction(
		[
			{
				sql: "CREATE TRIGGER fail_source_binding BEFORE UPDATE OF source_id ON source_import_files BEGIN SELECT RAISE(ABORT,'binding interrupted'); END",
				result: "run",
			},
		],
		options,
	);
	const app = http();
	expect((await app.request("/api/sources/imports/job/files/file/finalize", { method: "POST" })).status).toBe(409);
	expect(loadSourcesConfig(root).sources).toHaveLength(0);
	const legacy = addImportedSource(
		{ fileName: "test.jsonl", contentHash: checksum(content), format: "jsonl", agentId: "a", importKey: "job:file:0" },
		root,
	);
	if (!legacy.ok) throw new Error(legacy.error);
	const source = legacy.source;
	await dbOwnerTransaction([{ sql: "DROP TRIGGER fail_source_binding", result: "run" }], options);
	await app.request("/api/sources/imports/job/cancel", { method: "POST" });
	expect(
		await dbOwnerQuery(
			{
				sql: "SELECT source_id,storage_state,state FROM source_import_files WHERE id = 'file'",
				result: "get",
				readonly: true,
			},
			options,
		),
	).toEqual({ source_id: source?.id, storage_state: "sealed", state: "ready" });
	expect(await readTranscriptBytes(scope, 0)).toEqual(content);
}, 20_000);

test("cancellation reclaims sealed evidence that never registered a Source", async () => {
	const content = Buffer.from("unregistered\n");
	await beginTranscriptUpload(scope, content.length);
	await appendTranscriptChunk(scope, 0, content, checksum(content));
	await sealTranscriptUpload(scope);
	await http().request("/api/sources/imports/job/cancel", { method: "POST" });
	expect((await transcriptUpload(scope)).storage_state).toBe("purged");
	expect(loadSourcesConfig(root).sources).toHaveLength(0);
}, 20_000);

test("legacy paths cannot escape the managed transcript subtree", () => {
	expect(() => resolveManagedTranscriptPath(root, "../outside.jsonl")).toThrow("escapes workspace");
	expect(() => resolveManagedTranscriptPath(root, "memory/memories.db")).toThrow("escapes workspace");
});

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"legacy migration refuses symlinks instead of copying external evidence",
	async () => {
		const external = join(root, "external.jsonl"),
			link = join(root, "imports/transcripts/source.jsonl");
		await mkdir(join(root, "imports/transcripts"), { recursive: true });
		await writeFile(external, "private");
		await symlink(external, link);
		expect(await failure(openContainedTranscriptFile(root, link, constants.O_RDONLY))).toContain("symlink");
		await access(external);
	},
);
