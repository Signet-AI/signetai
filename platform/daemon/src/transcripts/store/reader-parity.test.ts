import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { localReaderScope } from "../../../test-support/reader-scope";
import { readTranscriptTail } from "../../agents/cross-agent/inspect";
import { assembleInheritedContextBlock, resolveParentSession } from "../../agents/cross-agent/subagent-context";
import { closeDbAccessor, getDbAccessor, prepareTypedStatement, type ReadDb } from "../../db/owner/accessor";
import {
	closeDbOwner,
	dbOwnerCaptureTransition,
	dbOwnerConvertTranscript,
	dbOwnerTranscriptOperation,
	getDbOwner,
} from "../../db/owner/runtime";
import {
	pendingDreamingEvidenceContinuations,
	probeSourceEvidenceDrain,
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
import { getPredictedContextMemories } from "../../memory/candidates";
import { resolveOntologyEvidenceRef } from "../../ontology/evidence/evidence";
import { knowledgeReadDb, readKnowledgeTraceSource } from "../../ontology/graph/hygiene";
import { contentRead, type ContentReadOf } from "../../recall/scope/content-read";
import { type ReadScope, scopeReader } from "../../recall/scope/read-scope";
import { recoverMissingSessionEndOnClearStart } from "../recovery/session-end";
import { fixture, now } from "./__tests__/turn-rows";
import { canonicalTranscriptPath } from "./jsonl";
import {
	ensureCanonicalTranscriptHistory,
	findStaleLiveSessions,
	getStoredSessionTranscriptInfoAsync,
	readStoredSessionScopesAsync,
	storedSessionScopeKey,
} from "./session-transcripts";
import { readTranscriptPrefix } from "./transcript-reader";
import { convertTranscript } from "./turn-conversion";
import { PART_BYTES } from "./turn-parts";
import { stageTurnBatch } from "./turn-rows";

const TEXT = "agent-text";
const ROWS = "agent-rows";
const OLD = "agent-old";
const HIDDEN = "hidden";
const GONE = "gone";
const ABSENT = "none";
const OPEN = "open";
const word = "boundaryneedle";
const boundary = `User: ${"é".repeat((PART_BYTES - 7 - 5) / 2)}${word}🙂${"🙂".repeat(20_000)}`;

const conversations: Readonly<Record<string, { readonly text: string; readonly needle: string }>> = {
	short: { text: "User: where is the shortneedle?\nAssistant: response in the drawer", needle: "shortneedle" },
	large: {
		text: Array.from(
			{ length: 6000 },
			(_, i) =>
				`${i % 2 ? "Assistant" : "User"}: response ${i} ${"filler é🙂 ".repeat(40)}${i === 5990 ? "largeneedle" : ""}`,
		).join("\n"),
		needle: "largeneedle",
	},
	crlf: { text: "User: first response\r\nsecond crlfneedle\r\nAssistant: done\r\n", needle: "crlfneedle" },
	blank: { text: "User: one\n\n\nblankneedle\n\nAssistant:\n\nresponse\n\n", needle: "blankneedle" },
	roles: {
		text: "Notes before\nUser: quoted\n  Assistant: indented roleneedle\nSystem: response\nhuman: lower\nAssistant : spaced",
		needle: "roleneedle",
	},
	turn: {
		text: `User: go\nAssistant: ${"long response line with words\n".repeat(7000)}turnneedle`,
		needle: "turnneedle",
	},
	boundary: { text: boundary, needle: word },
	secret: {
		text: `User: ${"padding words here ".repeat(2000)}\nAssistant: token=abcdefgh12345678 secretneedle ${"tail response ".repeat(260)}`,
		needle: "secretneedle",
	},
};
const names = Object.keys(conversations);

let root = "";
let path = "";
let hidden = 0;

function seed(sessionKey: string, text: string, state: { compartmentId?: number; deleted?: boolean; open?: boolean }) {
	const target = { agentId: ROWS, sessionKey, compartmentId: state.compartmentId ?? null };
	const { handle, db, owner, head, merge, prepare, render } = fixture(path, false, target);
	try {
		const insert = db.prepare(
			"INSERT INTO session_transcripts(agent_id,session_key,content,content_hash,created_at,turn_storage,compartment_id,harness,project,source_id) VALUES(?,?,?,?,?,?,?,'claude-code',?,?)",
		);
		const project = state.open ? "/open" : "/repo";
		const source = `source-${sessionKey}`;
		insert.run(ROWS, sessionKey, "", null, now, 1, target.compartmentId, project, source);
		merge(text);
		const rendered = render();
		expect(rendered === text).toBe(true);
		const hash = createHash("sha256").update(rendered).digest("hex");
		for (const agent of [TEXT, OLD])
			insert.run(agent, sessionKey, rendered, hash, now, 0, target.compartmentId, project, source);
		const { stage, plan } = prepare(`${rendered}\nUser: unpublished response`);
		for (const [i, batch] of plan.batches.entries()) stageTurnBatch(owner, target, stage, batch, i, now);
		db.prepare("UPDATE session_transcript_turns SET retired=? WHERE session_key=? AND revision<=?").run(
			head().turn_revision + 1,
			sessionKey,
			head().turn_revision,
		);
		const at = new Date(Date.parse(now) + names.indexOf(sessionKey) * 1000).toISOString();
		db.prepare(
			"UPDATE session_transcripts SET updated_at=?,completed_at=?,turn_storage=IIF(deleted.yes,2,turn_storage),content=IIF(deleted.yes,'',content) FROM (SELECT ? AS yes) deleted WHERE session_key=?",
		).run(at, state.open ? null : at, state.deleted ? 1 : 0, sessionKey);
	} finally {
		handle.close();
	}
}

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "transcript-parity-"));
	path = join(root, "memory", "memories.db");
	mkdirSync(join(root, "memory"));
	const { handle, db } = fixture(path, false);
	db.exec(
		"INSERT INTO classifications(id,name,created_at) VALUES('cls_hidden','Hidden','now'); INSERT INTO compartments(key) VALUES('cls_hidden'); INSERT INTO compartment_members SELECT id,'cls_hidden' FROM compartments WHERE key='cls_hidden'",
	);
	hidden = Number(db.prepare("SELECT id FROM compartments WHERE key='cls_hidden'").get()?.id);
	const every = [...names, HIDDEN, GONE, ABSENT, OPEN];
	for (const agent of [TEXT, ROWS, OLD]) {
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES(?,?,?,?)").run(agent, agent, now, now);
		db.prepare(
			"INSERT INTO dreaming_passes(id,agent_id,mode,status,created_at) VALUES(?,?,'incremental','completed',?)",
		).run(`pass-${agent}`, agent, now);
		db.prepare(
			"INSERT INTO memories(id,content,type,importance,project,agent_id,created_at,updated_at,updated_by) VALUES(?,'The response filler belongs here','fact',0.8,'/repo',?,?,?,'test')",
		).run(`memory-${agent}`, agent, now, now);
		for (const key of every)
			db.prepare(
				"INSERT INTO session_summaries(id,agent_id,depth,kind,content,earliest_at,latest_at,created_at,session_key,source_type) VALUES(?,?,0,'session',?,?,?,?,?,'summary')",
			).run(`node-${agent}-${key}`, agent, conversations[key]?.needle ?? "summary", now, now, now, key);
	}
	handle.close();
	for (const [key, { text }] of Object.entries(conversations)) seed(key, text, {});
	seed(HIDDEN, "User: classified response text", { compartmentId: hidden });
	seed(GONE, "User: tombstone response text", { deleted: true });
	seed(OPEN, "User: still open", { open: true });
	await initTestDbAccessor(path, { agentsDir: root });
	getSyncDbAccessor().withWriteTx((db) => {
		for (const agent of [TEXT, ROWS, OLD])
			for (const key of [...names, HIDDEN, GONE]) {
				const head = prepareTypedStatement<{
					completed_at: string;
					content_hash: string;
					compartment_id: number | null;
				}>(
					db,
					"SELECT completed_at,content_hash,compartment_id FROM session_transcripts WHERE agent_id=? AND session_key=?",
				).get(agent, key);
				if (!head) throw new Error("Head missing");
				db.prepare(
					"INSERT INTO dreaming_evidence_consumption(agent_id,source_kind,source_id,source_captured_at,source_entry_id,source_revision,delivered_offset,source_length,pass_id,updated_at,compartment_id) VALUES(?,'transcript',?,?,?,?,1,10,?,?,?)",
				).run(
					agent,
					key,
					head.completed_at,
					`source-${key}`,
					head.content_hash,
					`pass-${agent}`,
					now,
					head.compartment_id,
				);
			}
	});
});

afterAll(async () => {
	await closeDbAccessor();
	await closeDbOwner();
	rmSync(root, { recursive: true, force: true });
});

const MARKERS = new Set([
	"contentHash",
	"sourceRevision",
	"revision",
	"exportRevision",
	"exportCursor",
	"scopeFingerprint",
]);

function comparable(value: unknown, key: string, markers: ReadonlySet<string> = MARKERS): string {
	return (JSON.stringify(value, (name, item: unknown) => (markers.has(name) ? undefined : item)) ?? "undefined")
		.replaceAll(ROWS, TEXT)
		.replaceAll(`"${key}"`, '"KEY"')
		.replaceAll(`-${key}"`, '-KEY"');
}

function expectSame(actual: string, expected: string): void {
	if (actual === expected) return;
	let at = 0;
	while (actual[at] === expected[at]) at++;
	expect(actual.slice(Math.max(0, at - 80), at + 80)).toBe(expected.slice(Math.max(0, at - 80), at + 80));
	expect(actual.length).toBe(expected.length);
}

type Read = (input: { agent: string; key: string; scope: ReadScope; needle: string }) => unknown;

function inDb<T>(read: (db: ReadDb) => T): Promise<T> {
	return getDbAccessor().withReadDbAsync(read);
}

async function exportedText(agent: string, key: string, scope: ReadScope): Promise<unknown> {
	const reader = scopeReader(scope);
	let cursor = 0;
	for (;;) {
		const page = await contentRead(reader, {
			op: "export",
			table: "session_transcripts",
			author: null,
			cursor,
			limit: 1,
			expectedScopeFingerprint: null,
		});
		const row = page.result.rows[0];
		if (row?.table !== "session_transcripts") return null;
		cursor = row.exportCursor;
		if (row.sessionKey !== key || row.agentId !== agent) continue;
		const bytes = Buffer.byteLength(row.content ?? "");
		const parts: Buffer[] = [];
		for (let offset = 0; offset < bytes; offset += 700_001) {
			const part = await contentRead(reader, {
				op: "export_content",
				table: "session_transcripts",
				author: null,
				row: cursor,
				offset,
				length: 700_001,
				expectedBytes: bytes,
				expectedUpdatedAt: row.updatedAt,
				expectedRevision: row.exportRevision,
				expectedScopeFingerprint: page.result.scopeFingerprint,
			});
			if (part.result.contentHex === null) throw new Error("Export page missing");
			parts.push(Buffer.from(part.result.contentHex, "hex"));
		}
		expect(Buffer.concat(parts).toString("utf8") === row.content).toBe(true);
		return row;
	}
}

async function importExport(agent: string, key: string, scope: ReadScope): Promise<unknown> {
	const reader = scopeReader(scope);
	let cursor: ContentReadOf<"sources.import.export">["cursor"] = null;
	for (;;) {
		const { result: row } = await contentRead(reader, {
			op: "sources.import.export",
			agentId: agent,
			harnesses: ["claude-code"],
			since: null,
			until: null,
			cursor,
			offset: 0,
		});
		if (!row) return null;
		cursor = { createdAt: row.createdAt, sessionKey: row.sessionKey, agentId: row.agentId };
		if (row.sessionKey !== key) continue;
		const parts: Buffer[] = [];
		for (let offset = 0; offset < row.bytes; offset += 1024 * 1024) {
			const { result: part } = await contentRead(reader, {
				op: "sources.import.export.content",
				agentId: agent,
				sessionKey: key,
				createdAt: row.createdAt,
				revision: row.revision,
				offset,
			});
			if (part === null) throw new Error("Import export page missing");
			parts.push(Buffer.from(part.contentHex, "hex"));
		}
		return { row, text: Buffer.concat(parts).toString("utf8") };
	}
}

function transcripts(mode: "list" | "detail" | "search"): Read {
	return async ({ key, scope }) =>
		(
			await contentRead(scopeReader(scope), {
				op: "transcripts",
				mode,
				sessionKey: key,
				query: mode === "search" ? key : null,
				excludeSessionKey: null,
				limit: 5,
			})
		).result;
}

const scoped: Readonly<Record<string, Read>> = {
	"inherited context tail": ({ agent, key, scope }) =>
		inDb((db) =>
			assembleInheritedContextBlock(
				db,
				{ sessionKey: key, agentId: agent, source: "explicit" },
				{ inheritContext: true, tailChars: 3000 },
				scope,
			),
		),
	"inherited context whole": ({ agent, key, scope }) =>
		inDb((db) =>
			assembleInheritedContextBlock(
				db,
				{ sessionKey: key, agentId: agent, source: "explicit" },
				{ inheritContext: true, tailChars: 5_000_000 },
				scope,
			),
		),
	"episodic source": ({ agent, key, scope }) =>
		inDb((db) => readEpisodicSource(db, { agentId: agent, from: `transcript:${key}`, readScope: scope })),
	"recent episodic sources": ({ agent, key, scope }) =>
		inDb((db) =>
			readRecentEpisodicSources(db, agent, 5, ["transcript"], null, "newest", null, [{ kind: "transcript", id: key }], {
				readScope: scope,
			}),
		),
	"episodic search": ({ agent, key, scope, needle }) =>
		inDb((db) =>
			searchEpisodicSources(db, {
				agentId: agent,
				query: `${needle} neverpresentterm`,
				kind: "transcript",
				readScope: scope,
				candidateRefs: [{ kind: "transcript", id: key }],
			}),
		),
	"episodic owners": ({ agent, key, scope }) =>
		inDb((db) => findEpisodicSourceAgentIds(db, `transcript:${key}`, { readScope: scope }).includes(agent)),
	"ontology evidence": ({ agent, key, scope, needle }) =>
		resolveOntologyEvidenceRef(
			knowledgeReadDb(scope),
			agent,
			{ sourceKind: "transcript", sourceId: key, sourcePath: null, quote: needle, reference: null },
			scope,
		),
	"claim trace source": ({ agent, key, scope }) =>
		readKnowledgeTraceSource(knowledgeReadDb(scope), {
			kind: "transcript",
			agentId: agent,
			id: key,
			candidates: [key],
		}),
	"transcript list": transcripts("list"),
	"transcript detail": transcripts("detail"),
	"transcript exact search": transcripts("search"),
	"summary expand": async ({ agent, key, scope }) =>
		(
			await contentRead(scopeReader(scope), {
				op: "summary_expand",
				id: `node-${agent}-${key}`,
				agentId: agent,
				includeTranscript: true,
				transcriptCharLimit: 12_000,
			})
		).result,
	"authored export": ({ agent, key, scope }) => exportedText(agent, key, scope),
	"import export": ({ agent, key, scope }) => importExport(agent, key, scope),
};

const unscoped: Readonly<Record<string, Read>> = {
	"source eligibility": ({ key, scope }) => inDb((db) => readableSourceHasEligibleEvidence(db, scope, `source-${key}`)),
	"stored transcript": ({ agent, key }) => getStoredSessionTranscriptInfoAsync(key, agent),
	"stored metadata": ({ agent, key }) =>
		getStoredSessionTranscriptInfoAsync(key, agent, getDbAccessor(), undefined, false),
	"inspected tail": ({ agent, key }) => readTranscriptTail(agent, key, 5),
	"stored prefix": ({ agent, key }) =>
		inDb((db) => {
			const prefix = readTranscriptPrefix(db, agent, key, PART_BYTES + 3);
			return prefix && Buffer.from(prefix).toString("hex");
		}),
	"unscoped ontology evidence": ({ agent, key, needle }) =>
		resolveOntologyEvidenceRef(knowledgeReadDb(), agent, {
			sourceKind: "transcript",
			sourceId: key,
			sourcePath: null,
			quote: needle,
			reference: null,
		}),
	"evidence continuation": ({ agent, key }) =>
		inDb((db) =>
			pendingDreamingEvidenceContinuations(db, agent, 50, "transcript").filter((source) => source.id === key),
		),
	"evidence drain": ({ agent, key }) =>
		inDb((db) => probeSourceEvidenceDrain(db, agent, `source-${key}`, { maxRenders: 5 }).status),
};

function scopeFor(agentId: string, compartments: ReadScope["compartments"] = []): ReadScope {
	return localReaderScope({ reach: { kind: "own", agentId }, compartments, projects: null });
}

async function outcome(
	read: Read,
	agent: string,
	key: string,
	compartments?: ReadScope["compartments"],
	markers?: ReadonlySet<string>,
) {
	const needle = conversations[key]?.needle ?? "classified";
	return comparable(await read({ agent, key, scope: scopeFor(agent, compartments), needle }), key, markers);
}

describe("readers return the same for a session stored as text and as rows", () => {
	for (const [label, read] of Object.entries({ ...scoped, ...unscoped }))
		test(label, async () => {
			for (const key of names) {
				const text = await outcome(read, TEXT, key);
				expectSame(await outcome(read, ROWS, key), text);
				expect(text === (await outcome(read, TEXT, ABSENT))).toBe(false);
			}
			for (const agent of [TEXT, ROWS])
				expectSame(await outcome(read, agent, GONE), await outcome(read, agent, ABSENT));
		});

	for (const [label, read] of Object.entries(scoped))
		test(`${label} hides a classified session`, async () => {
			for (const agent of [TEXT, ROWS]) {
				expectSame(await outcome(read, agent, HIDDEN), await outcome(read, agent, ABSENT));
				expect((await outcome(read, agent, HIDDEN, "all")) === (await outcome(read, agent, ABSENT, "all"))).toBe(false);
			}
		});
});

test("the Dreaming term match stops at a NUL character, for a whole text for good and for rows until the next part", () => {
	const f = fixture();
	try {
		const text = "User: beforenul\u0000samepart\nAssistant: laterturn";
		f.merge(text);
		f.db.prepare("UPDATE session_transcripts SET content=? WHERE agent_id='bob'").run(text);
		f.db.exec(`UPDATE session_transcripts SET completed_at='${now}',updated_at='${now}'`);
		const found = (agentId: string) =>
			["beforenul", "samepart", "laterturn"].filter(
				(query) => searchEpisodicSources(f.db, { agentId, kind: "transcript", query }).length > 0,
			);
		expect(found("bob")).toEqual(["beforenul"]);
		expect(found("alice")).toEqual(["beforenul", "laterturn"]);
	} finally {
		f.handle.close();
	}
});

test("full-text search finds the same sessions, and the owner finishes the index work", async () => {
	const search = async (agent: string, query: string) => {
		const { result } = await contentRead(scopeReader(scopeFor(agent)), {
			op: "transcripts",
			mode: "search",
			sessionKey: null,
			query,
			excludeSessionKey: null,
			limit: 20,
		});
		if (result.mode !== "search") throw new Error("Wrong answer mode");
		return result.hits.map(({ transcript }) => transcript.sessionKey).sort();
	};
	const compare = async () => {
		for (const { needle } of [...Object.values(conversations), { needle: "response" }]) {
			const text = await search(TEXT, needle);
			expect([needle, await search(ROWS, needle)]).toEqual([needle, text]);
		}
		expect(await search(ROWS, "classified")).toEqual([]);
		expect(await search(ROWS, "tombstone")).toEqual([]);
	};
	await compare();
	const waiting = () =>
		inDb((db) => db.prepare("SELECT 1 FROM fts_shard_dirty WHERE base='session_transcript_turns_fts'").get());
	for (let i = 0; (await waiting()) && i < 400; i++) await Bun.sleep(50);
	expect(await waiting()).toBeFalsy();
	await compare();
});

test("converting stored sessions changes no reader, no marker and no Dreaming state", async () => {
	const readRevision = new Set(["revision", "exportRevision"]);
	const observe = async () => {
		const seen: string[] = [];
		for (const [label, read] of Object.entries({ ...scoped, ...unscoped }))
			for (const key of [...names, HIDDEN, GONE])
				seen.push(`${label} ${key} ${await outcome(read, OLD, key, undefined, readRevision)}`);
		for (const [label, read] of Object.entries(scoped))
			seen.push(`${label} classified ${await outcome(read, OLD, HIDDEN, "all", readRevision)}`);
		const dreaming = await inDb(async (db) => ({
			backlog: await getDreamingEpisodicTokenBacklogInDb(db, OLD),
			classified: await getDreamingEpisodicTokenBacklogInDb(db, OLD, hidden),
			eligible: countEpisodicDreamingEvidenceSources(db, OLD, ["transcript"], 100, { readScope: scopeFor(OLD) }),
			consumed: db.prepare("SELECT * FROM dreaming_evidence_consumption WHERE agent_id=? ORDER BY source_id").all(OLD),
			memoryHead: db.prepare("SELECT revision,is_current FROM memory_md_heads WHERE agent_id=?").get(OLD),
			pass: db.prepare("SELECT head_base_revision FROM dreaming_passes WHERE id='during-conversion'").get(),
			heads: db
				.prepare(
					"SELECT rowid,session_key,harness,project,created_at,updated_at,completed_at,content_hash,speaker_user_id,source_id,compartment_id FROM session_transcripts WHERE agent_id=? ORDER BY session_key",
				)
				.all(OLD),
		}));
		return [...seen, JSON.stringify(dreaming)];
	};
	getSyncDbAccessor().withWriteTx((db) => {
		db.prepare(
			"UPDATE dreaming_evidence_consumption SET delivered_offset=source_length WHERE agent_id=? AND source_id<>'large'",
		).run(OLD);
		db.prepare(
			"INSERT INTO memory_md_heads(agent_id,revision,updated_at,is_current) VALUES(?,4,'now',1) ON CONFLICT(agent_id) DO UPDATE SET revision=4,is_current=1",
		).run(OLD);
		db.prepare(
			"INSERT INTO dreaming_passes(id,agent_id,mode,status,head_base_revision) VALUES('during-conversion',?,'incremental-content','running',4)",
		).run(OLD);
	});
	const before = await observe();
	expect(before.at(-1)).toContain('"memoryHead":{"revision":4,"is_current":1}');
	const owner = await getDbOwner();
	const text = () =>
		inDb((db) =>
			db.prepare("SELECT session_key FROM session_transcripts WHERE agent_id=? AND turn_storage=0").all(OLD),
		);
	const others = await inDb((db) =>
		db
			.prepare("SELECT rowid FROM session_transcripts WHERE agent_id<>?")
			.all(OLD)
			.map(({ rowid }) => Number(rowid)),
	);
	for (let i = 0; (await text()).length && i < 2000; i++) {
		const reply = await dbOwnerConvertTranscript(owner, { op: "next", later: others }, {});
		if (reply.kind === "candidate")
			expect(await convertTranscript(owner, reply.candidate.source, new AbortController().signal)).toBe("converted");
		else await Bun.sleep(20);
	}
	expect(await text()).toEqual([]);
	const after = await observe();
	for (const [i, value] of before.entries()) expectSame(after[i] ?? "", value);
}, 120_000);

test("counts, session scopes and stale sessions agree and leave out a tombstone", async () => {
	const count = (agent: string) =>
		inDb((db) => countEpisodicDreamingEvidenceSources(db, agent, ["transcript"], 100, { readScope: scopeFor(agent) }));
	expect(await count(TEXT)).toEqual({ eligible: names.length, bounded: true });
	expect(await count(ROWS)).toEqual(await count(TEXT));
	const refs = [TEXT, ROWS].flatMap((agentId) => [...names, OPEN, GONE].map((sessionKey) => ({ agentId, sessionKey })));
	const scopes = await readStoredSessionScopesAsync(refs);
	for (const ref of refs)
		expect(scopes.get(storedSessionScopeKey(ref))).toEqual({
			project: ref.sessionKey === OPEN ? "/open" : "/repo",
			hasEvidence: ref.sessionKey !== GONE,
		});
	const stale = findStaleLiveSessions(1)
		.filter(({ agentId }) => agentId !== OLD)
		.map(({ agentId, sessionKey }) => `${agentId}:${sessionKey}`);
	expect(stale.sort()).toEqual([`${ROWS}:${OPEN}`, `${TEXT}:${OPEN}`]);
});

test("project context and parent lookup agree", async () => {
	const predicted = async (agent: string) =>
		(await getPredictedContextMemories(path, "/repo", 10, 600, new Set(), scopeFor(agent))).map(({ id }) => id);
	for (const agent of [TEXT, ROWS]) expect(await predicted(agent)).toEqual([`memory-${agent}`]);
	const parent = (agentId: string) =>
		inDb((db) =>
			resolveParentSession(
				db,
				{ harness: "claude-code", project: "/open", sessionKey: "child", agentId, harnessAgentId: "sub" },
				scopeFor(agentId),
			),
		);
	for (const agentId of [TEXT, ROWS])
		expect(await parent(agentId)).toEqual({ sessionKey: OPEN, agentId, source: "claude-code" });
});

test("a clear start finds and completes the previous open session", async () => {
	for (const agent of [TEXT, ROWS]) {
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare(
				"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_key,session_id,project,transcript,source_identity,captured_at,created_at,updated_at) VALUES(?,?,'claude-code',?,?,'/open','x','live-turns:x',?,?,?)",
			).run(`job-${agent}`, agent, OPEN, OPEN, now, "2020-01-01T00:00:00.000Z", now);
		});
		const pending = await dbOwnerCaptureTransition(
			await getDbOwner(),
			{
				action: "session-pending",
				agentId: agent,
				sessionKey: "new",
				clear: { harness: "claude-code", project: "/open" },
			},
			{ operation: "test.session-pending" },
		);
		expect(pending).toBe(1);
		const request = { harness: "claude-code", project: "/open", sessionKey: "new" };
		expect(await recoverMissingSessionEndOnClearStart(request, agent, now)).toBe(OPEN);
	}
});

test("the canonical file rebuilt from the store has the same records", async () => {
	const records = async (agent: string) => {
		await ensureCanonicalTranscriptHistory(root, agent);
		return readFileSync(canonicalTranscriptPath(root, "claude-code"), "utf8")
			.trim()
			.split("\n")
			.map((line) => {
				const record: { agent_id: string; session_key: string; role: string; seq: number; content: string } =
					JSON.parse(line);
				return record;
			})
			.filter((record) => record.agent_id === agent)
			.map((record) => [record.session_key, record.role, record.seq, record.content]);
	};
	const text = await records(TEXT);
	expect(new Set(text.map(([key]) => key))).toEqual(new Set([...names, HIDDEN, OPEN]));
	expectSame(JSON.stringify(await records(ROWS)), JSON.stringify(text));
});

test("purge writes the same prefix receipts", async () => {
	const receipts = async (agentId: string, sessionKey: string) => {
		const db = await getDbAccessor().withWriteDbAsync((db) => db);
		await dbOwnerTranscriptOperation(
			await getDbOwner(),
			{
				kind: "session_transcript_delete",
				input: {
					agentId,
					sessionKey,
					hard: false,
					changedBy: "test",
					principal: { kind: "local" } as const,
					basePath: root,
				},
			},
			{ operation: "test.purge-reader-parity", lane: "write" },
		);
		return prepareTypedStatement<{ position: number; record_hash: string }>(
			db,
			"SELECT position,record_hash FROM session_transcript_deleted_positions WHERE agent_id=? AND session_key=? AND origin='row' ORDER BY position",
		).all(agentId, sessionKey);
	};
	for (const key of names) {
		const text = await receipts(TEXT, key);
		expect(text.length).toBeGreaterThan(0);
		expect(await receipts(ROWS, key)).toEqual(text);
	}
	expect(await receipts(ROWS, GONE)).toEqual([]);
});
