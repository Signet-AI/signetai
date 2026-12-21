import type { SQLQueryBindings } from "bun:sqlite";
import { openConnection, type Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DreamingConfig } from "@signet/core";
import { runMigrations } from "@signet/core-binding";
import type { DbAccessor, ReadDb, WriteDb } from "../../db/owner/accessor";
import type { DbOwnerMaintenance } from "../../db/maintenance/maintenance";
import { runDbOwnerDomainOperation } from "../../db/owner/runtime";
import type { DreamingAgentExecutor } from "./dreaming";
import { DEFAULT_DREAMING_POLICIES } from "./policies";
import { DreamingInferenceError } from "./usage";
import { executeMemoryHead } from "../head/owner";
import { type TelemetryCollector, type TelemetryEvent, setActiveTelemetry } from "../../telemetry/usage/telemetry";
import { countTokens, resetTokenizerStats, tokenizerStats } from "../../recall/text/tokenizer";
import {
	dreamingPassClock,
	dreamingPassPrompt,
	DREAMING_FAILURE_HALT_THRESHOLD,
	DREAMING_HALT_COOLDOWN_MS,
	type DreamingState,
	type DreamingEpisodicBacklogProbe,
	_testParseEpisodicCursor,
	dreamingEarlyExitSummary,
	enqueueDreamingHygieneAttention,
	evaluateDreamingTrigger,
	getDreamingEpisodicTokenBacklog,
	getDreamingEpisodicTokenBacklogInDb,
	getDreamingEvidenceExclusions,
	getDreamingPassPolicy,
	getDreamingPasses,
	getDreamingState,
	getDreamingToolCalls,
	hasDreamingEpisodicBacklog,
	isDreamingScopeHalted,
	readDreamingScheduleSnapshot,
	recordDreamingFailure,
	probeDreamingEpisodicBacklog,
	probeDreamingEpisodicBacklogInDb,
	requestDreamingEvidenceRequeue,
	runDreamingAgentPass as runDreamingAgentPassImpl,
	selectDreamingPassMode,
	shouldTriggerDreaming,
} from "./dreaming";
import { dreamingEvidencePageChars, searchDreamingEvidenceInDb } from "../operations/capabilities";
import {
	enqueueDreamingAttentionInTx,
	getDreamingAttention,
	getDreamingAttentionSnapshots,
	resolveDreamingAttentionInTx,
} from "./attention";
import {
	DREAMING_EVIDENCE_STALL_PASSES,
	IMPORTED_SOURCE_ATTENTION_RENDER_BUDGET,
	IMPORTED_SOURCE_ATTENTION_ROWS_PER_SCOPE,
	importedSourceAttentionUpsert,
	pendingDreamingEvidenceContinuations,
	probeSourceEvidenceDrain,
	resolveImportedSourceAttentionInTx,
} from "../evidence/consumption";
import { renderDreamingEvidence } from "../evidence/evidence";
import {
	DREAMING_EVIDENCE_COVERAGE_DEADLINE_MS,
	DREAMING_EVIDENCE_COVERAGE_MAX_PASSES,
	DREAMING_EVIDENCE_COVERAGE_MAX_SOURCES,
	getDreamingEvidenceCoverageInDb,
} from "../evidence/coverage";
import { readEpisodicMemory, searchEpisodicSources, utcTimestampMs } from "../evidence/episodic-sources";
import {
	autoRequeueRepairedDreamingEvidence,
	collectRejectedDreamingEvidence,
	resolveRequeuedDreamingEvidenceInTx,
} from "../evidence/retry";
import { compactDreamingHistory } from "./history";
import { readDreamingPassRecord } from "./runbook";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { requestDreamingReviewedEvidenceRequeue } from "../evidence/reviews";
import {
	beginDreamingEpisodicTokenBacklogMeasurement,
	DreamingBacklogTokenCache,
	getDreamingEpisodicTokenBacklogCached,
	getDreamingEpisodicTokenBacklogCachedOrNull,
	invalidateDreamingEpisodicTokenBacklog,
	recordDreamingEpisodicTokenBacklog,
} from "./token-cache";

const AGENT = "default";

function defaultCfg(overrides?: Partial<DreamingConfig>): DreamingConfig {
	return {
		enabled: true,
		tokenThreshold: 100_000,
		maxInterval: 6 * 60 * 60 * 1_000,
		maxInputTokens: 32_000,
		maxOutputTokens: 16_000,
		timeout: 300_000,
		backfillOnFirstRun: true,
		policies: DEFAULT_DREAMING_POLICIES,
		...overrides,
	};
}

function wrapDb(db: Database): DbAccessor {
	return {
		withReadDb<T>(fn: (db: Database) => T): T {
			return fn(db);
		},
		withReadDbAsync<T>(fn: (db: Database) => Promise<T>): Promise<T> {
			return fn(db);
		},
		withWriteTxAsync<T>(fn: (db: Database) => T): Promise<T> {
			return Promise.resolve().then(() => {
				db.exec("BEGIN IMMEDIATE");
				try {
					const result = fn(db);
					db.exec("COMMIT");
					return result;
				} catch (error) {
					db.exec("ROLLBACK");
					throw error;
				}
			});
		},
		withWriteTx<T>(fn: (db: Database) => T): T {
			db.exec("BEGIN IMMEDIATE");
			try {
				const result = fn(db);
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
	} as unknown as DbAccessor;
}

type CapturedQuery = { readonly sql: string; readonly parameters: SQLQueryBindings[] };

function captureSqliteQueries(database: Database): { readonly readDb: ReadDb; readonly queries: CapturedQuery[] } {
	const queries: CapturedQuery[] = [];
	const readDb = {
		prepare(sql: string) {
			const statement = database.prepare(sql);
			return {
				run: (...parameters: SQLQueryBindings[]) => statement.run(...parameters),
				get: (...parameters: SQLQueryBindings[]) => statement.get(...parameters),
				all: (...parameters: SQLQueryBindings[]) => {
					queries.push({ sql, parameters });
					return statement.all(...parameters);
				},
			};
		},
	} as unknown as ReadDb;
	return { readDb, queries };
}

function explainSqliteQueryPlan(
	database: Database,
	query: CapturedQuery,
): Array<{
	readonly parent: number;
	readonly detail: string;
}> {
	return database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.parameters) as Array<{
		readonly parent: number;
		readonly detail: string;
	}>;
}

function captureTelemetry(): { readonly collector: TelemetryCollector; readonly events: TelemetryEvent[] } {
	const events: TelemetryEvent[] = [];
	const collector: TelemetryCollector = {
		enabled: true,
		record(event, properties): void {
			events.push({ id: "test", event, timestamp: "2026-01-01T00:00:00.000Z", properties });
		},
		async flush(): Promise<void> {},
		start(): void {},
		async stop(): Promise<void> {},
		query(): readonly TelemetryEvent[] {
			return events;
		},
	};
	return { collector, events };
}

function seedTranscript(db: Database, id: string, content: string, capturedAt?: string, agentId = AGENT): void {
	const timestamp = capturedAt ?? (db.prepare("SELECT datetime('now') AS now").get() as { now: string }).now;
	db.prepare(
		`INSERT INTO session_transcripts
		 (session_key, content, agent_id, created_at, updated_at, completed_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	).run(id, content, agentId, timestamp, timestamp, timestamp);
}

function seedEpisodicMemory(db: Database, id: string, content: string, agentId = AGENT): void {
	const timestamp = (db.prepare("SELECT datetime('now') AS now").get() as { now: string }).now;
	db.prepare(
		`INSERT INTO memories
		 (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
		 VALUES (?, ?, 'manual', 'episodic', 'normal', ?, ?, ?)`,
	).run(id, content, agentId, timestamp, timestamp);
	const source = readEpisodicMemory(db as unknown as ReadDb, agentId, id);
	if (source === null) throw new Error(`Missing seeded episodic memory: ${id}`);
	const sourceLength = renderDreamingEvidence(source).length;
	db.prepare(
		`INSERT INTO dreaming_evidence_consumption
		 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
		  delivered_offset, source_length, pass_id, updated_at)
		 VALUES (?, 'memory', ?, ?, '', ?, ?, ?, ?, ?)`,
	).run(
		agentId,
		source.sourceId,
		source.capturedAt,
		source.sourceRevision ?? source.capturedAt,
		sourceLength,
		sourceLength,
		`fixture-${id}`,
		timestamp,
	);
}

class TestMemoryHeadReader {
	constructor(
		private readonly accessor: DbAccessor,
		private readonly root: string,
	) {}

	async read(agentId: string, passId?: string): Promise<Record<string, unknown>> {
		const request = { action: "read", agentId, passId } as const;
		return await runDbOwnerDomainOperation(this.accessor, {
			runWithOwner: async (owner) => {
				const handle = owner.submit<Record<string, unknown>>(
					{ kind: "memory_head", request },
					{
						operation: `memory-head.${request.action}`,
						lane: "write",
						deadlineMs: 5_000,
						estimatedWorkUnits: 1_000,
					},
				);
				return await handle.result;
			},
			runInline: ({ write }) => write((db) => executeMemoryHead(db as WriteDb, this.root, request)),
		});
	}
}

const memoryHeadReaderCache = new WeakMap<DbAccessor, TestMemoryHeadReader>();

function getTestMemoryHeadReader(accessor: DbAccessor, root: string): TestMemoryHeadReader {
	let reader = memoryHeadReaderCache.get(accessor);
	if (reader === undefined) {
		reader = new TestMemoryHeadReader(accessor, root);
		memoryHeadReaderCache.set(accessor, reader);
	}
	return reader;
}

type DreamingAgentInput = Parameters<DreamingAgentExecutor["run"]>[0];

async function invokeDreamingTool(
	input: DreamingAgentInput,
	name: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const tool = input.tools.find((candidate) => candidate.name === name);
	if (!tool) throw new Error(`Missing ${name}`);
	const result = await tool.execute(`dreaming-test-${name}`, args);
	const first = result.content[0] as { text?: string } | undefined;
	if (typeof first?.text !== "string") throw new Error(`Missing ${name} result`);
	const parsed: unknown = JSON.parse(first.text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`Invalid ${name} result`);
	return parsed as Record<string, unknown>;
}

async function reviewDreamingEvidence(
	input: DreamingAgentInput,
	page: Record<string, unknown>,
	agentId = AGENT,
): Promise<Record<string, unknown>> {
	const items = (Array.isArray(page.items) ? page.items : []).map((item) => ({
		sourceRef: String(Reflect.get(item as object, "sourceRef")),
		contentOffset: Number(Reflect.get(item as object, "contentOffset")),
	}));
	const result = await invokeDreamingTool(input, "review_evidence", { agentId, items });
	if (result.ok !== true) throw new Error(`Test evidence review failed: ${JSON.stringify(result)}`);
	return result;
}

async function readAndReviewEvidence(
	input: DreamingAgentInput,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const page = await invokeDreamingTool(input, "search_evidence", args);
	if (Array.isArray(page.items) && page.items.length > 0)
		await reviewDreamingEvidence(input, page, typeof args.agentId === "string" ? args.agentId : AGENT);
	return page;
}

type DreamingTestHeadSupport = {
	readonly agentId?: string;
	readonly sourceRef: string;
	readonly chunkSize?: number;
	readonly text?: string;
};

async function commitDreamingTestHead(input: DreamingAgentInput, support: DreamingTestHeadSupport): Promise<void> {
	const agentId = support.agentId ?? AGENT;
	const evidence = await invokeDreamingTool(input, "search_evidence", {
		agentId,
		sourceRef: support.sourceRef,
		offset: 0,
		chunkSize: support.chunkSize ?? 160,
	});
	const items = evidence.items;
	const quote =
		evidence.ok === true && Array.isArray(items) && typeof items[0] === "object" && items[0] !== null
			? Reflect.get(items[0], "content")
			: null;
	if (typeof quote !== "string" || quote.trim().length === 0)
		throw new Error(`Missing exact test evidence: ${support.sourceRef}; result=${JSON.stringify(evidence)}`);
	const base = await invokeDreamingTool(input, "memory_head_read", { agentId });
	const head = base.head;
	if (
		typeof head !== "object" ||
		head === null ||
		!("revision" in head) ||
		typeof head.revision !== "number" ||
		!("hash" in head) ||
		typeof head.hash !== "string" ||
		!("committedEntries" in head) ||
		!Array.isArray(head.committedEntries)
	) {
		throw new Error("Missing memory-head revision/hash or the pass's committed entries");
	}
	const result = await invokeDreamingTool(input, "memory_head_commit", {
		agentId,
		entries: [
			{
				entryId: `test-${input.passId}`,
				text: support.text ?? quote.trim(),
				support: [{ source_ref: support.sourceRef, quote: quote.trim() }],
			},
		],
	});
	if (result.ok !== true) throw new Error(`Test memory-head commit failed: ${JSON.stringify(result)}`);
}

function seedArtifact(
	db: Database,
	path: string,
	content: string,
	revision: string,
	capturedAt: string,
	agentId = AGENT,
	arrivedAt = capturedAt,
): void {
	db.prepare(
		`INSERT INTO memory_artifacts
		 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
		  captured_at, ended_at, content, updated_at, is_deleted)
		 VALUES (?, ?, ?, 'source_obsidian_markdown', ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', ?, ?, 0)`,
	).run(agentId, path, revision, `session-${path}`, `session-${path}`, `token-${path}`, capturedAt, content, arrivedAt);
}

function seedSummary(db: Database, id: string, content: string, tokens: number, agentId = AGENT): void {
	const timestamp = (db.prepare("SELECT datetime('now') AS now").get() as { now: string }).now;
	db.prepare(
		`INSERT INTO session_transcripts
		 (session_key, content, agent_id, created_at, updated_at, completed_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	).run(id, content, agentId, timestamp, timestamp, timestamp);
	db.prepare(
		`INSERT INTO session_summaries
		 (id, agent_id, content, token_count, depth, kind, source_type, earliest_at, latest_at, created_at)
		 VALUES (?, ?, ?, ?, 0, 'session', 'summary', datetime('now'), datetime('now'), datetime('now'))`,
	).run(id, agentId, content, tokens);
}

describe("Dreaming", () => {
	let db: Database;
	let accessor: DbAccessor;
	let memoryHeadRoot: string;

	beforeEach(() => {
		memoryHeadRoot = mkdtempSync(join(tmpdir(), "signet-dreaming-head-"));
		db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		runMigrations(db);
		accessor = wrapDb(db);
	});

	afterEach(() => {
		setActiveTelemetry(undefined);
		db.close();
		rmSync(memoryHeadRoot, { recursive: true, force: true });
	});

	it("rejects a personal-mode aggregator before direct passes and state exist", async () => {
		db.exec("UPDATE organization SET claimed_at='now',agent_model='personal' WHERE id=1");
		db.exec("UPDATE agents SET kind='organization' WHERE id='default'");
		let calls = 0;
		const executor: DreamingAgentExecutor = {
			async run() {
				calls++;
				return { text: "Done", inputTokens: 1, outputTokens: 1 };
			},
		};
		for (const mode of ["incremental", "compact", "incremental-content", "incremental-hygiene"] as const) {
			await expect(
				runDreamingAgentPassImpl(accessor, executor, defaultCfg(), memoryHeadRoot, "default", ["default"], mode),
			).rejects.toThrow();
		}
		expect(calls).toBe(0);
		expect(db.query("SELECT id FROM dreaming_passes").all()).toEqual([]);
		expect(db.query("SELECT agent_id FROM dreaming_state").all()).toEqual([]);
	});

	async function runDreamingAgentPass(...args: Parameters<typeof runDreamingAgentPassImpl>) {
		if (args[6] !== "incremental-content") return await runDreamingAgentPassImpl(...args);
		const [
			activeAccessor,
			executor,
			cfg,
			agentsDir,
			agentId,
			scopes,
			mode,
			passId,
			writeCaps,
			liveOptions,
			maintenance,
		] = args;
		return await runDreamingAgentPassImpl(
			activeAccessor,
			executor,
			cfg,
			agentsDir,
			agentId,
			scopes,
			mode,
			passId,
			writeCaps,
			{
				...liveOptions,
				memoryHeadReader: (scopeId, passId) =>
					getTestMemoryHeadReader(activeAccessor, memoryHeadRoot).read(scopeId, passId),
			},
			maintenance,
		);
	}

	it("round-trips only canonical episodic cursor kinds", () => {
		for (const kind of ["memory", "artifact", "transcript", "summary"] as const) {
			const cursor = { capturedAt: "2026-03-01T00:00:00.000Z", kind, id: `id-${kind}` };
			expect(_testParseEpisodicCursor(JSON.stringify(cursor))).toEqual(cursor);
		}
		expect(_testParseEpisodicCursor(JSON.stringify({ capturedAt: "2026-01-01", kind: "unknown", id: "x" }))).toBeNull();
		expect(
			_testParseEpisodicCursor(
				JSON.stringify({ capturedAt: "2026-03-01T00:00:00.000Z", kind: "summary", id: "fragment", fragmentOffset: 12 }),
			),
		).toEqual({ capturedAt: "2026-03-01T00:00:00.000Z", kind: "summary", id: "fragment", fragmentOffset: 12 });
		expect(
			_testParseEpisodicCursor(
				JSON.stringify({ capturedAt: "2026-03-01T00:00:00.000Z", kind: "summary", id: "fragment", fragmentOffset: -1 }),
			),
		).toEqual({ capturedAt: "2026-03-01T00:00:00.000Z", kind: "summary", id: "fragment" });
	});

	it("keeps backlog checks off the synchronous BPE encoder (#1552)", async () => {
		seedTranscript(
			db,
			"large-backlog",
			"function parseEvidence(input) { return input?.items?.filter((item) => item.active); }\n\n" +
				"The backlog must preserve exact token semantics for operator-tuned thresholds.",
		);
		const source = searchEpisodicSources(db as unknown as ReadDb, {
			agentId: AGENT,
			query: "",
			excludeDelivered: true,
			limit: 50,
		})[0];
		if (source === undefined) throw new Error("test fixture did not create an episodic source");
		const expected = countTokens(renderDreamingEvidence(source));
		resetTokenizerStats();

		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBe(expected);
		expect(expected).not.toBe(Math.ceil(renderDreamingEvidence(source).length / 4));
		expect(tokenizerStats.encodeCalls).toBe(0);
		expect(tokenizerStats.encodeChars).toBe(0);
	});

	it("keeps backlog cache entries isolated from colon-containing agent IDs (#1555)", async () => {
		const leftAgent = "cache-collision-left";
		const leftSource = "cache-collision-source";
		const rightAgent = `${leftAgent}:transcript:${leftSource}:0`;
		seedTranscript(db, leftSource, "The left scope has a distinct exact token count.", undefined, leftAgent);
		seedTranscript(
			db,
			"cache-collision-other",
			"The right scope must not overwrite the left scope. ".repeat(10),
			undefined,
			rightAgent,
		);

		const leftInitial = await getDreamingEpisodicTokenBacklog(accessor, leftAgent);
		await getDreamingEpisodicTokenBacklog(accessor, rightAgent);

		expect(rightAgent).toContain(":");
		expect(await getDreamingEpisodicTokenBacklog(accessor, leftAgent)).toBe(leftInitial);
	});

	it("invalidates a cached token count when the source revision changes", async () => {
		const agentId = "revision-cache";
		const path = "imports/revision-cache.md";
		seedArtifact(db, path, "short evidence", "first", "2026-08-01T00:00:00.000Z", agentId);
		const initial = await getDreamingEpisodicTokenBacklogInDb(db as unknown as ReadDb, agentId);

		db.prepare("UPDATE memory_artifacts SET content = ?, source_sha256 = ? WHERE agent_id = ? AND source_path = ?").run(
			"substantially longer evidence ".repeat(20),
			"second",
			agentId,
			path,
		);
		const revised = await getDreamingEpisodicTokenBacklogInDb(db as unknown as ReadDb, agentId);

		expect(revised).toBeGreaterThan(initial);
	});

	it("keeps the event loop responsive during a large exact-BPE backlog refresh (#1552, #1543)", async () => {
		for (let i = 0; i < 50; i += 1) {
			seedTranscript(
				db,
				`large-backlog-${i}`,
				`function parseEvidence${i}(input) { return input?.items?.filter((item) => item.active); }\n` +
					"The unreachable provider must not turn exact BPE backlog accounting into a main-thread wedge.\n" +
					"prose ".repeat(2_000),
			);
		}

		let maxLatency = 0;
		let samples = 0;
		let measuring = true;
		const measureLoop = async (): Promise<void> => {
			while (measuring) {
				const start = performance.now();
				await new Promise<void>((resolve) => setImmediate(resolve));
				maxLatency = Math.max(maxLatency, performance.now() - start);
				samples += 1;
			}
		};
		resetTokenizerStats();
		const measurePromise = measureLoop();

		const refresh = getDreamingEpisodicTokenBacklog(accessor, AGENT);
		await expect(refresh).resolves.toBeGreaterThan(0);
		const pass = runDreamingAgentPass(
			accessor,
			{
				async run() {
					throw new Error("provider unavailable");
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		await expect(pass).rejects.toThrow("provider unavailable");
		measuring = false;
		await measurePromise;

		expect(tokenizerStats.encodeCalls).toBe(0);
		expect(tokenizerStats.encodeChars).toBe(0);
		expect(maxLatency).toBeLessThan(1_000);
		expect(samples).toBeGreaterThan(2);
	});

	it("drains oversized evidence within budget only after every delivered fragment completes (#1430, #1715)", async () => {
		seedTranscript(db, "s1", "x".repeat(40_000));
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
		let prompt = "";
		const run = async () =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						prompt = input.prompt;
						const search = input.tools.find((tool) => tool.name === "search_evidence");
						if (!search) throw new Error("Missing search_evidence");
						await readAndReviewEvidence(input, { agentId: AGENT });
						return { summary: "Done" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
		const result = await run();
		expect(result.summary).toBe("Done");
		expect(
			prompt.startsWith(
				`${dreamingPassPrompt(DEFAULT_DREAMING_POLICIES.combined, "(no earlier passes)", "none pending")}\n\n<current_time>\nIt is now `,
			),
		).toBe(true);
		const firstDelivery = (await getDreamingToolCalls(accessor, AGENT, result.passId)).find(
			(call) => call.toolName === "search_evidence",
		);
		expect(firstDelivery?.output).toMatchObject({
			items: [expect.objectContaining({ sourceRef: "transcript:s1", contentOffset: 0, contentLength: 40_000 })],
		});
		const partial = db
			.prepare(
				"SELECT delivered_offset AS offset, source_length AS length FROM dreaming_evidence_consumption WHERE source_id = ?",
			)
			.get("s1") as { offset: number; length: number } | null;
		expect(partial).toEqual(expect.objectContaining({ length: 40_000 }));
		expect(partial?.offset).toBeGreaterThan(0);
		expect(partial?.offset).toBeLessThan(partial?.length ?? 0);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);

		const second = await run();
		const secondDelivery = (await getDreamingToolCalls(accessor, AGENT, second.passId)).find(
			(call) => call.toolName === "search_evidence",
		);
		expect(secondDelivery?.output).toMatchObject({
			items: [
				expect.objectContaining({
					sourceRef: "transcript:s1",
					contentOffset: 15_800,
					contentLength: 40_000,
					reviewedChars: 200,
				}),
			],
		});
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
		await run();
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBe(0);
	}, 15_000);

	it("terminalizes fully reviewed evidence without hiding direct recall (#1710)", async () => {
		seedTranscript(db, "reviewed-noop", "A discussion with no settled fact to retain.");
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					const runbook = input.tools.find((tool) => tool.name === "runbook_write");
					if (!search || !runbook) throw new Error("Missing Dreaming evidence tools");
					await search.execute("call", { agentId: AGENT }, undefined, undefined, {} as never);
					await runbook.execute(
						"call",
						{
							summary: "No durable fact found.",
							reviewedExcludedEvidence: [
								{
									agentId: AGENT,
									sourceRef: "transcript:reviewed-noop",
									reason: "Discussion contained no settled outcome.",
								},
							],
						},
						undefined,
						undefined,
						{} as never,
					);
					await commitDreamingTestHead(input, {
						sourceRef: "transcript:reviewed-noop",
						text: "The discussion had no settled fact to retain.",
					});
					return { summary: "No durable fact found." };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect(result.summary).toContain("No durable fact found.");
		expect(
			(
				db.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_reviews WHERE agent_id = ?").get(AGENT) as {
					count: number;
				}
			).count,
		).toBe(1);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBe(0);
		expect(
			searchEpisodicSources(db as unknown as ReadDb, {
				agentId: AGENT,
				query: "discussion",
				excludeDelivered: true,
			}).some((source) => source.id === "reviewed-noop"),
		).toBe(false);
		expect(
			searchEpisodicSources(db as unknown as ReadDb, {
				agentId: AGENT,
				query: "discussion",
			}).some((source) => source.id === "reviewed-noop"),
		).toBe(true);
		db.prepare(
			"UPDATE session_transcripts SET content = ?, updated_at = ?, completed_at = ? WHERE session_key = ? AND agent_id = ?",
		).run(
			"The revised session records a settled outcome.",
			"2099-01-02 00:00:00",
			"2099-01-03 00:00:00",
			"reviewed-noop",
			AGENT,
		);
		expect(
			searchEpisodicSources(db as unknown as ReadDb, {
				agentId: AGENT,
				query: "settled outcome",
				excludeDelivered: true,
			}).some((source) => source.id === "reviewed-noop"),
		).toBe(true);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
		expect(await requestDreamingReviewedEvidenceRequeue(accessor, AGENT, "transcript", "reviewed-noop")).toBe(true);
		expect(
			(
				db.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_reviews WHERE agent_id = ?").get(AGENT) as {
					count: number;
				}
			).count,
		).toBe(0);
		expect(
			(
				db
					.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE agent_id = ? AND source_id = ?")
					.get(AGENT, "reviewed-noop") as { count: number }
			).count,
		).toBe(0);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
	});

	it("reports full evidence coverage after a real reviewing pass", async () => {
		seedTranscript(db, "coverage-full", "A small transcript that Dreaming reviews once.");
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await readAndReviewEvidence(input, { agentId: AGENT });
					return { summary: "Done" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result.summary).toBe("Done");
		const coverage = getDreamingEvidenceCoverageInDb(db as unknown as ReadDb, AGENT, {
			maxSources: DREAMING_EVIDENCE_COVERAGE_MAX_SOURCES,
			maxPasses: DREAMING_EVIDENCE_COVERAGE_MAX_PASSES,
			deadlineMs: DREAMING_EVIDENCE_COVERAGE_DEADLINE_MS,
		});
		expect(coverage.agentId).toBe(AGENT);
		expect(coverage.sources.eligible).toBe(1);
		expect(coverage.sources.fullyReviewed).toBe(1);
		expect(coverage.sources.partiallyReviewed).toBe(0);
		expect(coverage.chars.reviewed).toBe(coverage.chars.eligible);
		expect(coverage.chars.unreviewed).toBe(0);
		expect(coverage.chars.consumedWithoutReview).toBe(0);
		expect(coverage.chars.redelivered).toBe(0);
		expect(coverage.dreamedFraction).toBe(1);
		expect(coverage.pendingContinuations).toBe(0);
		expect(coverage.scanComplete).toBe(true);
		expect(coverage.fullyReviewed).toBe(true);
	}, 15_000);

	it("terminalizes reviewed evidence after cross-pass fragments (#1712)", async () => {
		seedTranscript(db, "reviewed-large", "x".repeat(40_000));
		let passNumber = 0;
		const run = async () =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						passNumber += 1;
						const search = input.tools.find((tool) => tool.name === "search_evidence");
						const runbook = input.tools.find((tool) => tool.name === "runbook_write");
						if (!search || !runbook) throw new Error("Missing Dreaming evidence tools");
						await readAndReviewEvidence(input, { agentId: AGENT });
						if (passNumber === 3) {
							await runbook.execute(
								"call",
								{
									summary: "No durable fact found.",
									reviewedExcludedEvidence: [
										{ agentId: AGENT, sourceRef: "transcript:reviewed-large", reason: "No durable fact." },
									],
								},
								undefined,
								undefined,
								{} as never,
							);
						}
						await commitDreamingTestHead(input, {
							sourceRef: "transcript:reviewed-large",
						});
						return { summary: "Reviewed" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental-content",
			);

		await run();
		await run();
		await run();
		expect(
			(
				db
					.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_reviews WHERE agent_id = ? AND source_id = ?")
					.get(AGENT, "reviewed-large") as { count: number }
			).count,
		).toBe(1);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBe(0);
	}, 15_000);

	it("records reviewed evidence under its owning scope in a multi-scope pass (#1712)", async () => {
		const secondary = "secondary-scope";
		seedTranscript(db, "secondary-only", "A discussion with no durable fact.", undefined, secondary);
		seedEpisodicMemory(db, "multi-scope-head-support", "The default scope keeps its curated memory separate.");
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					const runbook = input.tools.find((tool) => tool.name === "runbook_write");
					if (!search || !runbook) throw new Error("Missing Dreaming evidence tools");
					await search.execute("call", { agentId: secondary }, undefined, undefined, {} as never);
					await runbook.execute(
						"call",
						{
							summary: "No durable fact found.",
							reviewedExcludedEvidence: [
								{ agentId: secondary, sourceRef: "transcript:secondary-only", reason: "No durable fact." },
							],
						},
						undefined,
						undefined,
						{} as never,
					);
					await commitDreamingTestHead(input, {
						sourceRef: "memory:multi-scope-head-support",
						text: "The default scope keeps its curated memory separate.",
					});
					return { summary: "Reviewed" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT, secondary],
			"incremental-content",
		);
		expect(
			(
				db
					.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_reviews WHERE agent_id = ? AND source_id = ?")
					.get(secondary, "secondary-only") as { count: number }
			).count,
		).toBe(1);
		expect(
			(
				db.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_reviews WHERE agent_id = ?").get(AGENT) as {
					count: number;
				}
			).count,
		).toBe(0);
	});

	it("does not terminalize explicitly deferred evidence (#1710)", async () => {
		seedTranscript(db, "deferred-reviewed", "A discussion awaiting an external decision.");
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					const runbook = input.tools.find((tool) => tool.name === "runbook_write");
					if (!search || !runbook) throw new Error("Missing Dreaming evidence tools");
					await search.execute("call", { agentId: AGENT }, undefined, undefined, {} as never);
					await runbook.execute(
						"call",
						{
							summary: "Decision is pending.",
							deferredEvidence: [{ agentId: AGENT, sourceRef: "transcript:deferred-reviewed" }],
							reviewedExcludedEvidence: [
								{
									agentId: AGENT,
									sourceRef: "transcript:deferred-reviewed",
									reason: "The decision is not settled yet.",
								},
							],
						},
						undefined,
						undefined,
						{} as never,
					);
					await commitDreamingTestHead(input, {
						sourceRef: "transcript:deferred-reviewed",
						text: "The discussion is awaiting an external decision.",
					});
					return { summary: "Deferred pending decision." };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect(
			(
				db.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_reviews WHERE agent_id = ?").get(AGENT) as {
					count: number;
				}
			).count,
		).toBe(0);
		expect(
			searchEpisodicSources(db as unknown as ReadDb, {
				agentId: AGENT,
				query: "discussion",
				excludeDelivered: true,
			}).some((source) => source.id === "deferred-reviewed"),
		).toBe(true);
	});

	it("does not consume evidence delivered by a failed pass (#1430)", async () => {
		seedTranscript(db, "failed-delivery", "Evidence must survive an interrupted pass.");
		await expect(
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const search = input.tools.find((tool) => tool.name === "search_evidence");
						if (!search) throw new Error("Missing search_evidence");
						await search.execute("call", { agentId: AGENT }, undefined, undefined, {} as never);
						throw new Error("interrupted after delivery");
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental-content",
			),
		).rejects.toThrow("interrupted after delivery");
		expect(
			(
				db
					.prepare("SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE source_id = ?")
					.get("failed-delivery") as {
					count: number;
				}
			).count,
		).toBe(0);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
	});

	it("does not acknowledge an artifact revision replaced during a pass (#1430)", async () => {
		const capturedAt = "2026-08-11T00:00:00.000Z";
		seedArtifact(db, "sources/revised.md", "The old revision was delivered.", "sha-old", capturedAt);
		await expect(
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const search = input.tools.find((tool) => tool.name === "search_evidence");
						if (!search) throw new Error("Missing search_evidence");
						await search.execute("call", { agentId: AGENT, kind: "artifact" });
						db.prepare("UPDATE memory_artifacts SET content = ?, source_sha256 = ? WHERE source_path = ?").run(
							"The replacement revision must be delivered again.",
							"sha-new",
							"sources/revised.md",
						);
						return { summary: "Source changed while this pass ran" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental-content",
			),
		).rejects.toThrow("Content pass finalization requires a successful memory-head commit");
		expect(
			(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE source_id = ? AND source_revision = ?",
					)
					.get("sources/revised.md", "sha-new") as { count: number }
			).count,
		).toBe(0);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
	});

	it("keeps deferred delivery pending in its owning agent scope (#1430)", async () => {
		const otherAgent = "other";
		seedTranscript(db, "deferred-delivery", "Default scope may acknowledge the matching ref.", undefined, AGENT);
		seedTranscript(db, "deferred-delivery", "Evidence the agent names as deferred.", undefined, otherAgent);
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					const write = input.tools.find((tool) => tool.name === "runbook_write");
					if (!search || !write) throw new Error("Missing Dreaming delivery tools");
					await readAndReviewEvidence(input, { agentId: AGENT });
					await readAndReviewEvidence(input, { agentId: otherAgent });
					await write.execute(
						"call",
						{
							summary: "## Deferred\n- transcript:deferred-delivery remains mid-stream",
							deferredEvidence: [{ agentId: otherAgent, sourceRef: "transcript:deferred-delivery" }],
						},
						undefined,
						undefined,
						{} as never,
					);
					await commitDreamingTestHead(input, {
						sourceRef: "transcript:deferred-delivery",
						text: "The default scope may acknowledge its matching transcript.",
					});
					return { summary: "Deferred source" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT, otherAgent],
			"incremental-content",
		);
		expect(
			(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE agent_id = ? AND delivered_offset > 0",
					)
					.get(otherAgent) as {
					count: number;
				}
			).count,
		).toBe(0);
		expect(
			(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE agent_id = ? AND delivered_offset > 0",
					)
					.get(AGENT) as {
					count: number;
				}
			).count,
		).toBe(1);
		expect(await getDreamingEpisodicTokenBacklog(accessor, otherAgent)).toBeGreaterThan(0);
	});

	it("replaces a historical summary DAG row with the direct transcript projection", async () => {
		const capturedAt = "2026-08-06T12:00:00.000Z";
		seedTranscript(
			db,
			"legacy-session",
			"User: inspect it\nAssistant: [tool call: git]\nTool output: secret",
			capturedAt,
		);
		db.prepare(
			`INSERT INTO session_summaries
			 (id, agent_id, content, token_count, depth, kind, session_key, source_type, earliest_at, latest_at, created_at)
			 VALUES (?, ?, ?, ?, 0, 'session', ?, 'summary', ?, ?, ?)`,
		).run("legacy-summary-node", AGENT, "old derived summary", 3, "legacy-session", capturedAt, capturedAt, capturedAt);
		db.prepare(
			`INSERT INTO session_summaries
			 (id, agent_id, content, token_count, depth, kind, session_key, source_type, earliest_at, latest_at, created_at)
			 VALUES (?, ?, ?, ?, 0, 'session', ?, 'compaction', ?, ?, ?)`,
		).run("compaction-node", AGENT, "compaction evidence", 2, "legacy-session", capturedAt, capturedAt, capturedAt);

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					await search.execute("call", { agentId: AGENT }, undefined, undefined, {} as never);
					return { summary: "Projected transcript" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);

		const nodes = db
			.prepare(
				"SELECT id, source_type, content, meta_json FROM session_summaries WHERE agent_id = ? AND session_key = ? AND depth = 0 ORDER BY id",
			)
			.all(AGENT, "legacy-session") as Array<{ id: string; source_type: string; content: string; meta_json: string }>;
		const node = nodes.find((candidate) => candidate.id === "legacy-summary-node");
		expect(node).toMatchObject({ id: "legacy-summary-node", source_type: "transcript" });
		expect(node?.content).toContain("[tool call: git]");
		expect(node?.content).not.toContain("secret");
		expect(JSON.parse(node?.meta_json ?? "{}")).toMatchObject({ source: "dreaming-content-pass" });
		expect(nodes.find((candidate) => candidate.id === "compaction-node")).toMatchObject({
			source_type: "compaction",
			content: "compaction evidence",
		});
		expect(nodes).toHaveLength(2);
		const threadHead = db
			.prepare(
				"SELECT node_id, source_type, source_ref FROM memory_thread_heads WHERE agent_id = ? AND session_key = ?",
			)
			.get(AGENT, "legacy-session") as { node_id: string; source_type: string; source_ref: string } | null;
		expect(threadHead).toEqual({
			node_id: "legacy-summary-node",
			source_type: "transcript",
			source_ref: "legacy-session",
		});
	});

	it("isolates failure backoff between compartments of one agent", async () => {
		await recordDreamingFailure(accessor, [AGENT], 7);
		expect((await getDreamingState(accessor, AGENT)).consecutiveFailures).toBe(0);
		expect((await getDreamingState(accessor, AGENT, 7)).consecutiveFailures).toBe(1);
		expect((await getDreamingState(accessor, AGENT, 8)).consecutiveFailures).toBe(0);
	});

	it("uses wall-clock backoff independently of later evidence volume", async () => {
		seedSummary(db, "first", "episodic source", 10);
		await recordDreamingFailure(accessor, [AGENT]);
		const failedAt = utcTimestampMs((await getDreamingState(accessor, AGENT)).lastFailureAt ?? "");
		const cfg = defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: false });
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, failedAt + 10 * 60 * 1000 - 1)).toBe(false);
		seedSummary(db, "later", "episodic source ".repeat(3_000), 3_000);
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, failedAt + 10 * 60 * 1000)).toBe(true);
	});

	it("halts automatic scheduling after repeated consecutive failures", async () => {
		seedSummary(db, "first", "episodic source", 10);
		for (let i = 0; i < DREAMING_FAILURE_HALT_THRESHOLD; i += 1) {
			await recordDreamingFailure(accessor, [AGENT]);
		}
		const failedAt = utcTimestampMs((await getDreamingState(accessor, AGENT)).lastFailureAt ?? "");
		const cfg = defaultCfg({ tokenThreshold: 1, backfillOnFirstRun: false });
		seedSummary(db, "later", "episodic source ".repeat(3_000), 3_000);
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, failedAt + 60 * 1000)).toBe(false);
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, failedAt + DREAMING_HALT_COOLDOWN_MS + 1_000)).toBe(true);
	});

	it("isDreamingScopeHalted gates on the failure threshold and cooldown", () => {
		const base = (overrides: Partial<DreamingState>): DreamingState => ({
			consecutiveFailures: 0,
			lastFailureAt: null,
			lastPassAt: null,
			evidenceCursor: null,
			lastPassId: null,
			lastPassMode: null,
			...overrides,
		});
		const fresh = { lastFailureAt: "2026-08-05 12:00:00" };
		expect(
			isDreamingScopeHalted(
				base({ ...fresh, consecutiveFailures: DREAMING_FAILURE_HALT_THRESHOLD - 1 }),
				Date.parse("2026-08-05T12:30:00Z"),
			),
		).toBe(false);
		expect(
			isDreamingScopeHalted(
				base({ ...fresh, consecutiveFailures: DREAMING_FAILURE_HALT_THRESHOLD }),
				Date.parse("2026-08-05T12:30:00Z"),
			),
		).toBe(true);
		expect(
			isDreamingScopeHalted(
				base({ ...fresh, consecutiveFailures: DREAMING_FAILURE_HALT_THRESHOLD }),
				Date.parse("2026-08-05T12:00:00Z") + DREAMING_HALT_COOLDOWN_MS + 1_000,
			),
		).toBe(false);
		expect(
			isDreamingScopeHalted(base({ lastFailureAt: null, consecutiveFailures: 99 }), Date.parse("2026-08-05T12:30:00Z")),
		).toBe(false);
	});

	for (const timeZone of ["America/Denver", "Asia/Tokyo"]) {
		it(`reads stored SQLite failure and pass times as UTC under TZ=${timeZone}`, async () => {
			const previous = process.env.TZ;
			process.env.TZ = timeZone;
			try {
				const stored = "2026-10-08 04:43:35";
				const storedMs = Date.UTC(2026, 9, 8, 4, 43, 35);
				const backoffMs = 10 * 60 * 1_000;
				const maxInterval = 6 * 60 * 60 * 1_000;
				accessor.withWriteTx((tx) => {
					const insert = tx.prepare(
						"INSERT INTO dreaming_state (agent_id, consecutive_failures, last_failure_at, last_pass_at) VALUES (?, ?, ?, ?)",
					);
					insert.run("backoff", 1, stored, null);
					insert.run("halted", DREAMING_FAILURE_HALT_THRESHOLD, stored, null);
					insert.run("interval", 0, null, stored);
				});
				const backlog: DreamingEpisodicBacklogProbe = { kind: "exact", tokens: 3, hasBacklog: true, sourcesScanned: 1 };
				const cfg = defaultCfg({ tokenThreshold: 1, maxInterval, backfillOnFirstRun: false });
				const quiet = defaultCfg({ tokenThreshold: 100_000, maxInterval, backfillOnFirstRun: false });

				expect(await evaluateDreamingTrigger(accessor, cfg, "backoff", backlog, storedMs + backoffMs - 1)).toEqual({
					trigger: false,
				});
				expect(await evaluateDreamingTrigger(accessor, cfg, "backoff", backlog, storedMs + backoffMs)).toEqual({
					trigger: true,
					reason: "token-threshold",
				});

				expect(
					isDreamingScopeHalted(await getDreamingState(accessor, "halted"), storedMs + DREAMING_HALT_COOLDOWN_MS - 1),
				).toBe(true);
				expect(
					await evaluateDreamingTrigger(accessor, cfg, "halted", backlog, storedMs + DREAMING_HALT_COOLDOWN_MS - 1),
				).toEqual({ trigger: false });
				expect(
					isDreamingScopeHalted(await getDreamingState(accessor, "halted"), storedMs + DREAMING_HALT_COOLDOWN_MS),
				).toBe(false);
				expect(
					await evaluateDreamingTrigger(accessor, cfg, "halted", backlog, storedMs + DREAMING_HALT_COOLDOWN_MS),
				).toEqual({
					trigger: true,
					reason: "token-threshold",
				});

				expect(await evaluateDreamingTrigger(accessor, quiet, "interval", backlog, storedMs + maxInterval - 1)).toEqual(
					{
						trigger: false,
					},
				);
				expect(await evaluateDreamingTrigger(accessor, quiet, "interval", backlog, storedMs + maxInterval)).toEqual({
					trigger: true,
					reason: "max-interval",
				});
			} finally {
				if (previous === undefined) delete process.env.TZ;
				else process.env.TZ = previous;
			}
		});
	}

	it("reads the halt state through the accessor", async () => {
		for (let i = 0; i < DREAMING_FAILURE_HALT_THRESHOLD - 1; i += 1) {
			await recordDreamingFailure(accessor, [AGENT]);
		}
		expect(isDreamingScopeHalted(await getDreamingState(accessor, AGENT))).toBe(false);
		await recordDreamingFailure(accessor, [AGENT]);
		expect(isDreamingScopeHalted(await getDreamingState(accessor, AGENT))).toBe(true);
	});

	it("schedules a near-term continuation only after the latest capped content delivery (#1430)", async () => {
		const now = Date.now();
		const capturedAt = new Date(now).toISOString();
		const passId = "partial-content-pass";
		seedTranscript(db, "continuation-transcript", "x".repeat(5_000), capturedAt);
		accessor.withWriteTx((tx) => {
			tx.prepare(
				`INSERT INTO dreaming_state (agent_id, last_pass_at, last_pass_id, last_pass_mode)
				 VALUES (?, ?, ?, 'incremental-content')`,
			).run(AGENT, capturedAt, passId);
			tx.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at)
				 VALUES (?, 'transcript', 'continuation-transcript', ?, '', ?, 2000, 5000, ?, ?)`,
			).run(AGENT, capturedAt, capturedAt, passId, capturedAt);
		});
		const cfg = defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: false });
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now)).toBe(true);
		expect(
			await evaluateDreamingTrigger(
				accessor,
				cfg,
				AGENT,
				{
					kind: "indeterminate",
					tokenLowerBound: 0,
					hasBacklog: true,
					sourcesScanned: 1,
				},
				now,
			),
		).toEqual({ trigger: true, reason: "continuation" });
		accessor.withWriteTx((tx) => {
			tx.prepare("UPDATE dreaming_state SET last_pass_id = ? WHERE agent_id = ?").run("no-progress-pass", AGENT);
		});
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now)).toBe(false);
		accessor.withWriteTx((tx) => {
			tx.prepare("UPDATE dreaming_state SET last_pass_id = ? WHERE agent_id = ?").run(passId, AGENT);
			tx.prepare("UPDATE dreaming_evidence_consumption SET delivered_offset = source_length WHERE pass_id = ?").run(
				passId,
			);
		});
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now)).toBe(false);
		accessor.withWriteTx((tx) => {
			tx.prepare("UPDATE dreaming_evidence_consumption SET delivered_offset = 2000 WHERE pass_id = ?").run(passId);
		});
		await recordDreamingFailure(accessor, [AGENT]);
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now)).toBe(false);
	});

	it("pins a capped frontier ahead of newer evidence on its next pass (#1430)", async () => {
		const now = Date.now();
		const cfg = defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: false });
		seedTranscript(db, "partial-frontier", "x".repeat(40_000), new Date(now).toISOString());
		const run = async () =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const search = input.tools.find((tool) => tool.name === "search_evidence");
						if (!search) throw new Error("Missing search_evidence");
						await readAndReviewEvidence(input, { agentId: AGENT });
						await commitDreamingTestHead(input, {
							sourceRef: "transcript:partial-frontier",
							text: "The partial frontier transcript was surfaced for review.",
						});
						return { summary: "Delivered current evidence page" };
					},
				},
				cfg,
				"/tmp",
				AGENT,
				[AGENT],
				"incremental-content",
			);

		const first = await run();
		for (let index = 0; index < 20; index += 1) {
			seedTranscript(
				db,
				`newer-${index}`,
				"New evidence that would fill the ordinary newest-first page.",
				new Date(now + (index + 1) * 1_000).toISOString(),
			);
		}
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now + 21_000)).toBe(true);

		const second = await run();
		const delivery = (await getDreamingToolCalls(accessor, AGENT, second.passId)).find(
			(call) => call.toolName === "search_evidence",
		);
		expect(delivery?.output).toMatchObject({
			items: [
				expect.objectContaining({
					sourceRef: "transcript:partial-frontier",
					contentOffset: 15_800,
					reviewedChars: 200,
				}),
			],
		});
		expect(
			db
				.prepare(
					"SELECT pass_id AS passId, delivered_offset AS offset FROM dreaming_evidence_consumption WHERE source_id = ?",
				)
				.get("partial-frontier"),
		).toEqual({ passId: second.passId, offset: 31_800 });
		expect(second.passId).not.toBe(first.passId);
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now + 21_000)).toBe(true);
	}, 15_000);

	it("rotates every capped partial frontier before revisiting a newer subset (#1430)", async () => {
		const capturedAt = "2026-08-11T00:00:00.000Z";
		const priorPassId = "prior-partial-pass";
		const newerPassId = "newer-partial-pass";
		accessor.withWriteTx((tx) => {
			tx.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, ?, 'incremental-content', 'completed')",
			).run(priorPassId, AGENT);
			tx.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, ?, 'incremental-content', 'completed')",
			).run(newerPassId, AGENT);
			tx.prepare("INSERT INTO dreaming_state (agent_id, last_pass_at, last_pass_id) VALUES (?, ?, ?)").run(
				AGENT,
				capturedAt,
				newerPassId,
			);
			const insertConsumption = tx.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at)
				 VALUES (?, 'transcript', ?, ?, '', ?, 10, 100, ?, ?)`,
			);
			for (let index = 0; index < 50; index += 1) {
				const id = `${index < 20 ? "newer" : "prior"}-partial-${index.toString().padStart(2, "0")}`;
				seedTranscript(db, id, "x".repeat(100), capturedAt);
				insertConsumption.run(AGENT, id, capturedAt, capturedAt, index < 20 ? newerPassId : priorPassId, capturedAt);
			}
		});

		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const listed = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 20 });
					const items = Array.isArray(listed.items) ? listed.items : [];
					const sourceRef = items
						.map((item) => (typeof item === "object" && item !== null ? Reflect.get(item, "sourceRef") : null))
						.find((ref): ref is string => typeof ref === "string");
					if (!sourceRef) throw new Error("Missing exact prior partial source ref");
					await commitDreamingTestHead(input, {
						sourceRef,
						text: "Prior partial evidence was surfaced for review.",
					});
					return { summary: "Rotated capped evidence frontiers" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		const delivery = (await getDreamingToolCalls(accessor, AGENT, result.passId)).find(
			(call) => call.toolName === "search_evidence",
		);
		const refs = ((delivery?.output as { items?: Array<{ sourceRef?: string }> } | undefined)?.items ?? []).map(
			(item) => item.sourceRef,
		);
		expect(refs).toHaveLength(20);
		expect(refs.every((ref) => ref?.startsWith("transcript:prior-partial-"))).toBe(true);
		expect(refs).not.toContain("transcript:newer-partial-00");
	}, 15_000);

	it("keeps continuation selection SQL-bounded while skipping stale revisions (#1434)", () => {
		const capturedAt = "2026-08-11T00:00:00.000Z";
		const stalePassId = "stale-partial-pass";
		const priorPassId = "prior-partial-pass";
		const newerPassId = "newer-partial-pass";
		accessor.withWriteTx((tx) => {
			for (const passId of [stalePassId, priorPassId, newerPassId]) {
				tx.prepare(
					"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, ?, 'incremental-content', 'completed')",
				).run(passId, AGENT);
			}
			const insertConsumption = tx.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at)
				 VALUES (?, 'transcript', ?, ?, '', ?, 10, 100, ?, ?)`,
			);
			for (let index = 0; index < 200; index += 1) {
				insertConsumption.run(AGENT, `stale-partial-${index}`, capturedAt, capturedAt, stalePassId, capturedAt);
			}
			for (let index = 0; index < 30; index += 1) {
				const id = `prior-partial-${index.toString().padStart(2, "0")}`;
				seedTranscript(db, id, "x".repeat(100), capturedAt);
				insertConsumption.run(AGENT, id, capturedAt, capturedAt, priorPassId, capturedAt);
			}
			for (let index = 0; index < 20; index += 1) {
				const id = `newer-partial-${index.toString().padStart(2, "0")}`;
				seedTranscript(db, id, "x".repeat(100), capturedAt);
				insertConsumption.run(AGENT, id, capturedAt, capturedAt, newerPassId, capturedAt);
			}
		});

		const continuationQueries: string[] = [];
		const continuationArgs: unknown[][] = [];
		const tracedDb = {
			prepare(sql: string) {
				const statement = db.prepare(sql);
				if (!sql.includes("FROM dreaming_evidence_consumption dec")) return statement;
				continuationQueries.push(sql);
				return new Proxy(statement, {
					get(target, property, receiver) {
						const value = Reflect.get(target, property, receiver);
						if (property === "all") {
							return (...args: unknown[]) => {
								continuationArgs.push(args);
								return Reflect.apply(target.all, target, args);
							};
						}
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
			},
		} as unknown as ReadDb;
		const first = pendingDreamingEvidenceContinuations(tracedDb, AGENT, 20);
		expect(continuationQueries).toHaveLength(1);
		expect(continuationQueries[0]).toContain("LIMIT ?");
		expect(continuationArgs).toEqual([[AGENT, null, 3, null, null, null, null, null, null, 20]]);
		expect(first.map((source) => source.id)).toEqual(
			Array.from({ length: 20 }, (_, index) => `prior-partial-${index.toString().padStart(2, "0")}`),
		);

		accessor.withWriteTx((tx) => {
			tx.prepare(
				"UPDATE dreaming_evidence_consumption SET delivered_offset = source_length WHERE pass_id = ? AND source_id < ?",
			).run(priorPassId, "prior-partial-20");
		});
		const second = pendingDreamingEvidenceContinuations(db as unknown as ReadDb, AGENT, 20);
		expect(second.map((source) => source.id)).toEqual([
			...Array.from({ length: 10 }, (_, index) => `prior-partial-${(index + 20).toString().padStart(2, "0")}`),
			...Array.from({ length: 10 }, (_, index) => `newer-partial-${index.toString().padStart(2, "0")}`),
		]);
	});

	it("indexes continuation lookup by agent and pass (#1430)", () => {
		const plan = db
			.prepare(
				`EXPLAIN QUERY PLAN SELECT 1 FROM dreaming_evidence_consumption
				 WHERE agent_id = ? AND pass_id = ?
				   AND delivered_offset > 0 AND delivered_offset < source_length
				 LIMIT 1`,
			)
			.all(AGENT, "partial-content-pass") as Array<{ detail: string }>;
		expect(plan.map((row) => row.detail).join("\n")).toContain("idx_dreaming_evidence_consumption_continuation");
	});

	it("runs a low-volume episodic backlog once its maximum wait elapses", async () => {
		const now = Date.now();
		seedSummary(db, "trickle", "small episodic source", 10);
		accessor.withWriteTx((tx) => {
			tx.prepare(
				`INSERT INTO dreaming_state (agent_id, last_pass_at)
				 VALUES (?, ?)`,
			).run(AGENT, new Date(now - 6 * 60 * 60 * 1_000).toISOString());
		});
		const cfg = defaultCfg({ tokenThreshold: 100_000, maxInterval: 6 * 60 * 60 * 1_000, backfillOnFirstRun: false });
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now - 1)).toBe(false);
		expect(await shouldTriggerDreaming(accessor, cfg, AGENT, now)).toBe(true);
	});

	it("counts the full scan-first episodic backlog beyond one search page (#1559)", async () => {
		const contents = Array.from({ length: 51 }, (_, index) => `pending episodic source ${index}`);
		for (const [index, content] of contents.entries()) {
			seedArtifact(db, `imports/pending-${index}.md`, content, `revision-${index}`, "2026-08-01T00:00:00.000Z");
		}
		const expected = contents.reduce((total, content) => total + countTokens(content), 0);
		const backlog = await getDreamingEpisodicTokenBacklog(accessor, AGENT);

		expect(backlog).toBe(expected);
		expect(
			await shouldTriggerDreaming(accessor, defaultCfg({ tokenThreshold: expected, backfillOnFirstRun: false }), AGENT),
		).toBe(true);
	});

	it("returns an exact finite total and threshold decision below the source cap", async () => {
		const agentId = "exact-small";
		for (let index = 0; index < 3; index += 1) {
			seedArtifact(
				db,
				`imports/${agentId}-${index}.md`,
				`pending exact source ${index}`,
				`${agentId}-${index}`,
				"2026-08-01T00:00:00.000Z",
				agentId,
			);
		}
		const sources = searchEpisodicSources(db as unknown as ReadDb, { agentId, query: "", limit: null });
		const expected = sources.reduce((total, source) => total + countTokens(renderDreamingEvidence(source)), 0);

		const exact = await getDreamingEpisodicTokenBacklogInDb(db as unknown as ReadDb, agentId);
		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, expected, 50);
		expect(exact).toBe(expected);
		expect(Number.isSafeInteger(exact)).toBe(true);
		expect(probe).toEqual({ kind: "exact", tokens: expected, hasBacklog: true, sourcesScanned: 3 });
		expect(
			await evaluateDreamingTrigger(
				accessor,
				defaultCfg({ tokenThreshold: expected, backfillOnFirstRun: false }),
				agentId,
				probe,
			),
		).toEqual({ trigger: true, reason: "token-threshold" });
	});

	it("measures a drained agent with more than 50 sources as an exact empty backlog", async () => {
		for (let index = 0; index < 60; index += 1) {
			seedTranscript(db, `drained-${index}`, `Session ${index} settled who owns build ${index}.`);
		}
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					for (let page = 0; page < 5; page += 1) {
						const result = await readAndReviewEvidence(input, { agentId: AGENT, limit: 50 });
						if (result.hasMore !== true) break;
					}
					return { summary: "Read every session" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(
			db
				.prepare("SELECT COUNT(*) AS n FROM dreaming_evidence_consumption WHERE delivered_offset >= source_length")
				.get(),
		).toEqual({ n: 60 });
		expect(await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, AGENT, 1_000_000, 50)).toEqual({
			kind: "exact",
			tokens: 0,
			hasBacklog: false,
			sourcesScanned: 0,
		});
		expect(await hasDreamingEpisodicBacklog(accessor, AGENT)).toBe(false);
	});

	it("queues evidence by when Signet received it, not when the file was last edited", () => {
		seedArtifact(db, "Daily/waiting.md", "A note waiting since the first sync.", "waiting", "2026-07-01T00:00:00.000Z");
		for (let index = 0; index < 3; index += 1) {
			seedArtifact(
				db,
				`Daily/2026-08-0${index + 1}.md`,
				`Daily note ${index} synced before the clippings.`,
				`daily-${index}`,
				`2026-08-0${index + 1}T00:00:00.000Z`,
				AGENT,
				"2026-08-10T00:00:00.000Z",
			);
			seedArtifact(
				db,
				`Clippings/clipping-${index}.md`,
				`Clipping ${index} saved in May and connected today.`,
				`clipping-${index}`,
				`2026-05-0${index + 1}T00:00:00.000Z`,
				AGENT,
				"2026-08-20T00:00:00.000Z",
			);
		}

		const page = searchDreamingEvidenceInDb(db as unknown as ReadDb, { agentId: AGENT, limit: 4 });
		const refs = (page.items as Array<{ sourceRef: string }>).map((item) => item.sourceRef);

		expect(refs.sort()).toEqual([
			"artifact:Clippings/clipping-0.md",
			"artifact:Clippings/clipping-1.md",
			"artifact:Clippings/clipping-2.md",
			"artifact:Daily/waiting.md",
		]);
	});

	it("delivers a newly connected old note while newer evidence keeps arriving", async () => {
		seedArtifact(
			db,
			"Clippings/old-clipping.md",
			"A clipping saved months ago and connected today.",
			"old-clipping",
			"2026-05-01T00:00:00.000Z",
			AGENT,
			"2026-08-02T00:00:00.000Z",
		);
		for (let pass = 0; pass < 4; pass += 1) {
			for (let index = 0; index < 3; index += 1) {
				const arrivedAt = new Date(Date.parse("2026-08-02T01:00:00.000Z") + (pass * 3 + index) * 60_000).toISOString();
				seedArtifact(
					db,
					`Daily/fresh-${pass}-${index}.md`,
					`Fresh note ${pass}-${index} arrived after the clipping.`,
					`fresh-${pass}-${index}`,
					arrivedAt,
				);
			}
			await runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						await readAndReviewEvidence(input, { agentId: AGENT, limit: 3 });
						return { summary: "Read one page" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
		}

		expect(
			db
				.prepare(
					`SELECT COUNT(*) AS n FROM dreaming_evidence_consumption
					 WHERE source_id = 'Clippings/old-clipping.md' AND delivered_offset >= source_length`,
				)
				.get(),
		).toEqual({ n: 1 });
	});

	it("keeps the waiting slot for healthy evidence when the oldest source is stalled", async () => {
		seedArtifact(db, "Daily/stalled.md", "A note no pass has finished.", "stalled", "2026-07-01T00:00:00.000Z");
		seedArtifact(db, "Daily/waiting.md", "A healthy note waiting since July.", "waiting", "2026-07-02T00:00:00.000Z");
		db.prepare(
			"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES ('stalled-pass', ?, 'incremental', 'completed')",
		).run(AGENT);
		db.prepare(
			`INSERT INTO dreaming_evidence_consumption
			 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
			  delivered_offset, source_length, pass_id, updated_at, cursor_basis, stalled_passes)
			 VALUES (?, 'artifact', 'Daily/stalled.md', '2026-07-01T00:00:00.000Z', '', 'stalled', 0, 1000,
			  'stalled-pass', '2026-07-01T00:00:00.000Z', 'review', ?)`,
		).run(AGENT, DREAMING_EVIDENCE_STALL_PASSES);
		for (let pass = 0; pass < 4; pass += 1) {
			for (let index = 0; index < 3; index += 1) {
				const arrivedAt = new Date(Date.parse("2026-08-02T01:00:00.000Z") + (pass * 3 + index) * 60_000).toISOString();
				seedArtifact(
					db,
					`Daily/fresh-${pass}-${index}.md`,
					`Fresh note ${pass}-${index} arrived after the waiting note.`,
					`fresh-${pass}-${index}`,
					arrivedAt,
				);
			}
			await runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						await readAndReviewEvidence(input, { agentId: AGENT, limit: 3 });
						return { summary: "Read one page" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
		}

		expect(
			db
				.prepare(
					`SELECT COUNT(*) AS n FROM dreaming_evidence_consumption
					 WHERE source_id = 'Daily/waiting.md' AND delivered_offset >= source_length`,
				)
				.get(),
		).toEqual({ n: 1 });
	});

	it("treats exactly 50 sources as a complete bounded page", async () => {
		const agentId = "exact-fifty";
		for (let index = 0; index < 50; index += 1) {
			seedArtifact(
				db,
				`imports/${agentId}-${index}.md`,
				`pending fifty source ${index}`,
				`${agentId}-${index}`,
				"2026-08-01T00:00:00.000Z",
				agentId,
			);
		}
		const sources = searchEpisodicSources(db as unknown as ReadDb, { agentId, query: "", limit: null });
		const expected = sources.reduce((total, source) => total + countTokens(renderDreamingEvidence(source)), 0);
		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, expected + 1, 50);
		const exact = await getDreamingEpisodicTokenBacklogInDb(db as unknown as ReadDb, agentId);

		expect(sources).toHaveLength(50);
		expect(probe).toEqual({ kind: "exact", tokens: expected, hasBacklog: true, sourcesScanned: 50 });
		expect(exact).toBe(expected);
		expect(Number.isFinite(exact)).toBe(true);
	});

	it("finds a pending source behind more than 50 reviewed candidates", async () => {
		const agentId = "bounded-reviewed-candidates";
		const capturedAt = "2026-08-01T00:00:00.000Z";
		for (let index = 0; index < 51; index += 1) {
			const path = `imports/a-reviewed-${String(index).padStart(3, "0")}.md`;
			const revision = `reviewed-${String(index).padStart(3, "0")}`;
			seedArtifact(db, path, `reviewed source ${index}`, revision, capturedAt, agentId);
			db.prepare(
				`INSERT INTO dreaming_evidence_reviews
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision, reason, pass_id)
				 VALUES (?, 'artifact', ?, ?, '', ?, 'reviewed', 'review-pass')`,
			).run(agentId, path, capturedAt, revision);
		}
		seedArtifact(
			db,
			"imports/z-pending.md",
			"pending source beyond the scan cap",
			"zz-pending-revision",
			capturedAt,
			agentId,
		);

		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, 100_000, 50);

		expect(probe).toMatchObject({ kind: "exact", hasBacklog: true, sourcesScanned: 1 });
		if (probe.kind !== "exact") throw new Error("expected an exact backlog probe");
		expect(probe.tokens).toBeGreaterThan(0);
	});

	it("schedules a backlog behind a duplicate reviewed page and surfaces the distinct evidence", async () => {
		const agentId = "bounded-reviewed-pass";
		const capturedAt = "2026-08-01T00:00:00.000Z";
		for (let index = 0; index < 51; index += 1) {
			const path = `imports/a-reviewed-${String(index).padStart(3, "0")}.md`;
			const revision = "shared-reviewed-content";
			seedArtifact(db, path, "same reviewed source content", revision, capturedAt, agentId);
			db.prepare(
				`INSERT INTO dreaming_evidence_reviews
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision, reason, pass_id)
				 VALUES (?, 'artifact', ?, ?, '', ?, 'reviewed', 'review-pass')`,
			).run(agentId, path, capturedAt, revision);
		}
		seedArtifact(
			db,
			"imports/z-pending.md",
			"eligible source beyond the candidate page",
			"z-pending",
			capturedAt,
			agentId,
		);
		const now = Date.now();
		const lastPassAt = new Date(now - 7 * 60 * 60 * 1_000).toISOString();
		const cfg = defaultCfg({ tokenThreshold: 100_000, maxInterval: 6 * 60 * 60 * 1_000, backfillOnFirstRun: false });
		accessor.withWriteTx((tx) => {
			tx.prepare("INSERT INTO dreaming_state (agent_id, last_pass_at) VALUES (?, ?)").run(agentId, lastPassAt);
			enqueueDreamingAttentionInTx(tx, {
				agentId,
				kind: "hygiene",
				subjectRef: "entity:concurrent-hygiene",
			});
		});

		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, 100_000, 50);
		expect(probe).toMatchObject({ kind: "exact", hasBacklog: true, sourcesScanned: 1 });
		expect(await evaluateDreamingTrigger(accessor, cfg, agentId, probe, now)).toEqual({
			trigger: true,
			reason: "attention",
		});

		expect(await readDreamingScheduleSnapshot(accessor, [{ agentId, compartmentId: null }])).toEqual([
			expect.objectContaining({ hygieneAttention: true, contentAttention: false }),
		]);
		const hygieneMode = "incremental-hygiene" as const;
		const attention = getDreamingAttentionSnapshots(accessor, agentId);
		expect(attention).toHaveLength(1);
		accessor.withWriteTx((tx) => resolveDreamingAttentionInTx(tx, agentId, "resolved-before-pass", attention));
		const hygieneNoOp = await runDreamingAgentPass(
			accessor,
			{
				async run() {
					throw new Error("A hygiene no-op must not invoke the agent");
				},
			},
			cfg,
			process.cwd(),
			agentId,
			[agentId],
			hygieneMode,
		);
		expect(hygieneNoOp.summary).toBe("No hygiene attention to process");
		expect((await getDreamingState(accessor, agentId)).lastPassAt).toBe(lastPassAt);
		expect(await evaluateDreamingTrigger(accessor, cfg, agentId, probe, now)).toEqual({
			trigger: true,
			reason: "max-interval",
		});

		expect(await readDreamingScheduleSnapshot(accessor, [{ agentId, compartmentId: null }])).toEqual([
			expect.objectContaining({ hygieneAttention: false }),
		]);
		const contentMode = "incremental-content" as const;

		let surfacedRefs: string[] = [];
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					const response = (await search.execute("call", { agentId }, undefined, undefined, {} as never)) as {
						content?: Array<{ text?: string }>;
					};
					const text = response.content?.[0]?.text;
					if (text === undefined) throw new Error("Missing search_evidence result");
					const listed = JSON.parse(text) as { items?: Array<{ sourceRef?: unknown }> };
					surfacedRefs =
						listed.items?.flatMap((item) => (typeof item.sourceRef === "string" ? [item.sourceRef] : [])) ?? [];
					const supportRef = surfacedRefs.find((ref) => ref.endsWith("z-pending.md"));
					if (!supportRef) throw new Error("Missing exact pending artifact source ref");
					await commitDreamingTestHead(input, {
						agentId,
						sourceRef: supportRef,
						text: "Pending artifact evidence was reviewed.",
					});
					return { summary: "Reviewed pending evidence" };
				},
			},
			cfg,
			process.cwd(),
			agentId,
			[agentId],
			contentMode,
		);

		expect(result.summary).toContain("Reviewed pending evidence");
		expect(surfacedRefs).toContain("artifact:imports/z-pending.md");
	});

	it("avoids a backlog-wide sort when sampling a bounded probe", async () => {
		const agentId = "bounded-query-plan";
		for (let index = 0; index < 51; index += 1) {
			seedArtifact(
				db,
				`imports/${agentId}-${index}.md`,
				`pending source ${index}`,
				`${agentId}-${index}`,
				"2026-08-01T00:00:00.000Z",
				agentId,
			);
		}
		const captured = captureSqliteQueries(db);
		await probeDreamingEpisodicBacklogInDb(captured.readDb, agentId, 100_000, 50);
		const query = captured.queries.find(
			(entry) =>
				entry.sql.includes("SELECT 'memory' AS kind, id") &&
				entry.sql.includes("FROM memory_artifacts") &&
				entry.sql.includes("FROM session_transcripts") &&
				entry.sql.includes("LIMIT ?"),
		);
		if (query === undefined) throw new Error("expected the bounded backlog candidate scan");
		const plan = explainSqliteQueryPlan(db, query);

		expect(query.parameters[query.parameters.length - 1]).toBe(51);
		expect(plan.some((row) => /SEARCH memories .*USING INDEX/.test(row.detail))).toBe(true);
		expect(plan.some((row) => /SEARCH (memory_artifacts|ma) /.test(row.detail))).toBe(true);
		expect(plan.some((row) => /SCAN (dec|der)\b/.test(row.detail))).toBe(false);
		expect(plan.some((row) => row.detail.includes("SEARCH session_transcripts"))).toBe(true);
		expect(plan.some((row) => row.detail.includes("USE TEMP B-TREE"))).toBe(false);
		const filteredSearch = captured.queries.find(
			(entry) => entry.sql.includes("ma.source_sha256") && entry.sql.includes("ma.source_path IN"),
		);
		if (filteredSearch === undefined) throw new Error("expected the candidate-filtered source search");
		const filteredPlan = explainSqliteQueryPlan(db, filteredSearch);
		expect(
			filteredPlan.some((row) =>
				/SEARCH ma .*\(agent_id=\? AND compartment_id=\? AND source_path=\?\)/.test(row.detail),
			),
		).toBe(true);
		expect(filteredPlan.some((row) => row.detail.includes("idx_memory_artifacts_dreaming_partition_sha"))).toBe(true);
		expect(filteredPlan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(false);
	});

	it("does not treat a bounded full page as a threshold crossing", async () => {
		for (let index = 0; index < 51; index += 1) {
			seedArtifact(
				db,
				`imports/bounded-${index}.md`,
				`pending bounded source ${index}`,
				`bounded-${index}`,
				"2026-08-01T00:00:00.000Z",
			);
		}

		const agentId = AGENT;
		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, 100_000, 50);
		expect(probe.kind).toBe("indeterminate");
		if (probe.kind !== "indeterminate") throw new Error("expected an indeterminate bounded probe");
		expect(probe.tokenLowerBound).toBeGreaterThan(0);
		expect(Number.isSafeInteger(probe.tokenLowerBound)).toBe(true);
		expect(probe.hasBacklog).toBe(true);
		expect(probe.sourcesScanned).toBe(50);
		expect(
			await evaluateDreamingTrigger(
				accessor,
				defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: false }),
				agentId,
				probe,
			),
		).toEqual({ trigger: false });
	});

	it("stops a bounded probe after the measured threshold", async () => {
		const agentId = "threshold-crossed";
		for (let index = 0; index < 51; index += 1) {
			seedArtifact(
				db,
				`imports/${agentId}-${index}.md`,
				`pending threshold source ${index}`,
				`${agentId}-${index}`,
				"2026-08-01T00:00:00.000Z",
				agentId,
			);
		}
		const first = searchEpisodicSources(db as unknown as ReadDb, { agentId, query: "", limit: 1 })[0];
		if (first === undefined) throw new Error("expected a threshold source");
		const firstTokens = countTokens(renderDreamingEvidence(first));
		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, firstTokens, 50);

		expect(probe).toEqual({
			kind: "threshold-reached",
			tokenLowerBound: firstTokens,
			hasBacklog: true,
			sourcesScanned: 1,
		});
	});

	it("returns indeterminate when its source budget ends below threshold", async () => {
		const agentId = "threshold-indeterminate";
		for (let index = 0; index < 2; index += 1) {
			seedArtifact(
				db,
				`imports/${agentId}-${index}.md`,
				`pending indeterminate source ${index}`,
				`${agentId}-${index}`,
				"2026-08-01T00:00:00.000Z",
				agentId,
			);
		}
		const first = searchEpisodicSources(db as unknown as ReadDb, { agentId, query: "", limit: 1 })[0];
		if (first === undefined) throw new Error("expected an indeterminate source");
		const firstTokens = countTokens(renderDreamingEvidence(first));
		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, firstTokens + 1, 1);

		expect(probe).toEqual({
			kind: "indeterminate",
			tokenLowerBound: firstTokens,
			hasBacklog: true,
			sourcesScanned: 1,
		});
	});

	it("keeps a partial probe out of the exact aggregate cache", async () => {
		const agentId = "partial-cache-isolation";
		seedArtifact(
			db,
			`imports/${agentId}-exact.md`,
			"the exact cached source",
			`${agentId}-exact`,
			"2026-08-01T00:00:00.000Z",
			agentId,
		);
		const exact = await getDreamingEpisodicTokenBacklogInDb(db as unknown as ReadDb, agentId);
		expect(getDreamingEpisodicTokenBacklogCached(agentId)).toBe(exact);
		for (let index = 0; index < 51; index += 1) {
			seedArtifact(
				db,
				`imports/${agentId}-partial-${index}.md`,
				`partial source ${index}`,
				`${agentId}-partial-${index}`,
				"2026-08-02T00:00:00.000Z",
				agentId,
			);
		}
		const probe = await probeDreamingEpisodicBacklogInDb(db as unknown as ReadDb, agentId, 100_000, 50);

		expect(probe.kind).toBe("indeterminate");
		expect(getDreamingEpisodicTokenBacklogCached(agentId)).toBe(exact);
	});

	it("hides an exact aggregate after its source window is invalidated", async () => {
		const agentId = "invalidated-cache";
		seedArtifact(
			db,
			`imports/${agentId}.md`,
			"the invalidated cached source",
			`${agentId}-source`,
			"2026-08-01T00:00:00.000Z",
			agentId,
		);
		await getDreamingEpisodicTokenBacklogInDb(db as unknown as ReadDb, agentId);
		expect(getDreamingEpisodicTokenBacklogCachedOrNull(agentId)).not.toBeNull();

		const staleGeneration = beginDreamingEpisodicTokenBacklogMeasurement(agentId);
		invalidateDreamingEpisodicTokenBacklog(agentId);
		recordDreamingEpisodicTokenBacklog(agentId, 123, staleGeneration);

		expect(getDreamingEpisodicTokenBacklogCachedOrNull(agentId)).toBeNull();
	});

	it("does not repopulate after cache stop", async () => {
		const cache = new DreamingBacklogTokenCache();
		const refresh = cache.replaceExactSnapshot("stopped-cache", []);
		cache.stop();

		await expect(refresh).rejects.toThrow("stopped");
		expect(cache.getFresh("stopped-cache")).toBeNull();
	});

	it("does not record a measurement captured before cache stop", () => {
		const cache = new DreamingBacklogTokenCache();
		const measurement = cache.beginMeasurement("stopped-measurement-cache");
		cache.stop();
		cache.recordExactTotal("stopped-measurement-cache", 1, measurement);

		expect(cache.getFresh("stopped-measurement-cache")).toBeNull();
	});

	it("does not publish an in-flight snapshot after cache stop", async () => {
		const cache = new DreamingBacklogTokenCache();
		Object.defineProperty(cache, "count", {
			value: async () => {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				return [{ key: "source", count: 1 }];
			},
		});
		const refresh = cache.replaceExactSnapshot("stopped-inflight-cache", [
			{ key: "source", revision: "v1", text: "pending" },
		]);
		queueMicrotask(() => cache.stop());

		await expect(refresh).rejects.toThrow("stopped during measurement");
		expect(cache.getFresh("stopped-inflight-cache")).toBeNull();
	});

	it("keeps owner-routed and inline probe semantics equivalent", async () => {
		const agentId = "owner-inline-probe";
		seedArtifact(
			db,
			`imports/${agentId}.md`,
			"owner and inline use the same evidence",
			agentId,
			"2026-08-01T00:00:00.000Z",
			agentId,
		);
		const inline = await probeDreamingEpisodicBacklog(accessor, agentId, 100_000);
		const ownerInputs: Array<{
			readonly agentId: string;
			readonly tokenThreshold: number;
			readonly maxSources: number;
		}> = [];
		const existenceInputs: Array<{ readonly agentId: string }> = [];
		const ownerMaintenance = {
			dreamingEpisodicBacklogProbe: async (input: (typeof ownerInputs)[number]) => {
				ownerInputs.push(input);
				return await probeDreamingEpisodicBacklogInDb(
					db as unknown as ReadDb,
					input.agentId,
					input.tokenThreshold,
					input.maxSources,
				);
			},
			dreamingEpisodicBacklogExists: async (input: { readonly agentId: string }) => {
				existenceInputs.push(input);
				return true;
			},
		} as unknown as DbOwnerMaintenance;
		const owner = await probeDreamingEpisodicBacklog(accessor, agentId, 100_000, ownerMaintenance);

		expect(owner).toEqual(inline);
		expect(ownerInputs).toEqual([{ agentId, compartmentId: null, tokenThreshold: 100_000, maxSources: 50 }]);
		expect(await hasDreamingEpisodicBacklog(accessor, agentId, ownerMaintenance)).toBe(true);
		expect(existenceInputs).toEqual([{ agentId, compartmentId: null }]);
	});

	it("uses an unknown backlog state from an indeterminate probe for max-interval liveness", async () => {
		const agentId = "max-interval-indeterminate";
		const now = Date.now();
		accessor.withWriteTx((tx) => {
			tx.prepare("INSERT INTO dreaming_state (agent_id, last_pass_at) VALUES (?, ?)").run(
				agentId,
				new Date(now - 6 * 60 * 60 * 1_000).toISOString(),
			);
		});
		const probe: DreamingEpisodicBacklogProbe = {
			kind: "indeterminate",
			tokenLowerBound: 3,
			hasBacklog: null,
			sourcesScanned: 50,
		};

		expect(
			await evaluateDreamingTrigger(
				accessor,
				defaultCfg({ tokenThreshold: 100_000, maxInterval: 6 * 60 * 60 * 1_000, backfillOnFirstRun: false }),
				agentId,
				probe,
				now,
			),
		).toEqual({ trigger: true, reason: "max-interval" });
	});

	it("treats an unknown backlog as potential work on first-run backfill", async () => {
		const agentId = "first-run-backfill";
		expect(
			await evaluateDreamingTrigger(
				accessor,
				defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: true }),
				agentId,
				{
					kind: "indeterminate",
					tokenLowerBound: 0,
					hasBacklog: null,
					sourcesScanned: 50,
				},
			),
		).toEqual({ trigger: true, reason: "first-run" });
	});

	it("runs a pass when attention is pending and leaves it for the agent to consume", async () => {
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "review_due",
				subjectRef: "entity:aster",
				details: { reason: "review_after reached" },
				priority: 90,
			});
		});
		expect(await shouldTriggerDreaming(accessor, defaultCfg(), AGENT)).toBe(true);
		expect(
			await evaluateDreamingTrigger(accessor, defaultCfg(), AGENT, {
				kind: "exact",
				tokens: 0,
				hasBacklog: false,
				sourcesScanned: 0,
			}),
		).toEqual({ trigger: true, reason: "attention" });

		let prompt = "";
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					prompt = input.prompt;
					return { summary: "Reviewed due claim" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);

		expect(result.summary).toBe("Reviewed due claim");
		expect(
			prompt.startsWith(
				`${dreamingPassPrompt(DEFAULT_DREAMING_POLICIES.combined, "(no earlier passes)", "none pending")}\n\n<current_time>\nIt is now `,
			),
		).toBe(true);
		expect(getDreamingAttention(accessor, AGENT)).toHaveLength(1);
	});

	it("resolves attention the agent explicitly declined with decline_attention (#1185)", async () => {
		let attentionId = "";
		accessor.withWriteTx((tx) => {
			attentionId = enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "hygiene",
				subjectRef: "entity:aster",
				details: { reason: "flagged for archive review" },
				priority: 90,
			});
		});
		expect(await shouldTriggerDreaming(accessor, defaultCfg(), AGENT)).toBe(true);

		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
					if (!apply) throw new Error("Missing apply_ontology_ops");
					const out = (await apply.execute(
						"call",
						{
							agentId: AGENT,
							operations: [{ operation: "decline_attention", payload: { attentionId } }],
						},
						undefined,
						undefined,
						{} as never,
					)) as { content?: Array<{ text?: string }> };
					const parsed = JSON.parse(out.content?.[0]?.text ?? "") as { ok: boolean };
					if (!parsed.ok) throw new Error(`decline_attention failed: ${out.content?.[0]?.text}`);
					return { summary: "Reviewed and kept" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);

		expect(result.summary).toBe("Reviewed and kept");
		expect(getDreamingAttention(accessor, AGENT)).toHaveLength(0);
	});

	it("leaves listed-but-unfinished attention pending when the pass defers it (over-resolution regression)", async () => {
		const ids: string[] = [];
		accessor.withWriteTx((tx) => {
			for (const subject of ["entity:aster", "entity:birch", "entity:cedar"]) {
				ids.push(
					enqueueDreamingAttentionInTx(tx, {
						agentId: AGENT,
						kind: "hygiene",
						subjectRef: subject,
						details: { reason: "flagged for archive review" },
						priority: 90,
					}),
				);
			}
		});
		expect(await shouldTriggerDreaming(accessor, defaultCfg(), AGENT)).toBe(true);

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
					if (!apply) throw new Error("Missing apply_ontology_ops");
					const out = (await apply.execute(
						"call",
						{
							agentId: AGENT,
							operations: [{ operation: "decline_attention", payload: { attentionId: ids[0] } }],
						},
						undefined,
						undefined,
						{} as never,
					)) as { content?: Array<{ text?: string }> };
					const parsed = JSON.parse(out.content?.[0]?.text ?? "") as { ok: boolean };
					if (!parsed.ok) throw new Error(`decline_attention failed: ${out.content?.[0]?.text}`);
					return { summary: "Declined aster; deferred birch and cedar in the pass log" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(getDreamingAttention(accessor, AGENT)).toHaveLength(2);
	});

	it("navigates semantic state through scoped tools instead of a partial graph snapshot", async () => {
		const evidence = "The deployment is now handled by Aster.";
		seedSummary(db, "navigation-summary", evidence, 8);
		db.prepare(
			`INSERT INTO entities
			 (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
			 VALUES ('snapshot-sentinel', 'Static Snapshot Sentinel', 'static snapshot sentinel', 'project', ?, 1, 0, datetime('now'), datetime('now'))`,
		).run(AGENT);
		let prompt = "";
		let toolNames: readonly string[] = [];
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					prompt = input.prompt;
					toolNames = input.tools.map((tool) => tool.name);
					return { summary: "Navigated graph through tools" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(
			prompt.startsWith(
				`${dreamingPassPrompt(DEFAULT_DREAMING_POLICIES.combined, "(no earlier passes)", "none pending")}\n\n<current_time>\nIt is now `,
			),
		).toBe(true);
		expect(toolNames).toEqual(
			expect.arrayContaining(["search_entities", "get_entity", "list_aspect_claims", "zoom_history", "attention_list"]),
		);
	});

	it("turns deterministic graph hygiene into scoped attention without episodic evidence", async () => {
		db.prepare(
			`INSERT INTO entities
			 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
			 VALUES ('legacy-husk', 'Legacy Husk', 'legacy husk', 'project', ?, 5, datetime('now'), datetime('now'))`,
		).run(AGENT);
		expect(await enqueueDreamingHygieneAttention(accessor, AGENT)).toBeGreaterThan(0);
		expect(getDreamingAttention(accessor, AGENT)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "hygiene",
					subjectRef: "entity:legacy-husk",
					details: expect.objectContaining({ reason: "zero_active_attributes" }),
				}),
			]),
		);
		expect(await shouldTriggerDreaming(accessor, defaultCfg(), AGENT)).toBe(true);
		const snapshots = getDreamingAttentionSnapshots(accessor, AGENT);
		accessor.withWriteTx((tx) => resolveDreamingAttentionInTx(tx, AGENT, "pass-hygiene", snapshots));
		await enqueueDreamingHygieneAttention(accessor, AGENT);
		expect(getDreamingAttention(accessor, AGENT)).toEqual([]);
		db.prepare("UPDATE entities SET name = 'Renamed legacy husk' WHERE id = 'legacy-husk'").run();
		await enqueueDreamingHygieneAttention(accessor, AGENT);
		expect(getDreamingAttention(accessor, AGENT)).toContainEqual(
			expect.objectContaining({
				subjectRef: "entity:legacy-husk",
				details: expect.objectContaining({ name: "Renamed legacy husk" }),
			}),
		);
	});

	it("enqueues over-cap attention rows when caps are supplied (#1138)", async () => {
		db.prepare(
			`INSERT INTO entities
			 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
			 VALUES ('fat-entity', 'Fat Entity', 'fat entity', 'project', ?, 5, datetime('now'), datetime('now'))`,
		).run(AGENT);
		db.prepare(
			`INSERT INTO entity_aspects
			 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
			 VALUES ('fat-aspect', 'fat-entity', ?, 'status_history', 'status_history', 0.5, datetime('now'), datetime('now'))`,
		).run(AGENT);
		for (let i = 0; i < 7; i++) {
			db.prepare(
				`INSERT INTO entity_attributes
				 (id, aspect_id, agent_id, kind, content, normalized_content, confidence, importance,
				  status, group_key, claim_key, version, created_at, updated_at)
				 VALUES (?, 'fat-aspect', ?, 'fact', ?, ?, 0.9, 0.5, 'active', 'general', ?, 1, datetime('now'), datetime('now'))`,
			).run(`attr-${i}`, AGENT, `content ${i}`, `content ${i}`, `key-${i}`);
		}

		const caps = { maxAspectsPerEntity: 20, maxAttributesPerAspect: 5 };
		await enqueueDreamingHygieneAttention(accessor, AGENT, 50, caps);
		expect(getDreamingAttention(accessor, AGENT)).toContainEqual(
			expect.objectContaining({
				kind: "hygiene",
				subjectRef: "aspect:fat-aspect",
				details: expect.objectContaining({
					reason: "attribute_over_cap",
					attributeCount: "7",
					maxAttributesPerAspect: "5",
				}),
			}),
		);
	});

	it("reopens duplicate hygiene attention when group membership changes", async () => {
		for (const [id, name] of [
			["acme-a", "Acme"],
			["acme-b", "ACME"],
		] as const) {
			db.prepare(
				`INSERT INTO entities
				 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
				 VALUES (?, ?, 'acme', 'project', ?, 1, datetime('now'), datetime('now'))`,
			).run(id, name, AGENT);
		}
		await enqueueDreamingHygieneAttention(accessor, AGENT);
		const snapshots = getDreamingAttentionSnapshots(accessor, AGENT);
		accessor.withWriteTx((tx) => resolveDreamingAttentionInTx(tx, AGENT, "pass-duplicates", snapshots));
		db.prepare("DELETE FROM entities WHERE id = 'acme-b'").run();
		db.prepare(
			`INSERT INTO entities
			 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
			 VALUES ('acme-c', 'Acme Inc.', 'acme', 'project', ?, 1, datetime('now'), datetime('now'))`,
		).run(AGENT);
		await enqueueDreamingHygieneAttention(accessor, AGENT);
		expect(getDreamingAttention(accessor, AGENT)).toContainEqual(
			expect.objectContaining({ subjectRef: "duplicate:acme", details: expect.objectContaining({ count: "2" }) }),
		);
	});

	it("keeps semantic attention pending when its pass fails", async () => {
		const telemetry = captureTelemetry();
		setActiveTelemetry(telemetry.collector);
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "contested_claim",
				subjectRef: "claim:aster:owner",
				details: { reason: "conflicting evidence" },
			});
		});

		await expect(
			runDreamingAgentPass(
				accessor,
				{
					async run() {
						throw new Error("provider unavailable");
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			),
		).rejects.toThrow("provider unavailable");
		expect(telemetry.events).toContainEqual(
			expect.objectContaining({
				event: "pipeline.error",
				properties: { stage: "decision", code: "DECISION_INVALID" },
			}),
		);
		expect(getDreamingAttention(accessor, AGENT)).toContainEqual(
			expect.objectContaining({ kind: "contested_claim", subjectRef: "claim:aster:owner" }),
		);
	});

	it("keeps a same-subject requeue made during a pass for the next pass", async () => {
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "hygiene",
				subjectRef: "entity:aster",
			});
		});

		await runDreamingAgentPass(
			accessor,
			{
				async run() {
					accessor.withWriteTx((tx) => {
						enqueueDreamingAttentionInTx(tx, {
							agentId: AGENT,
							kind: "hygiene",
							subjectRef: "entity:aster",
						});
					});
					return { summary: "Reviewed once" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);

		expect(getDreamingAttention(accessor, AGENT)).toContainEqual(
			expect.objectContaining({ kind: "hygiene", subjectRef: "entity:aster" }),
		);
	});

	it("turns an explicit evidence requeue into scoped semantic attention", async () => {
		seedTranscript(db, "retry-transcript", "Evidence ready for another review.");
		db.prepare(
			`INSERT INTO dreaming_evidence_exclusions
			 (agent_id, source_kind, source_id, reason, pass_id, excluded_at, requeue_requested_at, resolved_at)
			 VALUES (?, 'transcript', 'retry-transcript', 'semantic_operation_rejected', 'failed-pass', datetime('now'), NULL, NULL)`,
		).run(AGENT);

		expect(await requestDreamingEvidenceRequeue(accessor, AGENT, "transcript", "retry-transcript")).toBe(true);
		const attention = getDreamingAttention(accessor, AGENT);
		expect(attention).toEqual([
			expect.objectContaining({
				kind: "evidence_requeue",
				subjectRef: "transcript:retry-transcript",
				details: { sourceKind: "transcript", sourceId: "retry-transcript" },
			}),
		]);
		expect(Object.keys(attention[0] ?? {})).not.toContain("detailsJson");
	});

	it("classifies rejected evidence by the repair that can make it retryable", async () => {
		const timestamp = "2026-08-10T12:00:00.000Z";
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, content, agent_id, created_at, updated_at, completed_at)
			 VALUES ('incomplete', 'still running', ?, ?, ?, NULL)`,
		).run(AGENT, timestamp, timestamp);
		seedTranscript(db, "quote-changed", "The repaired source has new wording.", timestamp);
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, content, agent_id, created_at, updated_at, completed_at)
			 VALUES ('other-scope', 'private evidence', 'other-agent', ?, ?, ?)`,
		).run(timestamp, timestamp, timestamp);

		const operations = [
			{ evidence: [{ source_ref: "transcript:incomplete", quote: "still running" }] },
			{ evidence: [{ source_ref: "transcript:quote-changed", quote: "The old wording." }] },
			{ evidence: [{ source_ref: "transcript:missing", quote: "projected later" }] },
			{ evidence: [{ source_ref: "transcript:other-scope", quote: "private evidence" }] },
		] as const;
		const rejected = await collectRejectedDreamingEvidence(
			accessor,
			AGENT,
			{
				ok: false,
				items: operations.map((_operation, index) => ({ index, ok: false })),
			},
			operations,
		);

		expect(rejected).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ sourceId: "incomplete", failureClass: "incomplete_transcript" }),
				expect.objectContaining({ sourceId: "quote-changed", failureClass: "quote_mismatch" }),
				expect.objectContaining({ sourceId: "missing", failureClass: "source_projection" }),
				expect.objectContaining({ sourceId: "other-scope", failureClass: "source_projection" }),
			]),
		);
		expect(rejected).toHaveLength(4);
	});

	it("requeues repaired quarantines once, within budget, without deleting the audit row", async () => {
		const timestamp = "2026-08-10T12:00:00.000Z";
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, content, agent_id, created_at, updated_at, completed_at)
			 VALUES ('incomplete', 'now complete', ?, ?, ?, NULL)`,
		).run(AGENT, timestamp, timestamp);
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, content, agent_id, created_at, updated_at, completed_at)
			 VALUES ('scope-repaired', 'returned to the scope', ?, ?, ?, ?)`,
		).run("other-agent", timestamp, timestamp, timestamp);
		seedTranscript(db, "quote-repaired", "new rendered quote", timestamp);

		const exclusions = [
			["incomplete", "incomplete_transcript", null],
			["projected", "source_projection", null],
			["scope-repaired", "scope_mismatch", null],
			["quote-repaired", "quote_mismatch", "old-fingerprint"],
		] as const;
		for (const [sourceId, failureClass, fingerprint] of exclusions) {
			db.prepare(
				`INSERT INTO dreaming_evidence_exclusions
				 (agent_id, source_kind, source_id, reason, pass_id, excluded_at, requeue_requested_at, resolved_at,
				  failure_class, source_fingerprint, retry_count, last_requeued_at)
				 VALUES (?, 'transcript', ?, 'semantic_operation_rejected', 'failed-pass', ?, NULL, NULL, ?, ?, 0, NULL)`,
			).run(AGENT, sourceId, timestamp, failureClass, fingerprint);
		}
		expect(
			await autoRequeueRepairedDreamingEvidence(
				accessor,
				{ cooldownMs: 0, hourlyBudget: 10, maxAttempts: 3 },
				Date.parse(timestamp),
			),
		).toBe(1);
		seedTranscript(db, "projected", "projected later", timestamp);
		seedTranscript(db, "scope-repaired", "returned to the scope", timestamp);
		db.prepare("UPDATE session_transcripts SET completed_at = ? WHERE agent_id = ? AND session_key = 'incomplete'").run(
			timestamp,
			AGENT,
		);
		expect(
			await autoRequeueRepairedDreamingEvidence(
				accessor,
				{ cooldownMs: 0, hourlyBudget: 10, maxAttempts: 3 },
				Date.parse(timestamp) + 1_000,
			),
		).toBe(3);
		expect(
			await autoRequeueRepairedDreamingEvidence(
				accessor,
				{ cooldownMs: 0, hourlyBudget: 10, maxAttempts: 3 },
				Date.parse(timestamp) + 2_000,
			),
		).toBe(0);

		const rows = db
			.prepare(
				`SELECT source_id AS sourceId, retry_count AS retryCount, requeue_requested_at AS requestedAt,
				        resolved_at AS resolvedAt
				 FROM dreaming_evidence_exclusions WHERE agent_id = ? ORDER BY source_id`,
			)
			.all(AGENT) as Array<{
			sourceId: string;
			retryCount: number;
			requestedAt: string | null;
			resolvedAt: string | null;
		}>;
		expect(rows).toHaveLength(4);
		expect(rows.every((row) => row.retryCount === 1 && row.requestedAt !== null && row.resolvedAt === null)).toBe(true);
		expect(getDreamingAttention(accessor, AGENT).filter((item) => item.kind === "evidence_requeue")).toHaveLength(4);

		db.prepare("INSERT INTO dreaming_passes(id,agent_id,mode,status) VALUES(?, ?, 'incremental', 'running')").run(
			"repair-pass",
			AGENT,
		);
		await accessor.withWriteTxAsync((tx) =>
			resolveRequeuedDreamingEvidenceInTx(tx, AGENT, "repair-pass", { ok: true, items: [{ index: 0, ok: true }] }, [
				{ evidence: [{ source_ref: "transcript:incomplete", quote: "now complete" }] },
			]),
		);
		expect(
			db
				.prepare(
					"SELECT resolved_at AS resolvedAt FROM dreaming_evidence_exclusions WHERE agent_id = ? AND source_id = 'incomplete'",
				)
				.get(AGENT),
		).toMatchObject({ resolvedAt: expect.any(String) });
		expect(getDreamingAttention(accessor, AGENT).filter((item) => item.kind === "evidence_requeue")).toHaveLength(3);
	});

	it("records the repair classification under the operation's target scope when pre-apply validation fails", async () => {
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "review_due",
				subjectRef: "entity:rejected-citation",
				details: { reason: "force the apply path for scope attribution" },
				priority: 90,
			});
		});
		seedSummary(db, "rejected-citation", "The canonical source says the deployment is local.", 12, "other-agent");
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
					if (!apply) throw new Error("Missing apply_ontology_ops");
					await apply.execute(
						"call",
						{
							agentId: "other-agent",
							operations: [
								{
									evidence: [{ source_ref: "summary:rejected-citation", quote: "the deployment is remote" }],
								},
							],
						},
						undefined,
						undefined,
						{} as never,
					);
					return { summary: "Rejected citation" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT, "other-agent"],
			"incremental",
		);

		expect(result.summary).toBe("Rejected citation");
		expect(await getDreamingEvidenceExclusions(accessor, "other-agent")).toContainEqual(
			expect.objectContaining({
				sourceKind: "summary",
				sourceId: "rejected-citation",
				failureClass: "quote_mismatch",
				retryCount: 0,
			}),
		);
		expect(await getDreamingEvidenceExclusions(accessor, AGENT)).toEqual([]);
	});

	it("applies cited operations only through the daemon-owned tool surface", async () => {
		const evidence = "Aster is the project that owns the edge deployment.";
		seedSummary(db, "agentic-summary", evidence, 12);
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
					if (!apply) throw new Error("Missing apply_ontology_ops");
					await apply.execute(
						"call",
						{
							agentId: AGENT,
							operations: [
								{
									operation: "create_entity",
									payload: { name: "Aster", type: "project" },
									reason: "The evidence names a durable project.",
									evidence: [
										{
											source_ref: "summary:agentic-summary",
											source_kind: "summary",
											source_id: "agentic-summary",
											quote: evidence,
										},
									],
								},
							],
						},
						undefined,
						undefined,
						{} as never,
					);
					return { summary: "Created Aster" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result).toMatchObject({ applied: 1, failed: 0, summary: "Created Aster" });
		expect(
			db.prepare("SELECT proposal_id FROM entities WHERE agent_id = ? AND name = 'Aster'").get(AGENT),
		).toMatchObject({
			proposal_id: expect.any(String),
		});
		const calls = await getDreamingToolCalls(accessor, AGENT, result.passId);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			passId: result.passId,
			sequence: 1,
			toolName: "apply_ontology_ops",
			success: true,
			input: { operations: expect.any(Array) },
			output: { tool: "apply_ontology_ops", ok: true },
		});
		expect(await readDreamingPassRecord(await getDbOwnerForAccessor(accessor), AGENT, result.passId)).toMatchObject({
			passId: result.passId,
			operations: { applied: { create_entity: 1 }, failed: [] },
		});
	});

	it("tells a pass the local date and time without changing how evidence times resolve", () => {
		expect(dreamingPassClock(new Date("2026-10-06T00:42:00Z"), "America/Denver")).toBe(`<current_time>
It is now Monday, 2026-10-05 18:42 America/Denver (GMT-06:00). Use this for what is current, upcoming, or past due. Relative times inside evidence still resolve against that source's capturedAt, not this time.
</current_time>`);
		expect(dreamingPassClock(new Date("2026-01-06T00:42:00Z"), "America/Denver")).toContain(
			"Monday, 2026-01-05 17:42 America/Denver (GMT-07:00)",
		);
		expect(dreamingPassClock(new Date("2026-10-06T00:42:00Z"), "UTC")).toContain(
			"Tuesday, 2026-10-06 00:42 UTC (GMT+00:00)",
		);
	});

	it("records the largest single-turn context of a pass", async () => {
		seedSummary(db, "peak-context", "The deployment review is deferred pending an owner.", 10);
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run() {
					return {
						summary: "Reviewed the deployment",
						attempts: [
							{
								targetRef: "local/default",
								ok: true,
								usage: {
									inputTokens: 9_000,
									outputTokens: 600,
									cacheReadTokens: 150_000,
									cacheCreationTokens: 4_000,
									totalTokens: 163_600,
									totalCost: null,
									totalDurationMs: 10,
									peakContextTokens: 93_000,
								},
							},
						],
					};
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(db.prepare("SELECT tokens_peak_context FROM dreaming_passes WHERE id = ?").get(result.passId)).toEqual({
			tokens_peak_context: 93_000,
		});
		const [listed] = await getDreamingPasses(accessor, AGENT, 1);
		expect(listed?.tokensPeakContext).toBe(93_000);
	});

	const spentUsage = (inputTokens: number, outputTokens: number, cacheReadTokens: number, totalCost: number) => ({
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheCreationTokens: 0,
		totalTokens: inputTokens + outputTokens + cacheReadTokens,
		totalCost,
		totalDurationMs: 10,
	});
	const storedUsage = (passId: string) =>
		db
			.prepare(
				"SELECT status, tokens_consumed, tokens_input, tokens_output, tokens_cache_read, tokens_cost, inference_targets_json FROM dreaming_passes WHERE id = ?",
			)
			.get(passId) as {
			status: string;
			tokens_consumed: number | null;
			tokens_input: number | null;
			tokens_output: number | null;
			tokens_cache_read: number | null;
			tokens_cost: number | null;
			inference_targets_json: string | null;
		};
	const latestPassId = () =>
		(db.prepare("SELECT id FROM dreaming_passes ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;

	it("records usage spent by a content pass that fails finalization", async () => {
		seedTranscript(db, "usage-failed", "A deploy discussion that the pass reads before failing.");
		await expect(
			runDreamingAgentPass(
				accessor,
				{
					async run() {
						return {
							summary: "Ended without a head commit",
							attempts: [
								{
									targetRef: "paid/default",
									account: "openai-key",
									kind: "api",
									ok: true,
									usage: spentUsage(1_200, 300, 4_000, 0.05),
									billedCost: 0.05,
								},
							],
						};
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental-content",
			),
		).rejects.toThrow("Content pass finalization requires a successful memory-head commit");
		const passId = latestPassId();
		expect(storedUsage(passId)).toEqual({
			status: "failed",
			tokens_consumed: 5_500,
			tokens_input: 1_200,
			tokens_output: 300,
			tokens_cache_read: 4_000,
			tokens_cost: 0.05,
			inference_targets_json: JSON.stringify([
				{ targetRef: "paid/default", account: "openai-key", kind: "api", ok: true, tokens: 5_500, cost: 0.05 },
			]),
		});
		const [listed] = await getDreamingPasses(accessor, AGENT, 1);
		expect(listed?.tokensCost).toBe(0.05);
		expect(listed?.inferenceTargets).toEqual([
			{ targetRef: "paid/default", account: "openai-key", kind: "api", ok: true, tokens: 5_500, cost: 0.05 },
		]);
	});

	it("records usage spent before every inference target failed", async () => {
		seedTranscript(db, "usage-inference-failed", "A deploy discussion that the provider never finished.");
		await expect(
			runDreamingAgentPass(
				accessor,
				{
					async run() {
						throw new DreamingInferenceError("All routed agent targets failed.", [
							{
								targetRef: "paid/default",
								account: "openai-key",
								kind: "api",
								ok: false,
								usage: spentUsage(800, 50, 0, 0.002),
								billedCost: 0.002,
							},
						]);
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental-content",
			),
		).rejects.toThrow("All routed agent targets failed.");
		expect(storedUsage(latestPassId())).toMatchObject({
			status: "failed",
			tokens_consumed: 850,
			tokens_input: 800,
			tokens_output: 50,
			tokens_cost: 0.002,
		});
	});

	it("bills nothing for a pass served by a subscription account", async () => {
		seedSummary(db, "subscription-pass", "The deployment review is deferred pending an owner.", 10);
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run() {
					return {
						summary: "Dreaming agent completed through chatgpt-dreaming/default",
						attempts: [
							{
								targetRef: "chatgpt-dreaming/default",
								account: "chatgpt",
								kind: "subscription_session",
								ok: true,
								usage: spentUsage(44_366, 5_063, 463_232, 0.0908),
								billedCost: 0,
							},
						],
					};
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(storedUsage(result.passId)).toEqual({
			status: "completed",
			tokens_consumed: 512_661,
			tokens_input: 44_366,
			tokens_output: 5_063,
			tokens_cache_read: 463_232,
			tokens_cost: 0,
			inference_targets_json: JSON.stringify([
				{
					targetRef: "chatgpt-dreaming/default",
					account: "chatgpt",
					kind: "subscription_session",
					ok: true,
					tokens: 512_661,
					cost: 0,
				},
			]),
		});
	});

	it("bills only the metered calls of a pass that fell back from a subscription", async () => {
		seedSummary(db, "fallback-pass", "The deployment review is deferred pending an owner.", 10);
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run() {
					return {
						summary: "Dreaming agent completed through paid/default",
						attempts: [
							{
								targetRef: "chatgpt-dreaming/default",
								account: "chatgpt",
								kind: "subscription_session",
								ok: false,
								usage: spentUsage(3_000, 0, 0, 0.0075),
								billedCost: 0,
							},
							{
								targetRef: "paid/default",
								account: "openai-key",
								kind: "api",
								ok: true,
								usage: spentUsage(2_000, 500, 0, 0.004),
								billedCost: 0.004,
							},
						],
					};
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const stored = storedUsage(result.passId);
		expect(stored).toMatchObject({
			status: "completed",
			tokens_consumed: 5_500,
			tokens_input: 5_000,
			tokens_cost: 0.004,
		});
		expect(JSON.parse(stored.inference_targets_json ?? "null")).toEqual([
			{
				targetRef: "chatgpt-dreaming/default",
				account: "chatgpt",
				kind: "subscription_session",
				ok: false,
				tokens: 3_000,
				cost: 0,
			},
			{ targetRef: "paid/default", account: "openai-key", kind: "api", ok: true, tokens: 2_500, cost: 0.004 },
		]);
	});

	it("keeps the usage a running pass has spent so far on its row", async () => {
		seedSummary(db, "checkpoint-pass", "The deployment review is deferred pending an owner.", 10);
		const readRunning = (passId: string) =>
			db
				.prepare("SELECT status, tokens_input, tokens_cost, inference_targets_json FROM dreaming_passes WHERE id = ?")
				.get(passId) as {
				status: string;
				tokens_input: number | null;
				tokens_cost: number | null;
				inference_targets_json: string | null;
			};
		let midPass: ReturnType<typeof readRunning> | undefined;
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					input.onUsage?.([
						{
							targetRef: "paid/default",
							account: "openai-key",
							kind: "api",
							ok: false,
							running: true,
							usage: spentUsage(3_000, 200, 0, 0.003),
							billedCost: 0.003,
						},
					]);
					for (let tries = 0; tries < 100; tries++) {
						midPass = readRunning(input.passId);
						if (midPass.tokens_input !== null) break;
						await Bun.sleep(20);
					}
					return {
						summary: "Reviewed",
						attempts: [
							{
								targetRef: "paid/default",
								account: "openai-key",
								kind: "api",
								ok: true,
								usage: spentUsage(6_000, 400, 0, 0.006),
								billedCost: 0.006,
							},
						],
					};
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(midPass).toEqual({
			status: "running",
			tokens_input: 3_000,
			tokens_cost: 0.003,
			inference_targets_json: JSON.stringify([
				{
					targetRef: "paid/default",
					account: "openai-key",
					kind: "api",
					ok: false,
					running: true,
					tokens: 3_200,
					cost: 0.003,
				},
			]),
		});
		expect(storedUsage(latestPassId())).toMatchObject({ status: "completed", tokens_input: 6_000, tokens_cost: 0.006 });
		const [listed] = await getDreamingPasses(accessor, AGENT, 1);
		expect(listed?.inferenceTargets?.[0]).not.toHaveProperty("running");
	});

	it("carries compacted pass history into a later pass", async () => {
		seedSummary(db, "runbook-summary", "The deployment review is deferred pending an owner.", 10);
		const first = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const write = input.tools.find((tool) => tool.name === "runbook_write");
					if (!write) throw new Error("Missing runbook_write");
					await write.execute(
						"runbook",
						{
							summary: "Deferred deployment review",
							openQuestions: ["Who owns the review?"],
							deferred: ["Link owner after confirmation"],
						},
						undefined,
						undefined,
						{} as never,
					);
					return { summary: "Recorded deferred review" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const stored = db.prepare("SELECT runbook_json FROM dreaming_passes WHERE id = ?").get(first.passId) as {
			runbook_json: string;
		};
		expect(JSON.parse(stored.runbook_json)).toMatchObject({ openQuestions: ["Who owns the review?"] });
		const compactionPrompts: string[] = [];
		const built = await compactDreamingHistory(
			accessor,
			{
				async complete(input) {
					compactionPrompts.push(input.prompt);
					return { text: "Deferred the deployment review until an owner is confirmed.", usage: null };
				},
			},
			AGENT,
			AGENT,
		);
		expect(built).toBe(1);
		expect(compactionPrompts[0]).toContain("Who owns the review?");
		expect(compactionPrompts[0]).not.toContain("Purpose: maintain durable");

		let prompt = "";
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					prompt = input.prompt;
					return { summary: "Reviewed prior runbook" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"compact",
		);
		expect(
			prompt.startsWith(
				`${dreamingPassPrompt(
					DEFAULT_DREAMING_POLICIES.combined,
					"0+1|Deferred the deployment review until an owner is confirmed.",
					"none pending",
				)}\n\n<current_time>`,
			),
		).toBe(true);
	});

	it("offers the memory-head tools only to content passes", async () => {
		seedTranscript(db, "tool-list", "Juno owns the release notes.");
		const toolsFor = async (mode: "incremental" | "incremental-content") => {
			let names: string[] = [];
			await runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						names = input.tools.map((tool) => tool.name);
						if (mode === "incremental-content") {
							await invokeDreamingTool(input, "memory_head_read", { agentId: AGENT });
							await invokeDreamingTool(input, "memory_head_commit", {
								agentId: AGENT,
								entries: [],
							});
						}
						return { summary: "Listed tools" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				mode,
			);
			return names;
		};
		const incremental = await toolsFor("incremental");
		expect(incremental).not.toContain("memory_head_read");
		expect(incremental).not.toContain("memory_head_commit");
		expect(incremental).toContain("search_evidence");
		expect(await toolsFor("incremental-content")).toEqual(
			expect.arrayContaining(["memory_head_read", "memory_head_commit"]),
		);
	});

	it("sizes evidence pages from the Dreaming input budget", async () => {
		expect(dreamingEvidencePageChars(128_000)).toBe(32_000);
		expect(dreamingEvidencePageChars(8_000)).toBe(16_000);
		expect(dreamingEvidencePageChars(1_000_000)).toBe(250_000);
		for (const id of ["session-a", "session-b", "session-c"]) seedTranscript(db, id, id.repeat(1_200));
		let page: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					return { summary: "Read one page" };
				},
			},
			defaultCfg({ maxInputTokens: 128_000 }),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const items = page.items as Array<{ content: string; contentHasNext: boolean }>;
		expect(items.slice(0, 2).every((item) => item.contentHasNext === false)).toBe(true);
		expect(items.reduce((sum, item) => sum + item.content.length, 0)).toBeLessThanOrEqual(32_000);
		expect(page.hasMore).toBe(true);
	});

	it("keeps delivery ranges durable when a large evidence page exceeds the trace limit", async () => {
		seedTranscript(db, "large-source", 'The user said "keep going" on line\n'.repeat(15_000));
		const pages: Array<Record<string, unknown>> = [];
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					pages.push(await readAndReviewEvidence(input, { agentId: AGENT }));
					pages.push(await readAndReviewEvidence(input, { agentId: AGENT }));
					return { summary: "Read two large pages" };
				},
			},
			defaultCfg({ maxInputTokens: 800_000 }),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const offsets = pages.map((page) => (page.items as Array<{ contentOffset: number }>)[0]?.contentOffset);
		expect(offsets[0]).toBe(0);
		expect(offsets[1]).toBeGreaterThan(0);
		const trace = db
			.prepare("SELECT output_json AS output FROM dreaming_tool_calls WHERE tool_name = 'search_evidence' LIMIT 1")
			.get() as { output: string };
		expect(JSON.parse(trace.output)).toMatchObject({ truncated: true });
		const consumed = db
			.prepare("SELECT delivered_offset AS offset FROM dreaming_evidence_consumption WHERE source_id = ?")
			.get("large-source") as { offset: number } | null;
		expect(consumed?.offset ?? 0).toBeGreaterThan(offsets[1] ?? 0);
	});

	it("pages the delivery queue within a pass and records the full read offsets", async () => {
		seedTranscript(db, "queue-long", "a".repeat(40_000));
		seedTranscript(db, "queue-short", "b".repeat(1_200));
		const pages: Record<string, unknown>[] = [];
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					for (let call = 0; call < 5; call += 1) {
						pages.push(await readAndReviewEvidence(input, { agentId: AGENT }));
					}
					return { summary: "Drained the delivery queue" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const served = pages.map((page) =>
			(page.items as Array<Record<string, unknown>>).map((item) => `${String(item.id)}@${String(item.contentOffset)}`),
		);
		const flat = served.flat();
		expect(new Set(flat).size).toBe(flat.length);
		expect(flat.filter((entry) => entry.startsWith("queue-long@"))).toHaveLength(3);
		expect(flat.filter((entry) => entry.startsWith("queue-short@"))).toHaveLength(1);
		const lastNonEmpty = pages.findLastIndex((page) => (page.items as unknown[]).length > 0);
		expect(pages.slice(0, lastNonEmpty).every((page) => page.hasMore === true)).toBe(true);
		expect(pages[lastNonEmpty]?.hasMore).toBe(false);
		expect(pages.slice(lastNonEmpty + 1).every((page) => (page.items as unknown[]).length === 0)).toBe(true);
		const consumed = db
			.prepare(
				"SELECT source_id AS id, delivered_offset AS offset, source_length AS length FROM dreaming_evidence_consumption WHERE source_kind = 'transcript' ORDER BY source_id",
			)
			.all() as Array<{ id: string; offset: number; length: number }>;
		expect(consumed.map((row) => row.id)).toEqual(["queue-long", "queue-short"]);
		expect(consumed.every((row) => row.offset === row.length)).toBe(true);
	});

	it("advances the evidence cursor only through reviewed text (#2094)", async () => {
		for (const id of ["reviewed-one", "unreviewed-two", "unreviewed-three"]) {
			seedTranscript(db, id, `${id} records that the release owner is settled.`);
		}
		const runPass = (review: (input: DreamingAgentInput, page: Record<string, unknown>) => Promise<void>) =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
						await review(input, page);
						await invokeDreamingTool(input, "runbook_write", {
							summary: "## No-op\n- Stopped after one source.",
						});
						return { summary: "Stopped after one source" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
		const first = await runPass(async (input, page) => {
			const items = (page.items as Array<Record<string, unknown>>).filter(
				(item) => item.sourceRef === "transcript:reviewed-one",
			);
			expect(page.items).toHaveLength(3);
			await reviewDreamingEvidence(input, { items });
		});
		expect(first).toMatchObject({ applied: 0, failed: 0 });
		const cursors = db
			.prepare(
				`SELECT source_id AS id, delivered_offset AS offset, source_length AS length, cursor_basis AS basis
				 FROM dreaming_evidence_consumption ORDER BY source_id`,
			)
			.all() as Array<{ id: string; offset: number; length: number; basis: string }>;
		expect(cursors.map((row) => [row.id, row.offset === row.length, row.offset, row.basis])).toEqual([
			["reviewed-one", true, cursors[0]?.length, "review"],
			["unreviewed-three", false, 0, "review"],
			["unreviewed-two", false, 0, "review"],
		]);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);

		let redelivered: string[] = [];
		await runPass(async (_input, page) => {
			redelivered = (page.items as Array<{ sourceRef: string }>).map((item) => item.sourceRef).sort();
		});
		expect(redelivered).toEqual(["transcript:unreviewed-three", "transcript:unreviewed-two"]);
	});

	it("advances a quote-anchored acknowledgement to the end of the quote and resumes with overlap (#2094)", async () => {
		const sentences = Array.from({ length: 120 }, (_, index) => `Sentence ${index} names a settled fact.`).join(" ");
		seedTranscript(db, "anchored", sentences);
		const quote = "Sentence 60 names a settled fact.";
		let reviewedEnd = 0;
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					const item = (page.items as Array<{ sourceRef: string; content: string; contentOffset: number }>)[0];
					if (!item) throw new Error("Missing anchored excerpt");
					reviewedEnd = item.contentOffset + item.content.indexOf(quote) + quote.length;
					const review = await invokeDreamingTool(input, "review_evidence", {
						agentId: AGENT,
						items: [{ sourceRef: item.sourceRef, contentOffset: item.contentOffset, through: quote }],
					});
					expect(review).toMatchObject({ ok: true, items: [{ reviewedThrough: reviewedEnd }] });
					return { summary: "Reviewed through sentence 60" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const cursor = () =>
			db
				.prepare(
					"SELECT delivered_offset AS offset, stalled_passes AS stalled FROM dreaming_evidence_consumption WHERE source_id = ?",
				)
				.get("anchored") as { offset: number; stalled: number };
		expect(cursor()).toEqual({ offset: reviewedEnd, stalled: 0 });

		let resumed: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					resumed = (page.items as Array<Record<string, unknown>>)[0] ?? {};
					return { summary: "Read the resumed excerpt without reviewing it" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const offset = resumed.contentOffset as number;
		expect(offset).toBeLessThanOrEqual(reviewedEnd - 200);
		expect(offset).toBeGreaterThan(reviewedEnd - 400);
		expect(String(resumed.content).startsWith("Sentence ")).toBe(true);
		expect(resumed.reviewedChars).toBe(reviewedEnd - offset);
		expect(cursor()).toEqual({ offset: reviewedEnd, stalled: 1 });
	});

	it("rejects acknowledgements of text this pass and scope did not deliver (#2094)", async () => {
		const other = "review-other-scope";
		accessor.withWriteTx((tx) => {
			tx.prepare("INSERT OR IGNORE INTO agents (id, name, read_policy) VALUES (?, ?, 'isolated')").run(other, other);
		});
		seedTranscript(db, "own-source", "Iris owns the deploy checklist.");
		seedTranscript(db, "other-source", "Jove owns the incident rota.", undefined, other);
		const rejections: Array<Record<string, unknown>> = [];
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const own = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					await invokeDreamingTool(input, "search_evidence", { agentId: other });
					const item = (own.items as Array<{ sourceRef: string; contentOffset: number }>)[0];
					if (!item) throw new Error("Missing own excerpt");
					const valid = { sourceRef: item.sourceRef, contentOffset: item.contentOffset };
					for (const invalid of [
						{ sourceRef: item.sourceRef, contentOffset: item.contentOffset + 5 },
						{ sourceRef: "transcript:other-source", contentOffset: 0 },
						{ ...valid, through: "Iris owns the release calendar." },
					]) {
						rejections.push(
							await invokeDreamingTool(input, "review_evidence", { agentId: AGENT, items: [valid, invalid] }),
						);
					}
					return { summary: "Every acknowledgement was rejected" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT, other],
			"incremental",
		);
		expect(rejections.map((result) => [result.ok, result.code])).toEqual([
			[false, "EXCERPT_NOT_DELIVERED"],
			[false, "SCOPE_MISMATCH"],
			[false, "QUOTE_NOT_IN_EXCERPT"],
		]);
		expect(rejections[0]?.items).toEqual([expect.objectContaining({ index: 1, code: "EXCERPT_NOT_DELIVERED" })]);
		expect(
			db.prepare("SELECT COUNT(*) AS n FROM dreaming_evidence_consumption WHERE delivered_offset > 0").get(),
		).toEqual({ n: 0 });
	});

	it("rejects acknowledgements of an excerpt whose source changed after delivery (#2094)", async () => {
		seedTranscript(db, "edited-source", "Iris owns the deploy checklist.");
		let rejected: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					db.prepare("UPDATE session_transcripts SET content = ? WHERE session_key = ?").run(
						"Iris owns the release calendar.",
						"edited-source",
					);
					rejected = await invokeDreamingTool(input, "review_evidence", {
						agentId: AGENT,
						items: (page.items as Array<{ sourceRef: string; contentOffset: number }>).map((item) => ({
							sourceRef: item.sourceRef,
							contentOffset: item.contentOffset,
						})),
					});
					return { summary: "The source changed before review" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(rejected).toMatchObject({ ok: false, code: "SOURCE_CHANGED" });
		expect(
			db.prepare("SELECT COUNT(*) AS n FROM dreaming_evidence_consumption WHERE delivered_offset > 0").get(),
		).toEqual({ n: 0 });
	});

	it("floors the evidence cursor at a successfully cited quote (#2094)", async () => {
		seedTranscript(
			db,
			"cited-floor",
			"Aster is the durable release project. Later chatter covers the weekend weather.",
		);
		const quote = "Aster is the durable release project.";
		let floor = 0;
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					const item = (page.items as Array<{ content: string; contentOffset: number }>)[0];
					if (!item) throw new Error("Missing cited excerpt");
					floor = item.contentOffset + item.content.indexOf(quote) + quote.length;
					const filed = await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: [
							{
								operation: "create_entity",
								payload: { name: "Aster", type: "project" },
								reason: "The evidence names a durable project.",
								evidence: [{ source_ref: "transcript:cited-floor", quote }],
							},
						],
					});
					expect(filed.ok).toBe(true);
					return { summary: "Filed without acknowledging" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const row = db
			.prepare(
				"SELECT delivered_offset AS offset, source_length AS length FROM dreaming_evidence_consumption WHERE source_id = ?",
			)
			.get("cited-floor") as { offset: number; length: number };
		expect(row.offset).toBe(floor);
		expect(row.offset).toBeLessThan(row.length);
	});

	it("consumes a whitespace-only tail after reviewed text unless the source is deferred (#2094)", async () => {
		const quote = "Aster is the durable release project.";
		const capturedAt = "2026-08-11T00:00:00.000Z";
		seedArtifact(db, "daily/blank-tail.md", `${quote}\n\n  \n`, "sha-blank-tail", capturedAt);
		seedArtifact(db, "daily/deferred-blank-tail.md", `${quote}\n\n  \n`, "sha-deferred-blank-tail", capturedAt);
		const tails: string[] = [];
		const runPass = (run: (input: DreamingAgentInput, page: Record<string, unknown>) => Promise<void>) =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
						await run(input, page);
						return { summary: "Filed the cited quote" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
		await runPass(async (input, page) => {
			for (const item of page.items as Array<{ content: string }>) {
				tails.push(item.content.slice(item.content.indexOf(quote) + quote.length));
			}
			const filed = await invokeDreamingTool(input, "apply_ontology_ops", {
				agentId: AGENT,
				operations: ["daily/blank-tail.md", "daily/deferred-blank-tail.md"].map((path) => ({
					operation: "create_entity",
					payload: { name: "Aster", type: "project" },
					reason: "The evidence names a durable project.",
					evidence: [{ source_ref: `artifact:${path}`, quote }],
				})),
			});
			expect(filed.ok).toBe(true);
			await invokeDreamingTool(input, "runbook_write", {
				summary: "## Deferred\n- artifact:daily/deferred-blank-tail.md awaits a decision.",
				deferredEvidence: [{ agentId: AGENT, sourceRef: "artifact:daily/deferred-blank-tail.md" }],
			});
		});
		expect(tails).toHaveLength(2);
		for (const tail of tails) {
			expect(tail.length).toBeGreaterThan(0);
			expect(tail.trim()).toBe("");
		}
		const cursor = (id: string) =>
			db
				.prepare(
					"SELECT delivered_offset AS offset, source_length AS length FROM dreaming_evidence_consumption WHERE source_id = ?",
				)
				.get(id) as { offset: number; length: number } | null;
		const done = cursor("daily/blank-tail.md");
		expect(done?.offset).toBe(done?.length);
		expect(cursor("daily/deferred-blank-tail.md")?.offset ?? 0).toBe(0);

		let redelivered: string[] = [];
		await runPass(async (_input, page) => {
			redelivered = (page.items as Array<{ sourceRef: string }>).map((item) => item.sourceRef);
		});
		expect(redelivered).toEqual(["artifact:daily/deferred-blank-tail.md"]);
	});

	it("surfaces a stalled source and stops it leading the continuation queue (#2094)", async () => {
		const capturedAt = "2026-08-11T00:00:00.000Z";
		accessor.withWriteTx((tx) => {
			const insertPass = tx.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, ?, 'incremental', 'completed')",
			);
			const insertConsumption = tx.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at)
				 VALUES (?, 'transcript', ?, ?, '', ?, 2000, 10000, ?, ?)`,
			);
			for (const id of ["stuck-first", "waiting-second"]) {
				insertPass.run(`${id}-pass`, AGENT);
				seedTranscript(db, id, "x".repeat(10_000), capturedAt);
				insertConsumption.run(AGENT, id, capturedAt, capturedAt, `${id}-pass`, capturedAt);
			}
		});
		const readFirst = async (review = false): Promise<string> => {
			let ref = "";
			await runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
						ref = String((page.items as Array<{ sourceRef: string }>)[0]?.sourceRef);
						if (review) {
							const stuck = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
							await reviewDreamingEvidence(input, stuck);
						}
						return { summary: "Read one queued excerpt" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
			return ref;
		};
		const stalledAttention = () =>
			db
				.prepare(
					`SELECT details_json AS details, resolved_at AS resolvedAt FROM dreaming_attention
					 WHERE agent_id = ? AND kind = 'evidence_requeue' AND subject_ref = ?`,
				)
				.get(AGENT, "transcript:stuck-first") as { details: string; resolvedAt: string | null } | null;

		for (let pass = 0; pass < 2; pass += 1) expect(await readFirst()).toBe("transcript:stuck-first");
		expect(stalledAttention()).toBeNull();
		expect(await readFirst()).toBe("transcript:stuck-first");
		expect(stalledAttention()).toMatchObject({ resolvedAt: null });
		expect(JSON.parse(stalledAttention()?.details ?? "{}")).toMatchObject({
			reason: "evidence-stalled",
			reviewedChars: "2000",
			stalledPasses: "3",
		});
		expect(await readFirst()).toBe("transcript:waiting-second");

		expect(await readFirst(true)).toBe("transcript:waiting-second");
		expect(stalledAttention()?.resolvedAt).not.toBeNull();
		expect(
			db
				.prepare("SELECT stalled_passes AS stalled FROM dreaming_evidence_consumption WHERE source_id = ?")
				.get("stuck-first"),
		).toEqual({ stalled: 0 });
	}, 15_000);

	it("does not schedule passes for stall attention and resolves it on reviewed exclusion (#2094)", async () => {
		seedTranscript(db, "stalled-noise", "Weekend small talk with no durable fact.");
		const runPass = (run: (input: DreamingAgentInput) => Promise<void>) =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						await run(input);
						return { summary: "Read the queue" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
		for (let pass = 0; pass < DREAMING_EVIDENCE_STALL_PASSES; pass += 1) {
			await runPass(async (input) => {
				await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
			});
		}
		const stalled = () =>
			db
				.prepare(
					"SELECT resolved_at AS resolvedAt FROM dreaming_attention WHERE kind = 'evidence_requeue' AND subject_ref = ?",
				)
				.get("transcript:stalled-noise") as { resolvedAt: string | null } | null;
		expect(stalled()).toEqual({ resolvedAt: null });
		const cfg = defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: false });
		expect(
			await evaluateDreamingTrigger(accessor, cfg, AGENT, {
				kind: "indeterminate",
				tokenLowerBound: 0,
				hasBacklog: true,
				sourcesScanned: 1,
			}),
		).toEqual({ trigger: false });

		await runPass(async (input) => {
			await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
			await invokeDreamingTool(input, "runbook_write", {
				summary: "## No-op\n- transcript:stalled-noise is small talk.",
				reviewedExcludedEvidence: [
					{ agentId: AGENT, sourceRef: "transcript:stalled-noise", reason: "Small talk with no durable fact." },
				],
			});
		});
		expect(stalled()?.resolvedAt).toEqual(expect.any(String));
	});

	it("does not count deferred or withheld passes toward an evidence stall (#2094)", async () => {
		const capturedAt = "2026-08-11T00:00:00.000Z";
		seedTranscript(db, "suppressed-stall", "x".repeat(10_000), capturedAt);
		accessor.withWriteTx((tx) => {
			tx.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES ('suppressed-pass', ?, 'incremental', 'completed')",
			).run(AGENT);
			tx.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at, cursor_basis, stalled_passes)
				 VALUES (?, 'transcript', 'suppressed-stall', ?, '', ?, 2000, 10000, 'suppressed-pass', ?, 'review', ?)`,
			).run(AGENT, capturedAt, capturedAt, capturedAt, DREAMING_EVIDENCE_STALL_PASSES - 1);
		});
		const runPass = (run: (input: DreamingAgentInput) => Promise<void>) =>
			runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
						expect((page.items as Array<{ sourceRef: string }>)[0]?.sourceRef).toBe("transcript:suppressed-stall");
						await run(input);
						return { summary: "Read the stalled continuation" };
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			);
		const cursor = () =>
			db
				.prepare(
					"SELECT delivered_offset AS offset, stalled_passes AS stalled FROM dreaming_evidence_consumption WHERE source_id = ?",
				)
				.get("suppressed-stall");
		const stalledAttention = () =>
			db
				.prepare("SELECT COUNT(*) AS n FROM dreaming_attention WHERE kind = 'evidence_requeue' AND subject_ref = ?")
				.get("transcript:suppressed-stall");
		const unchanged = { offset: 2000, stalled: DREAMING_EVIDENCE_STALL_PASSES - 1 };

		await runPass(async (input) => {
			await invokeDreamingTool(input, "runbook_write", {
				summary: "## Deferred\n- transcript:suppressed-stall awaits a decision.",
				deferredEvidence: [{ agentId: AGENT, sourceRef: "transcript:suppressed-stall" }],
			});
		});
		expect(cursor()).toEqual(unchanged);

		await runPass(async (input) => {
			const apply = await invokeDreamingTool(input, "apply_ontology_ops", {
				agentId: AGENT,
				operations: "invalid array",
			});
			expect(apply.ok).toBe(false);
		});
		expect(cursor()).toEqual(unchanged);
		expect(stalledAttention()).toEqual({ n: 0 });

		await runPass(async () => {});
		expect(cursor()).toEqual({ offset: 2000, stalled: DREAMING_EVIDENCE_STALL_PASSES });
		expect(stalledAttention()).toEqual({ n: 1 });
	});

	it("serves fresh sources before a stalled continuation (#2094)", async () => {
		const capturedAt = "2026-08-11T00:00:00.000Z";
		seedTranscript(db, "stalled-continuation", "x".repeat(10_000), capturedAt);
		seedTranscript(db, "fresh-source", "Fresh evidence names a settled owner.", "2026-08-10T00:00:00.000Z");
		accessor.withWriteTx((tx) => {
			tx.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES ('stalled-pass', ?, 'incremental', 'completed')",
			).run(AGENT);
			tx.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at, cursor_basis, stalled_passes)
				 VALUES (?, 'transcript', 'stalled-continuation', ?, '', ?, 2000, 10000, 'stalled-pass', ?, 'review', 3)`,
			).run(AGENT, capturedAt, capturedAt, capturedAt);
		});
		const pages: Array<Record<string, unknown>> = [];
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					pages.push(await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 }));
					pages.push(await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 }));
					return { summary: "Read two queue pages" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		const [first, second] = pages.map((page) => (page.items as Array<Record<string, unknown>>)[0]);
		expect(first?.sourceRef).toBe("transcript:fresh-source");
		expect(pages[0]?.hasMore).toBe(true);
		expect(second?.sourceRef).toBe("transcript:stalled-continuation");
		expect(second?.reviewedChars).toBe(2000 - Number(second?.contentOffset));
	});

	it("resolves imported-source attention only after every member transcript is reviewed (#2094)", async () => {
		const importId = "import:batch-2094";
		const insertTranscript = db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, content, agent_id, created_at, updated_at, completed_at, source_id, content_hash)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		const capturedAt = "2026-10-08 00:00:00";
		insertTranscript.run(
			"imported-a",
			"Kira owns the import pipeline.",
			AGENT,
			capturedAt,
			capturedAt,
			capturedAt,
			importId,
			"hash-a",
		);
		insertTranscript.run(
			"imported-b",
			"Weekend small talk.",
			AGENT,
			capturedAt,
			capturedAt,
			capturedAt,
			importId,
			"hash-b",
		);
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "evidence_requeue",
				subjectRef: `source:${importId}`,
				details: { sourceId: importId, reason: "transcript-import-committed" },
				priority: 50,
			});
		});
		const importAttention = () =>
			db
				.prepare(
					"SELECT resolved_at AS resolvedAt, resolved_by_pass_id AS passId FROM dreaming_attention WHERE subject_ref = ?",
				)
				.get(`source:${importId}`) as { resolvedAt: string | null; passId: string | null };

		let prompt = "";
		let listed: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					prompt = input.prompt;
					listed = await invokeDreamingTool(input, "attention_list", { agentId: AGENT, kind: "evidence_requeue" });
					const page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					await reviewDreamingEvidence(input, {
						items: (page.items as Array<Record<string, unknown>>).filter(
							(item) => item.sourceRef === "transcript:imported-a",
						),
					});
					return { summary: "Reviewed one imported conversation" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(prompt).not.toContain(`source:${importId}`);
		expect(listed).toMatchObject({ ok: true, items: [] });
		expect(importAttention().resolvedAt).toBeNull();

		const second = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					await invokeDreamingTool(input, "runbook_write", {
						summary: "## No-op\n- transcript:imported-b is small talk.",
						reviewedExcludedEvidence: [
							{ agentId: AGENT, sourceRef: "transcript:imported-b", reason: "Small talk with no durable fact." },
						],
					});
					return { summary: "Excluded the other imported conversation" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(importAttention()).toEqual({ resolvedAt: expect.any(String), passId: second.passId });
	});

	it("schedules a pass for an import nudge only until a pass starts after it (#2094)", async () => {
		const importId = "import:trigger-2094";
		const capturedAt = "2026-10-08 00:00:00";
		db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, content, agent_id, created_at, updated_at, completed_at, source_id, content_hash)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			"imported-pending",
			"Kira owns the import pipeline.",
			AGENT,
			capturedAt,
			capturedAt,
			capturedAt,
			importId,
			"hash",
		);
		const raise = async (): Promise<void> => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			await accessor.withWriteTxAsync((tx) => importedSourceAttentionUpsert(tx, AGENT, importId));
			await new Promise((resolve) => setTimeout(resolve, 5));
		};
		const cfg = defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: false });
		const evaluate = () =>
			evaluateDreamingTrigger(accessor, cfg, AGENT, {
				kind: "indeterminate",
				tokenLowerBound: 0,
				hasBacklog: false,
				sourcesScanned: 1,
			});
		const pending = () =>
			db
				.prepare("SELECT resolved_at AS resolvedAt FROM dreaming_attention WHERE subject_ref = ?")
				.get(`source:${importId}`);

		await raise();
		expect(await evaluate()).toEqual({ trigger: true, reason: "attention" });

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					return { summary: "Read the import without reviewing it" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(pending()).toEqual({ resolvedAt: null });
		expect(await evaluate()).toEqual({ trigger: false });

		await raise();
		expect(await evaluate()).toEqual({ trigger: true, reason: "attention" });
	});

	it("does not let a hygiene pass mark an import nudge as seen (#2094)", async () => {
		const importId = "import:hygiene-2094";
		await accessor.withWriteTxAsync((tx) => importedSourceAttentionUpsert(tx, AGENT, importId));
		await new Promise((resolve) => setTimeout(resolve, 5));
		db.prepare(
			"INSERT INTO dreaming_passes (id, agent_id, mode, status, started_at) VALUES ('hygiene-after-nudge', ?, 'incremental-hygiene', 'completed', ?)",
		).run(AGENT, new Date().toISOString());
		const cfg = defaultCfg({ tokenThreshold: 100_000, backfillOnFirstRun: false });
		expect(
			await evaluateDreamingTrigger(accessor, cfg, AGENT, {
				kind: "indeterminate",
				tokenLowerBound: 0,
				hasBacklog: false,
				sourcesScanned: 1,
			}),
		).toEqual({ trigger: true, reason: "attention" });
	});

	it("keeps fully reviewed imported transcripts out of the delivery queue (#2094)", async () => {
		const insertImported = db.prepare(
			`INSERT INTO session_transcripts
			 (session_key, content, agent_id, created_at, updated_at, completed_at, source_id, content_hash)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		const seedImported = (sessionKey: string, capturedAt: string): void => {
			insertImported.run(
				sessionKey,
				`${sessionKey} owns one durable fact.`,
				AGENT,
				capturedAt,
				capturedAt,
				capturedAt,
				"import:queue-2094",
				`hash-${sessionKey}`,
			);
		};
		for (let index = 0; index < 52; index += 1)
			seedImported(`reviewed-${String(index).padStart(2, "0")}`, `2026-10-08 01:${String(index).padStart(2, "0")}:00`);
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					for (let page = 0; page < 10; page += 1) {
						const result = await readAndReviewEvidence(input, { agentId: AGENT });
						if (result.hasMore !== true) break;
					}
					return { summary: "Reviewed every imported conversation" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(
			db
				.prepare(
					"SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE delivered_offset >= source_length AND source_entry_id = ?",
				)
				.get("import:queue-2094"),
		).toEqual({ count: 52 });

		seedImported("older-unreviewed", "2026-10-08 00:00:00");
		let page: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					return { summary: "Read the next page" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect((page.items as Array<Record<string, unknown>>).map((item) => item.sourceRef)).toEqual([
			"transcript:older-unreviewed",
		]);
		expect(page.hasMore).toBe(false);
	});

	describe("imported-source attention drain checks (#2094)", () => {
		const capturedAt = "2026-10-08 00:00:00";
		const seedImported = (sourceId: string, sessionKey: string, content: string): void => {
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, agent_id, created_at, updated_at, completed_at, source_id, content_hash)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(sessionKey, content, AGENT, capturedAt, capturedAt, capturedAt, sourceId, `hash-${sessionKey}`);
		};
		const recordConsumption = (sourceId: string, sessionKey: string, offset: number, length: number): void => {
			db.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at)
				 VALUES (?, 'transcript', ?, ?, ?, ?, ?, ?, 'seed-pass', ?)`,
			).run(AGENT, sessionKey, capturedAt, sourceId, `hash-${sessionKey}`, offset, length, capturedAt);
		};
		const raise = (sourceId: string, createdAt: string): void => {
			db.prepare(
				`INSERT INTO dreaming_attention (id, agent_id, kind, subject_ref, details_json, priority, created_at)
				 VALUES (?, ?, 'evidence_requeue', ?, ?, 50, ?)`,
			).run(
				`attention-${sourceId}`,
				AGENT,
				`source:${sourceId}`,
				JSON.stringify({ sourceId, reason: "transcript-import-committed" }),
				createdAt,
			);
		};
		const resolvedAt = (sourceId: string): string | null =>
			(
				db
					.prepare("SELECT resolved_at AS resolvedAt FROM dreaming_attention WHERE subject_ref = ?")
					.get(`source:${sourceId}`) as { resolvedAt: string | null }
			).resolvedAt;
		const finalize = async (passId: string): Promise<number> =>
			await accessor.withWriteTxAsync((tx) => {
				tx.prepare("INSERT INTO dreaming_passes(id,agent_id,mode,status) VALUES(?, ?, 'incremental', 'running')").run(
					passId,
					AGENT,
				);
				return resolveImportedSourceAttentionInTx(tx, passId, [AGENT]);
			});

		it("stops at the first unconsumed member instead of rendering the whole source", () => {
			for (let index = 0; index < 40; index += 1) {
				seedImported("import:wide", `wide-${String(index).padStart(2, "0")}`, "Kira owns the import pipeline.");
			}
			const read = db as unknown as ReadDb;
			expect(probeSourceEvidenceDrain(read, AGENT, "import:wide", { maxRenders: Number.POSITIVE_INFINITY })).toEqual({
				status: "pending",
				resumeAfter: null,
				rendered: 1,
			});

			recordConsumption("import:wide", "wide-39", 5, 30);
			expect(probeSourceEvidenceDrain(read, AGENT, "import:wide", { maxRenders: Number.POSITIVE_INFINITY })).toEqual({
				status: "pending",
				resumeAfter: null,
				rendered: 0,
			});
		});

		it("resolves drained rows queued behind sources that still have evidence", async () => {
			const busy = Array.from(
				{ length: IMPORTED_SOURCE_ATTENTION_ROWS_PER_SCOPE },
				(_, index) => `import:busy-${index}`,
			);
			busy.forEach((sourceId, index) => {
				seedImported(sourceId, `${sourceId}-a`, "Kira owns the import pipeline.");
				recordConsumption(sourceId, `${sourceId}-a`, 5, 30);
				raise(sourceId, `2026-10-08 00:00:${String(index).padStart(2, "0")}`);
			});
			seedImported("import:drained", "drained-a", "Kira owns the import pipeline.");
			recordConsumption("import:drained", "drained-a", 30, 30);
			raise("import:drained", "2026-10-08 00:01:00");

			expect(await finalize("pass-1")).toBe(0);
			expect(resolvedAt("import:drained")).toBeNull();
			expect(await finalize("pass-2")).toBe(1);
			expect(resolvedAt("import:drained")).not.toBeNull();
			expect(busy.every((sourceId) => resolvedAt(sourceId) === null)).toBe(true);
		});

		it("bounds renders per finalization and resumes where the last one stopped", async () => {
			const members = IMPORTED_SOURCE_ATTENTION_RENDER_BUDGET * 3 + 2;
			for (let index = 0; index < members; index += 1) {
				seedImported("import:blank", `blank-${String(index).padStart(2, "0")}`, "   ");
			}
			raise("import:blank", capturedAt);
			const resumeAfter = (): unknown =>
				JSON.parse(
					(
						db
							.prepare("SELECT details_json AS details FROM dreaming_attention WHERE subject_ref = ?")
							.get("source:import:blank") as { details: string }
					).details,
				).drainResumeAfter;

			expect(await finalize("pass-1")).toBe(0);
			expect(resumeAfter()).toBe(
				`transcript:blank-${String(IMPORTED_SOURCE_ATTENTION_RENDER_BUDGET - 1).padStart(2, "0")}`,
			);
			expect(await finalize("pass-2")).toBe(0);
			expect(await finalize("pass-3")).toBe(0);
			expect(resolvedAt("import:blank")).toBeNull();
			expect(await finalize("pass-4")).toBe(1);
			expect(resolvedAt("import:blank")).not.toBeNull();
		});
	});

	it("closes new evidence delivery halfway through the pass timeout", async () => {
		seedTranscript(db, "late-source", "Ines maintains the on-call rota.");
		let page: Record<string, unknown> = {};
		let reread: Record<string, unknown> = {};
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await new Promise((resolve) => setTimeout(resolve, 60));
					page = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					reread = await invokeDreamingTool(input, "search_evidence", {
						agentId: AGENT,
						sourceRef: "transcript:late-source",
						offset: 0,
					});
					return { summary: "Delivery closed before reading" };
				},
			},
			defaultCfg({ timeout: 100 }),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result.failed).toBe(0);
		expect(page).toMatchObject({ ok: true, items: [], hasMore: false, deliveryClosed: true });
		expect((reread.items as unknown[]).length).toBe(1);
	});

	it("closes delivery early when the agent's page turnaround leaves no time to finish", async () => {
		seedTranscript(db, "slow-a", "Ines maintains the on-call rota.");
		seedTranscript(db, "slow-b", "Briar owns the release process.");
		let first: Record<string, unknown> = {};
		let second: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					first = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					await new Promise((resolve) => setTimeout(resolve, 700));
					second = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					return { summary: "Slow pass" };
				},
			},
			defaultCfg({ timeout: 2_000 }),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect((first.items as unknown[]).length).toBe(1);
		expect(second).toMatchObject({ ok: true, items: [], hasMore: false, deliveryClosed: true });
	});

	it("keeps delivering while the agent turns pages around quickly", async () => {
		seedTranscript(db, "fast-a", "Ines maintains the on-call rota.");
		seedTranscript(db, "fast-b", "Briar owns the release process.");
		let second: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					await new Promise((resolve) => setTimeout(resolve, 50));
					second = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					return { summary: "Fast pass" };
				},
			},
			defaultCfg({ timeout: 2_000 }),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect((second.items as unknown[]).length).toBe(1);
		expect(second.deliveryClosed).toBeUndefined();
	});

	it("closes delivery once a pass has been delivered its token budget, even for one large scope", async () => {
		seedTranscript(db, "big-a", "Ines maintains the on-call rota. ".repeat(40));
		seedTranscript(db, "big-b", "Briar owns the release process. ".repeat(40));
		let first: Record<string, unknown> = {};
		let second: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					first = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					second = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					return { summary: "Budgeted pass" };
				},
			},
			defaultCfg({ timeout: 300_000, maxPassTokens: 100 }),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect((first.items as unknown[]).length).toBe(1);
		expect(second).toMatchObject({ ok: true, items: [], hasMore: false, deliveryClosed: true });
	});

	it("keeps delivering while the delivered evidence stays under the pass token budget", async () => {
		seedTranscript(db, "small-a", "Ines maintains the on-call rota.");
		seedTranscript(db, "small-b", "Briar owns the release process.");
		let second: Record<string, unknown> = {};
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					second = await invokeDreamingTool(input, "search_evidence", { agentId: AGENT, limit: 1 });
					return { summary: "Small pass" };
				},
			},
			defaultCfg({ timeout: 300_000, maxPassTokens: 200_000 }),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect((second.items as unknown[]).length).toBe(1);
		expect(second.deliveryClosed).toBeUndefined();
	});

	it("withholds only the sources a failed operation cited", async () => {
		seedTranscript(db, "cited-source", "Briar owns the release process.");
		seedTranscript(db, "uncited-source", "Corin owns the staging cluster.");
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await readAndReviewEvidence(input, { agentId: AGENT });
					await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: [
							{
								operation: "create_entity",
								payload: { name: "Briar", entity_type: "person" },
								evidence: [{ quote: "This quote is not in the transcript.", source_ref: "transcript:cited-source" }],
							},
						],
					});
					return { summary: "One rejected write" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result.failed).toBeGreaterThan(0);
		const consumed = (
			db
				.prepare(
					"SELECT source_id AS id FROM dreaming_evidence_consumption WHERE source_kind = 'transcript' AND delivered_offset > 0",
				)
				.all() as Array<{
				id: string;
			}>
		).map((row) => row.id);
		expect(consumed).toEqual(["uncited-source"]);
	});

	it("withholds delivered evidence when a failed write's operations cannot be parsed", async () => {
		seedTranscript(db, "schema-rejected", "Fenna owns the release calendar.");
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await readAndReviewEvidence(input, { agentId: AGENT });
					const apply = await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: "invalid array",
					});
					expect(apply.ok).toBe(false);
					return { summary: "Schema-rejected write" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result).toMatchObject({ applied: 0, failed: 1 });
		expect(
			db
				.prepare(
					"SELECT COUNT(*) AS n FROM dreaming_evidence_consumption WHERE source_id = 'schema-rejected' AND delivered_offset > 0",
				)
				.get(),
		).toEqual({ n: 0 });
	});

	it("withholds every agent in the pass when a write trace cannot be read", async () => {
		const other = "dreaming-unreadable-trace";
		accessor.withWriteTx((tx) => {
			tx.prepare("INSERT OR IGNORE INTO agents (id, name, read_policy) VALUES (?, ?, 'isolated')").run(other, other);
		});
		seedTranscript(db, "trace-a", "Gale runs the payments service.");
		seedTranscript(db, "trace-b", "Hale runs the ledger service.", undefined, other);
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await readAndReviewEvidence(input, { agentId: AGENT });
					await readAndReviewEvidence(input, { agentId: other });
					accessor.withWriteTx((tx) => {
						tx.prepare(
							`INSERT INTO dreaming_tool_calls
							 (id, agent_id, pass_id, sequence, tool_name, input_json, output_json, success, latency_ms)
							 VALUES ('unreadable-call', ?, ?, 999, 'apply_ontology_ops', '{not json', '{"ok":false}', 0, 1)`,
						).run(AGENT, input.passId);
					});
					return { summary: "A write whose trace cannot be read" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT, other],
			"incremental",
		);
		expect(
			db.prepare("SELECT COUNT(*) AS n FROM dreaming_evidence_consumption WHERE delivered_offset > 0").get(),
		).toEqual({ n: 0 });
	});

	it("keeps progress for sources a pass filed when an uncited write fails in the same agent", async () => {
		seedTranscript(db, "filed-source", "Aster is the durable release project.");
		seedTranscript(db, "unfiled-source", "Weather small talk about the weekend.");
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await readAndReviewEvidence(input, { agentId: AGENT });
					const filed = await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: [
							{
								operation: "create_entity",
								payload: { name: "Aster", type: "project" },
								reason: "The evidence names a durable project.",
								evidence: [
									{
										source_ref: "transcript:filed-source",
										quote: "Aster is the durable release project.",
									},
								],
							},
						],
					});
					expect(filed.ok).toBe(true);
					await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: [{ operation: "not_an_ontology_operation", payload: {} }],
					});
					return { summary: "One filed write and one uncited rejection" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result.failed).toBeGreaterThan(0);
		const consumed = (
			db
				.prepare(
					"SELECT source_id AS id FROM dreaming_evidence_consumption WHERE source_kind = 'transcript' AND delivered_offset > 0",
				)
				.all() as Array<{
				id: string;
			}>
		).map((row) => row.id);
		expect(consumed).toEqual(["filed-source"]);
	});

	it("records a source whose failed citation a retry filed with the same quote", async () => {
		seedTranscript(db, "retried-source", "Aster is the durable release project.");
		seedTranscript(db, "typo-source", "The user wants more examples for each crteirion.");
		const aster = {
			operation: "create_entity",
			payload: { name: "Aster", type: "project" },
			reason: "The evidence names a durable project.",
			evidence: [{ source_ref: "transcript:retried-source", quote: "Aster is the durable release project." }],
		};
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await readAndReviewEvidence(input, { agentId: AGENT });
					const rejected = await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: [
							aster,
							{
								operation: "create_entity",
								payload: { name: "Example rubric", type: "project" },
								reason: "The user asked for rubric examples.",
								evidence: [{ source_ref: "transcript:typo-source", quote: "more examples for each criterion" }],
							},
						],
					});
					expect(rejected.ok).toBe(false);
					const retried = await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: [aster],
					});
					expect(retried.ok).toBe(true);
					return { summary: "Retried the valid write" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result.failed).toBeGreaterThan(0);
		const consumed = (
			db
				.prepare(
					"SELECT source_id AS id FROM dreaming_evidence_consumption WHERE source_kind = 'transcript' AND delivered_offset > 0",
				)
				.all() as Array<{
				id: string;
			}>
		).map((row) => row.id);
		expect(consumed).toEqual(["retried-source"]);
	});

	it("does not withhold evidence when only a hygiene operation fails", async () => {
		seedTranscript(db, "read-source", "Aster is the durable release project.");
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await invokeDreamingTool(input, "search_evidence", { agentId: AGENT });
					const merge = await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: AGENT,
						operations: [
							{
								operation: "merge_entities",
								payload: { targets: ["entity-a", "entity-b"], survivor: "entity-a" },
								provenance: "attention:00000000-0000-4000-8000-000000000000",
							},
						],
					});
					expect(merge.ok).toBe(false);
					return { summary: "Read one page; a hygiene merge was rejected" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result.failed).toBeGreaterThan(0);
		const consumed = (
			db
				.prepare("SELECT source_id AS id FROM dreaming_evidence_consumption WHERE source_kind = 'transcript'")
				.all() as Array<{
				id: string;
			}>
		).map((row) => row.id);
		expect(consumed).toEqual(["read-source"]);
	});

	it("withholds an uncited failure's agent without discarding other agents' progress", async () => {
		const other = "dreaming-other-scope";
		accessor.withWriteTx((tx) => {
			tx.prepare("INSERT OR IGNORE INTO agents (id, name, read_policy) VALUES (?, ?, 'isolated')").run(other, other);
		});
		seedTranscript(db, "scope-a-source", "Delta runs the billing service.");
		seedTranscript(db, "scope-b-source", "Echo runs the search service.", undefined, other);
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await readAndReviewEvidence(input, { agentId: AGENT });
					await readAndReviewEvidence(input, { agentId: other });
					await invokeDreamingTool(input, "apply_ontology_ops", {
						agentId: other,
						operations: [{ operation: "not_an_ontology_operation", payload: {} }],
					});
					return { summary: "One uncited rejected write in the second scope" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT, other],
			"incremental",
		);
		expect(result.failed).toBeGreaterThan(0);
		const consumed = db
			.prepare(
				"SELECT agent_id AS agentId, source_id AS id FROM dreaming_evidence_consumption WHERE source_kind = 'transcript' AND delivered_offset > 0",
			)
			.all();
		expect(consumed).toEqual([{ agentId: AGENT, id: "scope-a-source" }]);
	});

	it("reports a rejected unsupported operation as a failed mutation", async () => {
		const evidence = "Briar owns the release process.";
		seedSummary(db, "rejected-summary", evidence, 8);
		const result = await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					const apply = input.tools.find((tool) => tool.name === "apply_ontology_ops");
					if (!search || !apply) throw new Error("Missing Dreaming delivery tools");
					await readAndReviewEvidence(input, { agentId: AGENT });
					await apply.execute(
						"call",
						{
							operations: [
								{
									operation: "not_an_ontology_operation",
									payload: {},
								},
							],
						},
						undefined,
						undefined,
						{} as never,
					);
					return { summary: "Rejected unsupported operation" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(result).toMatchObject({ applied: 0, failed: 1 });
		expect(
			(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE source_id = ? AND delivered_offset > 0",
					)
					.get("rejected-summary") as {
					count: number;
				}
			).count,
		).toBe(0);
	});

	it("records sequential empty, attributed, and failed passes without dropping a token-worker response (#1766)", async () => {
		const telemetry = captureTelemetry();
		setActiveTelemetry(telemetry.collector);
		const empty = await runDreamingAgentPass(
			accessor,
			{
				async run() {
					throw new Error("agent should not be invoked for an empty pass");
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(empty.summary).toBe("No new episodic evidence or semantic attention to process");
		expect(empty.applied).toBe(0);
		expect(telemetry.events).toContainEqual(
			expect.objectContaining({
				event: "dreaming.pass",
				properties: expect.objectContaining({ outcome: "no-op", outcomeCode: "no_work" }),
			}),
		);

		seedTranscript(db, "attributed", "Evidence for an attributed pass.", new Date(Date.now() + 60_000).toISOString());
		await runDreamingAgentPass(
			accessor,
			{
				async run() {
					return {
						summary: "Attributed pass",
						attribution: { executor: "ollama", provider: "ollama", model: "gemma4", locality: "local" },
					};
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental",
		);
		expect(telemetry.events).toContainEqual(
			expect.objectContaining({
				event: "dreaming.pass",
				properties: expect.objectContaining({
					outcome: "no-op",
					provider: "ollama",
					model: "gemma4",
				}),
			}),
		);
		seedTranscript(db, "failure", "Evidence that reaches the agent.", new Date(Date.now() + 60_000).toISOString());
		await expect(
			runDreamingAgentPass(
				accessor,
				{
					async run() {
						throw new Error("agent timeout");
					},
				},
				defaultCfg(),
				"/tmp",
				AGENT,
				[AGENT],
				"incremental",
			),
		).rejects.toThrow("agent timeout");
		expect((await getDreamingPasses(accessor, AGENT)).find((pass) => pass.status === "failed")?.error).toBe(
			"agent timeout",
		);
		expect(telemetry.events).toContainEqual(
			expect.objectContaining({
				event: "dreaming.pass",
				properties: expect.objectContaining({ outcome: "failed", outcomeCode: "timeout" }),
			}),
		);
	});

	it("selects the focused runbook, alternating when both kinds of work are pending (#1098)", () => {
		expect(selectDreamingPassMode(null, true, true)).toBe("incremental-hygiene");
		expect(selectDreamingPassMode("hygiene", true, true)).toBe("incremental-content");
		expect(selectDreamingPassMode("content", true, true)).toBe("incremental-hygiene");
		expect(selectDreamingPassMode("content", true, false)).toBe("incremental-hygiene");
		expect(selectDreamingPassMode("hygiene", false, true)).toBe("incremental-content");
		expect(selectDreamingPassMode(null, false, false, true)).toBe("incremental-content");
		expect(selectDreamingPassMode(null, true, false, true)).toBe("incremental-hygiene");
		expect(selectDreamingPassMode("hygiene", true, false, true)).toBe("incremental-content");
	});

	it("early-exits each focused pass mode on its own empty work (#1098)", () => {
		expect(dreamingEarlyExitSummary("incremental-hygiene", false, false)).toBe("No hygiene attention to process");
		expect(dreamingEarlyExitSummary("incremental-hygiene", true, true)).toBeNull();
		expect(dreamingEarlyExitSummary("incremental-content", true, false)).toBe("No new episodic evidence to process");
		expect(dreamingEarlyExitSummary("incremental-content", false, false, true)).toBeNull();
		expect(dreamingEarlyExitSummary("incremental-content", false, true)).toBeNull();
		expect(dreamingEarlyExitSummary("incremental", false, false)).toBe(
			"No new episodic evidence or semantic attention to process",
		);
		expect(dreamingEarlyExitSummary("incremental", false, false, true)).toBeNull();
		expect(dreamingEarlyExitSummary("incremental", true, false)).toBeNull();
		expect(dreamingEarlyExitSummary("compact", false, false)).toBeNull();
	});

	it("uses the mode-specific runbook prompt for focused passes (#1098)", async () => {
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "hygiene",
				subjectRef: "entity:legacy-husk",
			});
		});
		let hygienePrompt = "";
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					hygienePrompt = input.prompt;
					return { summary: "Archived flagged husks" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-hygiene",
		);
		expect(hygienePrompt.startsWith(`${DEFAULT_DREAMING_POLICIES.hygiene}\n\n<pass_history>`)).toBe(true);
		expect(hygienePrompt).toContain('{"scope":"default","kind":"hygiene","more":false');
		expect(hygienePrompt).toContain('"subjectRef":"entity:legacy-husk"');
		expect(hygienePrompt).not.toContain("find new evidence since the cutoff");

		seedSummary(db, "content-prompt", "New evidence for the content runbook.", 8);
		let contentPrompt = "";
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					contentPrompt = input.prompt;
					await commitDreamingTestHead(input, {
						sourceRef: "summary:content-prompt",
						text: "New evidence for the content runbook.",
					});
					return { summary: "Extracted claims" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect(
			contentPrompt.startsWith(
				`${dreamingPassPrompt(DEFAULT_DREAMING_POLICIES.content, "(no earlier passes)", "none pending")}\n\n<current_time>`,
			),
		).toBe(true);
		expect(contentPrompt).not.toContain("Work the pending hygiene records listed in <pending_attention>");
		expect(contentPrompt).toContain("kind=surprisal");
		expect(contentPrompt).toContain("never cite attention:<id>");
	});

	it("runs each pass type under its configured policy instead of the default", async () => {
		const policies = {
			hygiene: "Custom hygiene policy.\n",
			content: "Custom content policy.\n",
			combined: "Custom combined policy.\n",
		};
		const cfg = defaultCfg({ policies });
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "hygiene",
				subjectRef: "entity:policy-husk",
			});
		});
		seedSummary(db, "policy-evidence", "Evidence for the configured content policy.", 8);
		const prompts = new Map<string, string>();
		for (const mode of ["incremental-hygiene", "incremental-content", "compact"] as const) {
			await runDreamingAgentPass(
				accessor,
				{
					async run(input) {
						prompts.set(mode, input.prompt);
						if (mode === "incremental-content") {
							await commitDreamingTestHead(input, {
								sourceRef: "summary:policy-evidence",
								text: "Evidence for the configured content policy.",
							});
						}
						return { summary: "Ran under the configured policy" };
					},
				},
				cfg,
				"/tmp",
				AGENT,
				[AGENT],
				mode,
			);
		}

		expect(prompts.get("incremental-hygiene")?.startsWith(`${policies.hygiene}\n\n<pass_history>`)).toBe(true);
		expect(prompts.get("incremental-content")?.startsWith(`${policies.content}\n\n<pass_history>`)).toBe(true);
		expect(prompts.get("compact")?.startsWith(`${policies.combined}\n\n<pass_history>`)).toBe(true);
		for (const prompt of prompts.values()) {
			expect(prompt).not.toContain("You are a bounded Signet maintenance agent");
			expect(prompt).toContain("<pending_attention>");
			expect(prompt).toContain("<current_time>");
		}
	});

	it("records the policy each pass ran under", async () => {
		const combined = "Custom combined policy.\n";
		const run = async (cfg: DreamingConfig, mode: "compact" | "incremental-hygiene") =>
			(
				await runDreamingAgentPass(
					accessor,
					{
						async run() {
							return { summary: "Recorded" };
						},
					},
					cfg,
					"/tmp",
					AGENT,
					[AGENT],
					mode,
				)
			).passId;
		const first = await run(defaultCfg({ policies: { ...DEFAULT_DREAMING_POLICIES, combined } }), "compact");
		const second = await run(defaultCfg({ policies: { ...DEFAULT_DREAMING_POLICIES, combined } }), "compact");
		const hygiene = await run(defaultCfg(), "incremental-hygiene");

		const passes = new Map((await getDreamingPasses(accessor, AGENT, 10)).map((pass) => [pass.id, pass]));
		expect(passes.get(first)?.policySource).toBe("custom");
		expect(passes.get(second)?.policyHash).toBe(passes.get(first)?.policyHash ?? "");
		expect(passes.get(hygiene)?.policySource).toBe("default");
		expect(passes.get(hygiene)?.policyHash).not.toBe(passes.get(first)?.policyHash ?? "");
		expect(db.prepare("SELECT COUNT(*) AS count FROM dreaming_policies").get()).toEqual({ count: 2 });

		expect(await getDreamingPassPolicy(accessor, AGENT, first)).toEqual({
			policy: { hash: passes.get(first)?.policyHash ?? "", source: "custom", text: combined },
		});
		expect((await getDreamingPassPolicy(accessor, AGENT, hygiene))?.policy?.text).toBe(
			DEFAULT_DREAMING_POLICIES.hygiene,
		);
		expect(await getDreamingPassPolicy(accessor, "other-agent", first)).toBeNull();
		expect(await getDreamingPassPolicy(accessor, AGENT, "missing")).toBeNull();
		db.prepare(
			"INSERT INTO dreaming_passes (id, agent_id, mode, status, started_at, created_at) VALUES ('legacy', ?, 'compact', 'completed', 'now', 'now')",
		).run(AGENT);
		expect(await getDreamingPassPolicy(accessor, AGENT, "legacy")).toEqual({ policy: null });
	});

	it("does not advance the evidence cursor for a surprisal-only content pass", async () => {
		const cursor = JSON.stringify({
			capturedAt: "2026-01-01T00:00:00.000Z",
			kind: "transcript",
			id: "already-surfaced",
		});
		accessor.withWriteTx((tx) => {
			tx.prepare(
				`INSERT INTO dreaming_state (agent_id, last_pass_at, evidence_cursor, consecutive_failures, last_failure_at)
				 VALUES (?, ?, ?, 2, datetime('now', '-1 hour'))`,
			).run(AGENT, "2026-01-01T00:00:00.000Z", cursor);
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "surprisal",
				subjectRef: "memory:semantic-outlier",
				details: { selector: "embedding-surprisal-v1" },
			});
		});
		seedEpisodicMemory(db, "surprisal-head-support", "This memory supports a no-op content pass.");

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await commitDreamingTestHead(input, {
						sourceRef: "memory:surprisal-head-support",
						text: "This memory supports a no-op content pass.",
					});
					return { summary: "Inspected surprisal hint" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);

		expect(
			db
				.prepare(
					"SELECT last_pass_at, evidence_cursor, consecutive_failures, last_failure_at FROM dreaming_state WHERE agent_id = ?",
				)
				.get(AGENT),
		).toEqual({
			last_pass_at: "2026-01-01T00:00:00.000Z",
			evidence_cursor: cursor,
			consecutive_failures: 0,
			last_failure_at: null,
		});
	});

	it("clears earlier failures for every scope a successful pass covered", async () => {
		db.prepare(
			`INSERT INTO entities
			 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
			 VALUES ('legacy-husk', 'Legacy Husk', 'legacy husk', 'project', ?, 5, datetime('now'), datetime('now'))`,
		).run(AGENT);
		await enqueueDreamingHygieneAttention(accessor, AGENT);
		await recordDreamingFailure(accessor, [AGENT, "beta"]);
		await recordDreamingFailure(accessor, [AGENT, "beta"]);
		await runDreamingAgentPass(
			accessor,
			{
				async run() {
					await recordDreamingFailure(accessor, ["gamma"]);
					return { summary: "Deferred the husk" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT, "beta", "gamma"],
			"incremental-hygiene",
		);
		expect(
			db
				.prepare(
					"SELECT agent_id, consecutive_failures, last_failure_at IS NOT NULL AS failed FROM dreaming_state ORDER BY agent_id",
				)
				.all(),
		).toEqual(
			[
				{ agent_id: AGENT, consecutive_failures: 0, failed: 0 },
				{ agent_id: "beta", consecutive_failures: 0, failed: 0 },
				{ agent_id: "gamma", consecutive_failures: 1, failed: 1 },
			].sort((a, b) => a.agent_id.localeCompare(b.agent_id)),
		);
	});

	it("requires bounded Markdown runbook summaries in every pass mode (#1226)", () => {
		for (const prompt of [
			DEFAULT_DREAMING_POLICIES.combined,
			DEFAULT_DREAMING_POLICIES.hygiene,
			DEFAULT_DREAMING_POLICIES.content,
		]) {
			expect(prompt).toContain("specific entity-named change manifest");
			expect(prompt).toContain("## Updated, ## Created, ## Deferred, ## No-op");
			expect(prompt).toContain("exact change");
			expect(prompt).toContain("source or provenance reference");
			expect(prompt).toContain("specific blocker or reason");
			expect(prompt).toContain("never use generic categories");
			expect(prompt).toContain("max 2000 chars");
		}
		expect(DEFAULT_DREAMING_POLICIES.combined).toContain("kind=surprisal");
		expect(DEFAULT_DREAMING_POLICIES.hygiene).toContain("Leave kind=surprisal records pending");
	});

	it("does not advance the evidence watermark for hygiene-only work (#1098)", async () => {
		seedSummary(db, "starved-evidence", "New transcript evidence that content passes never reached.", 8);
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "hygiene",
				subjectRef: "entity:legacy-husk",
			});
		});
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);

		await runDreamingAgentPass(
			accessor,
			{
				async run() {
					return { summary: "Archived flagged husks" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-hygiene",
		);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					await readAndReviewEvidence(input, { agentId: AGENT });
					await commitDreamingTestHead(input, {
						sourceRef: "summary:starved-evidence",
						text: "New transcript evidence that content passes never reached.",
					});
					return { summary: "Extracted claims" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBe(0);
	});

	it("acknowledges evidence that arrives during a content-attention pass without advancing the watermark (#1430)", async () => {
		accessor.withWriteTx((tx) => {
			enqueueDreamingAttentionInTx(tx, {
				agentId: AGENT,
				kind: "surprisal",
				subjectRef: "memory:mid-pass-arrival",
			});
		});

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					seedTranscript(db, "mid-pass-arrival", "Evidence arrived while this content pass was already running.");
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					await readAndReviewEvidence(input, { agentId: AGENT });
					await commitDreamingTestHead(input, {
						sourceRef: "transcript:mid-pass-arrival",
						text: "Evidence arrived while this content pass was already running.",
					});
					return { summary: "Reviewed late evidence" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect((await getDreamingState(accessor, AGENT)).lastPassAt).toBeNull();
		expect(
			(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM dreaming_evidence_consumption WHERE source_id = ? AND delivered_offset = source_length",
					)
					.get("mid-pass-arrival") as {
					count: number;
				}
			).count,
		).toBe(1);
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBe(0);
	});

	it("does not advance the evidence watermark past evidence a content pass never surfaced (#1149)", async () => {
		seedSummary(db, "unread-evidence", "Evidence that a 0/0 content pass never surfaced.", 8);
		seedEpisodicMemory(db, "unread-head-support", "A separate memory supports the empty evidence scan.");
		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					await commitDreamingTestHead(input, {
						sourceRef: "memory:unread-head-support",
						text: "A separate memory supports the empty evidence scan.",
					});
					return { summary: "Reviewed due claims only" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect((await getDreamingState(accessor, AGENT)).lastPassAt).toBeNull();
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
	});

	it("advances the evidence watermark only to the evidence the pass surfaced (#1149)", async () => {
		const seed = (id: string, latestAt: string): void => {
			seedTranscript(db, id, `Transcript evidence for ${id}.`, latestAt);
		};
		accessor.withWriteTx((tx) => {
			tx.prepare("INSERT INTO dreaming_state (agent_id, last_pass_at) VALUES (?, ?)").run(
				AGENT,
				"2026-08-05T00:00:00.000Z",
			);
		});
		seed("surfaced-old", "2026-08-06T00:00:00.000Z");
		seed("surfaced-new", "2026-08-06T12:00:00.000Z");
		seed("gap-evidence", "2026-08-07T00:00:00.000Z");

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					await search.execute(
						"call",
						{ agentId: AGENT, since: "2026-08-05T00:00:00.000Z", before: "2026-08-06T12:00:00.000Z" },
						undefined,
						undefined,
						{} as never,
					);
					await commitDreamingTestHead(input, {
						sourceRef: "transcript:surfaced-old",
						text: "Transcript evidence for surfaced-old.",
					});
					return { summary: "Filed surfaced summaries" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect((await getDreamingState(accessor, AGENT)).lastPassAt).toBe("2026-08-06T12:00:00.000Z");
		expect(await getDreamingEpisodicTokenBacklog(accessor, AGENT)).toBeGreaterThan(0);
		const manifestNodes = accessor.withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT id, source_type FROM session_summaries WHERE agent_id = ? AND source_type = 'transcript' ORDER BY id",
					)
					.all(AGENT) as Array<{ id: string; source_type: string }>,
		);
		expect(manifestNodes).toEqual([
			{ id: "transcript:default:surfaced-new", source_type: "transcript" },
			{ id: "transcript:default:surfaced-old", source_type: "transcript" },
		]);
	});

	it("does not advance the watermark on a fragment read of an already-listed source (#1149)", async () => {
		seedTranscript(db, "frag-source", "Fragment evidence for frontier checks.", "2026-08-06T12:00:00.000Z");
		accessor.withWriteTx((tx) => {
			tx.prepare("INSERT INTO dreaming_state (agent_id, last_pass_at) VALUES (?, ?)").run(
				AGENT,
				"2026-08-05T00:00:00.000Z",
			);
		});

		await runDreamingAgentPass(
			accessor,
			{
				async run(input) {
					const search = input.tools.find((tool) => tool.name === "search_evidence");
					if (!search) throw new Error("Missing search_evidence");
					await search.execute(
						"call",
						{ agentId: AGENT, sourceRef: "transcript:frag-source", offset: 0, chunkSize: 10 },
						undefined,
						undefined,
						{} as never,
					);
					await commitDreamingTestHead(input, {
						sourceRef: "transcript:frag-source",
						chunkSize: 10,
					});
					return { summary: "Paged one fragment" };
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-content",
		);
		expect((await getDreamingState(accessor, AGENT)).lastPassAt).toBe("2026-08-05T00:00:00.000Z");
	});

	it("does not advance the evidence watermark when a hygiene pass early-exits (#1098, #1149)", async () => {
		await runDreamingAgentPass(
			accessor,
			{
				async run() {
					throw new Error("agent should not be invoked for an empty hygiene pass");
				},
			},
			defaultCfg(),
			"/tmp",
			AGENT,
			[AGENT],
			"incremental-hygiene",
		);
		expect((await getDreamingState(accessor, AGENT)).lastPassAt).toBeNull();
	});
});

describe("Dreaming runbook structure (#1211)", () => {
	const runbooks = [
		["combined", DEFAULT_DREAMING_POLICIES.combined],
		["hygiene", DEFAULT_DREAMING_POLICIES.hygiene],
		["content", DEFAULT_DREAMING_POLICIES.content],
	] as const;

	for (const [name, prompt] of runbooks) {
		it(`${name} runbook defines completion criteria and narrow must-nots (#1211)`, () => {
			expect(prompt).toContain("### Done");
			expect(prompt).toContain("The pass is done when");
			const mustNot = prompt.split("### Must not")[1]?.split("### Done")[0] ?? "";
			const prohibitions = mustNot.split("\n").filter((line) => line.trim().startsWith("- "));
			expect(prohibitions.length).toBeGreaterThan(3);
			for (const prohibition of prohibitions) {
				expect(prohibition.trim()).toMatch(/^- You may not /);
			}
			expect(prompt).not.toContain("### Unsafe");
			expect(prompt).not.toContain("### Safe");
			expect(prompt).toContain("named blocker");
			expect(prompt).toContain("not the same blocker twice in a row");
			expect(prompt).toContain("Deferred records stay pending");
		});
	}

	it("rejects fragment claims wherever claims are filed (#1210)", () => {
		for (const prompt of [DEFAULT_DREAMING_POLICIES.combined, DEFAULT_DREAMING_POLICIES.content]) {
			expect(prompt).toContain("complete statement");
			expect(prompt).toContain("SHIP-WITH-FIXES");
			expect(prompt).toContain("Root cause confirmed.");
		}
	});

	it("keeps the focused-mode boundaries and names the mid-stream blocker (#1098, #1140)", () => {
		expect(DEFAULT_DREAMING_POLICIES.hygiene).not.toContain("find new evidence since the cutoff");
		expect(DEFAULT_DREAMING_POLICIES.content).not.toContain(
			"Work the pending hygiene records listed in <pending_attention>",
		);
		expect(DEFAULT_DREAMING_POLICIES.combined).toContain("find new evidence since the cutoff");
		expect(DEFAULT_DREAMING_POLICIES.combined).toContain(
			"Work the pending hygiene records listed in <pending_attention>",
		);
		for (const prompt of [DEFAULT_DREAMING_POLICIES.combined, DEFAULT_DREAMING_POLICIES.content]) {
			expect(prompt).toContain("transcript still mid-stream");
			expect(prompt).toContain("re-verified blocker");
		}
	});
});
