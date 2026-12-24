import { createMigrationDb } from "../../../core/binding/test/migrations/fixture.ts";

import { afterEach, beforeEach, describe, expect, it, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadScope } from "@signet/core";
import { runMigrations } from "../../../core/binding/test/migrations/fixture.ts";
import type { ContinuityState } from "./continuity-state";
import type { DbAccessor, ReadDb, WriteDb } from "../db/owner/accessor";
import {
	type CheckpointRow,
	type WriteCheckpointParams,
	flushPendingCheckpoints,
	formatPeriodicDigest,
	formatPreCompactionDigest,
	formatRecoveryDigest,
	formatSessionEndDigest,
	getCheckpointsByProject,
	getCheckpointsBySession,
	getLatestCheckpoint,
	getLatestCheckpointBySession,
	initCheckpointFlush,
	pruneCheckpoints,
	queueCheckpointWrite,
	redactCheckpointRow,
	writeCheckpointAsync as writeCheckpoint,
	writeCheckpointAsync,
} from "./checkpoints";

const local: ReadScope = { reach: { kind: "own", agentId: "default" }, compartments: "all", projects: null };

function owned(dbAcc: DbAccessor): DbAccessor {
	dbAcc.withWriteTx((db) => {
		db.prepare("UPDATE session_checkpoints SET agent_id = 'default' WHERE agent_id IS NULL").run();
	});
	return dbAcc;
}

function makeState(overrides: Partial<ContinuityState> = {}): ContinuityState {
	return {
		sessionKey: "test-session",
		harness: "claude-code",
		project: "/tmp/project",
		projectNormalized: "/tmp/project",
		promptCount: 5,
		totalPromptCount: 5,
		lastCheckpointAt: Date.now() - 60_000,
		pendingQueries: [],
		pendingPromptSnippets: [],
		startedAt: Date.now() - 300_000,
		structuralSnapshot: undefined,
		...overrides,
	};
}
function createTestDbAccessor(dbPath: string): DbAccessor {
	const db = createMigrationDb(dbPath);
	db.run("PRAGMA journal_mode = WAL");
	db.run("PRAGMA busy_timeout = 5000");
	runMigrations(db as unknown as Parameters<typeof runMigrations>[0]);

	return {
		withWriteTx<T>(fn: (wdb: WriteDb) => T): T {
			db.run("BEGIN IMMEDIATE");
			try {
				const result = fn(db as unknown as WriteDb);
				db.run("COMMIT");
				return result;
			} catch (err) {
				db.run("ROLLBACK");
				throw err;
			}
		},
		async withWriteTxAsync<T>(fn: (wdb: WriteDb) => T): Promise<T> {
			db.run("BEGIN IMMEDIATE");
			try {
				const result = fn(db as unknown as WriteDb);
				db.run("COMMIT");
				return result;
			} catch (err) {
				db.run("ROLLBACK");
				throw err;
			}
		},
		withReadDb<T>(fn: (rdb: ReadDb) => T): T {
			return fn(db as unknown as ReadDb);
		},
		async withReadDbAsync<T>(fn: (rdb: ReadDb) => T | Promise<T>): Promise<T> {
			return await fn(db as unknown as ReadDb);
		},
		close() {
			db.close();
		},
	};
}

describe("session-checkpoints", () => {
	let tmpDir: string;
	let dbAcc: DbAccessor;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "signet-checkpoints-test-"));
		dbAcc = createTestDbAccessor(join(tmpDir, "test.db"));
	});

	afterEach(() => {
		dbAcc.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("writes classified session checkpoints without losing agent or author", async () => {
		await dbAcc.withWriteTxAsync((db) => {
			db.prepare("INSERT INTO classifications(id,name) VALUES('cls_session','Session')").run();
			db.prepare(
				"INSERT INTO classification_assignments VALUES('session','test-session','default','cls_session','carol','now')",
			).run();
		});
		const params = {
			...makeParams(),
			sessionKey: "test-session",
			agentId: "default",
			author: { userId: "alice", credential: "session:alice" },
		};
		await writeCheckpointAsync(dbAcc, params, 50);
		const row = await dbAcc.withReadDbAsync((db) =>
			db.prepare("SELECT agent_id,compartment_id,author_user_id FROM session_checkpoints").get(),
		);
		expect(row).toEqual({ agent_id: "default", compartment_id: expect.any(Number), author_user_id: "alice" });
	});

	function makeParams(overrides?: Partial<WriteCheckpointParams>): WriteCheckpointParams {
		return {
			sessionKey: "sess-1",
			agentId: "default",
			author: { userId: null, credential: "system" },
			harness: "claude-code",
			project: "/tmp/project",
			projectNormalized: "/tmp/project",
			trigger: "periodic",
			digest: "## Checkpoint\nSome work happened",
			promptCount: 5,
			memoryQueries: ["typescript", "database"],
			recentRemembers: ["User prefers dark mode"],
			focalEntityIds: ["entity-1"],
			focalEntityNames: ["signetai"],
			activeAspectIds: ["aspect-1"],
			surfacedConstraintCount: 2,
			traversalMemoryCount: 8,
			...overrides,
		};
	}

	test("writeCheckpoint and getCheckpointsBySession", async () => {
		await writeCheckpoint(dbAcc, makeParams(), 50);
		const rows = getCheckpointsBySession(dbAcc, "sess-1");
		expect(rows.length).toBe(1);
		expect(rows[0].session_key).toBe("sess-1");
		expect(rows[0].harness).toBe("claude-code");
		expect(rows[0].prompt_count).toBe(5);
		if (!rows[0].memory_queries || !rows[0].focal_entity_names) throw new Error("checkpoint JSON fields missing");
		expect(JSON.parse(rows[0].memory_queries)).toEqual(["typescript", "database"]);
		expect(JSON.parse(rows[0].focal_entity_names)).toEqual(["signetai"]);
	});

	test("writeCheckpointAsync uses the async DB boundary", async () => {
		let syncCrossings = 0;
		const asyncAccessor = {
			withWriteTx: () => {
				syncCrossings++;
				throw new Error("unexpected synchronous checkpoint write");
			},
			withWriteTxAsync: async <T>(fn: (wdb: WriteDb) => T): Promise<T> =>
				(dbAcc as unknown as { withWriteTx: (callback: (wdb: WriteDb) => T) => T }).withWriteTx(fn),
		} as unknown as DbAccessor;

		await writeCheckpointAsync(asyncAccessor, makeParams({ sessionKey: "async-checkpoint" }), 50);
		expect(syncCrossings).toBe(0);
		expect(getCheckpointsBySession(dbAcc, "async-checkpoint")).toHaveLength(1);
	});

	test("writeCheckpoint enforces maxPerSession", async () => {
		for (let i = 0; i < 5; i++) {
			await writeCheckpoint(dbAcc, makeParams({ promptCount: i }), 3);
		}
		const rows = getCheckpointsBySession(dbAcc, "sess-1");
		expect(rows.length).toBe(3);
		expect(rows[0].prompt_count).toBe(4);
	});

	test("getLatestCheckpoint filters by project and time", async () => {
		await writeCheckpoint(dbAcc, makeParams({ projectNormalized: "/tmp/project" }), 50);
		await writeCheckpoint(dbAcc, makeParams({ projectNormalized: "/tmp/other" }), 50);

		const result = getLatestCheckpoint(owned(dbAcc), "/tmp/project", 60_000, local);
		expect(result).toBeDefined();
		expect(result?.project_normalized).toBe("/tmp/project");
		const noMatch = getLatestCheckpoint(owned(dbAcc), "/tmp/missing", 60_000, local);
		expect(noMatch).toBeUndefined();
	});

	test("getLatestCheckpoint returns undefined for expired checkpoints", async () => {
		await writeCheckpoint(dbAcc, makeParams(), 50);
		const result = getLatestCheckpoint(owned(dbAcc), "/tmp/project", 0, local);
		expect(result).toBeUndefined();
	});

	test("getLatestCheckpointBySession returns newest for session", async () => {
		await writeCheckpoint(dbAcc, makeParams({ digest: "first" }), 50);
		await writeCheckpoint(dbAcc, makeParams({ digest: "second" }), 50);

		const result = getLatestCheckpointBySession(owned(dbAcc), "sess-1", local);
		expect(result?.digest).toBe("second");
	});

	test("latest checkpoint reads apply the reader scope before LIMIT", () => {
		const now = Date.now();
		dbAcc.withWriteTx((db) => {
			db.prepare("INSERT INTO compartments (id, key, created_at) VALUES (4, 'cls_hr', 'now')").run();
			const insert = db.prepare(
				`INSERT INTO session_checkpoints
					(id, session_key, harness, project, project_normalized, trigger, digest, prompt_count, agent_id, compartment_id, created_at)
				 VALUES (?, ?, 'codex', '/tmp/project', '/tmp/project', 'periodic', ?, 1, ?, ?, ?)`,
			);
			insert.run("cp-visible", "sess-1", "visible", "default", null, new Date(now - 3000).toISOString());
			insert.run("cp-hidden", "sess-1", "HRSECRET newer", "default", 4, new Date(now - 2000).toISOString());
			insert.run("cp-foreign", "foreign", "foreign agent", "other", null, new Date(now - 1000).toISOString());
		});
		const outside: ReadScope = { reach: { kind: "own", agentId: "default" }, compartments: [], projects: null };
		expect(getLatestCheckpointBySession(dbAcc, "sess-1", outside)?.digest).toBe("visible");
		expect(getLatestCheckpointBySession(dbAcc, "sess-1", { ...outside, compartments: [4] })?.digest).toBe(
			"HRSECRET newer",
		);
		expect(getLatestCheckpointBySession(dbAcc, "foreign", outside)).toBeUndefined();
		expect(getLatestCheckpoint(dbAcc, "/tmp/project", 60_000, outside)?.digest).toBe("visible");
		expect(
			getLatestCheckpoint(dbAcc, "/tmp/project", 60_000, { ...outside, projects: ["/tmp/other"] }),
		).toBeUndefined();
	});

	test("getCheckpointsByProject returns rows for project", async () => {
		await writeCheckpoint(dbAcc, makeParams({ sessionKey: "s1" }), 50);
		await writeCheckpoint(dbAcc, makeParams({ sessionKey: "s2" }), 50);

		const rows = getCheckpointsByProject(dbAcc, "/tmp/project", 10);
		expect(rows.length).toBe(2);
	});

	test("queueCheckpointWrite merges structural snapshots explicitly", async () => {
		initCheckpointFlush(dbAcc);
		queueCheckpointWrite(
			makeParams({
				sessionKey: "structural-merge",
				focalEntityIds: ["entity-1"],
				focalEntityNames: ["signetai"],
				activeAspectIds: ["aspect-1"],
				surfacedConstraintCount: 2,
				traversalMemoryCount: 8,
			}),
			50,
		);
		queueCheckpointWrite(
			makeParams({
				sessionKey: "structural-merge",
				focalEntityIds: ["entity-2"],
				focalEntityNames: ["signet-core"],
				activeAspectIds: ["aspect-2"],
				surfacedConstraintCount: 3,
				traversalMemoryCount: 24,
			}),
			50,
		);

		await flushPendingCheckpoints();
		const row = getLatestCheckpointBySession(owned(dbAcc), "structural-merge", local);
		if (!row?.focal_entity_ids || !row.focal_entity_names || !row.active_aspect_ids) {
			throw new Error("merged checkpoint fields missing");
		}
		expect(JSON.parse(row.focal_entity_ids)).toEqual(["entity-1", "entity-2"]);
		expect(JSON.parse(row.focal_entity_names)).toEqual(["signetai", "signet-core"]);
		expect(JSON.parse(row.active_aspect_ids)).toEqual(["aspect-1", "aspect-2"]);
		expect(row.surfaced_constraint_count).toBe(3);
		expect(row.traversal_memory_count).toBe(24);
	});

	test("pruneCheckpoints deletes all old rows strictly", async () => {
		await writeCheckpoint(dbAcc, makeParams(), 50);
		dbAcc.withWriteTx((wdb) => {
			wdb.prepare("UPDATE session_checkpoints SET created_at = datetime('now', '-30 days')").run();
		});

		const deleted = pruneCheckpoints(dbAcc, 7);
		expect(deleted).toBe(1);

		const remaining = getCheckpointsBySession(dbAcc, "sess-1");
		expect(remaining.length).toBe(0);
	});

	test("pruneCheckpoints does not delete recent rows", async () => {
		await writeCheckpoint(dbAcc, makeParams(), 50);
		const deleted = pruneCheckpoints(dbAcc, 7);
		expect(deleted).toBe(0);
	});
});

describe("redaction", () => {
	test("redactCheckpointRow redacts digest and remembers", async () => {
		const row: CheckpointRow = {
			id: "test-id",
			session_key: "s1",
			harness: "claude-code",
			project: "/tmp/p",
			project_normalized: "/tmp/p",
			trigger: "periodic",
			digest: `Used Bearer ${"fixture".repeat(4)} for API call at commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b`,
			prompt_count: 5,
			memory_queries: null,
			recent_remembers: JSON.stringify([`api_key=${"fixture123".repeat(3)}`]),
			focal_entity_ids: null,
			focal_entity_names: null,
			active_aspect_ids: null,
			surfaced_constraint_count: null,
			traversal_memory_count: null,
			created_at: new Date().toISOString(),
		};

		const redacted = redactCheckpointRow(row);
		expect(redacted.digest).toBe(
			"Used Bearer [redacted credential] for API call at commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
		);
		if (!redacted.recent_remembers) throw new Error("redacted remembers missing");
		const remembers = JSON.parse(redacted.recent_remembers);
		expect(remembers[0]).toBe("api_key=[redacted credential]");
	});
});

describe("formatPeriodicDigest", () => {
	test("formats a checkpoint digest with queries and remembers", async () => {
		const state: ContinuityState = {
			sessionKey: "s1",
			harness: "test",
			project: "/tmp/project",
			projectNormalized: "/tmp/project",
			promptCount: 15,
			totalPromptCount: 15,
			lastCheckpointAt: Date.now(),
			pendingQueries: ["typescript", "auth"],
			pendingPromptSnippets: [],
			startedAt: Date.now() - 600_000,
			structuralSnapshot: undefined,
		};

		const digest = formatPeriodicDigest(state);
		expect(digest).toContain("## Session Checkpoint");
		expect(digest).toContain("Project: /tmp/project");
		expect(digest).toContain("Prompts: 15");
		expect(digest).toContain("10m");
		expect(digest).toContain("typescript, auth");
	});

	test("omits activity section when empty", async () => {
		const state: ContinuityState = {
			sessionKey: "s1",
			harness: "test",
			project: undefined,
			projectNormalized: undefined,
			promptCount: 3,
			totalPromptCount: 3,
			lastCheckpointAt: Date.now(),
			pendingQueries: [],
			pendingPromptSnippets: [],
			startedAt: Date.now() - 120_000,
			structuralSnapshot: undefined,
		};

		const digest = formatPeriodicDigest(state);
		expect(digest).toContain("Project: unknown");
		expect(digest).not.toContain("Memory Activity");
	});

	it("includes prompt snippets when present", async () => {
		const state = makeState({
			pendingPromptSnippets: ["fix the login bug", "run the test suite"],
		});
		const digest = formatPeriodicDigest(state);
		expect(digest).toContain("### Recent Prompts");
		expect(digest).toContain("- fix the login bug");
		expect(digest).toContain("- run the test suite");
	});

	it("omits prompt snippets section when empty", async () => {
		const state = makeState();
		const digest = formatPeriodicDigest(state);
		expect(digest).not.toContain("### Recent Prompts");
	});

	it("includes memory activity", () => {
		const state = makeState({
			pendingQueries: ["auth", "login"],
		});
		const digest = formatPeriodicDigest(state);
		expect(digest).toContain("Queries: auth, login");
	});

	it("includes structural context ahead of prompts when present", async () => {
		const state = makeState({
			structuralSnapshot: {
				focalEntityIds: ["entity-1"],
				focalEntityNames: ["signetai"],
				activeAspectIds: ["aspect-1", "aspect-2"],
				surfacedConstraintCount: 3,
				traversalMemoryCount: 24,
			},
			pendingPromptSnippets: ["fix the daemon build"],
		});
		const digest = formatPeriodicDigest(state);
		expect(digest).toContain("### Structural Context");
		expect(digest.indexOf("### Structural Context")).toBeLessThan(digest.indexOf("### Recent Prompts"));
		expect(digest).toContain("Focal entities: signetai");
		expect(digest).toContain("Active constraints: 3");
		expect(digest).toContain("Traversal memories: 24");
	});
});

describe("formatPreCompactionDigest", () => {
	it("includes session context when provided", async () => {
		const state = makeState();
		const digest = formatPreCompactionDigest(state, "Working on authentication refactor");
		expect(digest).toContain("## Pre-Compaction Checkpoint");
		expect(digest).toContain("### Session Context");
		expect(digest).toContain("Working on authentication refactor");
	});

	it("omits session context section when not provided", async () => {
		const state = makeState();
		const digest = formatPreCompactionDigest(state);
		expect(digest).not.toContain("### Session Context");
	});

	it("includes prompt snippets", async () => {
		const state = makeState({
			pendingPromptSnippets: ["deploy to staging", "check the logs"],
		});
		const digest = formatPreCompactionDigest(state);
		expect(digest).toContain("### Recent Prompts");
		expect(digest).toContain("- deploy to staging");
		expect(digest).toContain("- check the logs");
	});

	it("includes memory activity", () => {
		const state = makeState({
			pendingQueries: ["database schema"],
		});
		const digest = formatPreCompactionDigest(state);
		expect(digest).toContain("### Memory Activity");
		expect(digest).toContain("Queries: database schema");
	});
});

describe("formatSessionEndDigest", () => {
	it("produces full summary with all sections", async () => {
		const state = makeState({
			promptCount: 3,
			totalPromptCount: 15,
			pendingPromptSnippets: ["final cleanup", "commit changes"],
			pendingQueries: ["deployment", "config"],
		});
		const digest = formatSessionEndDigest(state);
		expect(digest).toContain("## Session End Checkpoint");
		expect(digest).toContain("Total Prompts: 15");
		expect(digest).toContain("### Recent Prompts");
		expect(digest).toContain("- final cleanup");
		expect(digest).toContain("### Memory Activity");
		expect(digest).toContain("Queries: deployment, config");
	});

	it("handles minimal state gracefully", async () => {
		const state = makeState({ promptCount: 1, totalPromptCount: 1 });
		const digest = formatSessionEndDigest(state);
		expect(digest).toContain("## Session End Checkpoint");
		expect(digest).toContain("Total Prompts: 1");
		expect(digest).not.toContain("### Recent Prompts");
		expect(digest).not.toContain("### Memory Activity");
	});
});

describe("formatRecoveryDigest", () => {
	const header = "## Pre-Compaction Checkpoint\nProject: /tmp/project";
	const structure = "### Structural Context\nFocal entities: signetai\nActive constraints: 3";
	const digestOf = (context: string, prompts: readonly string[], queries = ""): string =>
		[
			header,
			context && `### Session Context\n${context}`,
			structure,
			`### Recent Prompts\n${prompts.map((prompt) => `- ${prompt}`).join("\n")}`,
			queries && `### Memory Activity\nQueries: ${queries}`,
		]
			.filter(Boolean)
			.join("\n\n");
	const filler = "filler\n".repeat(500);
	const prompts = ["first", "second", "third"].map((name) => `${name} prompt ${"p".repeat(180)}`);

	it.each([
		{ name: "a transcript", digest: digestOf(`oldest turn\n${filler}newest turn`, ["latest"]), keeps: ["newest turn"] },
		{ name: "a long query list", digest: digestOf("", prompts, "query, ".repeat(500)), keeps: prompts },
		{
			name: "quoted headings",
			digest: digestOf(`### Structural Context\n### Recent Prompts\n${filler}newest turn`, ["latest"]),
			keeps: ["newest turn", "- latest"],
		},
		{
			name: "ten long prompts",
			digest: digestOf("", [...prompts, ...prompts, ...prompts, "latest"]),
			keeps: ["latest"],
		},
	])("keeps the header, newest prompts and structure beside $name", ({ digest, keeps }) => {
		const recovery = formatRecoveryDigest({ digest }, 800);
		for (const text of [header, structure, "[truncated]", ...keeps]) expect(recovery).toContain(text);
	});

	it.each([formatPeriodicDigest, formatSessionEndDigest, formatPreCompactionDigest])(
		"keeps the whole newest prompt and the structure when embedded text looks like the digest: %p",
		(format) => {
			const newest = "Critical task\r\n- a list item\n### Memory Activity\n- another item";
			const state = makeState({
				project: "/tmp/project\n### Recent Prompts",
				pendingPromptSnippets: [`older\n${filler}`, newest],
				structuralSnapshot: {
					focalEntityIds: ["e"],
					focalEntityNames: ["signetai\n### Session Context"],
					activeAspectIds: [],
					surfacedConstraintCount: 3,
					traversalMemoryCount: 0,
				},
			});
			for (const pendingQueries of [[], [`first\n### Recent Prompts\n- quoted\n${filler}`]]) {
				const digest = Reflect.apply(format, undefined, [
					{ ...state, pendingQueries },
					...(format === formatPreCompactionDigest ? [`### Memory Activity\n- quoted\n${filler}`] : []),
				]);
				const recovery = formatRecoveryDigest({ digest }, 500);
				for (const text of ["Critical task", "a list item", "another item", "signetai", "Active constraints: 3"])
					expect(recovery).toContain(text);
			}
		},
	);

	it("never exceeds the limit and drops queries, context, older prompts, structure, then the newest prompt", () => {
		const digest = digestOf(filler, ["older", "latest"], "query");
		const seen = [header, "- latest", structure, "- older", "filler", "query"].map(() => Number.POSITIVE_INFINITY);
		for (let limit = 0; limit <= digest.length; limit++) {
			const recovery = formatRecoveryDigest({ digest }, limit);
			expect(recovery.length).toBeLessThanOrEqual(limit);
			[header, "- latest", structure, "- older", "filler", "query"].forEach((text, index) => {
				if (recovery.includes(text)) seen[index] = Math.min(seen[index] ?? limit, limit);
			});
		}
		expect(seen).toEqual([...seen].sort((a, b) => a - b));
		expect(seen.at(-1)).toBeLessThanOrEqual(digest.length);
		expect(formatRecoveryDigest({ digest }, digest.length)).toBe(digest);
	});
});

describe("debounce merge", () => {
	let tmpDir: string;
	let dbAcc: DbAccessor;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "signet-debounce-test-"));
		dbAcc = createTestDbAccessor(join(tmpDir, "test.db"));
		initCheckpointFlush(dbAcc);
	});

	afterEach(async () => {
		await flushPendingCheckpoints();
		dbAcc.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test("queuing two writes for same session merges data", async () => {
		const base: WriteCheckpointParams = {
			agentId: "default",
			author: { userId: null, credential: "system" },
			sessionKey: "merge-test",
			harness: "test",
			project: "/tmp/p",
			projectNormalized: "/tmp/p",
			trigger: "periodic",
			digest: "first digest",
			promptCount: 5,
			memoryQueries: ["query-a"],
			recentRemembers: ["rem-a"],
		};

		queueCheckpointWrite(base, 50);
		queueCheckpointWrite(
			{
				...base,
				digest: "second digest",
				promptCount: 3,
				memoryQueries: ["query-b"],
				recentRemembers: ["rem-b"],
			},
			50,
		);

		await flushPendingCheckpoints();
		const rows = getCheckpointsBySession(dbAcc, "merge-test");
		expect(rows.length).toBe(1);
		expect(rows[0].prompt_count).toBe(8);
		expect(rows[0].digest).toBe("second digest");
		if (!rows[0].memory_queries || !rows[0].recent_remembers) throw new Error("merged JSON fields missing");
		const queries = JSON.parse(rows[0].memory_queries);
		expect(queries).toEqual(["query-a", "query-b"]);
		const remembers = JSON.parse(rows[0].recent_remembers);
		expect(remembers).toEqual(["rem-a", "rem-b"]);
	});
});
