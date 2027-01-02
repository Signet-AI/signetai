import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCompartmentShards } from "../../../../core/src/compartment-shards";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import type { ReadScope } from "../scope/read-scope";
import {
	parseTemporalRecallIntent as parse,
	resolveTemporalRecall as scopedResolveTemporalRecall,
	validateTemporalTimeOptions,
} from "./recall";
import { pure, type TemporalCalendarQuery } from "@signet/core-binding";
import { type LocalScopeHint, withLocalReadScope } from "../scope/test-support/local-read-scope";
import type { TemporalRecallParams } from "./recall";
import { localReaderScope } from "../../../test-support/reader-scope";

type ScopedResolveTemporalRecallRest =
	Parameters<typeof scopedResolveTemporalRecall> extends [unknown, ...infer Rest] ? Rest : never;
function resolveTemporalRecall(
	params: Omit<TemporalRecallParams, "readScope" | "agentId"> & LocalScopeHint,
	...rest: ScopedResolveTemporalRecallRest
): ReturnType<typeof scopedResolveTemporalRecall> {
	return scopedResolveTemporalRecall(withLocalReadScope({ ...params, agentId: params.agentId ?? "default" }), ...rest);
}

function parseTemporalRecallIntent({ query }: { readonly query: string }) {
	return parse(query).intent;
}

describe("temporal recall parser", () => {
	it("parses abbreviated numeric ranges without leaving the end day in the content query", async () => {
		const parsed = parseTemporalRecallIntent({ query: "what happened on 2026-07-25/26?" });
		expect(parsed).toMatchObject({
			source: "query",
			contentQuery: "happened",
			mode: "filter",
			start: new Date(2026, 6, 25).toISOString(),
			end: new Date(2026, 6, 27).toISOString(),
		});
	});

	it("consumes expanded and named date ranges as complete temporal expressions", async () => {
		const expanded = parseTemporalRecallIntent({ query: "2026-07-25/2026-07-26" });
		const named = parseTemporalRecallIntent({ query: "what happened on July 25/26 2026?" });

		expect(expanded).toMatchObject({
			contentQuery: "",
			mode: "timeline",
			start: new Date(2026, 6, 25).toISOString(),
			end: new Date(2026, 6, 27).toISOString(),
		});
		expect(named).toMatchObject({
			contentQuery: "happened",
			mode: "filter",
			start: new Date(2026, 6, 25).toISOString(),
			end: new Date(2026, 6, 27).toISOString(),
		});
	});

	it("does not treat a reversed abbreviated range as a valid temporal query", async () => {
		expect(parseTemporalRecallIntent({ query: "what happened on 2026-07-25/01?" })).toBeNull();
	});

	it("does not partially parse an unsupported numeric range suffix", async () => {
		expect(parseTemporalRecallIntent({ query: "report 2026-07-25/26th" })).toBeNull();
	});

	it("matches ASCII case folding without accepting Unicode lookalikes", () => {
		expect(pure("recall.temporalIntent", { query: "lateſt report" })).toEqual([null, false]);
		const [intent] = pure<readonly [TemporalCalendarQuery | null, boolean]>("recall.temporalIntent", {
			query: "ſep 1 2026 NOV 2ND 2026",
		});
		expect(intent).toMatchObject({ start: { year: 2026, month: 11, day: 2 }, end: null });
	});

	it("uses local midnight across offset changes and calendar boundaries", () => {
		for (const [timezone, query, start, end] of [
			["Africa/Casablanca", "2026-09-21", "2026-09-21T00:00:00.000Z", "2026-09-22T00:00:00.000Z"],
			["America/Sao_Paulo", "2018-11-04", "2018-11-04T03:00:00.000Z", "2018-11-05T02:00:00.000Z"],
			["America/New_York", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"],
			["America/New_York", "2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
			["Australia/Lord_Howe", "2026-10-04", "2026-10-03T13:30:00.000Z", "2026-10-04T13:00:00.000Z"],
			["Asia/Kolkata", "Feb 29th, 2024", "2024-02-28T18:30:00.000Z", "2024-02-29T18:30:00.000Z"],
			["Asia/Kolkata", "2026-12-31/2027-01-01", "2026-12-30T18:30:00.000Z", "2027-01-01T18:30:00.000Z"],
		] as const) {
			const previous = process.env.TZ;
			try {
				process.env.TZ = timezone;
				expect(parse(query).intent).toMatchObject({ start, end });
			} finally {
				if (previous === undefined) delete process.env.TZ;
				else process.env.TZ = previous;
			}
		}
	});
	it("honors mode and facets on a named day without an explicit start", () => {
		expect(parse("needle 2026-08-01", { mode: "timeline", facets: ["captured"] }).intent).toMatchObject({
			mode: "timeline",
			facets: ["captured"],
			source: "query",
		});
		expect(parse("needle", { start: "2026-08-02T00:00:00Z", end: "2026-08-01T00:00:00Z" }).intent).toMatchObject({
			start: "2026-08-02T00:00:00.000Z",
			end: "2026-08-01T00:00:00.000Z",
		});
		expect(validateTemporalTimeOptions({ start: "+010000-01-01T00:00:00.000Z" })).toBeNull();
		expect(validateTemporalTimeOptions({ start: "2026-08-01", facets: [{ session: null }] })).not.toBeNull();
		expect(validateTemporalTimeOptions({ start: "2026-08-01", mode: { filter: null } })).not.toBeNull();
	});
});

describe("temporal recall", () => {
	let dir = "";

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-temporal-recall-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		await initDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
	});

	afterEach(async () => {
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	});

	it("uses the Bun calendar day to select Vancouver memories", async () => {
		await getDbAccessor().withWriteTxAsync((db) => {
			const insert = db.prepare(
				"INSERT INTO memories(id, agent_id, content, created_at, updated_at) VALUES (?, 'default', ?, ?, ?)",
			);
			for (const [id, at] of [
				["early15", "2027-01-15T07:30:00.000Z"],
				["early16", "2027-01-16T07:30:00.000Z"],
			] as const)
				insert.run(id, id, at, at);
		});
		const timezone = process.env.TZ;
		try {
			process.env.TZ = "America/Vancouver";
			const { response } = await resolveTemporalRecall({ query: "2027-01-15", agentId: "default", limit: 10 });
			expect(response?.results.map((row) => row.subject_id)).toEqual(["early15"]);
			expect(response?.meta.temporal).toMatchObject({
				start: "2027-01-15T07:00:00.000Z",
				end: "2027-01-16T07:00:00.000Z",
			});
		} finally {
			if (timezone === undefined) delete process.env.TZ;
			else process.env.TZ = timezone;
		}
	});

	it("preserves NULL captured-memory fields but supplies edge defaults", async () => {
		const at = "2026-08-01T12:00:00.000Z";
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO memories(id, agent_id, content, who, importance, created_at, updated_at) VALUES ('nulls', 'default', 'note', NULL, NULL, ?, ?)",
			).run(at, at);
			db.prepare(
				"INSERT INTO temporal_edges(id, agent_id, subject_type, subject_id, facet, start_at, end_at, created_at, updated_at) VALUES ('edge', 'default', 'memory', 'nulls', 'occurred', ?, ?, ?, ?)",
			).run(at, at, at, at);
		});
		const { response } = await resolveTemporalRecall({
			query: "",
			time: { start: "2026-08-01T00:00:00.000Z", facets: ["captured", "occurred"] },
			agentId: "default",
			limit: 10,
		});
		expect(response?.results.find((row) => row.temporal_facet === "captured")).toMatchObject({
			who: null,
			importance: null,
		});
		expect(response?.results.find((row) => row.temporal_facet === "occurred")).toMatchObject({
			who: "temporal",
			importance: 0.65,
		});
	});

	it("scopes non-memory temporal edges by the requesting agent policy", async () => {
		const createdAt = "2026-05-24T18:00:00.000Z";
		getDbAccessor().withWriteTx((db) => {
			const agent = db.prepare(
				`INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at)
				 VALUES (?, ?, 'isolated', ?, ?, ?)`,
			);
			agent.run("owner", "owner", "team-a", createdAt, createdAt);
			agent.run("teammate", "teammate", "team-a", createdAt, createdAt);
			agent.run("outsider", "outsider", "team-b", createdAt, createdAt);
			const edge = db.prepare(
				`INSERT INTO temporal_edges
				 (id, agent_id, subject_type, subject_id, facet, start_at, end_at, confidence, created_at, updated_at)
				 VALUES (?, ?, 'source_document', ?, 'occurred', ?, ?, 1.0, ?, ?)`,
			);
			edge.run(
				"owner-edge",
				"owner",
				"owner-doc",
				"2026-05-13T12:00:00.000Z",
				"2026-05-13T12:00:00.000Z",
				createdAt,
				createdAt,
			);
			edge.run(
				"teammate-edge",
				"teammate",
				"teammate-doc",
				"2026-05-13T13:00:00.000Z",
				"2026-05-13T13:00:00.000Z",
				createdAt,
				createdAt,
			);
			edge.run(
				"outsider-edge",
				"outsider",
				"outsider-doc",
				"2026-05-13T14:00:00.000Z",
				"2026-05-13T14:00:00.000Z",
				createdAt,
				createdAt,
			);
		});

		const time = {
			start: "2026-05-13T00:00:00.000Z",
			end: "2026-05-14T00:00:00.000Z",
			facets: ["occurred"] as const,
			mode: "timeline" as const,
		};
		const group = await resolveTemporalRecall({
			query: "",
			time,
			limit: 10,
			agentId: "owner",
			readPolicy: "group",
			policyGroup: "team-a",
		});
		expect(group.response?.results.map((row) => row.subject_id)).toEqual(["owner-doc"]);

		const isolated = await resolveTemporalRecall({
			query: "",
			time,
			limit: 10,
			agentId: "owner",
			readPolicy: "isolated",
		});
		expect(isolated.response?.results.map((row) => row.subject_id)).toEqual(["owner-doc"]);
	});

	it("leaves raw transcript artifacts out when transcript evidence is disabled", async () => {
		getDbAccessor().withWriteTx((db) => {
			const artifact = db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
				  project, harness, captured_at, content, updated_at, is_deleted)
				 VALUES ('default', ?, ?, ?, 'session-a', 'session-a', 'token-a', NULL, 'pi', ?, ?, ?, 0)`,
			);
			artifact.run(
				"transcripts/pi.jsonl",
				"sha-transcript",
				"transcript",
				"2026-08-01T10:00:00.000Z",
				"raw transcript turn",
				"2026-08-01T10:00:00.000Z",
			);
			artifact.run(
				"sources/note.md",
				"sha-note",
				"source_obsidian_markdown",
				"2026-08-01T11:00:00.000Z",
				"source note",
				"2026-08-01T11:00:00.000Z",
			);
		});
		const time = {
			start: "2026-08-01T00:00:00.000Z",
			end: "2026-08-02T00:00:00.000Z",
			facets: ["captured"] as const,
			mode: "timeline" as const,
		};
		const kinds = async (transcriptEvidence?: boolean): Promise<readonly (string | undefined)[]> =>
			(
				(await resolveTemporalRecall({ query: "", time, limit: 10, agentId: "default", transcriptEvidence })).response
					?.results ?? []
			).map((row) => row.type);

		expect(await kinds()).toEqual(["source_obsidian_markdown", "transcript"]);
		expect(await kinds(false)).toEqual(["source_obsidian_markdown"]);
	});

	it("includes the source start millisecond and excludes the end millisecond", async () => {
		const start = "2026-08-01T00:00:00.000Z";
		const end = "2026-08-02T00:00:00.000Z";
		await getDbAccessor().withWriteTxAsync((db) => {
			const insert = db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, content, updated_at, source_mtime_ms)
				 VALUES ('default', ?, ?, 'source_obsidian_markdown', 'session', 'token', ?, 'note', ?, ?)`,
			);
			for (const [name, at] of [
				["before", Date.parse(start) - 1],
				["start", Date.parse(start)],
				["last", Date.parse(end) - 1],
				["end", Date.parse(end)],
			] as const) {
				insert.run(name, name, start, start, at);
			}
		});
		const result = await resolveTemporalRecall({
			query: "",
			time: { start, end, facets: ["source"], mode: "timeline" },
			agentId: "default",
			limit: 10,
		});
		expect(result.response?.results.map((row) => row.source_path)).toEqual(["last", "start"]);
	});

	it("widens an empty day filter, then falls back to unfiltered ranking instead of returning nothing", async () => {
		const createdAt = new Date(2026, 2, 19, 15, 0, 0).toISOString();
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, updated_by, created_at, updated_at)
				 VALUES (?, ?, 'fact', 'default', 'test', ?, ?)`,
			).run("walk", "The user completed the Walk for Hunger charity event.", createdAt, createdAt);
		});

		const widened = await resolveTemporalRecall({ query: "which charity event did I join on 2026-03-18?", limit: 10 });
		expect(widened.response).toBeUndefined();
		expect(widened.candidateIds).toEqual(["walk"]);
		expect(widened.meta?.window).toBe("widened");

		const unfiltered = await resolveTemporalRecall({
			query: "which charity event did I join on 2026-01-02?",
			limit: 10,
		});
		expect(unfiltered.response).toBeUndefined();
		expect(unfiltered.candidateIds).toBeUndefined();
		expect(unfiltered.adjustedQuery).toBe(unfiltered.meta?.contentQuery);
		expect(unfiltered.meta?.window).toBe("unfiltered");
	});

	it("falls back to unfiltered ranking when the window cannot be widened", async () => {
		const result = await resolveTemporalRecall({
			query: "needle",
			time: { start: "+270000-01-01T00:00:00.000Z", mode: "filter" },
			limit: 10,
		});
		expect(result.response).toBeUndefined();
		expect(result.adjustedQuery).toBe("needle");
		expect(result.meta).toMatchObject({
			start: "+270000-01-01T00:00:00.000Z",
			end: "+270000-01-02T00:00:00.000Z",
			window: "unfiltered",
		});
	});

	it("matches a filter of the wrong type by its text", async () => {
		const at = "2026-08-01T12:00:00.000Z";
		await getDbAccessor().withWriteTxAsync((db) => {
			const insert = db.prepare(
				"INSERT INTO memories(id, agent_id, content, who, created_at, updated_at) VALUES (?, 'default', ?, ?, ?, ?)",
			);
			insert.run("five", "five", "5", at, at);
			insert.run("ann", "ann", "ann", at, at);
		});
		const result = await resolveTemporalRecall({
			query: "",
			time: { start: "2026-08-01T00:00:00.000Z", mode: "timeline" },
			limit: 10,
			...JSON.parse('{"who":5}'),
		});
		expect(result.response?.results.map((row) => row.subject_id)).toEqual(["five"]);
	});

	it("cuts long content at the same unit when that splits an emoji", async () => {
		const at = "2026-08-01T12:00:00.000Z";
		const content = `${"x".repeat(887)}🚢${"y".repeat(100)}`;
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare(
				"INSERT INTO memories(id, agent_id, content, created_at, updated_at) VALUES ('long', 'default', ?, ?, ?)",
			).run(content, at, at);
		});
		const result = await resolveTemporalRecall({
			query: "",
			time: { start: "2026-08-01T00:00:00.000Z", mode: "timeline" },
			limit: 10,
		});
		expect(result.response?.results.map((row) => row.content)).toEqual([`${"x".repeat(887)}\ud83d [truncated]`]);
	});

	describe("read scope", () => {
		const org: ReadScope = { reach: { kind: "all" }, compartments: [], projects: null };
		const at = "2026-06-01T12:00:00.000Z";
		const time = {
			start: "2026-06-01T00:00:00.000Z",
			end: "2026-06-02T00:00:00.000Z",
			mode: "timeline" as const,
		};

		function seed(prefix: string, agent: string, compartment: number | null, project: string | null): void {
			getDbAccessor().withWriteTx((db) => {
				db.prepare("INSERT OR IGNORE INTO agents (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
					agent,
					agent,
					at,
					at,
				);
				db.prepare("INSERT OR IGNORE INTO compartments (id, key, created_at) VALUES (1, 'cls_hr', ?)").run(at);
				ensureCompartmentShards(db as unknown as Parameters<typeof ensureCompartmentShards>[0], 1, 0);
				db.prepare(
					`INSERT INTO session_summaries (id, project, depth, kind, content, earliest_at, latest_at, session_key, agent_id, compartment_id, created_at)
					 VALUES (?, ?, 0, 'session', ?, ?, ?, ?, ?, ?, ?)`,
				).run(`s-${prefix}`, project, `summary ${prefix}`, at, at, `session-${prefix}`, agent, compartment, at);
				db.prepare(
					`INSERT INTO memories (id, content, type, agent_id, project, compartment_id, updated_by, created_at, updated_at)
					 VALUES (?, ?, 'fact', ?, ?, ?, 'test', ?, ?)`,
				).run(`m-${prefix}`, `memory ${prefix}`, agent, project, compartment, at, at);
				db.prepare(
					`INSERT INTO memory_artifacts (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
					  project, captured_at, content, updated_at, is_deleted, compartment_id)
					 VALUES (?, ?, ?, 'source_obsidian_markdown', ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
				).run(
					agent,
					`notes/${prefix}.md`,
					`sha-${prefix}`,
					prefix,
					prefix,
					prefix,
					project,
					at,
					`artifact ${prefix}`,
					at,
					compartment,
				);
				const edge = db.prepare(
					`INSERT INTO temporal_edges (id, agent_id, subject_type, subject_id, facet, start_at, end_at, confidence, compartment_id, created_at, updated_at)
					 VALUES (?, ?, ?, ?, 'occurred', ?, ?, 1.0, ?, ?, ?)`,
				);
				edge.run(`te-doc-${prefix}`, agent, "source_document", `doc-${prefix}`, at, at, compartment, at, at);
				edge.run(`te-mem-${prefix}`, agent, "memory", "m-visible", at, at, compartment, at, at);
			});
		}

		async function observe(scope: ReadScope): Promise<readonly string[]> {
			return (
				(
					await resolveTemporalRecall({
						query: "",
						time,
						limit: 50,
						agentId: "alice",
						readScope: localReaderScope(scope),
					})
				).response?.results ?? []
			).map((row) => `${row.subject_type}:${row.subject_id}:${row.temporal_facet}`);
		}

		it("returns identical timelines whether hidden temporal rows exist", async () => {
			seed("visible", "alice", null, null);
			const before = await observe(org);
			expect(before).toContain("session_summary:s-visible:session");
			expect(before).toContain("memory:m-visible:captured");
			expect(before).toContain("source_document:doc-visible:occurred");
			seed("hidden", "alice", 1, null);
			expect(await observe(org)).toEqual(before);
		});

		it("lets organization reach read every active agent without agent equality", async () => {
			seed("visible", "bob", null, null);
			const observed = await observe(org);
			expect(observed).toContain("session_summary:s-visible:session");
			expect(observed).toContain("source_document:doc-visible:occurred");
		});

		it("fails closed for project-restricted reads of project-less temporal edges", async () => {
			seed("visible", "alice", null, "atlas");
			seed("other", "alice", null, null);
			const observed = await observe({ ...org, projects: ["atlas"] });
			expect(observed).toContain("session_summary:s-visible:session");
			expect(observed).toContain("memory:m-visible:captured");
			expect(observed.some((row) => row.includes("other"))).toBe(false);
			expect(observed.some((row) => row.endsWith(":occurred"))).toBe(false);
		});
	});
});
