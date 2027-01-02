import { Database } from "bun:sqlite";
import { isolationCall, migrate, open, openConnection } from "@signet/core-binding";
import { afterEach, describe, expect, test, setSystemTime, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DB_OWNER_HARD_DEADLINE_GRACE_MS,
	createDbOwnerClient,
	type DbOwnerSubmitOptions,
	DB_OWNER_CANCEL_REGISTRY_MAX_AGE_MS,
	DbOwnerAdmissionError,
	DbOwnerCancelledError,
	DbOwnerDeadlineError,
	DbOwnerDiedError,
	DbOwnerWritesBlockedError,
	MAX_DB_OWNER_PENDING_JOBS,
	MAX_DB_OWNER_WORK_UNITS,
} from "./client";
import type { DbOwnerRequest } from "./protocol";
import { getDreamingCapability } from "../../dreaming/operations/capabilities";
import { shouldRecordDbOwnerCancellation } from "./db-owner-worker";
import { findSqliteVecExtension } from "../../../../core/binding/test/sqlite-vec";
import { startEmbeddingIndexMigration } from "../../embeddings/index/migration";
import { closeDbAccessor, getDbAccessor, initDbAccessor, initDbAccessorLite } from "./accessor";
import { closeDbOwnerDuringShutdown } from "../../runtime/shutdown/shutdown";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
	ownerHasPendingVecBackfill,
	runOwnerMaintenanceWithRetry,
} from "../maintenance/maintenance";
import { recallThroughDbOwner } from "./recall";
import { dbOwnerQuery, dbOwnerVacuumConversion, getDbOwner, startDbOwnerWithRole } from "./runtime";
import { MigrationControlBoundary, WorkspaceMigrationRetryableError } from "../maintenance/workspace-writer-barrier";

function makeDb(): { readonly directory: string; readonly path: string } {
	const directory = mkdtempSync(join(tmpdir(), "signet-db-owner-"));
	const path = join(directory, "memory.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
	const db = new Database(path);
	db.prepare("INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')").run(
		"m1",
		"owner-routed recall",
	);
	db.close(true);
	return { directory, path };
}

function makeLegacyVacuumDb(): { readonly directory: string; readonly path: string } {
	const fixture = makeDb();
	const db = openConnection(fixture.path, { networkFilesystem: false, now: new Date().toISOString() });
	try {
		db.exec("PRAGMA auto_vacuum=NONE; VACUUM");
	} finally {
		db.close();
	}
	return fixture;
}

async function makeMigratedDb(): Promise<{ readonly directory: string; readonly path: string }> {
	const directory = mkdtempSync(join(tmpdir(), "signet-db-owner-migrated-"));
	const path = join(directory, "memory.db");
	const previousPath = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = directory;
	mkdirSync(join(directory, "memory"), { recursive: true });
	await closeDbAccessor();
	initDbAccessor(path);
	await closeDbAccessor();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	return { directory, path };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const startedAt = Date.now();
	while (!predicate()) {
		if (Date.now() - startedAt > timeoutMs) throw new Error("condition did not become true");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function signalled(pid: number): boolean {
	if (process.platform !== "linux") return true;
	try {
		return /^(?:State:\s+Z|CoreDumping:\s+1)/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
	} catch {
		return true;
	}
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected rejection");
}
async function rejectedThrow(promise: Promise<unknown>): Promise<() => never> {
	const error = await rejected(promise);
	return () => {
		throw error;
	};
}

describe("DB owner client", () => {
	test("paused embedding startup repairs legacy admission without starting a model build", async () => {
		let native: typeof import("@signet/native");
		try {
			native = await import("@signet/native");
		} catch (error) {
			throw new Error("This vector admission test requires bun run build:native", { cause: error });
		}
		if (typeof native.vectorToBlob !== "function")
			throw new Error("This vector admission test requires a current bun run build:native");
		const fixture = await makeMigratedDb();
		const extension = findSqliteVecExtension();
		if (!extension) throw Error("vec_required");
		const setup = new Database(fixture.path);
		setup.loadExtension(extension);
		const vector = new Float32Array(768);
		vector[0] = 1;
		setup.exec(
			"INSERT INTO memories(id,content,created_at,updated_at,agent_id) VALUES('paused-memory','fixture','2020','2020','default')",
		);
		setup
			.prepare(
				"INSERT INTO embeddings(id,content_hash,source_type,source_id,vector,dimensions,created_at,agent_id,chunk_text) VALUES('paused-vector','hash','memory','paused-memory',?,768,'2020','default','')",
			)
			.run(vector);
		setup.prepare("INSERT INTO vec_embeddings(id,embedding) VALUES('paused-vector',?)").run(vector);
		setup.exec("UPDATE vector_shard_repairs SET phase='pending',active_generation=0 WHERE projection='vec_embeddings'");
		setup.close();
		const owned = createDbOwnerClient({ dbPath: fixture.path });
		await owned.initialize(fixture.directory);
		initDbAccessorLite(
			fixture.path,
			"builtin:sqlite-vec",
			() => owned.health(),
			() => owned.retireWrites(),
		);
		const accessor = getDbAccessor();
		try {
			const searchHandle = open(fixture.path, {
				readonly: true,
				networkFilesystem: false,
				now: new Date().toISOString(),
			});
			const db = searchHandle.connection();
			try {
				const before = db.query("SELECT * FROM embedding_index_state").all();
				const handle = await startEmbeddingIndexMigration({
					accessor,
					owner: owned,
					paused: true,
					configured: {
						provider: "ollama",
						model: "must-not-build",
						dimensions: 768,
						base_url: "http://127.0.0.1:11434",
					},
					fetchEmbedding: async () => {
						throw Error("unexpected_derivation");
					},
					checkProvider: async () => {
						throw Error("unexpected_provider");
					},
					pollMs: 1,
					batchSize: 1,
				});
				try {
					expect(handle).toBeNull();
					expect(db.query("SELECT * FROM embedding_index_state").all()).toEqual(before);
					expect(
						isolationCall(searchHandle, "search.vector", {
							reader: {
								principal: { kind: "local" },
								requestedReach: { kind: "own", agentId: "default" },
								projects: null,
								now: new Date().toISOString(),
							},
							queryEmbedding: [...vector],
							filters: {},
							currentOnly: true,
							limit: 1,
							maxScanRows: 1,
						}),
					).toMatchObject({ completeness: "complete", results: [{ id: "paused-memory" }] });
				} finally {
					await handle?.stop();
				}
			} finally {
				db.close();
			}
		} finally {
			await owned.close();
			await closeDbAccessor();
			rmSync(fixture.directory, { recursive: true, force: true });
		}
	});
	test("routes imported-source attention through the explicit agent and effective source label", async () => {
		const fixture = await makeMigratedDb();
		const setup = new Database(fixture.path);
		setup.exec(
			"INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES('attention-agent','Attention agent','legacy','now','now'); INSERT INTO classifications(id,name) VALUES('cls_import_secret','Import secret'); INSERT INTO compartments(id,key) VALUES(17,'cls_import_secret'); INSERT INTO compartment_members(compartment_id,classification_id) VALUES(17,'cls_import_secret'); INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('source','source-note','attention-agent','cls_import_secret'); INSERT INTO session_transcripts(agent_id,session_key,source_id,content,compartment_id,created_at,completed_at) VALUES('attention-agent','imported-session','source-note','Imported evidence',17,'now','now')",
		);
		setup.close(true);
		const owned = createDbOwnerClient({ dbPath: fixture.path });
		await owned.initialize();
		try {
			await owned.ready;
			const result = await owned.submit(
				{ kind: "dreaming_imported_source_attention", agentId: "attention-agent", sourceId: "source-note" },
				{ operation: "test.imported-attention", lane: "write", deadlineMs: 5000, estimatedWorkUnits: 200 },
			).result;
			expect(result).toEqual({ ok: true });
			const db = new Database(fixture.path, { readonly: true });
			try {
				expect(db.query("SELECT agent_id,compartment_id,subject_ref FROM dreaming_attention").all()).toEqual([
					{ agent_id: "attention-agent", compartment_id: 17, subject_ref: "source:source-note" },
				]);
				expect(
					db.query("SELECT evidence_kind,evidence_id FROM evidence_citations WHERE derived_kind='attention'").all(),
				).toEqual([{ evidence_kind: "transcript", evidence_id: "imported-session" }]);
			} finally {
				db.close(true);
			}
		} finally {
			await owned.close();
			rmSync(fixture.directory, { recursive: true, force: true });
		}
	}, 20000);
	let client: ReturnType<typeof createDbOwnerClient> | null = null;
	let directory: string | null = null;

	afterEach(async () => {
		await closeDbOwnerDuringShutdown({
			stopBackground: () => Promise.resolve(),
			closeMaintenance: () => closeRegisteredDbOwnerMaintenance(),
			closeOwner: async () => {
				try {
					await client?.close();
				} catch (error) {
					if (process.env.SIGNET_CORE_ASAN !== "1" || !(error instanceof DbOwnerDiedError)) throw error;
					await waitFor(() => client?.health().state === "closed", 30_000);
				}
			},
		});
		client = null;
		if (directory !== null)
			for (let attempt = 0; ; attempt++) {
				try {
					rmSync(directory, { recursive: true, force: true });
					break;
				} catch (error) {
					if (attempt === 5 || !(error instanceof Error) || !("code" in error) || error.code !== "EBUSY") throw error;
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			}
		directory = null;
	});

	function processExists(pid: number): boolean {
		if (process.platform === "win32") {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		}
		try {
			const status = readFileSync(`/proc/${pid}/status`, "utf8");
			if (/^State:\s+Z/m.test(status)) return false;
			execFileSync("kill", ["-0", String(pid)], { stdio: "ignore" });
			return true;
		} catch {
			return false;
		}
	}

	function assertNoSurvivors(spawnedPids: ReadonlySet<number>): void {
		const survivors = [...spawnedPids].filter(processExists);
		if (survivors.length > 0) {
			throw new Error(`DB owner survivor(s) detected: ${survivors.join(", ")}`);
		}
	}

	test("reads stay fresh and isolated across schema, connection state and rejected writes", async () => {
		const fixture = makeDb();
		directory = fixture.directory;
		const owned = createDbOwnerClient({ dbPath: fixture.path });
		await owned.initialize();
		client = owned;
		const query = (sql: string) =>
			owned.submit<readonly Record<string, unknown>[]>(
				{ kind: "query", statement: { sql, result: "all", readonly: true } },
				{ operation: "test.read-isolation", lane: "read", deadlineMs: 5_000 },
			).result;
		const content = () => query("SELECT content, 'a' LIKE 'A' AS insensitive FROM memories");
		const state = () =>
			query(
				"WITH state AS (SELECT recursive_triggers FROM pragma_recursive_triggers) SELECT recursive_triggers, 'a' LIKE 'A' AS insensitive FROM state",
			);
		const expectedState = [{ recursive_triggers: 1, insensitive: 1 }];
		expect(await state()).toEqual(expectedState);
		expect(await content()).toEqual([{ content: "owner-routed recall", insensitive: 1 }]);
		await query("PRAGMA recursive_triggers = OFF");
		expect(await state()).toEqual(expectedState);
		await query("PRAGMA case_sensitive_like = ON");
		expect(await state()).toEqual(expectedState);
		expect(await content()).toEqual([{ content: "owner-routed recall", insensitive: 1 }]);
		await expect(query("CREATE TEMP TABLE residue (value TEXT)")).rejects.toThrow(/readonly/);
		expect(await state()).toEqual(expectedState);
		expect(await query("SELECT name FROM sqlite_temp_master WHERE name='residue'")).toEqual([]);
		await query("ATTACH DATABASE ':memory:' AS residue");
		expect(await state()).toEqual(expectedState);
		await expect(query("SELECT name FROM residue.sqlite_master")).rejects.toThrow();
		await query("BEGIN");
		expect(await state()).toEqual(expectedState);
		await owned.submit(
			{
				kind: "transaction",
				transaction: {
					statements: [
						{ sql: "ALTER TABLE memories ADD COLUMN label TEXT", result: "run" },
						{ sql: "UPDATE memories SET content='updated', label='current'", result: "run" },
					],
				},
			},
			{ operation: "test.write-between-reads", lane: "write", deadlineMs: 5_000 },
		).result;
		expect(await query("WITH current AS (SELECT content,label FROM memories) SELECT * FROM current")).toEqual([
			{ content: "updated", label: "current" },
		]);
		for (const sql of [
			"DELETE FROM memories RETURNING id",
			"WITH ignored AS (SELECT 1) DELETE FROM memories RETURNING id",
		]) {
			await expect(query(sql)).rejects.toThrow(/readonly/);
		}
		expect(await content()).toEqual([{ content: "updated", insensitive: 1 }]);
	});

	test("Dreaming evidence search on the read owner never acquires leases", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		const db = new Database(database.path);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status) VALUES('read-pass','default','default','incremental-content','running')",
		);
		db.exec(
			"INSERT INTO memories(id,content,memory_kind,agent_id,created_at,updated_at) VALUES('read-evidence','read lane evidence','episodic','default',datetime('now'),datetime('now'))",
		);
		db.close();
		client = createDbOwnerClient({ dbPath: database.path, workerRole: "recall" });
		await client.initialize();
		const result = await client.submit<{
			readonly ok: boolean;
			readonly items: readonly { readonly sourceRef: string }[];
		}>(
			{ kind: "dreaming_evidence_search", input: { agentId: "default", passId: "read-pass", evidenceLeaseMs: 60_000 } },
			{ operation: "dreaming.read-lane-proof", lane: "read", deadlineMs: 10_000 },
		).result;
		expect(result.ok).toBe(true);
		expect(result.items.map((item) => item.sourceRef)).toEqual(["memory:read-evidence"]);
		const rows = await recallThroughDbOwner<{ readonly count: number }>(
			client,
			"SELECT COUNT(*) AS count FROM dreaming_evidence_leases",
		);
		expect(rows).toEqual([{ count: 0 }]);
	});

	test("Dreaming read search stays responsive while another connection holds the writer", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		const db = new Database(database.path);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status) VALUES('read-pass','default','default','incremental-content','running')",
		);
		db.exec(
			"INSERT INTO memories(id,content,memory_kind,agent_id,created_at,updated_at) VALUES('read-evidence','read lane evidence','episodic','default',datetime('now'),datetime('now'))",
		);
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize(database.directory);
		db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
		let ticks = 0;
		const timer = setInterval(() => ticks++, 5);
		try {
			const result = await client.submit<{
				readonly ok: boolean;
				readonly items: readonly { readonly sourceRef: string }[];
			}>(
				{
					kind: "dreaming_evidence_search",
					input: { agentId: "default", passId: "read-pass", sourceRef: "memory:read-evidence" },
				},
				{ operation: "dreaming.read-lock-proof", lane: "read", deadlineMs: 1_000 },
			).result;
			expect(result.ok).toBe(true);
			expect(result.items.map((item) => item.sourceRef)).toEqual(["memory:read-evidence"]);
			expect(ticks).toBeGreaterThan(0);
		} finally {
			clearInterval(timer);
			db.exec("ROLLBACK");
			db.close();
		}
	});

	test("Dreaming evidence preparation revalidates passes and bounds write batches", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		const db = new Database(database.path);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status) VALUES('prepare-pass','default','default','incremental-content','running')",
		);
		db.exec(
			"INSERT INTO memories(id,content,memory_kind,agent_id,created_at,updated_at) VALUES('prepare-evidence','leaseable evidence','episodic','default',datetime('now'),datetime('now'))",
		);
		db.close();
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const owner = client;
		const input = {
			agentId: "default",
			passId: "prepare-pass",
			sourceRefs: ["memory:prepare-evidence"],
			action: "lease",
			ttlMs: 60_000,
		} as const;
		const write = { operation: "dreaming.prepare-proof", lane: "write", deadlineMs: 10_000 } as const;
		const leased = await owner.submit({ kind: "dreaming_evidence_prepare", input }, write).result;
		expect(leased).toMatchObject({ ok: true, items: [{ sourceRef: "memory:prepare-evidence" }] });
		expect(
			await owner.submit({ kind: "dreaming_evidence_prepare", input: { ...input, action: "speakers" } }, write).result,
		).toMatchObject({
			ok: true,
			items: [{ sourceRef: "memory:prepare-evidence", speaker: { kind: "local_anonymous" } }],
		});
		expect(
			await rejectedThrow(
				owner.submit({ kind: "dreaming_evidence_prepare", input: { ...input, agentId: "unrelated" } }, write).result,
			),
		).toThrow("agent_not_permitted");
		expect(
			await rejectedThrow(
				owner.submit(
					{
						kind: "dreaming_evidence_prepare",
						input: { ...input, sourceRefs: Array.from({ length: 51 }, () => "memory:prepare-evidence") },
					},
					write,
				).result,
			),
		).toThrow("evidence_preparation_limit");
		expect(
			await rejectedThrow(
				owner.submit({ kind: "dreaming_evidence_prepare", input }, { ...write, lane: "read" }).result,
			),
		).toThrow("requires the write lane");
		await owner.submit(
			{
				kind: "query",
				statement: { sql: "UPDATE dreaming_passes SET status='failed' WHERE id='prepare-pass'", result: "run" },
			},
			write,
		).result;
		for (const action of ["lease", "speakers"] as const)
			expect(
				await rejectedThrow(
					owner.submit({ kind: "dreaming_evidence_prepare", input: { ...input, action } }, write).result,
				),
			).toThrow("Dreaming pass is not running");
	});

	test("Dreaming capability uses a read search followed by separate bounded lease and speaker jobs", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		const db = new Database(database.path);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status) VALUES('capability-pass','default','default','incremental-hygiene','running')",
		);
		db.exec(
			"INSERT INTO memories(id,content,memory_kind,agent_id,created_at,updated_at) VALUES('capability-evidence','capability evidence','episodic','default',datetime('now'),datetime('now'))",
		);
		db.close();
		client = createDbOwnerClient({ dbPath: database.path });
		const owner = client;
		await owner.initialize(database.directory);
		initDbAccessorLite(
			database.path,
			"builtin:sqlite-vec",
			() => owner.health(),
			() => owner.retireWrites(),
		);
		const jobs: Array<{ readonly kind: string; readonly lane: string }> = [];
		registerDbOwnerMaintenance(
			createDbOwnerMaintenance({
				dbPath: database.path,
				owner: {
					...owner,
					submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions) {
						jobs.push({ kind: request.kind, lane: options.lane });
						return owner.submit<Result>(request, options);
					},
				},
			}),
		);
		try {
			const capability = getDreamingCapability(
				{
					accessor: getDbAccessor(),
					agentId: "default",
					actor: "test",
					passId: "capability-pass",
					evidenceLeaseMs: 60_000,
				},
				"search_evidence",
			);
			if (!capability) throw new Error("search_evidence missing");
			const result = await capability.invoke({ agentId: "default" });
			expect(result).toMatchObject({
				ok: true,
				items: [{ sourceRef: "memory:capability-evidence", speaker: { kind: "local_anonymous" } }],
			});
			expect(jobs).toEqual([
				{ kind: "dreaming_evidence_search", lane: "read" },
				{ kind: "dreaming_evidence_prepare", lane: "write" },
				{ kind: "dreaming_evidence_prepare", lane: "write" },
			]);
			expect(
				await recallThroughDbOwner<{ readonly pass_id: string }>(owner, "SELECT pass_id FROM dreaming_evidence_leases"),
			).toEqual([{ pass_id: "capability-pass" }]);
			const peer = getDreamingCapability(
				{
					accessor: getDbAccessor(),
					agentId: "default",
					actor: "test",
					passId: "peer-pass",
					evidenceLeaseMs: 60_000,
				},
				"search_evidence",
			);
			await owner.submit(
				{
					kind: "query",
					statement: {
						sql: "INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status) VALUES('peer-pass','default','default','incremental-hygiene','running')",
						result: "run",
					},
				},
				{ operation: "dreaming.peer-fixture", lane: "write", deadlineMs: 5_000 },
			).result;
			if (!peer) throw new Error("search_evidence missing");
			expect(await peer.invoke({ agentId: "default" })).toMatchObject({ ok: true, items: [] });
			await owner.submit(
				{
					kind: "dreaming_pass_finalize",
					input: {
						passId: "capability-pass",
						agentId: "default",
						mode: "incremental-hygiene",
						scopes: ["default"],
						transcriptManifestEntries: [],
						tokensConsumed: null,
						inputTokens: null,
						outputTokens: null,
						cacheReadTokens: null,
						cacheCreationTokens: null,
						peakContextTokens: null,
						totalCost: null,
						applied: 0,
						failed: 0,
						summary: "Lease cleanup",
						rejectedEvidence: [],
						memoryHeadCommitInput: null,
						hasBacklogByScope: [],
						nextWatermarkByScope: [],
					},
				},
				{ operation: "dreaming.finalize-fixture", lane: "write", deadlineMs: 5_000 },
			).result;
			expect(await peer.invoke({ agentId: "default" })).toMatchObject({
				ok: true,
				items: [{ sourceRef: "memory:capability-evidence" }],
			});
		} finally {
			await closeDbAccessor();
		}
	});

	test("Dreaming read search scopes rows before limits and preparation skips only missing items", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		const db = new Database(database.path);
		db.exec("INSERT INTO classifications(id,name) VALUES('secret-read','Secret')");
		db.exec("INSERT INTO compartments(id,key) VALUES(92,'secret-read')");
		db.exec("INSERT INTO compartment_members(compartment_id,classification_id) VALUES(92,'secret-read')");
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status) VALUES('scope-pass','default','default','incremental-content','running')",
		);
		db.exec(
			"INSERT INTO memories(id,content,memory_kind,agent_id,compartment_id,created_at,updated_at) VALUES('visible-evidence','needle evidence','episodic','default',NULL,'2025-01-01','2025-01-01'),('hidden-evidence','needle evidence','episodic','default',92,'2026-01-01','2026-01-01'),('other-agent','needle evidence','episodic','unrelated',NULL,'2027-01-01','2027-01-01')",
		);
		db.exec(
			"INSERT INTO users(id,username,display_name,role) VALUES('missing-person-user','missing-person','Missing Person','member')",
		);
		db.exec(
			"INSERT INTO session_transcripts(agent_id,session_key,content,speaker_user_id,created_at,completed_at) VALUES('default','missing-person-session','Unresolved speaker evidence','missing-person-user','2024-01-01','2024-01-01')",
		);
		db.close();
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const read = { operation: "dreaming.scope-limit-proof", lane: "read", deadlineMs: 10_000 } as const;
		expect(
			await client.submit(
				{
					kind: "dreaming_evidence_search",
					input: { agentId: "default", passId: "scope-pass", query: "needle", limit: 1 },
				},
				read,
			).result,
		).toMatchObject({ ok: true, items: [{ sourceRef: "memory:visible-evidence" }] });
		for (const sourceRef of ["memory:hidden-evidence", "memory:missing-evidence", "memory:other-agent"])
			expect(
				await client.submit(
					{ kind: "dreaming_evidence_search", input: { agentId: "default", passId: "scope-pass", sourceRef } },
					read,
				).result,
			).toEqual({ ok: false, error: "Evidence source not found" });
		const result = await client.submit(
			{
				kind: "dreaming_evidence_prepare",
				input: {
					agentId: "default",
					passId: "scope-pass",
					sourceRefs: ["memory:missing-evidence", "memory:visible-evidence", "memory:hidden-evidence"],
					action: "speakers",
				},
			},
			{ ...read, lane: "write" },
		).result;
		expect(result).toMatchObject({
			ok: true,
			items: [{ sourceRef: "memory:visible-evidence", speaker: { kind: "local_anonymous" } }],
			itemErrors: [
				{ sourceRef: "memory:missing-evidence", error: "Evidence source not found" },
				{ sourceRef: "memory:hidden-evidence", error: "Evidence source not found" },
			],
		});
		const unresolved = await client.submit(
			{
				kind: "dreaming_evidence_prepare",
				input: {
					agentId: "default",
					passId: "scope-pass",
					sourceRefs: ["transcript:missing-person-session", "memory:visible-evidence"],
					action: "speakers",
				},
			},
			{ ...read, lane: "write" },
		).result;
		expect(unresolved).toMatchObject({
			ok: true,
			items: [{ sourceRef: "memory:visible-evidence" }],
			itemErrors: [{ sourceRef: "transcript:missing-person-session", error: "person_identity_missing" }],
		});
		expect(
			await recallThroughDbOwner<{ readonly count: number }>(
				client,
				"SELECT COUNT(*) AS count FROM entities WHERE person_user_id='missing-person-user'",
			),
		).toEqual([{ count: 0 }]);
	});

	test("finalizes a classified content head without creating a plaintext head", async () => {
		directory = mkdtempSync(join(tmpdir(), "signet-db-owner-classified-head-"));
		mkdirSync(join(directory, "data"));
		const path = join(directory, "data", "signet.db");
		const db = openConnection(path, { networkFilesystem: false, now: new Date().toISOString() });
		db.exec("INSERT OR IGNORE INTO agents(id,name) VALUES('ant','Ant')");
		db.exec("INSERT INTO classifications(id,name) VALUES('private','Private')");
		db.exec("INSERT INTO compartments(id,key) VALUES(9,'private')");
		db.exec("INSERT INTO compartment_members(compartment_id,classification_id) VALUES(9,'private')");
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,scope_key,mode,status,compartment_id) VALUES('private-pass','ant','ant','incremental-content','running',9)",
		);
		db.close();
		client = createDbOwnerClient({ dbPath: path });
		await client.initialize();
		const metadata = {
			operation: "classified-head-fixture",
			lane: "write",
			deadlineMs: 10_000,
			estimatedWorkUnits: 500,
		} as const;
		await client.submit(
			{ kind: "memory_head", request: { action: "read", agentId: "ant", passId: "private-pass" } },
			metadata,
		).result;
		await client.submit(
			{
				kind: "dreaming_pass_finalize",
				input: {
					passId: "private-pass",
					mode: "incremental-content",
					agentId: "ant",
					scopes: ["ant"],
					transcriptManifestEntries: [],
					tokensConsumed: null,
					inputTokens: null,
					outputTokens: null,
					cacheReadTokens: null,
					cacheCreationTokens: null,
					peakContextTokens: null,
					totalCost: null,
					applied: 0,
					failed: 0,
					summary: "Private pass",
					rejectedEvidence: [],
					memoryHeadCommitInput: { agentId: "ant", passId: "private-pass", entries: [] },
					hasBacklogByScope: [],
					nextWatermarkByScope: [],
				},
			},
			metadata,
		).result;
		expect(
			readdirSync(directory, { recursive: true, encoding: "utf8" }).some((path) => path.endsWith("MEMORY.md")),
		).toBe(false);
		const result = await client.submit(
			{
				kind: "query",
				statement: {
					sql: "SELECT status,compartment_id FROM dreaming_passes WHERE id='private-pass'",
					params: [],
					result: "get",
				},
			},
			{ ...metadata, lane: "read" },
		).result;
		expect(result).toEqual({ status: "completed", compartment_id: 9 });
	}, 15_000);

	test("closes the owner during maintenance drain without waiting for the job deadline", async () => {
		if (process.platform === "win32") return;
		const database = makeLegacyVacuumDb();
		directory = database.directory;
		const activeFile = join(database.directory, "vacuum-active");
		const previousPause = process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS;
		const previousActiveFile = process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE;
		let restoreEnvironment = (): void => {};
		try {
			process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS = "60000";
			process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE = activeFile;
			restoreEnvironment = (): void => {
				if (previousPause === undefined) Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS");
				else process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS = previousPause;
				if (previousActiveFile === undefined)
					Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE");
				else process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE = previousActiveFile;
			};
			client = createDbOwnerClient({ dbPath: database.path });
			await client.initialize();
			const ownerClient = client;
			await ownerClient.start();
			const ownerPid = ownerClient.health().pid;
			if (ownerPid === null) throw new Error("DB owner did not publish its pid");
			registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: database.path, owner: ownerClient }));

			const owner = await getDbOwner(database.path);
			const vacuum = dbOwnerVacuumConversion(owner, { deadlineMs: 60_000 });
			const vacuumOutcome = vacuum.then(
				(value) => ({ status: "completed" as const, value }),
				(error: unknown) => ({ status: "rejected" as const, error }),
			);
			await waitFor(() => existsSync(activeFile));

			const closingStartedAt = Date.now();
			await closeDbOwnerDuringShutdown({
				stopBackground: () => Promise.resolve(),
				closeMaintenance: () => closeRegisteredDbOwnerMaintenance(),
				closeOwner: () => ownerClient.close(),
			});
			expect(Date.now() - closingStartedAt).toBeLessThan(5_000);
			expect(ownerClient.health().state).toBe("closed");
			assertNoSurvivors(new Set([ownerPid]));
			const outcome = await vacuumOutcome;
			expect(outcome.status).toBe("rejected");
			if (outcome.status === "rejected") {
				if (!(outcome.error instanceof DbOwnerDiedError)) throw new Error("expected an unknown DB owner outcome");
				expect(outcome.error.message).toContain("outcome may be unknown");
			}

			client = createDbOwnerClient({ dbPath: database.path });
			await client.initialize();
			await client.start();
			const integrity = await client.submit<readonly { readonly integrity_check: string }[]>(
				{ kind: "query", statement: { sql: "PRAGMA integrity_check", result: "all" } },
				{ operation: "verify-owner-close-recovery", lane: "read", deadlineMs: 5_000 },
			).result;
			expect(integrity).toEqual([{ integrity_check: "ok" }]);
		} finally {
			await closeDbOwnerDuringShutdown({
				stopBackground: () => Promise.resolve(),
				closeMaintenance: () => closeRegisteredDbOwnerMaintenance(),
				closeOwner: () => client?.close() ?? Promise.resolve(),
			});
			restoreEnvironment();
		}
	});

	test("classified vectors stop reporting pending backfill once every row has its shard vector", async () => {
		const database = makeDb();
		directory = database.directory;
		const fixture = openConnection(database.path, { networkFilesystem: false, now: new Date().toISOString() });
		fixture.exec(
			"DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding float[2] distance_metric=cosine); CREATE VIRTUAL TABLE vec_embeddings__c1 USING vec0(id TEXT PRIMARY KEY, embedding float[2] distance_metric=cosine); CREATE TABLE vec_embeddings_quarantine (rowid TEXT PRIMARY KEY, dimensions INTEGER NOT NULL, reason TEXT, quarantinedAt TEXT); INSERT INTO classifications(id,name) VALUES('cls_vector_scope','Vector scope'); INSERT INTO compartments(id,key) VALUES(1,'cls_vector_scope'); INSERT INTO compartment_members(compartment_id,classification_id) VALUES(1,'cls_vector_scope'); UPDATE memories SET compartment_id=1 WHERE id='m1'",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		fixture
			.prepare(
				"INSERT INTO embeddings (id, dimensions, vector, compartment_id, content_hash, source_type, source_id, created_at, chunk_text) VALUES ('labeled', 2, ?, 1, 'labeled-hash', 'memory', 'm1', '2020', '')",
			)
			.run(vector);
		fixture.prepare("INSERT INTO vec_embeddings__c1 (id, embedding) VALUES ('labeled', ?)").run(vector);
		fixture.close(true);
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		expect(await ownerHasPendingVecBackfill(client, 2)).toBe(false);
		await client.submit(
			{
				kind: "query",
				statement: {
					sql: "INSERT INTO embeddings (id, dimensions, vector, compartment_id, content_hash, source_type, source_id, created_at, chunk_text) VALUES ('unprojected', 2, x'0000803f00000040', 1, 'unprojected-hash', 'memory', 'm1', '2020', '')",
					result: "run",
				},
			},
			{ operation: "test.unprojected-labeled-vector", lane: "write", deadlineMs: 5_000 },
		).result;
		expect(await ownerHasPendingVecBackfill(client, 2)).toBe(true);
		let cursor = "";
		for (let slice = 0; slice < 10; slice++) {
			const result = await client.submit<{ readonly processed: number; readonly lastId: string }>(
				{
					kind: "vector_backfill",
					expectedDimensions: 2,
					maxBatches: 1,
					batchSize: 500,
					afterId: cursor,
					budgetMs: 20,
				},
				{ operation: "test.classified-backfill", lane: "maintenance", deadlineMs: 10_000 },
			).result;
			if (result.processed === 0 && cursor === "") break;
			cursor = result.processed === 0 ? "" : result.lastId;
		}
		expect(await ownerHasPendingVecBackfill(client, 2)).toBe(false);
		expect(
			await client.submit(
				{
					kind: "query",
					statement: { sql: "SELECT id FROM vec_embeddings__c1 ORDER BY id", result: "all", readonly: true },
				},
				{ operation: "test.classified-shard-rows", lane: "read", deadlineMs: 5_000 },
			).result,
		).toEqual([{ id: "labeled" }, { id: "unprojected" }]);
	});

	test("keeps owner IPC clean while running vector backfill slices", async () => {
		const database = makeDb();
		directory = database.directory;
		const fixture = openConnection(database.path, { networkFilesystem: false, now: new Date().toISOString() });
		fixture.exec(
			"DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY, embedding float[2] distance_metric=cosine)",
		);
		const vector = Buffer.from(new Float32Array([1, 2]).buffer);
		const insert = fixture.prepare(
			"INSERT INTO embeddings (id, dimensions, vector, content_hash, source_type, source_id, created_at, chunk_text) VALUES (?, 2, ?, hex(randomblob(16)), 'memory', 'm1', '2020', '')",
		);
		fixture.exec("BEGIN");
		for (let index = 0; index < 1_201; index += 1) {
			insert.run(`embedding-${String(index).padStart(4, "0")}`, index === 600 ? Buffer.from([1]) : vector);
		}
		fixture.exec("COMMIT");
		fixture.close(true);

		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const maintenanceBefore = client.health();
		if (maintenanceBefore === undefined || maintenanceBefore.pid === null) {
			throw new Error("maintenance owner did not publish a pid");
		}
		for (let iteration = 0; iteration < 4; iteration += 1) {
			expect(
				await client.submit<{ readonly completed: boolean }>(
					{ kind: "vector_backfill", expectedDimensions: 2, maxBatches: 1, batchSize: 500 },
					{ operation: "maintenance.vector-backfill-regression", lane: "maintenance", deadlineMs: 10_000 },
				).result,
			).toMatchObject({ completed: true });
			expect(await ownerHasPendingVecBackfill(client, 2)).toBe(iteration < 2);
			const maintenance = client.health();
			expect(maintenance).toMatchObject({
				state: "ready",
				generation: 1,
				pid: maintenanceBefore.pid,
				lastError: null,
			});
		}
		const counts = await client.submit<
			readonly { readonly embeddings: number; readonly vectors: number; readonly quarantined: number }[]
		>(
			{
				kind: "query",
				statement: {
					sql: "SELECT (SELECT COUNT(*) FROM embeddings) AS embeddings, (SELECT COUNT(*) FROM vec_embeddings) AS vectors, (SELECT COUNT(*) FROM vec_embeddings_quarantine) AS quarantined",
					result: "all",
				},
			},
			{ operation: "maintenance.vector-backfill-regression-verify", lane: "read", deadlineMs: 5_000 },
		).result;
		expect(counts).toEqual([{ embeddings: 1_201, vectors: 1_200, quarantined: 1 }]);
	});

	test("keeps the owner alive when sqlite-vec cannot be loaded", async () => {
		const database = makeDb();
		directory = database.directory;
		const extensionOverride = join(database.directory, "not-an-extension.txt");
		writeFileSync(extensionOverride, "this is deliberately not a sqlite extension");
		const previousVecPath = process.env.SIGNET_VEC_PATH;
		process.env.SIGNET_VEC_PATH = extensionOverride;
		try {
			client = createDbOwnerClient({ dbPath: database.path, workerPath: join(import.meta.dir, "db-owner-worker.ts") });
			await client.initialize();
			await client.start();
			expect(
				await client.submit<readonly { readonly value: number }[]>(
					{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
					{ operation: "vec-degraded-plain-query", lane: "read", deadlineMs: 1_000 },
				).result,
			).toEqual([{ value: 1 }]);
			expect(client.health().state).toBe("ready");
			expect(client.health().pid).not.toBeNull();
		} finally {
			if (previousVecPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_VEC_PATH");
			else process.env.SIGNET_VEC_PATH = previousVecPath;
		}
	});

	test("a future database fails initialization without retrying or changing bytes", async () => {
		const database = makeDb();
		directory = database.directory;
		const connection = openConnection(database.path, {
			now: new Date().toISOString(),
			networkFilesystem: true,
			deferMigrations: true,
		});
		try {
			connection.exec("INSERT INTO schema_migrations VALUES (207,'now','future')");
		} finally {
			connection.close();
		}
		const before = readFileSync(database.path);
		client = createDbOwnerClient({ dbPath: database.path });
		const refusal = { code: "DB_SCHEMA_TOO_NEW", message: expect.stringContaining("Update Signet") };
		await expect(client.initialize()).rejects.toMatchObject(refusal);
		const generation = client.health().generation;
		await expect(client.start()).rejects.toMatchObject(refusal);
		expect(client.health()).toMatchObject({ generation, state: "failed", databaseReady: false });
		expect(readFileSync(database.path).equals(before)).toBe(true);
	});

	test("publishes protocol readiness before synchronous database startup", async () => {
		const database = makeDb();
		directory = database.directory;
		const startupStarted = join(database.directory, "startup-started");
		const startupRelease = join(database.directory, "startup-release");
		const previousStarted = process.env.SIGNET_DB_OWNER_TEST_STARTUP_STARTED;
		const previousRelease = process.env.SIGNET_DB_OWNER_TEST_STARTUP_RELEASE;
		process.env.SIGNET_DB_OWNER_TEST_STARTUP_STARTED = startupStarted;
		process.env.SIGNET_DB_OWNER_TEST_STARTUP_RELEASE = startupRelease;
		try {
			client = createDbOwnerClient({ dbPath: database.path });
			const start = client.start();
			await waitFor(() => existsSync(startupStarted));
			expect(await start).toBeUndefined();
			writeFileSync(startupRelease, "release\n");
			await client.initialize();
			expect(
				await client.submit<readonly { readonly value: number }[]>(
					{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
					{ operation: "startup-ready-query", lane: "read", deadlineMs: 1_000 },
				).result,
			).toEqual([{ value: 1 }]);
		} finally {
			writeFileSync(startupRelease, "release\n");
			if (previousStarted === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_STARTUP_STARTED");
			else process.env.SIGNET_DB_OWNER_TEST_STARTUP_STARTED = previousStarted;
			if (previousRelease === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_STARTUP_RELEASE");
			else process.env.SIGNET_DB_OWNER_TEST_STARTUP_RELEASE = previousRelease;
		}
	});

	test.skipIf(process.env.SIGNET_CORE_ASAN === "1")(
		"B5 late completion rule does not time out a write-lane read-only job",
		async () => {
			const database = makeDb();
			directory = database.directory;
			client = createDbOwnerClient({ dbPath: database.path });
			await client.initialize();
			await client.start();
			await client.submit(
				{ kind: "query", statement: { sql: "SELECT 1 AS warm", result: "get" } },
				{ operation: "test.write-lane.warm", lane: "write", deadlineMs: 5000 },
			).result;

			const original = setTimeout;
			const delayed = spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) =>
				original(callback, ms && ms > 0 && ms <= 80 ? 1500 : ms, ...args),
			);
			try {
				const job = client.submit<{ n: number }>(
					{
						kind: "query",
						statement: {
							sql: "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<2000000) SELECT MAX(x) AS n FROM n",
							result: "get",
						},
					},
					{ operation: "test.write-lane.deadline", lane: "write", deadlineMs: 80 },
				);
				expect(await job.result).toEqual({ n: 2000000 });
			} finally {
				delayed.mockRestore();
			}
		},
	);
	test("A15 read results delivered past their deadline reject even when the timer has not run", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const handle = client.submit(
			{ kind: "query", statement: { sql: "SELECT content FROM memories WHERE id='m1'", result: "get" } },
			{ operation: "deadline-at-delivery", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 1 },
		);
		try {
			setSystemTime(new Date(handle.job.deadlineAt + 1));
			await expect(handle.result).rejects.toBeInstanceOf(DbOwnerDeadlineError);
		} finally {
			setSystemTime();
		}
	});

	test.skipIf(process.platform === "win32" || process.env.SIGNET_CORE_ASAN === "1")(
		"frees the statements of a job when the job ends",
		async () => {
			const fixture = makeDb();
			const client = createDbOwnerClient({ dbPath: fixture.path });
			const residentMegabytes = (): number =>
				Number(execFileSync("ps", ["-o", "rss=", "-p", String(client.health().pid)], { encoding: "utf8" })) / 1024;
			const columns = Array.from({ length: 1_500 }, (_, index) => `coalesce(m.content, ?1) || '${index}' AS c${index}`);
			const sql = `SELECT count(*) AS total FROM (SELECT ${columns.join(",")} FROM memories m LIMIT 1) AS wide WHERE ${columns
				.map((_, index) => `wide.c${index} <> ''`)
				.slice(0, 900)
				.join(" AND ")}`;
			const read = async (count: number): Promise<void> => {
				for (let index = 0; index < count; index++) {
					const rows = await client.submit<readonly { readonly total: number }[]>(
						{ kind: "query", statement: { sql, params: ["empty"], result: "all" } },
						{ operation: "test.statement-release", lane: "read", deadlineMs: 10_000 },
					).result;
					expect(rows).toEqual([{ total: 1 }]);
				}
			};
			try {
				await client.initialize(fixture.directory);
				await read(50);
				const before = residentMegabytes();
				await read(200);
				expect(residentMegabytes() - before).toBeLessThan(60);
			} finally {
				await client.close();
				rmSync(fixture.directory, { recursive: true, force: true });
			}
		},
		60_000,
	);

	test("registered daemon owner starts and recovers after a mid-job process kill", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: database.path, owner: client }));
		const owner = await getDbOwner();
		await owner.start();
		const firstPid = owner.health().pid;
		if (firstPid === null) throw new Error("missing registered owner pid");
		const active = owner.submit(
			{ kind: "sleep", durationMs: 1000 },
			{ operation: "maintenance.kill-proof", lane: "maintenance", deadlineMs: 2000 },
		);
		const failure = rejected(active.result);
		await waitFor(() => owner.health().activeJobId === active.job.id);
		process.kill(firstPid, "SIGKILL");
		expect(await failure).toMatchObject({ code: "DB_OWNER_DIED" });
		await owner.start();
		expect(owner.health().pid).not.toBe(firstPid);
		expect(
			await owner.submit(
				{ kind: "query", statement: { sql: "SELECT 1 ok", result: "get", readonly: true } },
				{ operation: "organization.restart-proof", lane: "read", deadlineMs: 1000 },
			).result,
		).toEqual({ ok: 1 });
	});

	test("carries a request larger than one protocol frame without replacing the owner", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const before = client.health();
		const payload = `${"Σ".repeat(40 * 1024 * 1024)}😀tail`;
		const result = await client.submit<{ readonly bytes: number }>(
			{
				kind: "query",
				statement: { sql: "SELECT length(CAST(? AS BLOB)) AS bytes", params: [payload], result: "get" },
			},
			{ operation: "multi-frame", lane: "read", deadlineMs: 30_000 },
		).result;
		expect(result).toMatchObject({ bytes: Buffer.byteLength(payload) });
		expect(client.health()).toMatchObject({ pid: before.pid, generation: before.generation, state: "ready" });
	}, 60_000);

	test("serializes and writes a very large request without blocking the event loop", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const payload = "x".repeat(160 * 1024 * 1024);
		let worst = 0;
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			worst = Math.max(worst, now - last);
			last = now;
		}, 5);
		try {
			const result = await client.submit<{ readonly bytes: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT length(CAST(? AS BLOB)) AS bytes", params: [payload], result: "get" },
				},
				{ operation: "large-serialization", lane: "read", deadlineMs: 60_000 },
			).result;
			await Bun.sleep(20);
			expect(result).toMatchObject({ bytes: payload.length });
		} finally {
			clearInterval(timer);
		}
		expect(worst).toBeLessThan(200);
	}, 120_000);

	test("holds a second large request until the owner settles the first", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "large-budget-worker.js");
		await Bun.write(
			workerPath,
			[
				'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n");',
				"let partial = [], inMessage = false, head = '', receiving = 0, held = 0, peak = 0;",
				"const reply = (jobId, result) => process.stdout.write(JSON.stringify({ type: 'result', jobId, outcome: 'completed', result }) + '\\n');",
				"function handle(line) {",
				"  if (line.startsWith('\\u001e')) {",
				"    if (!inMessage) { inMessage = true; receiving++; peak = Math.max(peak, held + receiving); head = line.slice(1, 512); }",
				"    return;",
				"  }",
				"  if (line === '\\u001d') {",
				"    inMessage = false; receiving--; held++;",
				'    const jobId = /"id":"([^"]+)"/.exec(head)[1];',
				"    setTimeout(() => { held--; reply(jobId, { peak }); }, 300);",
				"    return;",
				"  }",
				"  if (!line) return;",
				"  const command = JSON.parse(line);",
				"  if (command.type === 'submit') reply(command.job.id, { peak });",
				"  if (command.type === 'shutdown') process.exit(0);",
				"}",
				"process.stdin.setEncoding('utf8');",
				"process.stdin.on('data', (chunk) => {",
				"  for (let start = 0; ; ) {",
				"    const end = chunk.indexOf('\\n', start);",
				"    if (end < 0) { partial.push(chunk.slice(start)); return; }",
				"    const line = partial.join('') + chunk.slice(start, end);",
				"    partial = [];",
				"    handle(line);",
				"    start = end + 1;",
				"  }",
				"});",
			].join("\n"),
		);
		client = createDbOwnerClient({ dbPath: database.path, workerPath });
		await client.start();
		const large = (marker: string) =>
			client?.submit<{ readonly peak: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT ? AS value", params: [`${marker}${"x".repeat(70 * 1024 * 1024)}`], result: "get" },
				},
				{ operation: "large-budget", lane: "read", deadlineMs: 30_000 },
			).result;
		const results = await Promise.all([large("first"), large("second")]);
		expect(results).toEqual([{ peak: 1 }, { peak: 1 }]);
	}, 60_000);

	test("dispatches a waiting large request ahead of later large requests and alone when over budget", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "large-fifo-worker.js");
		await Bun.write(
			workerPath,
			[
				'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n");',
				"let partial = [], inMessage = false, head = '', receiving = 0, held = 0, arrivals = 0, peak = 0;",
				"const reply = (jobId, result) => process.stdout.write(JSON.stringify({ type: 'result', jobId, outcome: 'completed', result }) + '\\n');",
				"function handle(line) {",
				"  if (line.startsWith('\\u001e')) {",
				"    if (!inMessage) { inMessage = true; receiving++; peak = held + receiving; head = line.slice(1, 512); }",
				"    return;",
				"  }",
				"  if (line === '\\u001d') {",
				"    inMessage = false; receiving--; held++;",
				'    const jobId = /"id":"([^"]+)"/.exec(head)[1];',
				"    const result = { arrival: arrivals++, peak };",
				"    setTimeout(() => { held--; reply(jobId, result); }, 300);",
				"    return;",
				"  }",
				"  if (!line) return;",
				"  const command = JSON.parse(line);",
				"  if (command.type === 'submit') reply(command.job.id, { arrival: -1, peak: 0 });",
				"  if (command.type === 'shutdown') process.exit(0);",
				"}",
				"process.stdin.setEncoding('utf8');",
				"process.stdin.on('data', (chunk) => {",
				"  for (let start = 0; ; ) {",
				"    const end = chunk.indexOf('\\n', start);",
				"    if (end < 0) { partial.push(chunk.slice(start)); return; }",
				"    const line = partial.join('') + chunk.slice(start, end);",
				"    partial = [];",
				"    handle(line);",
				"    start = end + 1;",
				"  }",
				"});",
			].join("\n"),
		);
		client = createDbOwnerClient({ dbPath: database.path, workerPath });
		await client.start();
		const large = (marker: string, mebi: number) => {
			const handle = client?.submit<{ readonly arrival: number; readonly peak: number }>(
				{
					kind: "query",
					statement: {
						sql: "SELECT ? AS value",
						params: [`${marker}${"x".repeat(mebi * 1024 * 1024)}`],
						result: "get",
					},
				},
				{ operation: "large-fifo", lane: "read", deadlineMs: 60_000 },
			);
			if (!handle) throw new Error("client not started");
			return handle.result;
		};
		const first = large("first", 40);
		await Bun.sleep(100);
		const huge = large("huge", 140);
		const stream: Promise<{ readonly arrival: number; readonly peak: number }>[] = [];
		for (let index = 0; index < 6; index++) {
			await Bun.sleep(150);
			stream.push(large(`stream-${index}`, 40));
		}
		expect(await first).toMatchObject({ arrival: 0 });
		expect(await huge).toEqual({ arrival: 1, peak: 1 });
		for (const result of await Promise.all(stream)) expect(result.arrival).toBeGreaterThan(1);
	}, 120_000);

	test("reaps oversized protocol frames with a typed failure before replacement startup", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "oversized-owner-worker.js");
		writeFileSync(
			workerPath,
			`process.stdin.setEncoding('utf8');
			process.stdout.write(JSON.stringify({type:'ready',pid:process.pid})+'\\n');
			process.stdin.on('data', () => { process.stdout.write('x'.repeat(64*1024*1024+1)); });`,
		);
		client = createDbOwnerClient({ dbPath: database.path, workerPath });
		await client.start();
		const firstPid = client.health().pid;
		if (firstPid === null) throw new Error("oversized owner missing");
		const handle = client.submit(
			{ kind: "query", statement: { sql: "SELECT 1", result: "all" } },
			{ operation: "oversized-frame", lane: "read", deadlineMs: 1000 },
		);
		expect(await rejected(handle.result)).toMatchObject({ code: "DB_OWNER_FRAME_TOO_LARGE" });
		await waitFor(() => !processExists(firstPid));
		expect(client.health()).toMatchObject({ state: "failed", pid: null });
		await client.start();
		expect(client.health().pid).not.toBe(firstPid);
		expect(client.health().state).toBe("ready");
	});

	test("owner answers an oversized frame with a typed job failure and keeps serving", async () => {
		const database = makeDb();
		directory = database.directory;
		const owner = Bun.spawn([process.execPath, join(import.meta.dir, "db-owner-worker.ts")], {
			env: {
				...process.env,
				SIGNET_DB_OWNER_DB_PATH: database.path,
				SIGNET_DB_OWNER_WORKER: "1",
				SIGNET_DB_OWNER_PARENT_PID: String(process.pid),
				SIGNET_DB_OWNER_CANCEL_REGISTRY: join(database.directory, "cancel-registry"),
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const events: Record<string, unknown>[] = [];
		const reading = (async () => {
			const decoder = new TextDecoder();
			let buffered = "";
			for await (const chunk of owner.stdout) {
				buffered += decoder.decode(chunk, { stream: true });
				let newline = buffered.indexOf("\n");
				while (newline !== -1) {
					events.push(JSON.parse(buffered.slice(0, newline)));
					buffered = buffered.slice(newline + 1);
					newline = buffered.indexOf("\n");
				}
			}
		})();
		const submit = (id: string, params: readonly string[], initialization = false) => {
			const now = Date.now();
			owner.stdin.write(
				`${JSON.stringify({
					type: "submit",
					job: {
						id,
						operation: "oversized-frame",
						lane: initialization ? "maintenance" : "read",
						workloadClass: initialization ? "maintenance" : "foreground",
						enqueuedAt: now,
						deadlineAt: now + 10_000,
						estimatedWorkUnits: 1,
						cancellation: "pending",
						request: initialization
							? { kind: "initialize", agentsDir: database.directory }
							: {
									kind: "query",
									statement: { sql: "SELECT length(?) AS bytes", params, result: "get" },
								},
					},
				})}\n`,
			);
			owner.stdin.flush();
		};
		const resultFor = async (jobId: string) => {
			await waitFor(() => events.some((event) => event.type === "result" && event.jobId === jobId), 30_000);
			return events.find((event) => event.type === "result" && event.jobId === jobId);
		};
		try {
			await waitFor(() => events.some((event) => event.type === "ready"), 30_000);
			submit("initialize", [], true);
			expect(await resultFor("initialize")).toMatchObject({ outcome: "completed" });
			submit("oversized", ["x".repeat(65 * 1024 * 1024)]);
			expect(await resultFor("oversized")).toMatchObject({
				outcome: "failed",
				error: { name: "DB_OWNER_FRAME_TOO_LARGE" },
			});
			submit("after", ["still serving"]);
			expect(await resultFor("after")).toMatchObject({ outcome: "completed", result: { bytes: 13 } });
			expect(owner.exitCode).toBeNull();
		} finally {
			owner.kill();
			await owner.exited;
			await reading;
		}
	}, 60_000);

	test("reaps malformed protocol output before allowing replacement startup", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "malformed-owner-worker.js");
		writeFileSync(
			workerPath,
			[
				'process.stdin.setEncoding("utf8");',
				"const newline = String.fromCharCode(10);",
				'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + newline);',
				'process.stdin.on("data", (chunk) => {',
				"  for (const line of chunk.split(newline)) {",
				"    if (!line) continue;",
				"    const command = JSON.parse(line);",
				'    if (command.type === "submit") process.stdout.write("owner diagnostic" + newline);',
				"  }",
				"});",
			].join(String.fromCharCode(10)),
		);
		client = createDbOwnerClient({ dbPath: database.path, workerPath });
		await client.start();
		const firstPid = client.health().pid;
		if (firstPid === null) throw new Error("malformed test owner did not publish a pid");
		const handle = client.submit<readonly { readonly value: number }[]>(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			{ operation: "malformed-owner-regression", lane: "read", deadlineMs: 5_000 },
		);
		expect(await rejected(handle.result)).toMatchObject({ code: "DB_OWNER_DIED" });
		await waitFor(() => !processExists(firstPid));
		expect(client.health()).toMatchObject({ state: "failed", pid: null });

		await client.start();
		const replacementPid = client.health().pid;
		expect(replacementPid).not.toBeNull();
		expect(replacementPid).not.toBe(firstPid);
	});

	test("serializes replacement startup behind retired owner reaping", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "persistent-fatal-owner-worker.js");
		writeFileSync(
			workerPath,
			[
				'process.stdin.setEncoding("utf8");',
				"const newline = String.fromCharCode(10);",
				'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + newline);',
				'process.stdin.on("data", (chunk) => {',
				"  for (const line of chunk.split(newline)) {",
				"    if (!line) continue;",
				"    const command = JSON.parse(line);",
				'    if (command.type === "submit") process.stdout.write(JSON.stringify({ type: "fatal", error: { name: "TEST_FATAL", message: "owner fatal" } }) + newline);',
				"  }",
				"});",
			].join(String.fromCharCode(10)),
		);

		const first = await startDbOwnerWithRole(database.path, "generic", { workerPath });
		client = first;
		const firstPid = first.health().pid;
		if (firstPid === null) throw new Error("replacement test owner did not publish a pid");
		expect(
			await rejected(
				first.submit(
					{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
					{ operation: "replacement-owner-regression", lane: "read", deadlineMs: 5_000 },
				).result,
			),
		).toMatchObject({ message: "owner fatal" });
		await waitFor(() => first.health().state === "failed");

		const [replacementA, replacementB] = await Promise.all([
			startDbOwnerWithRole(database.path, "generic", { workerPath }),
			startDbOwnerWithRole(database.path, "generic", { workerPath }),
		]);
		expect(replacementA).toBe(replacementB);
		expect(replacementA.health().state).toBe("ready");
		expect(replacementA.health().pid).not.toBe(firstPid);
		expect(processExists(firstPid)).toBe(false);
	});

	test("rejects when an overridden DB owner startup deadline expires", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "delayed-ready-worker.js");
		await Bun.write(
			workerPath,
			'setTimeout(() => process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n"), 100);',
		);
		const previousTimeout = process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS;
		process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS = "50";
		try {
			client = createDbOwnerClient({ dbPath: database.path, workerPath });
			expect(await rejected(client.start())).toMatchObject({ code: "DB_OWNER_START_TIMEOUT" });
		} finally {
			if (previousTimeout === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_START_TIMEOUT_MS");
			else process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS = previousTimeout;
		}
	});

	test("rejects garbage DB owner startup timeout configuration", async () => {
		const database = makeDb();
		directory = database.directory;
		const previousTimeout = process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS;
		process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS = "abc";
		try {
			client = createDbOwnerClient({ dbPath: database.path });
			expect(await rejected(client.start())).toMatchObject({ code: "DB_OWNER_START_TIMEOUT_INVALID" });
		} finally {
			if (previousTimeout === undefined) Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_START_TIMEOUT_MS");
			else process.env.SIGNET_DB_OWNER_START_TIMEOUT_MS = previousTimeout;
		}
	});

	test("preserves application error codes across the owner boundary", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "serialized-error-worker.js");
		await Bun.write(
			workerPath,
			[
				'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n");',
				'let input = "";',
				'process.stdin.setEncoding("utf8");',
				'process.stdin.on("data", (chunk) => {',
				"  input += chunk;",
				'  const lines = input.split("\\n");',
				'  input = lines.pop() || "";',
				"  for (const line of lines) {",
				"    if (!line) continue;",
				"    const command = JSON.parse(line);",
				'    if (command.type === "submit") process.stdout.write(JSON.stringify({ type: "result", jobId: command.job.id, outcome: "failed", error: { name: "MigrationBackupAdmissionError", message: "admission refused", code: "DB_MIGRATION_BACKUP_ADMISSION_FAILED" } }) + "\\n");',
				'    if (command.type === "shutdown") process.exit(0);',
				"  }",
				"});",
			].join("\n"),
		);
		client = createDbOwnerClient({ dbPath: database.path, workerPath });
		await client.start();

		expect(
			await rejected(
				client.submit(
					{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
					{ operation: "serialized-application-error", lane: "read", deadlineMs: 1_000 },
				).result,
			),
		).toMatchObject({ code: "DB_MIGRATION_BACKUP_ADMISSION_FAILED", sqliteCode: undefined });
	});

	test("keeps transport readiness distinct from database initialization", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.start();
		expect(client.health()).toMatchObject({ state: "ready", initialization: "not_started", databaseReady: false });
		await client.initialize(database.directory);
		expect(client.health()).toMatchObject({ state: "ready", initialization: "ready", databaseReady: true });
	});

	test("executes exact, bounded, and existence Dreaming backlog requests in the owner", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		const fixture = new Database(database.path);
		const timestamp = "2026-08-01T00:00:00.000Z";
		fixture
			.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, agent_id, created_at, updated_at, completed_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run("owner-dreaming-source", "owner-routed episodic evidence", "default", timestamp, timestamp, timestamp);
		fixture.close(true);
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();

		const exists = await client.submit<boolean>(
			{ kind: "dreaming_episodic_backlog_exists", input: { agentId: "default" } },
			{ operation: "owner-dreaming-backlog-exists", lane: "maintenance", deadlineMs: 30_000 },
		).result;
		const probe = await client.submit<{
			readonly kind: string;
			readonly tokens?: number;
			readonly hasBacklog: boolean;
			readonly sourcesScanned: number;
		}>(
			{
				kind: "dreaming_episodic_backlog_probe",
				input: { agentId: "default", tokenThreshold: 100_000, maxSources: 50 },
			},
			{ operation: "owner-dreaming-backlog-probe", lane: "maintenance", deadlineMs: 60_000 },
		).result;
		const exact = await client.submit<number>(
			{ kind: "dreaming_episodic_backlog", input: { agentId: "default" } },
			{ operation: "owner-dreaming-backlog-exact", lane: "maintenance", deadlineMs: 60_000 },
		).result;

		expect(exists).toBe(true);
		expect(probe).toMatchObject({ kind: "exact", hasBacklog: true, sourcesScanned: 1 });
		expect(probe.tokens).toBe(exact);
		expect(exact).toBeGreaterThan(0);
	});

	test("detects an owner survivor when harness teardown is skipped", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.start();
		const ownerPid = client.health().pid;
		if (ownerPid === null) throw new Error("owner did not publish a pid");
		client = null;
		try {
			const spawnedPids = new Set([ownerPid]);
			expect(() => assertNoSurvivors(spawnedPids)).toThrow(String(ownerPid));
		} finally {
			if (processExists(ownerPid)) process.kill(ownerPid, "SIGKILL");
			await waitFor(() => !processExists(ownerPid));
		}
	});

	test("loads sqlite-vec for legacy snapshot import and preserves KNN rows", async () => {
		const extension = findSqliteVecExtension();
		if (extension === null) throw new Error("sqlite-vec extension is required for this regression");
		const database = await makeMigratedDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const vectorValues = new Float32Array(768);
		vectorValues[0] = 1;
		const vector = Buffer.from(vectorValues.buffer);
		await client.submit(
			{
				kind: "batch",
				statements: [
					{ sql: "CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings USING vec0(embedding float[3])", result: "run" },
					{
						sql: "INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
						params: [
							"vec-import-test",
							"hash-import-test",
							{ type: "bytes", base64: vector.toString("base64") },
							3,
							"source_chunk",
							"other-source:note#1",
							"knn import test",
							"2026-01-01T00:00:00.000Z",
							"import-agent",
						],
						result: "run",
					},
					{
						sql: "INSERT OR REPLACE INTO vec_embeddings (id, embedding) VALUES (?, ?)",
						params: ["vec-import-test", { type: "bytes", base64: vector.toString("base64") }],
						result: "run",
					},
				],
			},
			{ operation: "source-snapshot-vec-setup", lane: "write", deadlineMs: 5_000 },
		).result;
		const before = await client.submit<readonly { readonly id: string }[]>(
			{
				kind: "query",
				statement: {
					sql: "SELECT id FROM vec_embeddings WHERE embedding MATCH ? AND k = 1",
					params: [{ type: "bytes", base64: vector.toString("base64") }],
					result: "all",
				},
			},
			{ operation: "source-snapshot-vec-knn-before", lane: "read", deadlineMs: 5_000 },
		).result;
		expect(before).toEqual([{ id: "vec-import-test" }]);
		await client.submit(
			{
				kind: "source_snapshot_import",
				input: {
					agentId: "import-agent",
					sourceId: "import-source",
					sourceRoot: "/tmp/import",
					includeLocalDiscord: true,
					artifacts: [],
				},
			},
			{ operation: "source-snapshot-vec-import", lane: "write", deadlineMs: 5_000 },
		).result;
		const after = await client.submit<readonly { readonly id: string }[]>(
			{
				kind: "query",
				statement: {
					sql: "SELECT id FROM vec_embeddings WHERE embedding MATCH ? AND k = 1",
					params: [{ type: "bytes", base64: vector.toString("base64") }],
					result: "all",
				},
			},
			{ operation: "source-snapshot-vec-knn-after", lane: "read", deadlineMs: 5_000 },
		).result;
		expect(after).toEqual([{ id: "vec-import-test" }]);
	});

	test("routes a recall read through a separate owner process", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const rows = await recallThroughDbOwner<{ id: string; content: string }>(
			client,
			"SELECT id, content FROM memories WHERE content = ?",
			["owner-routed recall"],
			{ deadlineMs: 1_000 },
		);
		expect(rows).toEqual([{ id: "m1", content: "owner-routed recall" }]);
		expect(client.health().state).toBe("ready");
		expect(client.health().pid).not.toBe(process.pid);
	});

	test("read, write and maintenance work share one owner and yield between bounded slices", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const pid = client.health().pid;
		for (let i = 0; i < 5; i++) {
			const maintenance = client.submit(
				{ kind: "sleep", durationMs: 20 },
				{ operation: "maintenance.slice", lane: "maintenance", deadlineMs: 1000 },
			);
			const foreground = client.submit(
				{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
				{ operation: "recall", lane: i % 2 ? "read" : "write", deadlineMs: 1000 },
			);
			expect(await foreground.result).toEqual([{ value: 1 }]);
			await maintenance.result;
			expect(client.health().pid).toBe(pid);
		}
	});

	test("reports whether a failed job was ever dispatched", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		const query = { kind: "query", statement: { sql: "SELECT 1 ok", result: "get", readonly: true } } as const;
		const early = client.submit(query, { operation: "test.early", lane: "read", deadlineMs: 1 });
		await expect(early.result).rejects.toBeInstanceOf(DbOwnerDeadlineError);
		expect(early.dispatched?.()).toBe(false);
		await client.initialize();
		const late = client.submit(
			{ kind: "sleep", durationMs: 400 },
			{ operation: "test.late", lane: "maintenance", deadlineMs: 100 },
		);
		await expect(late.result).rejects.toBeInstanceOf(DbOwnerDeadlineError);
		expect(late.dispatched?.()).toBe(true);
	});

	test("interactive reads drain a principal burst before queued maintenance", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const owner = client;
		await owner.start();
		const blocker = owner.submit(
			{ kind: "sleep", durationMs: 100 },
			{ operation: "maintenance.active-turn", lane: "maintenance", deadlineMs: 1000 },
		);
		await waitFor(() => owner.health().activeJobId === blocker.job.id);
		const finished: string[] = [];
		const maintenance = owner
			.submit(
				{ kind: "sleep", durationMs: 0 },
				{ operation: "maintenance.following-turn", lane: "maintenance", deadlineMs: 1000 },
			)
			.result.then(() => {
				finished.push("maintenance");
			});
		const reads = Array.from({ length: 64 }, (_, i) =>
			owner
				.submit(
					{ kind: "query", statement: { sql: "SELECT 1 ok", result: "get", readonly: true } },
					{ operation: "organization.read", lane: "read", deadlineMs: 1000 },
				)
				.result.then((result) => {
					expect(result).toEqual({ ok: 1 });
					finished.push(`read-${i}`);
				}),
		);
		await Promise.all([blocker.result, maintenance, ...reads]);
		expect(finished).toEqual([
			...Array.from({ length: 32 }, (_, i) => `read-${i}`),
			"maintenance",
			...Array.from({ length: 32 }, (_, i) => `read-${i + 32}`),
		]);
	});

	test("metadata reads pass queued corpus turns without starving them", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const owner = client;
		await owner.start();
		const blocker = owner.submit(
			{ kind: "sleep", durationMs: 100 },
			{ operation: "maintenance.active", lane: "maintenance", deadlineMs: 1000 },
		);
		await waitFor(() => owner.health().activeJobId === blocker.job.id);
		const finished: string[] = [];
		const corpus = Array.from({ length: 2 }, (_, i) =>
			owner
				.submit({ kind: "sleep", durationMs: 1 }, { operation: "recall.corpus", lane: "read", deadlineMs: 1000 })
				.result.then(() => {
					finished.push(`corpus-${i}`);
				}),
		);
		const metadata = Array.from({ length: 20 }, (_, i) =>
			owner
				.submit(
					{ kind: "query", statement: { sql: "SELECT 1 ok", result: "get", readonly: true } },
					{ operation: "organization.read", lane: "read", deadlineMs: 1000 },
				)
				.result.then(() => {
					finished.push(`metadata-${i}`);
				}),
		);
		await Promise.all([blocker.result, ...corpus, ...metadata]);
		expect(finished).toEqual([
			...Array.from({ length: 8 }, (_, i) => `metadata-${i}`),
			"corpus-0",
			...Array.from({ length: 8 }, (_, i) => `metadata-${i + 8}`),
			"corpus-1",
			...Array.from({ length: 4 }, (_, i) => `metadata-${i + 16}`),
		]);
	});
	test("abandons a slow recall read without replacing its owner", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path, workerRole: "recall" });
		await client.initialize();
		const slow = client.submit(
			{ kind: "sleep", durationMs: 250 },
			{ operation: "recall.slow-read-deadline", lane: "read", deadlineMs: 40 },
		);
		expect(await rejected(slow.result)).toBeInstanceOf(DbOwnerDeadlineError);
		const fast = recallThroughDbOwner<{ id: string }>(client, "SELECT id FROM memories", [], {
			deadlineMs: 1_000,
		});
		expect(await fast).toEqual([{ id: "m1" }]);
		expect(client.health().generation).toBe(1);
	});

	test("executes a transactional write on the owner before a read lane job", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const write = client.submit<{ readonly changes: number }>(
			{
				kind: "query",
				statement: {
					sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
					params: ["m2", "written by owner"],
					result: "run",
				},
			},
			{ operation: "memory.write", lane: "write", deadlineMs: 1_000 },
		);
		expect((await write.result).changes).toBe(1);
		const rows = await recallThroughDbOwner<{ id: string }>(client, "SELECT id FROM memories ORDER BY id");
		expect(rows).toEqual([{ id: "m1" }, { id: "m2" }]);
	});

	test("commits a write query that returns its changed row", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const update = client.submit<{ readonly id: string; readonly content: string }>(
			{
				kind: "query",
				statement: {
					sql: "UPDATE memories SET content = ? WHERE id = ? RETURNING id, content",
					params: ["updated by owner", "m1"],
					result: "get",
					readonly: false,
				},
			},
			{ operation: "memory.update-returning", lane: "write", deadlineMs: 1_000 },
		);
		expect(await update.result).toEqual({ id: "m1", content: "updated by owner" });
		const rows = await recallThroughDbOwner<{ id: string; content: string }>(
			client,
			"SELECT id, content FROM memories",
		);
		expect(rows).toEqual([{ id: "m1", content: "updated by owner" }]);
	});

	test("waits through a busy writer instead of failing the owner transaction", async () => {
		const database = makeDb();
		directory = database.directory;
		const blocker = new Database(database.path);
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		blocker.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
		const write = client.submit<{ readonly changes: number }>(
			{
				kind: "query",
				statement: {
					sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
					params: ["busy-writer", "waited for the writer"],
					result: "run",
				},
			},
			{ operation: "integrity.busy-writer", lane: "maintenance", deadlineMs: 2_000 },
		);
		await new Promise((resolve) => setTimeout(resolve, 150));
		blocker.exec("ROLLBACK");
		blocker.close(true);
		expect((await write.result).changes).toBe(1);
	});

	test("rolls back a batch when a required precondition changes zero rows", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const batch = client.submit(
			{
				kind: "batch",
				statements: [
					{
						sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
						params: ["m2", "rolled back"],
						result: "run",
					},
					{
						sql: "UPDATE memories SET content = ? WHERE id = ?",
						params: ["must not persist", "missing"],
						result: "run",
						requireChanges: true,
					},
				],
			},
			{ operation: "memory.batch-precondition", lane: "write", deadlineMs: 1_000 },
		);
		expect(await rejectedThrow(batch.result)).toThrow("DB owner batch precondition changed zero rows");
		const rows = await recallThroughDbOwner<{ id: string }>(client, "SELECT id FROM memories ORDER BY id");
		expect(rows).toEqual([{ id: "m1" }]);
	});

	test("rolls back a transaction when a required precondition changes zero rows", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const transaction = client.submit(
			{
				kind: "transaction",
				transaction: {
					statements: [
						{
							sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
							params: ["m2", "rolled back"],
							result: "run",
						},
						{
							sql: "UPDATE memories SET content = ? WHERE id = ?",
							params: ["must not persist", "missing"],
							result: "run",
							requireChanges: true,
						},
					],
				},
			},
			{ operation: "memory.transaction-precondition", lane: "write", deadlineMs: 1_000 },
		);
		expect(await rejectedThrow(transaction.result)).toThrow("DB owner transaction precondition changed zero rows");
		const rows = await recallThroughDbOwner<{ id: string }>(client, "SELECT id FROM memories ORDER BY id");
		expect(rows).toEqual([{ id: "m1" }]);
	});

	test("names the stuck operation to jobs that lose their owner", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const stuck = client.submit(
			{
				kind: "query",
				statement: {
					sql: "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT SUM(x) FROM n",
					result: "get",
					readonly: true,
				},
			},
			{ operation: "test.stuck-read", lane: "read", deadlineMs: 2_000 },
		);
		const expired = rejected(stuck.result);
		const owned = client;
		while (owned.health().activeJobId !== stuck.job.id && Date.now() < stuck.job.deadlineAt) await Bun.sleep(5);
		expect(owned.health().activeJobId).toBe(stuck.job.id);
		const waiting = owned.submit(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			{ operation: "test.waiting-write", lane: "write", deadlineMs: 10_000 },
		);
		const error = await rejected(waiting.result);
		expect(await expired).toBeInstanceOf(DbOwnerDeadlineError);
		expect(error).toMatchObject({ code: "owner_retired" });
		expect(String(error)).toContain(`job ${stuck.job.id} exceeded its hard deadline (test.stuck-read, read lane, `);
		expect(String(error)).toMatch(/waited \d+ ms, ran \d+ ms\)$/);
	}, 20_000);

	test("redispatches a never-dispatched write across hard retirement", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const active = client.submit(
			{
				kind: "query",
				statement: {
					sql: "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT SUM(x) FROM n",
					result: "get",
					readonly: true,
				},
			},
			{ operation: "test.retirement-runaway", lane: "read", deadlineMs: 2_000 },
		);
		const expired = active.result.catch((error: unknown) => error);
		const owned = client;
		while (owned.health().activeJobId !== active.job.id && Date.now() < active.job.deadlineAt) await Bun.sleep(5);
		expect(owned.health().activeJobId).toBe(active.job.id);
		const stuckOwner = owned.health().pid;
		const result = await new Promise<unknown>((resolve, reject) => {
			setTimeout(
				() => {
					const hardDeadlinePassed = active.job.deadlineAt + DB_OWNER_HARD_DEADLINE_GRACE_MS + 5;
					while (Date.now() < hardDeadlinePassed) {}
					if (owned.health().pid !== stuckOwner) {
						reject(new Error("The owner retired before the write was queued"));
						return;
					}
					const handle = owned.submit(
						{
							kind: "query",
							statement: {
								sql: "INSERT INTO memories(id,content,created_at,updated_at) VALUES('undispatched','once','2020','2020')",
								result: "run",
							},
						},
						{ operation: "test.never-dispatched-write", lane: "write", deadlineMs: 3000 },
					);
					void handle.result.then(resolve, reject);
				},
				Math.max(0, active.job.deadlineAt + DB_OWNER_HARD_DEADLINE_GRACE_MS - 20 - Date.now()),
			);
		});
		expect(result).toBeDefined();
		expect(await expired).toBeInstanceOf(DbOwnerDeadlineError);
		expect(owned.health().generation).toBe(2);
		const rows = await owned.submit(
			{
				kind: "query",
				statement: { sql: "SELECT id,content FROM memories WHERE id='undispatched'", result: "all", readonly: true },
			},
			{ operation: "test.verify-undispatched-write", lane: "read", deadlineMs: 1000 },
		).result;
		expect(rows).toEqual([{ id: "undispatched", content: "once" }]);
	}, 20_000);

	test("retires a broken stdin without starving the queue in a retry loop", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "broken-stdin-worker.js");
		await Bun.write(
			workerPath,
			'process.stdout.write(JSON.stringify({ type: "ready", pid: process.pid }) + "\\n"); setTimeout(() => process.stdin.destroy(), 25);',
		);
		client = createDbOwnerClient({ dbPath: database.path, workerPath });
		await client.start();
		const handle = client.submit(
			{ kind: "query", statement: { sql: "SELECT 1", result: "all" } },
			{ operation: "transport.retry-guard", lane: "read", deadlineMs: 1_000 },
		);
		expect(await rejected(handle.result)).toBeInstanceOf(DbOwnerDiedError);
		expect(client.health().state).toBe("dead");
	});

	test("rejects a job when owner retirement interrupts dispatch", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "dispatching-owner-worker.mjs");
		writeFileSync(
			workerPath,
			[
				'import { existsSync, writeFileSync } from "node:fs";',
				"const newline = String.fromCharCode(10);",
				'const marker = process.argv[1] + ".first";',
				"const first = !existsSync(marker);",
				'if (first) writeFileSync(marker, "first");',
				"const send = (event) => process.stdout.write(JSON.stringify(event) + newline);",
				'send({ type: "ready", pid: process.pid });',
				"if (first) {",
				"  let fatalSent = false;",
				'  process.stdin.on("data", (chunk) => {',
				'    if (fatalSent || !chunk.includes(\'\\"type\\":\\"submit\\"\')) return;',
				"    fatalSent = true;",
				"    process.stdin.destroy();",
				"    setTimeout(() => process.exit(0), 0);",
				"  });",
				"} else {",
				"  setTimeout(() => {}, 5_000);",
				"}",
			].join(String.fromCharCode(10)),
		);
		client = createDbOwnerClient({ dbPath: database.path, workerPath });
		await client.start();
		const handle = client.submit<readonly { readonly value: number }[]>(
			{
				kind: "query",
				statement: { sql: `SELECT 1 -- ${"x".repeat(100_000_000)}`, result: "all" },
			},
			{ operation: "transport.dispatching-retirement", lane: "read", deadlineMs: 5_000 },
		);
		const result = handle.result.then(
			() => "completed" as const,
			(error: unknown) => error,
		);
		const resultState = await Promise.race([
			result,
			new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
		]);
		expect(resultState).toBeInstanceOf(DbOwnerDiedError);
		const metrics = handle.metrics;
		if (metrics === undefined) throw new Error("dispatching job did not expose a metrics fence");
		const metricsState = await Promise.race([
			metrics.then(() => "resolved" as const),
			new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
		]);
		expect(metricsState).toBe("resolved");
		expect(await metrics).toBeUndefined();
		expect(client.health()).toMatchObject({ state: "dead", pid: null, queuedJobs: 0 });
	});

	test("detects an owner crash and recovers with a fresh owner", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const pid = client.health().pid;
		if (pid === null) throw new Error("owner did not publish a pid");
		process.kill(pid, "SIGKILL");
		await waitFor(() => client?.health().state === "dead");
		const handle = client.submit<unknown[]>(
			{ kind: "query", statement: { sql: "SELECT id FROM memories", result: "all" } },
			{ operation: "recall.read", lane: "read", deadlineMs: 1_000 },
		);
		expect(await handle.result).toEqual([{ id: "m1" }]);
		expect(client.health().generation).toBe(2);
	});

	test("abandons a timed-out maintenance job without killing the owner", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const slow = client.submit(
			{ kind: "sleep", durationMs: 250 },
			{ operation: "maintenance.deadline-test", lane: "maintenance", deadlineMs: 40 },
		);
		expect(await rejected(slow.result)).toBeInstanceOf(DbOwnerDeadlineError);
		expect(client.health().pid).not.toBeNull();
		const fast = client.submit<unknown[]>(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			{ operation: "memory.interactive-after-maintenance-timeout", lane: "write", deadlineMs: 1_000 },
		);
		expect(await fast.result).toEqual([{ value: 1 }]);
		expect(client.health().state).toBe("ready");
		await waitFor(() => client?.health().activeJobId === null);
	});

	test("closes the metrics fence when a queued job expires", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const slow = client.submit(
			{ kind: "sleep", durationMs: 250 },
			{ operation: "maintenance.queued-fence-blocker", lane: "maintenance", deadlineMs: 1_000 },
		);
		await waitFor(() => client?.health().activeJobId === slow.job.id);
		const queued = client.submit(
			{ kind: "sleep", durationMs: 0 },
			{ operation: "maintenance.queued-fence-expiry", lane: "maintenance", deadlineMs: 40 },
		);
		expect(await rejected(queued.result)).toBeInstanceOf(DbOwnerDeadlineError);
		const queuedMetrics = queued.metrics;
		if (queuedMetrics === undefined) throw new Error("queued job did not expose a metrics fence");
		expect(await queuedMetrics).toBeUndefined();
		expect(await slow.result).toEqual({ sleptMs: 250 });
	});

	test("recovers immediately after a maintenance deadline is abandoned", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const slow = client.submit(
			{ kind: "sleep", durationMs: 250 },
			{ operation: "maintenance.immediate-deadline-test", lane: "maintenance", deadlineMs: 40 },
		);
		expect(await rejected(slow.result)).toBeInstanceOf(DbOwnerDeadlineError);
		const fast = client.submit<unknown[]>(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			{ operation: "recall.immediate-recovery", lane: "read", deadlineMs: 1_000 },
		);
		expect(await fast.result).toEqual([{ value: 1 }]);
		expect(client.health().generation).toBe(1);
	});

	test.skipIf(process.env.SIGNET_CORE_ASAN === "1")(
		"recovers on the immediate submission after an external SIGABRT",
		async () => {
			const database = makeDb();
			directory = database.directory;
			client = createDbOwnerClient({ dbPath: database.path });
			await client.initialize();
			await client.start();
			const pid = client.health().pid;
			if (pid === null) throw new Error("owner did not publish a pid");
			process.kill(pid, process.platform === "win32" ? "SIGKILL" : "SIGABRT");
			await waitFor(() => signalled(pid));
			const fast = client.submit<unknown[]>(
				{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
				{ operation: "recall.immediate-sigabrt-recovery", lane: "read", deadlineMs: 5_000 },
			);
			expect(await fast.result).toEqual([{ value: 1 }]);
			expect(client.health().generation).toBe(2);
		},
		20_000,
	);

	test("keeps serving through a process-group SIGTERM until its client closes it", async () => {
		if (process.platform === "win32") return;
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const pid = client.health().pid;
		if (pid === null) throw new Error("owner did not publish a pid");
		process.kill(pid, "SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(() => process.kill(pid, 0)).not.toThrow();
		const answer = client.submit<unknown[]>(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			{ operation: "shutdown.release-after-group-sigterm", lane: "write", deadlineMs: 1_000 },
		);
		expect(await answer.result).toEqual([{ value: 1 }]);
		expect(client.health()).toMatchObject({ pid, generation: 1 });
		await client.close();
		client = null;
		expect(() => process.kill(pid, 0)).toThrow();
	});

	test("recovers capacity after owner retirement despite a late old-owner result", async () => {
		const database = makeDb();
		directory = database.directory;
		const workerPath = join(database.directory, "late-owner-worker.mjs");
		const modeFile = join(database.directory, "owner-mode");
		const releaseFile = join(database.directory, "owner-release");
		writeFileSync(
			workerPath,
			`import { existsSync, writeFileSync } from "node:fs";
const newline = String.fromCharCode(10);
const modeFile = process.env.SIGNET_TEST_DB_OWNER_MODE_FILE;
const releaseFile = process.env.SIGNET_TEST_DB_OWNER_RELEASE_FILE;
const first = modeFile === undefined || !existsSync(modeFile);
if (first && modeFile !== undefined) writeFileSync(modeFile, "first" + newline);
const send = (event) => process.stdout.write(JSON.stringify(event) + newline);
send({ type: "ready", pid: process.pid });
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  const lines = input.split(newline);
  input = lines.pop() ?? "";
  for (const line of lines) {
    if (!line) continue;
    const command = JSON.parse(line);
    if (command.type !== "submit") continue;
    if (first && command.job.operation === "test.retire-late-old") {
      send({ type: "started", jobId: command.job.id, workloadClass: command.job.workloadClass });
      const timer = setInterval(() => {
        if (releaseFile === undefined || !existsSync(releaseFile)) return;
        clearInterval(timer);
        send({ type: "fatal", error: { name: "TEST_OWNER_RETIRED", message: "old owner retired" } });
        send({ type: "result", jobId: command.job.id, outcome: "completed", result: { value: "late-old-owner" }, metrics: { startedAt: Date.now(), finishedAt: Date.now() } });
      }, 5);
      continue;
    }
    send({ type: "result", jobId: command.job.id, outcome: "completed", result: { value: command.job.operation }, metrics: { startedAt: Date.now(), finishedAt: Date.now() } });
  }
});
`,
		);
		const previousModeFile = process.env.SIGNET_TEST_DB_OWNER_MODE_FILE;
		const previousReleaseFile = process.env.SIGNET_TEST_DB_OWNER_RELEASE_FILE;
		process.env.SIGNET_TEST_DB_OWNER_MODE_FILE = modeFile;
		process.env.SIGNET_TEST_DB_OWNER_RELEASE_FILE = releaseFile;
		try {
			client = createDbOwnerClient({ dbPath: database.path, workerPath });
			const owner = client;
			if (owner === null) throw new Error("owner client not created");
			await owner.start();
			const first = owner.submit<{ readonly value: string }>(
				{ kind: "sleep", durationMs: 0 },
				{ operation: "test.retire-late-old", lane: "maintenance", deadlineMs: 40 },
			);
			await waitFor(() => owner.health().activeJobId === first.job.id);
			expect(await rejected(first.result)).toBeInstanceOf(DbOwnerDeadlineError);
			const firstMetrics = first.metrics;
			if (firstMetrics === undefined) throw new Error("retired owner job did not expose metrics");

			writeFileSync(releaseFile, "release\\n");
			await waitFor(() => owner.health().state === "failed");
			expect(await firstMetrics).toBeUndefined();

			const accepted: ReturnType<typeof owner.submit>[] = [];
			for (let index = 0; index < MAX_DB_OWNER_PENDING_JOBS; index += 1) {
				accepted.push(
					owner.submit(
						{ kind: "sleep", durationMs: 0 },
						{ operation: `maintenance.after-owner-retirement-${index}`, lane: "maintenance", deadlineMs: 1_000 },
					),
				);
			}
			expect(() =>
				owner.submit(
					{ kind: "sleep", durationMs: 0 },
					{ operation: "maintenance.after-owner-retirement-over-cap", lane: "maintenance", deadlineMs: 1_000 },
				),
			).toThrow(DbOwnerAdmissionError);
			expect(await Promise.all(accepted.map((handle) => handle.result))).toHaveLength(MAX_DB_OWNER_PENDING_JOBS);
			expect(owner.health()).toMatchObject({ state: "ready", generation: 2, queuedJobs: 0, maintenanceQueuedJobs: 0 });
		} finally {
			if (previousModeFile === undefined) Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_MODE_FILE");
			else process.env.SIGNET_TEST_DB_OWNER_MODE_FILE = previousModeFile;
			if (previousReleaseFile === undefined) Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_RELEASE_FILE");
			else process.env.SIGNET_TEST_DB_OWNER_RELEASE_FILE = previousReleaseFile;
		}
	});

	test("fails closed when the owner cannot construct its database", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: join(database.directory, "missing", "database.db") });
		const handle = client.submit(
			{ kind: "query", statement: { sql: "SELECT 1", result: "all" } },
			{ operation: "recall.read", lane: "read", deadlineMs: 1_000 },
		);
		expect(await rejected(handle.result)).toBeInstanceOf(DbOwnerDiedError);
		expect(client.health().state).toBe("failed");
	});

	test("cancels a queued job without touching the owner connection", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const first = client.submit(
			{ kind: "sleep", durationMs: 100 },
			{ operation: "maintenance.sleep", lane: "maintenance", deadlineMs: 1_000 },
		);
		const second = client.submit(
			{ kind: "query", statement: { sql: "SELECT 1", result: "all" } },
			{ operation: "maintenance.queued-read", lane: "maintenance", deadlineMs: 1_000 },
		);
		await waitFor(() => client?.health().activeJobId === first.job.id);
		second.cancel();
		expect(await rejected(second.result)).toBeInstanceOf(DbOwnerCancelledError);
		expect(client.health().queuedJobs).toBe(0);
		expect(client.health().activeJobId).toBe(first.job.id);
		await first.result;
		expect(client.health().queuedJobs).toBe(0);
		expect(client.health().activeJobId).toBeNull();
	});

	test("closes metrics fence when a dispatched cancellation meets owner retirement", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		const active = client.submit(
			{ kind: "sleep", durationMs: 250 },
			{ operation: "maintenance.cancel-metrics-blocker", lane: "maintenance", deadlineMs: 1_000 },
		);
		await waitFor(() => client?.health().activeJobId === active.job.id);
		const activeFailure = rejected(active.result);
		const activeMetrics = active.metrics;
		if (activeMetrics === undefined) throw new Error("active job did not expose a metrics fence");
		const queued = client.submit(
			{ kind: "sleep", durationMs: 0 },
			{ operation: "maintenance.cancel-metrics-queued", lane: "maintenance", deadlineMs: 1_000 },
		);
		await waitFor(() => client?.health().queuedJobs === 1);
		await new Promise((resolve) => setTimeout(resolve, 25));
		const queuedMetrics = queued.metrics;
		if (queuedMetrics === undefined) throw new Error("cancelled job did not expose a metrics fence");
		const queuedFailure = rejected(queued.result);
		queued.cancel();
		expect(await queuedFailure).toBeInstanceOf(DbOwnerCancelledError);
		const metricsBeforeRetirement = await Promise.race([
			queuedMetrics.then(() => "resolved" as const),
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 25)),
		]);
		expect(metricsBeforeRetirement).toBe("pending");
		const pid = client.health().pid;
		if (pid === null) throw new Error("owner did not publish a pid");
		active.cancel();
		process.kill(pid, "SIGKILL");
		expect(await activeFailure).toBeInstanceOf(DbOwnerDiedError);
		await waitFor(() => client?.health().state === "dead");
		const metricsState = await Promise.race([
			queuedMetrics.then(() => "resolved" as const),
			new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 500)),
		]);
		expect(metricsState).toBe("resolved");
		expect(await queuedMetrics).toBeUndefined();
		expect(await activeMetrics).toBeUndefined();
	});

	test("does not commit an in-flight write after its deadline", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		await client.submit<readonly { readonly value: number }[]>(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			{ operation: "memory.deadline-write-ready", lane: "read", deadlineMs: 1_000 },
		).result;
		const blocker = new Database(database.path);
		let blockerReleased = false;
		blocker.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
		try {
			const write = client.submit<{ readonly changes: number }>(
				{
					kind: "query",
					statement: {
						sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
						params: ["stale-after-deadline", "must not commit"],
						result: "run",
					},
				},
				{ operation: "memory.stale-commit-after-deadline", lane: "write", deadlineMs: 40 },
			);
			const writeFailure = write.result.then(
				() => null,
				(error: unknown) => error,
			);
			await waitFor(() => client?.health().activeJobId === write.job.id);
			expect(await writeFailure).toBeInstanceOf(DbOwnerDeadlineError);
			blocker.exec("ROLLBACK");
			blockerReleased = true;
			blocker.close(true);
			const rows = await client.submit<readonly { readonly id: string }[]>(
				{ kind: "query", statement: { sql: "SELECT id FROM memories ORDER BY id", result: "all" } },
				{ operation: "memory.verify-no-stale-deadline-commit", lane: "read", deadlineMs: 1_000 },
			).result;
			expect(rows).toEqual([{ id: "m1" }]);
		} finally {
			if (!blockerReleased) blocker.exec("ROLLBACK");
			blocker.close(true);
		}
	});

	test("does not over-admit work after dispatched jobs time out", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		await client.submit<readonly { readonly value: number }[]>(
			{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "all" } },
			{ operation: "maintenance.queue-admission-ready", lane: "read", deadlineMs: 1_000 },
		).result;

		const timedOut = [];
		for (let index = 0; index < MAX_DB_OWNER_PENDING_JOBS; index += 1) {
			const handle = client.submit(
				{ kind: "sleep", durationMs: 1_750 },
				{ operation: "maintenance.queue-admission-timeout", lane: "maintenance", deadlineMs: 1_000 },
			);
			timedOut.push(
				handle.result.then(
					() => null,
					(error: unknown) => error,
				),
			);
			if (index === 0) await waitFor(() => client?.health().activeJobId === handle.job.id);
		}
		const timeoutErrors = await Promise.all(timedOut);
		expect(timeoutErrors.every((error) => error instanceof DbOwnerDeadlineError)).toBe(true);

		const admitted = [];
		let admissionErrors = 0;
		for (let index = 0; index < 2; index += 1) {
			try {
				const handle = client.submit(
					{ kind: "sleep", durationMs: 1 },
					{ operation: "maintenance.queue-admission-after-timeout", lane: "maintenance", deadlineMs: 100 },
				);
				admitted.push(handle.result.catch(() => undefined));
			} catch (error) {
				admissionErrors += 1;
				expect(error).toBeInstanceOf(DbOwnerAdmissionError);
			}
		}
		await Promise.all(admitted);
		expect(admissionErrors).toBe(2);
	});

	test("admits fresh maintenance work after locked abandoned jobs drain", async () => {
		const database = makeDb();
		directory = database.directory;
		const blocker = new Database(database.path);
		let blockerReleased = false;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		blocker.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
		try {
			const owner = client;
			if (owner === null) throw new Error("owner client not created");
			await owner.start();
			const timedOut: ReturnType<typeof owner.submit>[] = [];
			const timeoutResults: Promise<unknown>[] = [];
			const first = owner.submit(
				{
					kind: "query",
					statement: {
						sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
						params: ["saturated-0", "must not commit"],
						result: "run",
					},
				},
				{ operation: "maintenance.saturation-lock", lane: "maintenance", deadlineMs: 250 },
			);
			timedOut.push(first);
			timeoutResults.push(
				first.result.then(
					() => null,
					(error: unknown) => error,
				),
			);
			await waitFor(() => owner.health().activeJobId === first.job.id);
			for (let index = 1; index < MAX_DB_OWNER_PENDING_JOBS; index += 1) {
				const handle = owner.submit(
					{
						kind: "query",
						statement: {
							sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
							params: [`saturated-${index}`, "must not commit"],
							result: "run",
						},
					},
					{ operation: "maintenance.saturation-lock", lane: "maintenance", deadlineMs: 250 },
				);
				timedOut.push(handle);
				timeoutResults.push(
					handle.result.then(
						() => null,
						(error: unknown) => error,
					),
				);
			}
			const timeoutErrors = await Promise.all(timeoutResults);
			expect(timeoutErrors.every((error) => error instanceof DbOwnerDeadlineError)).toBe(true);
			expect(() =>
				owner.submit(
					{ kind: "sleep", durationMs: 0 },
					{ operation: "maintenance.saturation-before-drain", lane: "maintenance", deadlineMs: 1_000 },
				),
			).toThrow(DbOwnerAdmissionError);

			blocker.exec("ROLLBACK");
			blockerReleased = true;
			blocker.close(true);
			await Promise.all(timedOut.map((handle) => handle.metrics));
			await waitFor(() => owner.health().activeJobId === null, 5_000);
			const staleRows = await owner.submit<readonly { readonly id: string }[]>(
				{
					kind: "query",
					statement: {
						sql: "SELECT id FROM memories WHERE id LIKE 'saturated-%' ORDER BY id",
						result: "all",
					},
				},
				{ operation: "maintenance.saturation-drain-verify", lane: "read", deadlineMs: 1_000 },
			).result;
			expect(staleRows).toEqual([]);
			const fresh = owner.submit<{ readonly sleptMs: number }>(
				{ kind: "sleep", durationMs: 0 },
				{ operation: "maintenance.after-saturation-drain", lane: "maintenance", deadlineMs: 1_000 },
			);
			expect(await fresh.result).toEqual({ sleptMs: 0 });
			expect(owner.health()).toMatchObject({ state: "ready", maintenanceQueuedJobs: 0, queuedJobs: 0 });
		} finally {
			if (!blockerReleased) blocker.exec("ROLLBACK");
			blocker.close(true);
		}
	});

	test("does not commit a stale write after aborting an in-flight owner operation", async () => {
		const database = makeDb();
		directory = database.directory;
		const blocker = new Database(database.path);
		let blockerReleased = false;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		blocker.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
		try {
			const write = client.submit<{ readonly changes: number }>(
				{
					kind: "query",
					statement: {
						sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
						params: ["stale-after-abort", "must not commit"],
						result: "run",
					},
				},
				{ operation: "memory.stale-commit-after-abort", lane: "write", deadlineMs: 5_000 },
			);
			await waitFor(() => client?.health().activeJobId === write.job.id);
			client.cancel(write.job.id);
			blocker.exec("ROLLBACK");
			blockerReleased = true;
			expect(await rejected(write.result)).toBeInstanceOf(DbOwnerCancelledError);
			const rows = await client.submit<readonly { readonly id: string }[]>(
				{ kind: "query", statement: { sql: "SELECT id FROM memories ORDER BY id", result: "all" } },
				{ operation: "memory.verify-no-stale-commit", lane: "read", deadlineMs: 1_000 },
			).result;
			expect(rows).toEqual([{ id: "m1" }]);
		} finally {
			if (!blockerReleased) blocker.exec("ROLLBACK");
			blocker.close(true);
		}
	});

	test("reports the durable result when cancellation lands inside SQLite COMMIT", async () => {
		const database = makeDb();
		directory = database.directory;
		let blocker: Database | undefined;
		const commitStarted = join(database.directory, "commit-started");
		const previousCommitMarker = process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED;
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = commitStarted;
		let blockerReleased = false;
		try {
			client = createDbOwnerClient({ dbPath: database.path });
			await client.initialize();
			await client.start();
			const journal = await client.submit<{ readonly journal_mode: string }>(
				{ kind: "query", statement: { sql: "PRAGMA journal_mode=DELETE", result: "get" } },
				{ operation: "test.commit-window-journal", lane: "maintenance", deadlineMs: 1000 },
			).result;
			expect(journal).toEqual({ journal_mode: "delete" });
			blocker = new Database(database.path);
			blocker.exec("PRAGMA busy_timeout=5000; BEGIN");
			blocker.prepare("SELECT id FROM memories").all();
			const write = client.submit<{ readonly changes: number }>(
				{
					kind: "query",
					statement: {
						sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
						params: ["commit-window-write", "must commit exactly once"],
						result: "run",
					},
				},
				{ operation: "memory.commit-window-cancel", lane: "write", deadlineMs: 5_000 },
			);
			await waitFor(() => client?.health().activeJobId === write.job.id);
			await waitFor(() => existsSync(commitStarted));
			client.cancel(write.job.id);
			blocker.exec("ROLLBACK");
			blockerReleased = true;
			expect(await write.result).toMatchObject({ changes: 1 });
			const rows = await client.submit<readonly { readonly id: string }[]>(
				{ kind: "query", statement: { sql: "SELECT id FROM memories ORDER BY id", result: "all" } },
				{ operation: "memory.verify-commit-window-write", lane: "read", deadlineMs: 1_000 },
			).result;
			expect(rows).toContainEqual({ id: "commit-window-write" });
		} finally {
			if (blocker !== undefined && !blockerReleased) blocker.exec("ROLLBACK");
			blocker?.close(true);
			if (previousCommitMarker === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_STARTED");
			else process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = previousCommitMarker;
		}
	});

	test("returns a deadline to an awaiter while the handle reports a durable commit", async () => {
		const database = makeDb();
		directory = database.directory;
		const blocker = new Database(database.path);
		blocker.exec("BEGIN");
		blocker.prepare("SELECT id FROM memories").all();
		const commitStarted = join(database.directory, "await-commit-started");
		const previousCommitMarker = process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED;
		const previousCommitPause = process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS;
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS = "200";
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = commitStarted;
		let blockerReleased = false;
		try {
			client = createDbOwnerClient({ dbPath: database.path });
			await client.initialize();
			await client.start();
			const write = client.submit<{ readonly changes: number }>(
				{
					kind: "query",
					statement: {
						sql: "INSERT INTO memories (id, content, created_at, updated_at) VALUES (?, ?, '2020', '2020')",
						params: ["await-deadline-commit", "must commit exactly once"],
						result: "run",
					},
				},
				{ operation: "memory.await-deadline-commit", lane: "write", deadlineMs: 5_000 },
			);
			await waitFor(() => existsSync(commitStarted));
			expect(await rejected(client.awaitResult(write, 40))).toBeInstanceOf(DbOwnerDeadlineError);
			blocker.exec("ROLLBACK");
			blockerReleased = true;
			blocker.close(true);
			expect(await write.result).toMatchObject({ changes: 1 });
			const rows = await client.submit<readonly { readonly id: string }[]>(
				{
					kind: "query",
					statement: {
						sql: "SELECT id FROM memories WHERE id = ?",
						params: ["await-deadline-commit"],
						result: "all",
					},
				},
				{ operation: "memory.await-deadline-commit-verify", lane: "read", deadlineMs: 1_000 },
			).result;
			expect(rows).toEqual([{ id: "await-deadline-commit" }]);
		} finally {
			if (!blockerReleased) blocker.exec("ROLLBACK");
			blocker.close(true);
			if (previousCommitMarker === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_STARTED");
			else process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = previousCommitMarker;
			if (previousCommitPause === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS");
			else process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS = previousCommitPause;
		}
	});

	test("does not retry a late non-idempotent commit after a deadline", async () => {
		const database = makeDb();
		directory = database.directory;
		const blocker = new Database(database.path);
		blocker.exec("CREATE TABLE non_idempotent_writes (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL)");
		blocker.exec("BEGIN");
		blocker.prepare("SELECT id FROM memories").all();
		const commitStarted = join(database.directory, "retry-commit-started");
		const previousCommitMarker = process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED;
		const previousCommitPause = process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS;
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS = "1500";
		process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = commitStarted;
		let blockerReleased = false;
		try {
			client = createDbOwnerClient({ dbPath: database.path });
			await client.initialize();
			const owner = client;
			if (owner === null) throw new Error("owner client not created");
			await owner.start();
			if (previousCommitMarker === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_STARTED");
			else process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = previousCommitMarker;
			const run = runOwnerMaintenanceWithRetry<{ readonly changes: number }>(
				owner,
				{
					kind: "query",
					statement: {
						sql: "INSERT INTO non_idempotent_writes (content) VALUES (?)",
						params: ["must be inserted once"],
						result: "run",
					},
				},
				"maintenance.non-idempotent-deadline",
				{ deadlineMs: 1_000 },
			);
			const outcome = rejected(run);
			await waitFor(() => existsSync(commitStarted));
			expect(await outcome).toBeInstanceOf(DbOwnerDeadlineError);
			blocker.exec("ROLLBACK");
			blockerReleased = true;
			blocker.close(true);
			const verifyUntil = Date.now() + 10_000;
			let rows: readonly { readonly count: number }[] | undefined;
			while (rows === undefined) {
				try {
					rows = await owner.submit<readonly { readonly count: number }[]>(
						{
							kind: "query",
							statement: {
								sql: "SELECT COUNT(*) AS count FROM non_idempotent_writes",
								result: "all",
							},
						},
						{ operation: "maintenance.non-idempotent-deadline-verify", lane: "read", deadlineMs: 1_000 },
					).result;
				} catch (error) {
					if (!(error instanceof WorkspaceMigrationRetryableError) || Date.now() > verifyUntil) throw error;
					await Bun.sleep(25);
				}
			}
			expect(rows).toEqual([{ count: 1 }]);
		} finally {
			if (!blockerReleased) blocker.exec("ROLLBACK");
			blocker.close(true);
			if (previousCommitMarker === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_STARTED");
			else process.env.SIGNET_DB_OWNER_TEST_COMMIT_STARTED = previousCommitMarker;
			if (previousCommitPause === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS");
			else process.env.SIGNET_DB_OWNER_TEST_COMMIT_PAUSE_MS = previousCommitPause;
		}
	});

	test("sweeps stale cancellation registries when a client starts", async () => {
		const database = makeDb();
		directory = database.directory;
		const staleRegistry = join(database.directory, ".db-owner-cancel-stale");
		writeFileSync(staleRegistry, "stale-job\n");
		const staleTime = new Date(Date.now() - DB_OWNER_CANCEL_REGISTRY_MAX_AGE_MS * 2);
		utimesSync(staleRegistry, staleTime, staleTime);
		client = createDbOwnerClient({ dbPath: database.path });
		await client.start();
		expect(existsSync(staleRegistry)).toBe(false);
		expect(readdirSync(database.directory).filter((entry) => entry.startsWith(".db-owner-cancel-")).length).toBe(0);
	});

	test("cleans cancellation registries after owner death before the next client starts", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const originalClient = client;
		await client.start();
		const first = client.submit(
			{ kind: "sleep", durationMs: 500 },
			{ operation: "maintenance.owner-death-active", lane: "maintenance", deadlineMs: 5_000 },
		);
		const queued = client.submit(
			{ kind: "query", statement: { sql: "SELECT 1", result: "all" } },
			{ operation: "maintenance.owner-death-queued", lane: "maintenance", deadlineMs: 5_000 },
		);
		const firstResult = first.result.catch(() => undefined);
		const queuedResult = queued.result.catch(() => undefined);
		await waitFor(() => client?.health().activeJobId === first.job.id);
		queued.cancel();
		await queuedResult;
		const ownerPid = client.health().pid;
		if (ownerPid === null || ownerPid === undefined) throw new Error("maintenance owner did not publish a pid");
		expect(readdirSync(database.directory).filter((entry) => entry.startsWith(".db-owner-cancel-")).length).toBe(1);
		process.kill(ownerPid, "SIGKILL");
		await waitFor(() => !processExists(ownerPid));
		await waitFor(() => client?.health().state === "dead");
		await firstResult;
		const nextClient = createDbOwnerClient({ dbPath: database.path });
		await nextClient.initialize();
		client = nextClient;
		try {
			await nextClient.start();
			expect(readdirSync(database.directory).filter((entry) => entry.startsWith(".db-owner-cancel-")).length).toBe(0);
		} finally {
			await originalClient.close();
		}
	});

	test.each(["cancellation", "retirement"] as const)("fences vacuum conversion across %s", async (signal) => {
		const database = makeLegacyVacuumDb();
		directory = database.directory;
		const activeFile = join(database.directory, "vacuum-conversion-active");
		const previousPause = process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS;
		const previousActiveFile = process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE;
		process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS = "250";
		process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE = activeFile;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		try {
			await client.start();
			const conversion = client.submit<{ readonly converted: boolean }>(
				{ kind: "vacuum_conversion" },
				{ operation: "maintenance.vacuum-conversion-cancel", lane: "maintenance", deadlineMs: 15 * 60_000 },
			);
			await waitFor(() => client?.health().activeJobId === conversion.job.id);
			await waitFor(() => existsSync(activeFile));
			if (signal === "retirement") {
				client.retireWrites();
				await expect(conversion.result).rejects.toMatchObject({ code: "STALE_EPOCH" });
			} else {
				client.cancel(conversion.job.id);
				expect(await conversion.result).toEqual({ converted: true });
			}

			const verification = new Database(database.path, { readonly: true });
			try {
				expect(verification.query("PRAGMA auto_vacuum").get()).toEqual({
					auto_vacuum: signal === "retirement" ? 0 : 2,
				});
				expect(
					verification.query("SELECT name FROM sqlite_master WHERE name = '_signet_vacuum_converted'").get(),
				).toEqual(signal === "retirement" ? null : { name: "_signet_vacuum_converted" });
			} finally {
				verification.close(true);
			}
		} finally {
			if (previousPause === undefined) Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS");
			else process.env.SIGNET_TEST_DB_OWNER_VACUUM_PAUSE_MS = previousPause;
			if (previousActiveFile === undefined)
				Reflect.deleteProperty(process.env, "SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE");
			else process.env.SIGNET_TEST_DB_OWNER_VACUUM_ACTIVE_FILE = previousActiveFile;
		}
	});

	test("reports retirement during vacuum copy-back without committing the rewrite", async () => {
		const database = makeLegacyVacuumDb();
		directory = database.directory;
		const seed = openConnection(database.path, { networkFilesystem: false, now: new Date().toISOString() });
		const pages = "PRAGMA page_count";
		const before = (() => {
			try {
				seed.exec(`CREATE TABLE rewrite_fixture(data BLOB);
					WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<40000)
					INSERT INTO rewrite_fixture SELECT zeroblob(8192) FROM n;
					DELETE FROM rewrite_fixture WHERE rowid % 4 = 0`);
				return seed.query(pages).get();
			} finally {
				seed.close();
			}
		})();
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const walBytes = () => statSync(`${database.path}-wal`, { throwIfNoEntry: false })?.size ?? 0;
		const initialWal = walBytes();
		const conversion = client.submit(
			{ kind: "vacuum_conversion" },
			{ operation: "maintenance.vacuum-copyback-retire", lane: "maintenance", deadlineMs: 45_000 },
		);
		const failure = rejected(conversion.result);
		await waitFor(() => walBytes() > initialWal + 4 * 1024 * 1024, 30_000);
		client.retireWrites();
		expect(await failure).toMatchObject({ code: "STALE_EPOCH" });
		await client.close();
		const reopened = new Database(database.path, { readonly: true });
		try {
			expect(reopened.query(pages).get()).toEqual(before);
			expect(reopened.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 0 });
		} finally {
			reopened.close(true);
		}
		expect(readdirSync(database.directory).some((name) => name.endsWith(".retired"))).toBe(false);
	}, 60_000);

	test("does not retain cancellation IDs for completed or active jobs", () => {
		const completedJobs = Array.from({ length: 1_000 }, (_, index) => ({ id: `completed-${index}` }));
		const activeJob = { id: "active" };

		for (const job of completedJobs) {
			expect(shouldRecordDbOwnerCancellation(job.id, null, [], [])).toBe(false);
		}
		expect(shouldRecordDbOwnerCancellation(activeJob.id, activeJob.id, [], [])).toBe(false);
		expect(shouldRecordDbOwnerCancellation("queued", null, [{ ...activeJob, id: "queued" }], [])).toBe(true);
	});

	test("classifies a sources operation as maintenance despite a foreground override", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: database.path, owner: client }));
		const slow = client.submit(
			{ kind: "sleep", durationMs: 250 },
			{ operation: "maintenance.classifier-saturation", lane: "maintenance", deadlineMs: 1_000 },
		);
		await waitFor(() => client?.health().activeJobId === slow.job.id);

		const query = dbOwnerQuery<readonly { readonly value: number }[]>(
			{ sql: "SELECT 1 AS value", result: "all" },
			{
				operation: "sources.foreground-override",
				lane: "write",
				workloadClass: "foreground",
				deadlineMs: 1_000,
			},
		);
		await waitFor(() => client?.health().queuedJobs === 1);
		expect(client.health().queuedJobs).toBe(1);
		expect(await query).toEqual([{ value: 1 }]);
		await slow.result;
	});

	test("rejects owner work beyond the bounded queue admission cap", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		const owner = client;
		if (owner === null) throw new Error("owner client not created");
		expect(() =>
			owner.submit(
				{ kind: "sleep", durationMs: 1 },
				{
					operation: "maintenance.work-budget-overflow",
					lane: "maintenance",
					deadlineMs: 2_000,
					estimatedWorkUnits: MAX_DB_OWNER_WORK_UNITS + 1,
				},
			),
		).toThrow(DbOwnerAdmissionError);
		const handles: ReturnType<typeof owner.submit>[] = [];
		let rejected = 0;
		for (let index = 0; index < 1_000; index += 1) {
			try {
				handles.push(
					owner.submit(
						{ kind: "sleep", durationMs: 50 },
						{ operation: "maintenance.admission-test", lane: "maintenance", deadlineMs: 2_000 },
					),
				);
			} catch (error) {
				if (!(error instanceof DbOwnerAdmissionError)) throw error;
				rejected += 1;
			}
		}
		expect(handles).toHaveLength(MAX_DB_OWNER_PENDING_JOBS);
		expect(rejected).toBe(1_000 - MAX_DB_OWNER_PENDING_JOBS);

		for (const handle of handles) handle.cancel();
		await Promise.allSettled(handles.map((handle) => handle.result));
	});

	test("preserves the named admission error through production initialize", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		const owner = client;
		if (owner === null) throw new Error("owner client not created");
		const handles: ReturnType<typeof owner.submit>[] = [];
		for (let index = 0; index < MAX_DB_OWNER_PENDING_JOBS; index += 1) {
			handles.push(
				owner.submit(
					{ kind: "sleep", durationMs: 50 },
					{ operation: "maintenance.initialize-admission-test", lane: "maintenance", deadlineMs: 2_000 },
				),
			);
		}

		expect(await rejected(owner.initialize(database.directory))).toBeInstanceOf(DbOwnerAdmissionError);
		for (const handle of handles) handle.cancel();
		await Promise.allSettled(handles.map((handle) => handle.result));
	});

	test("keeps verification jobs usable while application writes are blocked", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		await client.start();
		client.setWriteBlocked(true);

		expect(() =>
			client?.submit(
				{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "get" } },
				{ operation: "application.write-block-test", lane: "maintenance", deadlineMs: 1_000 },
			),
		).toThrow(DbOwnerWritesBlockedError);
		expect(
			await client.submit<{ readonly value: number } | undefined>(
				{ kind: "query", statement: { sql: "SELECT 1 AS value", result: "get", readonly: true } },
				{ operation: "integrity.verify-block-test", lane: "verify", deadlineMs: 1_000 },
			).result,
		).toEqual({ value: 1 });
	});

	test("reports no pending vector backfill for a corpus without embeddings", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.start();

		expect(await client.initialize(database.directory)).toEqual({
			initialized: true,
			pendingVecBackfill: false,
			extensionPath: "builtin:sqlite-vec",
		});
	});

	test("carries pending vector backfill state through the initialize protocol", async () => {
		const database = await makeMigratedDb();
		directory = database.directory;
		const fixture = new Database(database.path);
		fixture
			.prepare(
				"INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				"pending-backfill",
				"hash-pending-backfill",
				Buffer.from(new Float32Array(768).fill(0.5).buffer),
				768,
				"memory",
				"pending-backfill-memory",
				"pending backfill",
				"2026-01-01T00:00:00.000Z",
				"default",
			);
		fixture.close();
		client = createDbOwnerClient({ dbPath: database.path });
		await client.start();

		expect(await client.initialize(database.directory)).toEqual({
			initialized: true,
			pendingVecBackfill: true,
			extensionPath: "builtin:sqlite-vec",
		});
	});

	test("rejects a result that exceeds the bounded wire payload", async () => {
		const database = makeDb();
		directory = database.directory;
		client = createDbOwnerClient({ dbPath: database.path });
		await client.initialize();
		const handle = client.submit(
			{
				kind: "query",
				statement: {
					sql: "SELECT ? AS content",
					params: ["x".repeat(1_100_000)],
					result: "all",
				},
			},
			{ operation: "recall.result-limit-test", lane: "read", deadlineMs: 2_000 },
		);
		expect(await rejected(handle.result)).toMatchObject({ code: "DB_OWNER_RESULT_TOO_LARGE" });
	});
});

test("shares the daemon migration control with DB-owner admissions", () => {
	const database = makeDb();
	const control = new MigrationControlBoundary("daemon-generation");
	const owner = createDbOwnerClient({ dbPath: database.path, migrationControl: control });
	control.beginDrain();
	expect(() =>
		owner.submit(
			{ kind: "query", statement: { sql: "SELECT 1", params: [], result: "all" } },
			{ operation: "test.write", lane: "write", deadlineMs: 1_000 },
		),
	).toThrow(WorkspaceMigrationRetryableError);
	expect(control.blockers()).toEqual([]);
});

test("readonly single-row owner queries finalize before closing their connection", async () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-owner-readonly-"));
	const path = join(directory, "memory.db");
	const db = new Database(path);
	db.exec("CREATE TABLE items (value TEXT); INSERT INTO items VALUES ('first'), ('second')");
	db.close(true);
	const owner = createDbOwnerClient({ dbPath: path });
	await owner.initialize();
	try {
		await owner.start();
		for (let index = 0; index < 3; index++) {
			const handle = owner.submit<{ value: string }>(
				{ kind: "query", statement: { sql: "SELECT value FROM items", result: "get", readonly: true } },
				{ operation: "test.readonly-single-row", lane: "read", deadlineMs: 5000 },
			);
			expect(await handle.result).toEqual({ value: "first" });
		}
	} finally {
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 20000);

describe("DB owner job state", () => {
	test("an unreadable job state is reported once per episode and never fails or kills the owner", async () => {
		const database = makeDb();
		const owner = Bun.spawn([process.execPath, join(import.meta.dir, "db-owner-worker.ts")], {
			env: {
				...process.env,
				SIGNET_DB_OWNER_DB_PATH: database.path,
				SIGNET_DB_OWNER_WORKER: "1",
				SIGNET_DB_OWNER_PARENT_PID: String(process.pid),
				SIGNET_DB_OWNER_CANCEL_REGISTRY: join(database.directory, "cancel-registry"),
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const events: Record<string, unknown>[] = [];
		const reading = (async () => {
			const decoder = new TextDecoder();
			let buffered = "";
			for await (const chunk of owner.stdout) {
				buffered += decoder.decode(chunk, { stream: true });
				const lines = buffered.split("\n");
				buffered = lines.pop() ?? "";
				for (const line of lines) events.push(JSON.parse(line));
			}
		})();
		const diagnostics = new Response(owner.stderr).text();
		const run = async (id: string, lane: "read" | "write" | "maintenance", request: object) => {
			const now = Date.now();
			owner.stdin.write(
				`${JSON.stringify({
					type: "submit",
					job: {
						id,
						operation: "job-state",
						lane,
						workloadClass: lane === "maintenance" ? "maintenance" : "foreground",
						enqueuedAt: now,
						deadlineAt: now + 10_000,
						estimatedWorkUnits: 1,
						cancellation: "pending",
						request,
					},
				})}\n`,
			);
			owner.stdin.flush();
			await waitFor(() => events.some((event) => event.type === "result" && event.jobId === id), 30_000);
			return events.find((event) => event.type === "result" && event.jobId === id);
		};
		const query = (sql: string, result: "all" | "run" = "all") => ({
			kind: "query",
			statement: { sql, params: [], result },
		});
		try {
			await waitFor(() => events.some((event) => event.type === "ready"), 30_000);
			await run("initialize", "maintenance", { kind: "initialize", agentsDir: database.directory });
			expect(await run("before", "read", query("SELECT 1 AS n"))).toMatchObject({
				relabelState: { unsettled: false },
			});
			expect(await run("break", "write", query("DROP TABLE org_job_events", "run"))).toMatchObject({
				outcome: "completed",
			});
			for (const id of ["first", "second"]) {
				const answer = await run(id, "read", query("SELECT 1 AS n"));
				expect(answer).toMatchObject({ outcome: "completed", result: [{ n: 1 }] });
				expect(answer).not.toHaveProperty("relabelState");
			}
			await run("repair", "write", query("CREATE TABLE org_job_events(seq INTEGER PRIMARY KEY, job_id TEXT)", "run"));
			expect(await run("repaired", "read", query("SELECT 1 AS n"))).toMatchObject({
				relabelState: { unsettled: false },
			});
			await run("break-again", "write", query("ALTER TABLE org_job_events RENAME TO set_aside", "run"));
			expect(await run("third", "read", query("SELECT 1 AS n"))).not.toHaveProperty("relabelState");
			expect(await run("own-error", "read", query("SELECT * FROM absent_table"))).toMatchObject({
				outcome: "failed",
				error: { message: expect.stringContaining("absent_table") },
			});
			expect(owner.exitCode).toBeNull();
		} finally {
			owner.kill();
			await owner.exited;
			await reading;
			rmSync(database.directory, { recursive: true, force: true });
		}
		expect((await diagnostics).match(/job state unavailable/g)).toHaveLength(2);
	}, 60_000);
});
