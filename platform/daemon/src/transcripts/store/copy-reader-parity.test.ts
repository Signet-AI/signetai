import { afterAll, beforeAll, expect, test } from "bun:test";
import { compartmentFor } from "@signet/core-binding";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { localReaderScope } from "../../../test-support/reader-scope";
import { closeDbAccessor, getDbAccessor, type ReadDb } from "../../db/owner/accessor";
import { closeDbOwner, dbOwnerConvertTranscript, getDbOwner } from "../../db/owner/runtime";
import {
	pendingDreamingEvidenceContinuations,
	readableSourceHasEligibleEvidence,
} from "../../dreaming/evidence/consumption";
import {
	countEpisodicDreamingEvidenceSources,
	findEpisodicSourceAgentIds,
	readEpisodicSource,
	readRecentEpisodicSources,
	searchEpisodicSources,
} from "../../dreaming/evidence/episodic-sources";
import { getDreamingEpisodicTokenBacklogInDb } from "../../dreaming/passes/dreaming";
import { resolveOntologyEvidenceRef } from "../../ontology/evidence/evidence";
import { knowledgeReadDb, readKnowledgeTraceSource } from "../../ontology/graph/hygiene";
import { contentRead } from "../../recall/scope/content-read";
import { type ReadScope, scopeReader } from "../../recall/scope/read-scope";
import { prefetchTranscriptEvidence } from "../../recall/search/memory-search";
import { readCopiedNode } from "../../recall/temporal/copied-node";
import { searchTemporalFallback } from "../../../test-support/temporal/fallback";
import { resolveTemporalRecall } from "../../recall/temporal/recall";
import { renderMemoryProjection } from "../../sources/lifecycle/memory-lineage";
import { copyText } from "./transcript-copy";
import { convertTranscript, settleTranscriptCopy } from "./turn-conversion";

const COPIED = "agent-copied";
const FRESH = "agent-newest";
const HIDDEN = "hidden";
const at = "2026-12-28T10:00:00.000Z";
const conversations: Readonly<Record<string, { readonly text: string; readonly quote: string }>> = {
	plain: { text: "User: where is the plainneedle?\nAssistant: in the drawer", quote: "plainneedle" },
	spaces: {
		text: "User: trailing  \r\nspacesneedle\t\r\n\r\nAssistant: done  \r\n\r\n",
		quote: "User: trailing\nspacesneedle\n\nAssistant: done",
	},
	tools: {
		text: "User: go\nTool: hidden result\nstill hidden\nAssistant: toolsneedle finished\n\n\n\nmore",
		quote: "toolsneedle finished",
	},
	large: {
		text: Array.from({ length: 1200 }, (_, i) => `User: message ${i} ${"filler é🙂 ".repeat(12)}`)
			.join("\n")
			.concat("\nAssistant: largeneedle at the end"),
		quote: "largeneedle at the end",
	},
	[HIDDEN]: { text: "User: classified hiddenneedle", quote: "hiddenneedle" },
};
const names = Object.keys(conversations);
const path = (agent: string, key: string) => `transcripts/codex/transcript.jsonl#${agent}-${key}`;

let root = "";
let label = 0;

function inDb<T>(read: (db: ReadDb) => T): Promise<T> {
	return getDbAccessor().withReadDbAsync(read);
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "copy-parity-"));
	mkdirSync(join(root, "memory"));
	process.env.SIGNET_PATH = root;
	await initTestDbAccessor(join(root, "memory", "memories.db"), { agentsDir: root });
	getSyncDbAccessor().withWriteTx((db) => {
		db.prepare("INSERT INTO classifications(id,name,created_at) VALUES('cls_hidden','Hidden','now')").run();
		label = compartmentFor(db, ["cls_hidden"]) ?? 0;
		for (const agent of [COPIED, FRESH]) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES(?,?,?,?)").run(agent, agent, at, at);
			db.prepare(
				"INSERT INTO dreaming_passes(id,agent_id,mode,status,created_at) VALUES(?,?,'incremental','completed',?)",
			).run(`pass-${agent}`, agent, at);
			for (const [i, [key, { text }]] of Object.entries(conversations).entries()) {
				const time = new Date(Date.parse(at) + i * 60_000).toISOString();
				const compartment = key === HIDDEN ? label : null;
				const project = key === "plain" ? "/one" : "/two";
				const fresh = agent === FRESH;
				db.prepare(
					"INSERT INTO session_transcripts(agent_id,session_key,content,content_hash,harness,project,created_at,updated_at,completed_at,compartment_id) VALUES(?,?,?,?,'codex',?,?,?,?,?)",
				).run(agent, key, text, `hash-${key}`, project, time, time, time, compartment);
				db.prepare(
					"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,project,harness,captured_at,ended_at,memory_sentence,memory_sentence_quality,content,updated_at,source_mtime_ms,compartment_id) VALUES(?,?,?,'transcript',?,?,?,?,'codex',?,?,?,'fallback',?,?,?,?)",
				).run(
					agent,
					path(agent, key),
					`sha-${key}`,
					key,
					key,
					`token-${agent}-${key}`,
					project,
					time,
					time,
					`Session ${key} captured durable transcript context, preserved lineage metadata, and recorded this artifact for MEMORY.md projection and later drill-down.`,
					fresh ? "" : copyText("artifact", text),
					time,
					Date.parse(time),
					compartment,
				);
				db.prepare(
					"INSERT INTO session_summaries(id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,source_type,source_ref,meta_json,created_at,compartment_id) VALUES(?,?,0,'session',?,9,?,?,?,'codex',?,'transcript',?,'{}',?,?)",
				).run(
					`transcript:${agent}:${key}`,
					project,
					fresh ? "" : copyText("summary", text),
					time,
					time,
					key,
					agent,
					key,
					time,
					compartment,
				);
				db.prepare(
					"INSERT INTO dreaming_evidence_consumption(agent_id,source_kind,source_id,source_captured_at,source_entry_id,source_revision,delivered_offset,source_length,pass_id,updated_at,compartment_id) VALUES(?,'artifact',?,?,'',?,1,10,?,?,?)",
				).run(agent, path(agent, key), time, `sha-${key}`, `pass-${agent}`, at, compartment);
			}
		}
	});
});

afterAll(async () => {
	await closeDbAccessor();
	await closeDbOwner();
	rmSync(root, { recursive: true, force: true });
});

type Read = (input: { agent: string; key: string; scope: ReadScope; quote: string }) => unknown;

function temporal(facet: "session" | "source" | "captured", query: (key: string, quote: string) => string): Read {
	return async ({ agent, key, scope, quote }) =>
		(
			(
				await resolveTemporalRecall({
					query: query(key, quote),
					time: { start: "2026-12-28T00:00:00.000Z", end: "2026-12-29T00:00:00.000Z", facets: [facet] },
					limit: 10,
					agentId: scope.reach.kind === "all" ? agent : scope.reach.agentId,
					readScope: scope,
				})
			).response?.results ?? []
		).map((row) => ({ ...row, id: null, subject_id: null }));
}

const readers: Readonly<Record<string, Read>> = {
	"episodic artifact": ({ agent, key, scope }) =>
		inDb((db) => readEpisodicSource(db, { agentId: agent, from: `artifact:${path(agent, key)}`, readScope: scope })),
	"episodic artifact owners": ({ agent, key, scope }) =>
		inDb((db) => findEpisodicSourceAgentIds(db, `artifact:${path(agent, key)}`, { readScope: scope })),
	"recent sources": ({ agent, scope }) =>
		inDb((db) =>
			readRecentEpisodicSources(db, agent, 50, undefined, null, "newest", null, undefined, { readScope: scope }).map(
				({ kind, id }) => `${kind}:${id}`,
			),
		),
	"evidence search": ({ agent, scope, quote }) =>
		inDb((db) =>
			searchEpisodicSources(db, { agentId: agent, query: quote, readScope: scope }).map(
				({ kind, id }) => `${kind}:${id}`,
			),
		),
	"evidence count": ({ agent, scope }) =>
		inDb((db) =>
			countEpisodicDreamingEvidenceSources(db, agent, ["artifact", "transcript", "summary"], 100, { readScope: scope }),
		),
	"unread artifact": ({ agent, key }) =>
		inDb((db) =>
			pendingDreamingEvidenceContinuations(db, agent, 50, "artifact", key === HIDDEN ? label : null).filter(
				({ id }) => id === path(agent, key),
			),
		),
	"source eligibility": ({ scope }) => inDb((db) => readableSourceHasEligibleEvidence(db, scope, "none")),
	"token backlog": ({ agent, key }) =>
		inDb((db) => getDreamingEpisodicTokenBacklogInDb(db, agent, key === HIDDEN ? label : null)),
	"ontology evidence": ({ agent, key, scope, quote }) =>
		resolveOntologyEvidenceRef(
			knowledgeReadDb(scope),
			agent,
			{ sourceKind: "artifact", sourceId: null, sourcePath: path(agent, key), memoryId: null, quote, reference: null },
			scope,
		),
	"claim trace": ({ agent, key, scope }) =>
		readKnowledgeTraceSource(knowledgeReadDb(scope), {
			kind: "artifact",
			agentId: agent,
			id: path(agent, key),
			candidates: [path(agent, key)],
		}),
	"temporal sessions": temporal("session", () => ""),
	"temporal artifacts": temporal("captured", () => ""),
	"temporal sources": temporal("source", () => ""),
	"temporal session words": temporal("session", (key) => `${key}needle`),
	"temporal artifact words": temporal("captured", (key) => `${key}needle`),
	"temporal fallback": ({ agent, key, scope }) =>
		scope.compartments === "all" ? null : searchTemporalFallback({ query: `${key}needle`, agentId: agent, limit: 5 }),
	"summary list": async ({ agent, scope }) =>
		(
			await contentRead(scopeReader(scope), { op: "summaries", depth: 0, sessionKey: null, limit: 50, offset: 0 })
		).result.summaries.filter((row) => row.agentId === agent),
	"summary node": async ({ agent, key, scope }) => {
		const { result } = await contentRead(scopeReader(scope), {
			op: "summary_expand",
			id: `transcript:${agent}:${key}`,
			agentId: agent,
			includeTranscript: true,
			transcriptCharLimit: 2000,
		});
		return result && { ...result, node: await readCopiedNode(result.node, agent, scope) };
	},
	"recall evidence": async ({ agent, key, scope }) =>
		[
			...((
				await prefetchTranscriptEvidence(undefined, {}, `${key}needle`, 5, 5, Date.now() + 30_000, undefined, scope)
			)?.results.values() ?? []),
		].map((row) => row && { ...row, score: null }),
	projection: async ({ agent, scope }) => await renderMemoryProjection(agent, scope),
	"authored export": async ({ agent, key, scope }) => {
		const reader = scopeReader(scope);
		for (let cursor = 0; ; ) {
			const page = await contentRead(reader, {
				op: "export",
				table: "memory_artifacts",
				author: null,
				cursor,
				limit: 1,
				expectedScopeFingerprint: null,
			});
			const row = page.result.rows[0];
			if (row?.table !== "memory_artifacts") return null;
			cursor = row.exportCursor;
			if (row.sourcePath === path(agent, key))
				return { ...row, exportCursor: null, content: copyText("artifact", row.content ?? "") };
		}
	},
};

const wide = (agentId: string): ReadScope =>
	localReaderScope({ reach: { kind: "own", agentId }, compartments: "all", projects: null });
const scopes: Readonly<Record<string, (agentId: string) => ReadScope>> = {
	own: (agentId) => localReaderScope({ reach: { kind: "own", agentId }, compartments: [], projects: null }),
	classified: wide,
	"one project": (agentId) =>
		localReaderScope({ reach: { kind: "own", agentId }, compartments: [], projects: ["/one"] }),
	"another agent": () =>
		localReaderScope({ reach: { kind: "own", agentId: "nobody" }, compartments: [], projects: null }),
};

const LENGTH_DEPENDS_ON_AGENT = new Set(["projection"]);

async function observe(agent: string): Promise<Map<string, string>> {
	const seen = new Map<string, string>();
	for (const [name, read] of Object.entries(readers)) {
		if (agent === FRESH && LENGTH_DEPENDS_ON_AGENT.has(name)) continue;
		for (const [scope, build] of Object.entries(scopes))
			for (const key of names) {
				const quote = conversations[key]?.quote ?? "";
				const value = await read({ agent, key, scope: build(agent), quote });
				seen.set(`${name} / ${scope} / ${key}`, (JSON.stringify(value) ?? "undefined").replaceAll(agent, "AGENT"));
			}
	}
	return seen;
}

function expectSame(actual: ReadonlyMap<string, string>, expected: ReadonlyMap<string, string>): void {
	for (const [name, value] of expected) {
		const other = actual.get(name);
		if (other === undefined) continue;
		if (other === value) continue;
		let from = 0;
		while (other[from] === value[from]) from++;
		expect(`${name}: ${other.slice(Math.max(0, from - 60), from + 100)}`).toBe(
			`${name}: ${value.slice(Math.max(0, from - 60), from + 100)}`,
		);
	}
}

test("every reader of a copy answers the same after the copy was emptied and when it never had text", async () => {
	const before = await observe(COPIED);
	for (const name of [
		"episodic artifact",
		"claim trace",
		"unread artifact",
		"summary node",
		"recall evidence",
		"authored export",
	])
		for (const key of names)
			expect(`${name}: ${before.get(`${name} / classified / ${key}`)}`).toContain(
				JSON.stringify(
					name === "recall evidence" || name === "summary node" ? `${key}needle` : conversations[key]?.quote,
				).slice(1, -1),
			);
	expectSame(await observe(FRESH), before);

	const owner = await getDbOwner();
	const signal = new AbortController().signal;
	const step = async (op: "next" | "next-copy") => {
		for (;;) {
			const reply = await dbOwnerConvertTranscript(owner, { op, later: [] }, {});
			if (reply.kind === "indexing") await Bun.sleep(20);
			else if (reply.kind === "candidate")
				expect(await convertTranscript(owner, reply.candidate.source, signal)).toBe("converted");
			else if (reply.kind === "copy")
				expect(await settleTranscriptCopy(owner, reply.candidate, signal)).toBe("emptied");
			else return;
		}
	};
	await step("next");
	expectSame(await observe(COPIED), before);
	await step("next-copy");
	expect(
		await inDb((db) =>
			db
				.prepare(
					"SELECT (SELECT count(*) FROM memory_artifacts WHERE content<>'')+(SELECT count(*) FROM session_summaries WHERE content<>'') AS filled",
				)
				.get(),
		),
	).toEqual({ filled: 0 });
	const after = await observe(COPIED);
	expect([...after.keys()]).toEqual([...before.keys()]);
	expectSame(after, before);
	expectSame(await observe(FRESH), before);
}, 600_000);
