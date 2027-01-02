import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { type ResolvedMemoryConfig, loadMemoryConfig } from "../../config/memory-config";
import { hybridRecall as scopedHybridRecall } from "./memory-search";
import { pure, type RecallTemporalMeta } from "@signet/core-binding";
import { type LocalScopeHint, withLocalReadScope } from "../scope/test-support/local-read-scope";
import type { RecallParams } from "./memory-search";

type ScopedHybridRecallRest = Parameters<typeof scopedHybridRecall> extends [unknown, ...infer Rest] ? Rest : never;
function hybridRecall(
	params: Omit<RecallParams, "readScope"> & LocalScopeHint,
	...rest: ScopedHybridRecallRest
): ReturnType<typeof scopedHybridRecall> {
	return scopedHybridRecall(withLocalReadScope(params), ...rest);
}

const DAY_MS = 86_400_000;
const TEST_NOW_MS = Date.now();
const OLDER_CREATED = new Date(TEST_NOW_MS - 130 * DAY_MS).toISOString();
const RECENT_CREATED = new Date(TEST_NOW_MS - 8 * DAY_MS).toISOString();

function hasFreshnessIntent(query: string): boolean {
	return pure<readonly [RecallTemporalMeta | null, boolean]>("recall.temporalIntent", { query, timezone: "UTC" })[1];
}

describe("hasFreshnessIntent", () => {
	it("detects explicit freshness terms", async () => {
		expect(hasFreshnessIntent("current status of heron")).toBe(true);
		expect(hasFreshnessIntent("what is the latest on heron")).toBe(true);
		expect(hasFreshnessIntent("heron news today")).toBe(true);
		expect(hasFreshnessIntent("recently updated architecture")).toBe(true);
	});

	it("does not treat dates, month ranges, or bare now as freshness intent", async () => {
		expect(hasFreshnessIntent("What did we plan in March?")).toBe(false);
		expect(hasFreshnessIntent("March 2026 retrospective")).toBe(false);
		expect(hasFreshnessIntent("what happened on March 15, 2026")).toBe(false);
		expect(hasFreshnessIntent("how does the embedding pipeline work now")).toBe(false);
	});

	it("does not fire for observed timeless production queries", async () => {
		expect(hasFreshnessIntent("how does the embedding pipeline work")).toBe(false);
		expect(hasFreshnessIntent("what is Signet architecture")).toBe(false);
		expect(hasFreshnessIntent("GitHub bot configuration")).toBe(false);
	});
});

describe("hybridRecall freshness-aware rehearsal", () => {
	let dir = "";
	let prevSignetPath: string | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-freshness-rehearsal-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		writeFileSync(join(dir, "agent.yaml"), "name: TemporalPriorTest\n");
		prevSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = dir;
		await initDbAccessor(join(dir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await closeDbAccessor();
		if (prevSignetPath === undefined) {
			delete process.env.SIGNET_PATH;
		} else {
			process.env.SIGNET_PATH = prevSignetPath;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	function testCfg(overrides: Partial<ResolvedMemoryConfig["search"]> = {}): ResolvedMemoryConfig {
		const raw = loadMemoryConfig(dir);
		return {
			...raw,
			search: { ...raw.search, rehearsal_enabled: false, min_score: 0, ...overrides },
			pipelineV2: {
				...raw.pipelineV2,
				graph: { ...raw.pipelineV2.graph, enabled: false },
			},
		};
	}

	function seedFacts(): void {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test')`,
			).run("older-fact", "heron status level is red", OLDER_CREATED, OLDER_CREATED);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test')`,
			).run("recent-fact", "heron status level is blue", RECENT_CREATED, RECENT_CREATED);
		});
	}
	async function recall(query: string, cfg: ResolvedMemoryConfig, trackRecallAccess = false) {
		return hybridRecall(
			{
				query,
				keywordQuery: "heron",
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
				trackRecallAccess,
			},
			cfg,
			async () => null,
		);
	}

	it("ranks the recent fact first for a 'current status' query", async () => {
		seedFacts();
		const res = await recall("current status of heron", testCfg());
		expect(res.results.length).toBeGreaterThanOrEqual(2);
		expect(res.results[0]?.id).toBe("recent-fact");
	});

	it("does not change ordering for timeless queries", async () => {
		seedFacts();
		const enabled = await recall("heron status level", testCfg());
		const disabled = await recall("heron status level", testCfg({ temporal_prior_enabled: false }));
		expect(enabled.results.map((row) => row.id)).toEqual(disabled.results.map((row) => row.id));
	});

	it("awaits delayed rehearsal reads before ranking and teardown", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare("DELETE FROM memories WHERE id IN (?, ?)").run("older-fact", "recent-fact");
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by
				) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test')`,
			).run("recent-fact", "heron status level is blue", RECENT_CREATED, RECENT_CREATED);
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, access_count, last_accessed
				) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test', ?, ?)`,
			).run("older-fact", "heron status level is red", OLDER_CREATED, OLDER_CREATED, 20, new Date().toISOString());
		});

		const accessor = getDbAccessor();
		const originalWithReadDbAsync = accessor.withReadDbAsync;
		accessor.withReadDbAsync = async (fn, options) => {
			if (String(fn).includes("access_count")) await Bun.sleep(25);
			return await originalWithReadDbAsync(fn, options);
		};
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const result = await recall(
				"heron status level",
				testCfg({
					rehearsal_enabled: true,
					rehearsal_weight: 0.5,
					temporal_prior_enabled: false,
				}),
				false,
			);
			expect(result.results[0]?.id).toBe("older-fact");

			await closeDbAccessor();
			await Bun.sleep(50);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			accessor.withReadDbAsync = originalWithReadDbAsync;
		}
	});

	it("bounds the rehearsal boost for heavily accessed memories", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, access_count, last_accessed
				) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test', ?, ?)`,
			).run("hot-fact", "heron status level is red", OLDER_CREATED, OLDER_CREATED, 1000, new Date().toISOString());
		});

		const flags = { temporal_prior_enabled: false, rehearsal_weight: 0.5 };
		const plain = await recall("heron status level", testCfg({ ...flags, rehearsal_enabled: false }));
		const boosted = await recall("heron status level", testCfg({ ...flags, rehearsal_enabled: true }));
		const plainScore = plain.results.find((row) => row.id === "hot-fact")?.score ?? 0;
		const boostedScore = boosted.results.find((row) => row.id === "hot-fact")?.score ?? 0;

		expect(plainScore).toBeGreaterThan(0);
		expect(boostedScore).toBeGreaterThan(plainScore);
		expect(boostedScore / plainScore).toBeLessThanOrEqual(1.25 + 1e-9);
	});

	it("keeps the rehearsal boost finite when last_accessed cannot be parsed", async () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (
					id, content, type, agent_id, visibility, created_at, updated_at, updated_by, access_count, last_accessed
				) VALUES (?, ?, 'fact', 'agent-a', 'global', ?, ?, 'test', ?, ?)`,
			).run("garbled-fact", "heron status level is red", OLDER_CREATED, OLDER_CREATED, 1000, "not-a-date");
		});

		const flags = { temporal_prior_enabled: false, rehearsal_weight: 0.5 };
		const plain = await recall("heron status level", testCfg({ ...flags, rehearsal_enabled: false }));
		const boosted = await recall("heron status level", testCfg({ ...flags, rehearsal_enabled: true }));
		const plainScore = plain.results.find((row) => row.id === "garbled-fact")?.score ?? 0;
		const boostedScore = boosted.results.find((row) => row.id === "garbled-fact")?.score;

		expect(plainScore).toBeGreaterThan(0);
		expect(Number.isFinite(boostedScore)).toBe(true);
		expect((boostedScore ?? 0) / plainScore).toBeLessThanOrEqual(1.25 + 1e-9);
	});

	it("does not add a second scoring path for month-range queries", async () => {
		seedFacts();
		const enabled = await recall("What did we plan for heron in March?", testCfg());
		const disabled = await recall("What did we plan for heron in March?", testCfg({ temporal_prior_enabled: false }));
		expect(enabled.results.map(({ id, score }) => ({ id, score }))).toEqual(
			disabled.results.map(({ id, score }) => ({ id, score })),
		);
	});

	it("skips the freshness boost when explicit since/until bounds are passed", async () => {
		seedFacts();
		const res = await hybridRecall(
			{
				query: "current status of heron",
				keywordQuery: "heron",
				limit: 5,
				agentId: "agent-a",
				readPolicy: "isolated",
				since: new Date(Date.parse(OLDER_CREATED) - DAY_MS).toISOString(),
				until: new Date(Date.parse(OLDER_CREATED) + DAY_MS).toISOString(),
			},
			testCfg(),
			async () => null,
		);
		expect(res.results.map((row) => row.id)).toEqual(["older-fact"]);
	});
});
