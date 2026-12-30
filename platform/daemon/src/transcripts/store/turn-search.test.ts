import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FTS_BASES,
	forgetDeletedTurnWordsInTx,
	hasPendingFtsAdmissionRepair,
	purgeFtsAgentPartitionsInTx,
	repairFtsAdmissionStepInTx,
	withFtsAdmissionWrites,
} from "@signet/core";
import { type CoreHandle, isolationCall, maintenanceCall, type ReaderInput } from "@signet/core-binding";
import { fixture as turnFixture, now } from "./__tests__/turn-rows";
import { TURN_INDEX_TABLES, variedTurns, wordInTable } from "./__tests__/varied-text";
import { PART_BYTES } from "./turn-parts";
import { planTurnSnapshot } from "./turn-row-merge";
import {
	appendTranscriptTurn,
	beginTurnStage,
	cleanTurnRows,
	deleteTurnRows,
	turnDeleteBudget,
	publishTurnStage,
	readTurnHead,
	stageTurnBatch,
	type TurnDb,
	type TurnScope,
} from "./turn-rows";

type Fixture = ReturnType<typeof turnFixture>;
type Db = Fixture["db"];
const BASE = "session_transcript_turns_fts";
const TEXT_BASE = "session_transcripts_fts";
const directory = mkdtempSync(join(tmpdir(), "turn-search-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const seedOrganization = `
	INSERT OR IGNORE INTO agents(id,created_at,updated_at) VALUES('alice','x','x'),('bob','x','x'),('org-agent','x','x');
	INSERT INTO users(id,username,display_name,role,status) VALUES('alice-user','alice','alice','member','active');
	INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('alice-session','alice-user','browser','h','2099-01-01T00:00:00.000Z');
	UPDATE organization SET claimed_at='2020-01-01T00:00:00.000Z',organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1;
	INSERT INTO classifications(id,name) VALUES('cls_hidden','Hidden'),('cls_shared','Shared');
	INSERT INTO classification_audience VALUES('cls_shared','user','alice-user');
	INSERT INTO compartments(id,key) VALUES(41,'cls_hidden'),(42,'cls_shared');
	INSERT INTO compartment_members VALUES(41,'cls_hidden'),(42,'cls_shared');`;

function fixture(path = ":memory:"): Fixture {
	const f = turnFixture(path, false);
	if (!f.db.prepare("SELECT 1 FROM users WHERE id='alice-user'").get()) f.db.exec(seedOrganization);
	drain(f.db);
	return f;
}

function drain(db: Db, bases: readonly (typeof FTS_BASES)[number][] = FTS_BASES): void {
	for (const each of bases)
		for (let step = 0; hasPendingFtsAdmissionRepair(db, each); step++) {
			if (step > 5000) throw new Error(`Index work did not finish: ${each}`);
			repairFtsAdmissionStepInTx(db, each);
		}
}

const at = (sessionKey: string, agentId = "alice", compartmentId: number | null = null): TurnScope => ({
	agentId,
	sessionKey,
	compartmentId,
});

function head(db: TurnDb, scope: TurnScope) {
	const row = readTurnHead(db, scope);
	if (!row) throw new Error(`No head: ${scope.sessionKey}`);
	return row;
}

function insertHead(db: Db, scope: TurnScope, content: string | null, project: string | null = null): void {
	db.prepare(
		"INSERT INTO session_transcripts(agent_id,session_key,content,project,created_at,updated_at,compartment_id,turn_storage) VALUES(?,?,?,?,?,?,?,?)",
	).run(
		scope.agentId,
		scope.sessionKey,
		content ?? "",
		project,
		now,
		now,
		scope.compartmentId,
		content === null ? 1 : 0,
	);
}

function stageRows(db: TurnDb, scope: TurnScope, text: string) {
	const revision = head(db, scope).turn_revision;
	const stage = beginTurnStage(db, scope, revision);
	while (cleanTurnRows(db, scope, stage)) {}
	const plan = planTurnSnapshot([], 0, text);
	if (plan === "read-text") throw new Error("A first snapshot reads no text");
	for (const [index, batch] of plan.batches.entries()) stageTurnBatch(db, scope, stage, batch, index, now);
	return { publish: () => publishTurnStage(db, scope, stage, plan, now) };
}

function storeRows(f: Fixture, scope: TurnScope, text: string, project: string | null = null): void {
	insertHead(f.db, scope, null, project);
	stageRows(f.owner, scope, text).publish();
}

const local = (agentId: string | null = "alice", projects: string[] | null = null): ReaderInput => ({
	principal: { kind: "local" },
	requestedReach: agentId === null ? { kind: "all" } : { kind: "own", agentId },
	projects,
	now,
});
const member = (projects: string[] | null = null): ReaderInput => ({
	principal: {
		kind: "user",
		userId: "alice-user",
		credential: { kind: "session", id: "alice-session" },
		role: "member",
		permissions: ["recall"],
		compliance: false,
		sessionId: "alice-session",
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
	},
	requestedReach: { kind: "own", agentId: "alice" },
	projects,
	now,
});

function search(
	handle: CoreHandle,
	query: string,
	reader: ReaderInput = local(),
	limit = 20,
	{ only = null, except = null }: { readonly only?: string | null; readonly except?: string | null } = {},
) {
	const answer = isolationCall(handle, "content.read", {
		reader,
		read: { op: "transcripts", mode: "search", sessionKey: only, query, excludeSessionKey: except, limit },
	});
	if (answer.op !== "transcripts" || answer.result.mode !== "search") throw new Error("Wrong answer mode");
	return answer.result.hits.map(({ transcript, rank, excerpt }) => ({
		key: transcript.sessionKey,
		agent: transcript.agentId,
		rank,
		excerpt,
	}));
}
const keys = (hits: ReturnType<typeof search>) => hits.map(({ key }) => key).sort();

function shards(db: Db): string[] {
	return db
		.prepare<{ id: number }, []>(
			`SELECT id FROM fts_shard_keys WHERE base='${BASE}' AND retired_generation IS NULL ORDER BY id`,
		)
		.all()
		.map(({ id }) => `${BASE}__admission_${id}`);
}

function indexContents(db: Db): string[] {
	const found: string[] = [];
	for (const shard of shards(db)) {
		db.exec(`INSERT INTO ${shard}(${shard}) VALUES('integrity-check')`);
		db.exec(`CREATE VIRTUAL TABLE temp.vocabulary USING fts5vocab(main,'${shard}','instance')`);
		for (const row of db.prepare("SELECT term,doc,offset FROM temp.vocabulary").all())
			found.push(JSON.stringify([row.doc, row.offset, row.term]));
		db.exec("DROP TABLE temp.vocabulary");
	}
	return found.sort();
}

function rebuild(f: Fixture): void {
	const step = (cursor: string | null) =>
		isolationCall(f.handle, "fts.partition", {
			requestId: crypto.randomUUID(),
			now,
			principal: { kind: "local" },
			action: "rebuild",
			base: BASE,
			cursor,
			budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
		});
	let result = step(null);
	for (let i = 0; !result.complete && i < 1000; i++) result = step(result.cursor ?? null);
	expect(result.complete).toBe(true);
	drain(f.db);
}

function expectIndexEqualsRebuild(f: Fixture): void {
	const before = indexContents(f.db);
	rebuild(f);
	expect(before).toEqual(indexContents(f.db));
}

const boundaryWord = "boundaryneedle";
const unbroken = `${"ab,".repeat(Math.floor((PART_BYTES - 7 - 6) / 3))}${boundaryWord},${"cd,".repeat(9000)}`;
const long = Array.from({ length: 34_000 }, (_, i) => (i === 25_000 ? "deepneedle" : `w${i % 97}`)).join(" ");
const conversations: Readonly<Record<string, string>> = {
	plain: "User: where is the zephyrine lamp?\nAssistant: in the drawer",
	spread: "User: first the quokka question\nAssistant: noted\nUser: then the marimba question\nAssistant: noted too",
	code: "User: open src/foo-bar.test.ts\nAssistant: it's `foo-bar.test.ts`, line 12",
	quoted: 'User: he said "hello, world" twice\nAssistant: yes',
	cjk: "User: 東京 の 天気 は？\nAssistant: 晴れ です",
	emoji: "User: ship it 🚀 rocket\nAssistant: done 🎉",
	accent: "User: meet at the café\nAssistant: Über gern",
	large: `User: read this\nAssistant: ${long}`,
	unbroken: `User: ${unbroken}`,
	other: "User: nothing to see\nAssistant: right",
};
const queries: Readonly<Record<string, readonly string[]>> = {
	zephyrine: ["plain"],
	ZEPHYRINE: ["plain"],
	"quokka marimba": ["spread"],
	"lamp marimba": ["plain", "spread"],
	"foo-bar.test.ts": ["code"],
	"bar-foo": [],
	'"hello, world"': ["quoted"],
	"---": [],
	天気: ["cjk"],
	天: [],
	"🚀": [],
	"🚀 rocket": ["emoji"],
	cafe: ["accent"],
	uber: ["accent"],
	deepneedle: ["large"],
	[boundaryWord]: ["unbroken"],
	missingword: [],
};

describe.each(["before", "after"])("sessions stored as rows, %s their index work", (stage) => {
	test("are found by the same queries as whole texts", () => {
		const f = fixture();
		try {
			for (const [key, text] of Object.entries(conversations)) {
				insertHead(f.db, at(key), text);
				storeRows(f, at(key, "bob"), text);
			}
			drain(f.db, stage === "after" ? FTS_BASES : [TEXT_BASE]);
			for (const [query, expected] of Object.entries(queries)) {
				expect([query, keys(search(f.handle, query))]).toEqual([query, [...expected].sort()]);
				expect([query, keys(search(f.handle, query, local("bob")))]).toEqual([query, [...expected].sort()]);
			}
			expect(search(f.handle, "deepneedle", local("bob"))[0]?.excerpt).toContain("deepneedle");
			expect(search(f.handle, boundaryWord, local("bob"))[0]?.excerpt).toContain(boundaryWord);
		} finally {
			f.handle.close();
		}
	});
});

test("one ranking holds both kinds, and a word count does not depend on the kind", () => {
	const f = fixture();
	try {
		const filler = Array.from({ length: 60 }, (_, i) => `filler${i}`).join(" ");
		for (let i = 0; i < 12; i++) {
			const text = `User: ${filler}\nAssistant: ${filler}`;
			if (i % 2) insertHead(f.db, at(`plain${i}`), text);
			else storeRows(f, at(`plain${i}`), text);
		}
		const once = `User: ${filler}\nAssistant: heliotrope ${filler}`;
		const often = `User: ${filler}\nAssistant: heliotrope heliotrope heliotrope ${filler}`;
		insertHead(f.db, at("text-once"), once);
		storeRows(f, at("rows-once"), once);
		insertHead(f.db, at("text-often"), often);
		storeRows(f, at("rows-often"), often);
		drain(f.db, [TEXT_BASE]);
		const pending = search(f.handle, "heliotrope");
		drain(f.db);
		const hits = search(f.handle, "heliotrope");
		expect(
			hits
				.slice(0, 2)
				.map(({ key }) => key)
				.sort(),
		).toEqual(["rows-often", "text-often"]);
		expect(
			hits
				.slice(2)
				.map(({ key }) => key)
				.sort(),
		).toEqual(["rows-once", "text-once"]);
		const rank = (key: string) => hits.find((hit) => hit.key === key)?.rank ?? 0;
		expect(rank("rows-once")).toBeCloseTo(rank("text-once"), 1);
		expect(rank("rows-often")).toBeCloseTo(rank("text-often"), 1);
		const byKey = (list: typeof hits) => list.map(({ key, excerpt }) => `${key}:${excerpt}`).sort();
		expect(byKey(pending)).toEqual(byKey(hits));
	} finally {
		f.handle.close();
	}
});

test("every mention in a session counts, wherever its turns are", () => {
	const f = fixture();
	try {
		const filler = Array.from({ length: 40 }, (_, i) => `filler${i}`).join(" ");
		const conversation = (mentions: readonly number[]) =>
			mentions
				.map(
					(n, i) =>
						`${i % 2 ? "Assistant" : "User"}: ${"heliotrope ".repeat(n)}${"lavenders1 ".repeat(6 - n)}${filler}`,
				)
				.join("\n");
		const sessions = {
			spread: conversation([1, 1, 1, 1, 1, 1, 1, 1]),
			dense: conversation([0, 0, 0, 3, 0, 0, 0, 0]),
			single: conversation([0, 1, 0, 0, 0, 0, 0, 0]),
			uneven: conversation([1, 0, 1, 0, 1, 5, 0, 0]),
		};
		for (let i = 0; i < 20; i++) insertHead(f.db, at(`rest${i}`), conversation([0, 0, 0, 0, 0, 0, 0, 0]));
		for (const [key, text] of Object.entries(sessions)) storeRows(f, at(key), text);
		drain(f.db, [TEXT_BASE]);
		const pending = search(f.handle, "heliotrope");
		drain(f.db);
		const hits = search(f.handle, "heliotrope");
		expect(hits).toEqual(pending);
		expect(hits.map(({ key }) => key).slice(2)).toEqual(["dense", "single"]);
		const rank = (key: string) => hits.find((hit) => hit.key === key)?.rank;
		expect(rank("spread")).toBe(rank("uneven"));
		expect(hits.find(({ key }) => key === "uneven")?.excerpt).toContain("heliotrope heliotrope heliotrope");
	} finally {
		f.handle.close();
	}
});

const inPart = PART_BYTES - "\nUser: ".length;

test("a word cut by a part boundary is one word, before and after its index work", () => {
	const f = fixture();
	try {
		const cut = (before: string, word: string, after: string) =>
			`${",".repeat(inPart - Buffer.byteLength(before))}${word}${after}`;
		const run = "z".repeat(3 * PART_BYTES);
		const texts = {
			tail: `User: ${cut("left", "leftsuffixneedle", ",q".repeat(5000))}`,
			head: `User: ${cut("wholeneedle", "wholeneedle", "extra ".repeat(5000))}`,
			repeated: `User: ${cut("", ",twiceneedle", ",q".repeat(5000))}`,
			marks: `User: ${cut("cafe", "cafe\u0301s", ",q".repeat(5000))}`,
			cjk: `User: ${cut("東京", "東京都庁", "。q".repeat(9000))}`,
			parts: `User: ${",".repeat(inPart - 5)}start${run}end afterneedle`,
			manyMarks: `User: ${cut(`stacked${"\u0301".repeat(200)}`, `stacked${"\u0301".repeat(300)}word`, ",q".repeat(5000))}`,
			wide: `User: ${",".repeat(inPart - 3)}${"\u1e61".repeat(60_000)}`,
		};
		for (const [key, text] of Object.entries(texts)) {
			insertHead(f.db, at(key, "bob"), text);
			storeRows(f, at(key), text);
		}
		drain(f.db, [TEXT_BASE]);
		const expected = {
			leftsuffixneedle: ["tail"],
			suffixneedle: [],
			left: [],
			wholeneedleextra: ["head"],
			wholeneedle: [],
			extra: ["head"],
			twiceneedle: ["repeated"],
			cafes: ["marks"],
			cafe: [],
			s: [],
			東京都庁: ["cjk"],
			都庁: [],
			東京: [],
			start: [],
			end: [],
			afterneedle: ["parts"],
			stackedword: ["manyMarks"],
			stacked: [],
			word: [],
		};
		const found = (agent: string) =>
			Object.fromEntries(Object.keys(expected).map((word) => [word, keys(search(f.handle, word, local(agent)))]));
		expect(found("bob")).toEqual(expected);
		expect(found("alice")).toEqual(expected);
		drain(f.db);
		expect(found("alice")).toEqual(expected);
		expect(search(f.handle, "leftsuffixneedle")[0]?.excerpt).toContain("leftsuffixneedle");
		expect(termCounts(f.db, BASE, "alice")).toEqual(termCounts(f.db, TEXT_BASE, "bob"));
	} finally {
		f.handle.close();
	}
});

test("a word with accents is found before its index work", () => {
	const f = fixture();
	try {
		const words = [
			"ṡearchword",
			"ＦＵＬＬ",
			"Ǆungla",
			"Ωmega",
			"STRASSE",
			"İstanbul",
			"naïve",
			"e\u0301clair",
			"ﬁne",
			"ѝ",
		];
		for (const [i, word] of words.entries()) storeRows(f, at(`w${i}`), `User: ${word}`);
		insertHead(f.db, at("rest"), "User: nothing");
		drain(f.db, [TEXT_BASE]);
		const asked = [...words, "searchword", "full", "ωmega", "istanbul", "naive", "eclair", "fine", "strasse", "straße"];
		const answers = () => asked.map((word) => [word, search(f.handle, word)]);
		const pending = answers();
		expect(keys(search(f.handle, "searchword"))).toEqual(["w0"]);
		drain(f.db);
		expect(pending).toEqual(answers());
	} finally {
		f.handle.close();
	}
});

test("100,000 short turns are searchable directly after their publish", () => {
	const f = fixture();
	try {
		const turns = Array.from({ length: 100_000 }, (_, i) => `User: minitoken t${i}`);
		storeRows(f, at("turns"), turns.join("\n"));
		expect(f.db.prepare("SELECT turn_count n FROM session_transcripts WHERE session_key='turns'").get()).toEqual({
			n: 100_000,
		});
		expect(keys(search(f.handle, "minitoken"))).toEqual(["turns"]);
		expect(search(f.handle, "t99999")[0]?.excerpt).toBe("User: minitoken t99999");
	} finally {
		f.handle.close();
	}
});

test("two mentions in different turns rank above one in a corpus of two sessions", () => {
	const f = fixture();
	try {
		storeRows(f, at("mentions-once"), "User: cobalt\nAssistant: violet");
		storeRows(f, at("mentions-twice"), "User: cobalt\nAssistant: cobalt");
		drain(f.db);
		const [first, second] = search(f.handle, "cobalt");
		expect([first?.key, second?.key]).toEqual(["mentions-twice", "mentions-once"]);
		expect(first?.rank).toBeLessThan(second?.rank ?? 0);
	} finally {
		f.handle.close();
	}
});

test("only a query word of several tokens can miss a mention at a part boundary", () => {
	const f = fixture();
	try {
		const text = `User: ${",".repeat(inPart - "foo-".length)}foo-bar.ts${",q".repeat(5000)}`;
		insertHead(f.db, at("seam", "bob"), text);
		storeRows(f, at("seam"), text);
		drain(f.db, [TEXT_BASE]);
		const found = (agent: string) =>
			["foo", "bar", "ts", "bar.ts", "foo-bar.ts"].map((word) => search(f.handle, word, local(agent)).length);
		expect(found("bob")).toEqual([1, 1, 1, 1, 1]);
		expect(found("alice")).toEqual([1, 1, 1, 1, 0]);
		drain(f.db);
		expect(found("alice")).toEqual([1, 1, 1, 1, 0]);
	} finally {
		f.handle.close();
	}
});

test("cut words leave the index in the statement that deletes their part, and only they do", () => {
	const f = fixture();
	try {
		const db = withFtsAdmissionWrites(f.db);
		const owner: TurnDb = { prepare: (sql) => db.prepare(sql), transaction: (work) => db.transaction(work) };
		const cutTurn = (name: string, parts: number) => {
			let text = "";
			for (let i = 0; i < parts; i++) {
				const word = `${name}cut${i}word`;
				text += `${",".repeat((i + 1) * PART_BYTES - 7 - 4 - text.length)}${word}`;
			}
			return `${text}${",".repeat(20_000)}`;
		};
		const kept = cutTurn("kept", 3);
		const text = `User: ${kept}\nUser: ${cutTurn("gone", 30)}\nUser: ${kept.replaceAll("kept", "last")}`;
		const scope = at("cut");
		insertHead(f.db, scope, null);
		stageRows(owner, scope, text).publish();
		drain(f.db);
		const count = (sql: string) => f.db.prepare<{ n: number }, []>(`SELECT ${sql} n`).get()?.n;
		const orphans = () => ({
			members: count(
				`(SELECT count(*) FROM fts_shard_members WHERE base='${BASE}' AND rowid NOT IN (SELECT id FROM session_transcript_turns))`,
			),
			journal: count(`(SELECT count(*) FROM fts_shard_dirty WHERE base='${BASE}' AND rowid>0)`),
			counted: count(
				`(SELECT coalesce(sum(row_count),0) FROM fts_shard_keys WHERE base='${BASE}')-(SELECT count(*) FROM fts_shard_members WHERE base='${BASE}')`,
			),
			entries: shards(f.db).reduce(
				(sum, shard) =>
					sum +
					(count(`(SELECT count(*) FROM ${shard}_docsize WHERE id NOT IN (SELECT id FROM session_transcript_turns))`) ??
						0),
				0,
			),
		});
		const clean = { members: 0, journal: 0, counted: 0, entries: 0 };
		const found = (name: string) =>
			[`${name}cut0word`, `${name}cut2word`, `${name}cut0`, "0word", "2word", "word"].map(
				(word) => search(f.handle, word).length,
			);
		expect(found("kept")).toEqual([1, 1, 0, 0, 0, 0]);
		expect(found("gone")).toEqual([1, 1, 0, 0, 0, 0]);

		const revision = head(owner, scope).turn_revision;
		const stage = beginTurnStage(owner, scope, revision);
		while (cleanTurnRows(owner, scope, stage)) {}
		const retire = f.db
			.prepare<{ position: Uint8Array; part: number }, []>(
				"SELECT position,part FROM session_transcript_turns WHERE position=(SELECT position FROM session_transcript_turns WHERE part=20) ORDER BY part",
			)
			.all();
		expect(retire.length).toBeGreaterThan(30);
		const batches = [retire.slice(0, 15), retire.slice(15)].map((parts) => ({ retire: parts, insert: [] }));
		for (const [i, batch] of batches.entries()) stageTurnBatch(owner, scope, stage, batch, i, now);
		publishTurnStage(owner, scope, stage, { count: 2, bytes: 2 * kept.length, change: "gone", batches }, now);
		let steps = 0;
		for (; cleanTurnRows(owner, scope); steps++) {
			expect(orphans()).toEqual(clean);
			expect(found("kept")).toEqual([1, 1, 0, 0, 0, 0]);
			expect(found("last")).toEqual([1, 1, 0, 0, 0, 0]);
			expect(found("gone")).toEqual([0, 0, 0, 0, 0, 0]);
		}
		expect(steps).toBeGreaterThan(1);
		drain(f.db);
		expect(count("(SELECT count(*) FROM session_transcript_turns)")).toBe(8);
		expectIndexEqualsRebuild(f);

		while (deleteTurnRows(owner, scope)) expect(orphans()).toEqual(clean);
		expect(orphans()).toEqual(clean);
		expect(count(`(SELECT count(*) FROM fts_shard_members WHERE base='${BASE}')`)).toBe(0);
	} finally {
		f.handle.close();
	}
});

function termCounts(db: Db, base: typeof BASE | typeof TEXT_BASE, agent: string): Map<string, number> {
	const counts = new Map<string, number>();
	const partitions = db
		.prepare<{ id: number }, [string, string]>(
			"SELECT id FROM fts_shard_keys WHERE base=? AND agent_id=? AND retired_generation IS NULL",
		)
		.all(base, agent);
	for (const { id } of partitions) {
		db.exec(`CREATE VIRTUAL TABLE temp.vocabulary USING fts5vocab(main,'${base}__admission_${id}','row')`);
		for (const { term, cnt } of db
			.prepare<{ term: string; cnt: number }, []>("SELECT term,cnt FROM temp.vocabulary")
			.all())
			counts.set(term, (counts.get(term) ?? 0) + cnt);
		db.exec("DROP TABLE temp.vocabulary");
	}
	return counts;
}

test.each([1, 2, 3, 4, 5, 6, 7, 8])("random text %d counts and finds the same words in every form", (seed) => {
	const f = fixture();
	try {
		let state = seed * 7919;
		const random = (n: number) => {
			state = (state * 1103515245 + 12345) % 2147483648;
			return Math.floor((state / 2147483648) * n);
		};
		const pick = (list: readonly string[]) => list[random(list.length)] ?? "";
		const letters = [
			[..."abcdefgxyz0189"],
			[..."éèñṡǆİßøﬁåЖѝωΣ"],
			["e\u0301", "a\u0308\u0304", "o", "n\u0303", "\u0301"],
			[..."東京都天気晴"],
			[..."한글かなカナ"],
			["🙂", "🚀", "👩‍👧", "a", "🎉b"],
		];
		const joints = [",", ".", "-", "_", "🙂", "。", "\u200b", "\u00a0", "/", "=", "\u0000"];
		const word = () => {
			const alphabet = letters[random(letters.length)] ?? [];
			return Array.from({ length: 1 + random(random(12) ? 9 : 400) }, () => pick(alphabet)).join("");
		};
		const run = (bytes: number, joint: () => string) => {
			const pieces: string[] = [];
			for (let size = 0; size < bytes; ) {
				const piece = `${word()}${joint()}`;
				pieces.push(piece);
				size += Buffer.byteLength(piece);
			}
			return pieces.join("");
		};
		const turns = Array.from({ length: 6 }, (_, i) => {
			const body = Array.from({ length: 1 + random(3) }, () =>
				random(3)
					? run(20_000 + random(150_000), () => (random(40) ? pick(joints) : ""))
					: run(random(40_000), () => (random(9) ? " " : "\n")),
			).join(" ");
			return `${i % 2 ? "Assistant" : "User"}: ${body}`;
		});
		turns.push(`User: ${pick(["a", "é", "東"]).repeat(90_000 + random(90_000))},last`);
		const text = turns.join("\n");
		insertHead(f.db, at("one", "bob"), text);
		storeRows(f, at("one"), text);
		drain(f.db, [TEXT_BASE]);
		const parts = f.db
			.prepare<{ content: string }, []>("SELECT content FROM session_transcript_turns ORDER BY position,part")
			.all();
		expect(parts.map(({ content }) => content).join("")).toBe(`\n${text}`);
		const cuts = parts.flatMap(({ content }, i) => {
			const edge = (part: string) => part.split(/[^\p{L}\p{M}\p{N}]+/u);
			const left = edge(content).at(-1) ?? "";
			const right = edge(parts[i + 1]?.content ?? "")[0] ?? "";
			return [left, right, left + right];
		});
		const words = Array.from(
			{ length: 40 },
			() => text.slice(random(text.length)).split(/[^\p{L}\p{M}\p{N}]+/u)[1] ?? "",
		);
		const asked = [...cuts, ...words].filter((each) => each && each.length < 2000);
		expect(cuts.some((each, i) => i % 3 === 0 && each && cuts[i + 1])).toBe(true);
		const phrases = Array.from(
			{ length: 20 },
			() =>
				Array.from(text.slice(random(text.length), text.length))
					.slice(1, 40)
					.join("")
					.split(/[\s\0]+/)[0] ?? "",
		).filter(Boolean);
		const phraseAnswers = () => phrases.map((each) => search(f.handle, each));
		const answers = (agent: string) => asked.map((each) => search(f.handle, each, local(agent)));
		const pending = answers("alice");
		const pendingPhrases = phraseAnswers();
		drain(f.db);
		expect(answers("alice")).toEqual(pending);
		expect(phraseAnswers()).toEqual(pendingPhrases);
		expect(pending.map(keys)).toEqual(answers("bob").map(keys));
		const counted = termCounts(f.db, BASE, "alice");
		expect(counted.size).toBeGreaterThan(50);
		expect(counted).toEqual(termCounts(f.db, TEXT_BASE, "bob"));
	} finally {
		f.handle.close();
	}
});

describe("scope", () => {
	const visible = "User: the zephyrine plan\nAssistant: noted";

	test("hidden sessions change no hit, count, rank or excerpt", () => {
		const f = fixture();
		try {
			storeRows(f, at("same"), visible, "/p");
			insertHead(f.db, at("old"), "User: zephyrine in a text", "/p");
			for (let i = 0; i < 5; i++) insertHead(f.db, at(`rest${i}`), "User: nothing here", "/p");
			drain(f.db);
			const readers = [local("alice", ["/p"]), member(["/p"])];
			const answers = () => readers.map((reader) => search(f.handle, "zephyrine plan", reader));
			const before = answers();
			expect(before.map(keys)).toEqual([
				["old", "same"],
				["old", "same"],
			]);
			const secret = "User: zephyrine plan zephyrine plan secret";
			storeRows(f, at("same", "bob"), secret, "/p");
			storeRows(f, at("elsewhere"), secret, "/q");
			f.db.exec(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('session','classified','alice','cls_hidden')",
			);
			storeRows(f, at("classified", "alice", 41), secret, "/q");
			storeRows(f, at("purging"), Array.from({ length: 30 }, () => secret).join("\n"), "/p");
			drain(f.db);
			expect(deleteTurnRows(f.owner, at("purging"), { ...turnDeleteBudget(), rows: 24 })).toBe(true);
			expect(answers()).toEqual(before);
			drain(f.db);
			expect(answers()).toEqual(before);
			expect(keys(search(f.handle, "secret", member()))).toEqual(["elsewhere"]);
			expect(keys(search(f.handle, "secret", local("bob")))).toEqual(["same"]);
			expect(keys(search(f.handle, "secret", local(null)))).toEqual(["classified", "elsewhere", "same"]);
		} finally {
			f.handle.close();
		}
	});

	test.each([
		["few", "zephyrine"],
		["many", "ubiquitous"],
	])("an index entry without a visible part in scope is dropped when %s parts match", (_, word) => {
		const f = fixture();
		try {
			const turns = (words: string, count = 1) =>
				Array.from({ length: count }, (_, i) => `User: ${words} ${i}`).join("\n");
			storeRows(f, at("mine"), `User: zephyrine ubiquitous\n${turns("ubiquitous filler", 1400)}`, "/p");
			storeRows(f, at("rest"), turns("nothing"), "/p");
			const secret = "zephyrine ubiquitous secret";
			storeRows(f, at("mine", "bob"), turns(secret), "/p");
			storeRows(f, at("elsewhere"), turns(secret), "/q");
			f.db.exec(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('session','classified','alice','cls_hidden')",
			);
			storeRows(f, at("classified", "alice", 41), turns(secret), "/p");
			storeRows(f, at("purging"), turns(secret, 30), "/p");
			insertHead(f.db, at("staged"), null, "/p");
			stageRows(f.owner, at("staged"), turns(secret));
			storeRows(f, at("retired"), `${turns(secret)}\nUser: visible`, "/p");
			const revision = head(f.owner, at("retired")).turn_revision;
			const stage = beginTurnStage(f.owner, at("retired"), revision);
			while (cleanTurnRows(f.owner, at("retired"), stage)) {}
			const retire = f.db
				.prepare<{ position: Uint8Array; part: number }, []>(
					"SELECT position,part FROM session_transcript_turns WHERE session_key='retired' AND content LIKE '%secret%'",
				)
				.all();
			const batch = { retire, insert: [] };
			stageTurnBatch(f.owner, at("retired"), stage, batch, 0, now);
			publishTurnStage(f.owner, at("retired"), stage, { count: 1, bytes: 13, change: "x", batches: [batch] }, now);
			drain(f.db);
			expect(deleteTurnRows(f.owner, at("purging"), { rows: 5, bytes: PART_BYTES, until: null })).toBe(true);
			const readers = [local("alice", ["/p"]), member(["/p"])];
			const answers = () => readers.map((reader) => search(f.handle, word, reader));
			const [own] = f.db
				.prepare<{ id: number }, []>(
					`SELECT id FROM fts_shard_keys WHERE base='${BASE}' AND agent_id='alice' AND project='/p' AND compartment_id IS NULL AND retired_generation IS NULL`,
				)
				.all();
			const shard = `${BASE}__admission_${own?.id}`;
			const hidden = "session_transcript_turns WHERE content LIKE '%secret%'";
			f.db.exec(`DELETE FROM ${shard} WHERE rowid IN (SELECT id FROM ${hidden})`);
			const clean = answers();
			expect(clean.map(keys)).toEqual([["classified", "mine"], ["mine"]]);
			const states = f.db
				.prepare(`SELECT DISTINCT agent_id||'/'||session_key AS name FROM ${hidden} ORDER BY name`)
				.all()
				.map(({ name }) => name);
			expect(states).toEqual([
				"alice/classified",
				"alice/elsewhere",
				"alice/purging",
				"alice/retired",
				"alice/staged",
				"bob/mine",
			]);
			f.db.exec(`INSERT INTO ${shard}(rowid,content) SELECT id,content FROM ${hidden}`);
			f.db.exec(`INSERT INTO ${shard}(rowid,content) VALUES(999999,'zephyrine ubiquitous')`);
			expect(answers()).toEqual(clean);
		} finally {
			f.handle.close();
		}
	});

	test("a classification job and its removal move a session stored as rows", () => {
		const f = fixture();
		try {
			f.db.exec(
				"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES('officer-user','officer','officer','admin',1,'active'); INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('officer-session','officer-user','browser','h','2099-01-01T00:00:00.000Z')",
			);
			storeRows(f, at("moving"), Array.from({ length: 130 }, (_, i) => `User: zephyrine ${i}`).join("\n"));
			storeRows(f, at("staying"), "User: zephyrine");
			drain(f.db);
			for (const [projection, store] of [
				["vec_embeddings", "embeddings"],
				["vec_embeddings_staging", "embeddings_staging"],
			] as const)
				for (let turn = 0; turn < 20; turn++)
					maintenanceCall(f.handle, "index.admissionRepairStep", {
						requestId: crypto.randomUUID(),
						now,
						scope: {
							kind: "workspaceBackup",
							principal: { kind: "workspaceMaintenance", operatorId: "turn-search", local: true },
						},
						projection,
						store,
						budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
					});
			const run = (remove: boolean) => {
				const queued = isolationCall(f.handle, "classification.mutate", {
					op: "enqueue",
					requestId: crypto.randomUUID(),
					now,
					principal: {
						kind: "user",
						userId: "officer-user",
						credential: { kind: "session", id: "officer-session" },
						role: "admin",
						permissions: ["remember", "recall", "modify", "forget", "recover", "admin", "classify", "audit"],
						compliance: true,
						sessionId: "officer-session",
						sourceKeyId: null,
						boundAgentId: null,
						allowedProjects: null,
					},
					id: "cls_hidden",
					target: { kind: "session", id: "moving", agentId: "alice" },
					remove,
				});
				if (queued.op !== "enqueue") throw new Error("Wrong answer");
				const { jobId } = queued.result;
				for (let turn = 0; turn < 500; turn++) {
					const result = isolationCall(f.handle, "classification.mutate", {
						op: "execute",
						requestId: crypto.randomUUID(),
						now,
						principal: { kind: "systemJob", jobId, agentId: "alice" },
						jobId,
					});
					if (result.op !== "execute") throw new Error("Wrong answer");
					if (result.result.status === "complete") return;
					if (remove) expect(keys(search(f.handle, "zephyrine", member()))).toEqual(["staying"]);
				}
				throw new Error("Classification job did not finish");
			};
			const visible = () => keys(search(f.handle, "zephyrine", member()));
			expect(visible()).toEqual(["moving", "staying"]);
			run(false);
			expect(visible()).toEqual(["staying"]);
			drain(f.db);
			expect(visible()).toEqual(["staying"]);
			expect(keys(search(f.handle, "zephyrine"))).toEqual(["moving", "staying"]);
			run(true);
			expect(visible()).toEqual(["moving", "staying"]);
			drain(f.db);
			expect(visible()).toEqual(["moving", "staying"]);
			expectIndexEqualsRebuild(f);
		} finally {
			f.handle.close();
		}
	});

	test.each([false, true])("a relabel in both directions, index work drained between: %s", (drained) => {
		const f = fixture();
		try {
			storeRows(f, at("moving"), Array.from({ length: 140 }, (_, i) => `User: zephyrine ${i}`).join("\n"));
			insertHead(f.db, at("rest"), "User: nothing");
			drain(f.db);
			const found = () => [member(), local()].map((reader) => keys(search(f.handle, "zephyrine", reader)));
			expect(found()).toEqual([["moving"], ["moving"]]);
			const before = search(f.handle, "zephyrine");
			const partitions = () =>
				f.db
					.prepare(
						`SELECT k.compartment_id c,count(*) n FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='${BASE}' GROUP BY 1`,
					)
					.all();
			const label = (classification: string | null, compartment: number | null) => {
				f.db.exec("DELETE FROM classification_assignments WHERE target_id='moving'");
				if (classification)
					f.db
						.prepare(
							"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES('session','moving','alice',?)",
						)
						.run(classification);
				f.db.prepare("UPDATE session_transcripts SET compartment_id=? WHERE session_key='moving'").run(compartment);
				if (!drained) repairFtsAdmissionStepInTx(f.db, BASE, 50);
				else {
					drain(f.db);
					expect(partitions()).toEqual([{ c: compartment, n: 140 }]);
				}
				expect(search(f.handle, "zephyrine")).toEqual(before);
			};
			label("cls_hidden", 41);
			expect(found()).toEqual([[], ["moving"]]);
			label("cls_shared", 42);
			expect(found()).toEqual([["moving"], ["moving"]]);
			label("cls_hidden", 41);
			expect(found()).toEqual([[], ["moving"]]);
			label(null, null);
			expect(found()).toEqual([["moving"], ["moving"]]);
			drain(f.db);
			expect(found()).toEqual([["moving"], ["moving"]]);
			expect(partitions()).toEqual([{ c: null, n: 140 }]);
			expectIndexEqualsRebuild(f);
		} finally {
			f.handle.close();
		}
	});
});

describe("words of deleted turns", () => {
	const holding = (db: Db, word: string) =>
		db
			.prepare<{ name: string }, []>(TURN_INDEX_TABLES)
			.all()
			.filter(({ name }) => db.prepare(wordInTable(name)).get(word)).length;
	const forget = (db: Db, between = () => {}, budget?: number) => {
		let steps = 0;
		for (let from: number | null = 0; from !== null; steps++) {
			if (steps > 2000) throw new Error("The merge does not end");
			from = forgetDeletedTurnWordsInTx(db, from, budget);
			between();
		}
	};
	const changes = (db: Db) => db.prepare("SELECT total_changes() AS n").get()?.n;
	const writer = (f: Fixture): TurnDb => {
		const db = withFtsAdmissionWrites(f.db);
		return { prepare: (sql) => db.prepare(sql), transaction: (work) => db.transaction(work) };
	};
	const purge = (f: Fixture, scope: TurnScope) => {
		const owner = writer(f);
		while (deleteTurnRows(owner, scope)) {}
	};

	test.each([
		["nothing", 0],
		["little text", 20],
		["much text", 1500],
	])("leave the index for good, and only then does the step write, when %s stays", (_, stay) => {
		const f = fixture();
		try {
			if (stay) storeRows(f, at("live"), variedTurns(stay, 600, 9).join("\n"));
			storeRows(f, at("gone"), [...variedTurns(1500, 600), "User: zephyrine"].join("\n"));
			drain(f.db);
			const idle = changes(f.db);
			forget(f.db);
			expect(changes(f.db)).toBe(idle);
			expect(keys(search(f.handle, "zephyrine"))).toEqual(["gone"]);
			purge(f, at("gone"));
			expect(search(f.handle, "zephyrine")).toEqual([]);
			const before = search(f.handle, "w1 w2");
			expect(keys(before)).toEqual(stay ? ["live"] : []);
			expect(holding(f.db, "phyrine")).toBeGreaterThan(0);
			forget(f.db);
			expect(holding(f.db, "phyrine")).toBe(0);
			expect(search(f.handle, "w1 w2")).toEqual(before);
			const done = changes(f.db);
			forget(f.db);
			expect(changes(f.db)).toBe(done);
			expectIndexEqualsRebuild(f);
		} finally {
			f.handle.close();
		}
	});

	test("leave the index although turns arrive between the steps", () => {
		const f = fixture();
		try {
			storeRows(f, at("gone"), "User: zephyrine");
			drain(f.db);
			storeRows(f, at("live"), variedTurns(3000, 600, 9).join("\n"));
			drain(f.db);
			purge(f, at("gone"));
			const owner = writer(f);
			let live = 0;
			forget(
				f.db,
				() => {
					const content = variedTurns(1, 600, 100 + ++live).join("");
					appendTranscriptTurn(
						owner,
						at("live"),
						head(f.owner, at("live")).turn_revision,
						{ role: "user", content },
						now,
					);
				},
				0,
			);
			expect(live).toBeGreaterThan(3);
			expect(holding(f.db, "phyrine")).toBe(0);
			drain(f.db);
			expectIndexEqualsRebuild(f);
		} finally {
			f.handle.close();
		}
	});

	test("wait for the step in every partition, also after a repair, and only in this index", () => {
		const f = fixture();
		try {
			const settings = (base: string) =>
				f.db
					.prepare<{ name: string }, [string]>(
						"SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB ?||'__admission_*_config' ORDER BY name",
					)
					.all(base)
					.map(({ name }) => f.db.prepare(`SELECT k,v FROM ${name} WHERE k<>'version' ORDER BY k`).all());
			const expected = [
				{ k: "deletemerge", v: 0 },
				{ k: "usermerge", v: 2 },
			];
			storeRows(f, at("rows"), "User: rows", "/p");
			insertHead(f.db, at("text"), "User: text", "/p");
			drain(f.db);
			expect(settings(BASE)).toEqual([expected]);
			expect(settings(TEXT_BASE).flat()).toEqual([]);
			const [first] = shards(f.db);
			rebuild(f);
			expect(shards(f.db)).not.toContain(first);
			expect(settings(BASE)).toEqual([expected]);
		} finally {
			f.handle.close();
		}
	});
});

describe("life cycle", () => {
	test("a rebuild during a stage indexes published parts only", () => {
		const f = fixture();
		try {
			storeRows(f, at("open"), "User: published");
			insertHead(f.db, at("empty"), null);
			drain(f.db);
			const before = indexContents(f.db);
			const staged = stageRows(f.owner, at("empty"), "User: staged");
			rebuild(f);
			expect(indexContents(f.db)).toEqual(before);
			staged.publish();
			expect(keys(search(f.handle, "staged"))).toEqual(["empty"]);
			drain(f.db);
			expectIndexEqualsRebuild(f);
			expect(keys(search(f.handle, "staged"))).toEqual(["empty"]);
		} finally {
			f.handle.close();
		}
	});

	test("every step answers from the published revision, across a restart", () => {
		const path = join(directory, "life.db");
		const scope = at("life");
		let f = fixture(path);
		try {
			insertHead(f.db, scope, "User: firstword");
			insertHead(f.db, at("rest"), "User: nothing");
			drain(f.db);
			const found = (...words: string[]) => words.map((word) => search(f.handle, word).length);
			const words = ["firstword", "secondword", "thirdword", "canceledword"];
			expect(found(...words)).toEqual([1, 0, 0, 0]);

			f.db.exec("UPDATE session_transcripts SET content='',turn_storage=1 WHERE session_key='life'");
			const turns = (word: string) => Array.from({ length: 230 }, (_, i) => `User: ${word} ${i}`).join("\n");
			const second = stageRows(f.owner, scope, turns("secondword"));
			drain(f.db);
			expect(f.db.prepare(`SELECT count(*) n FROM fts_shard_members WHERE base='${BASE}'`).get()).toEqual({ n: 0 });
			expect(found(...words)).toEqual([0, 0, 0, 0]);
			second.publish();
			expect(f.db.prepare(`SELECT count(*) n FROM fts_shard_dirty WHERE base='${BASE}'`).get()).toEqual({ n: 1 });
			expect(found(...words)).toEqual([0, 1, 0, 0]);
			expect(repairFtsAdmissionStepInTx(f.db, BASE, 90)).toEqual({ phase: "copying", updated: 90 });
			expect(found(...words)).toEqual([0, 1, 0, 0]);

			f.handle.close();
			f = turnFixture(path, false);
			expect(hasPendingFtsAdmissionRepair(f.db, BASE)).toBe(true);
			expect(found(...words)).toEqual([0, 1, 0, 0]);
			while (hasPendingFtsAdmissionRepair(f.db, BASE)) {
				expect(repairFtsAdmissionStepInTx(f.db, BASE, 90).updated).toBeLessThanOrEqual(90);
				expect(found(...words)).toEqual([0, 1, 0, 0]);
			}

			const revision = head(f.owner, scope).turn_revision;
			const stage = beginTurnStage(f.owner, scope, revision);
			while (cleanTurnRows(f.owner, scope, stage)) {}
			const retire = f.db
				.prepare<{ position: Uint8Array; part: number }, []>(
					"SELECT position,part FROM session_transcript_turns ORDER BY id LIMIT 24",
				)
				.all();
			stageTurnBatch(f.owner, scope, stage, { retire, insert: [] }, 0, now);
			expect(search(f.handle, "0 secondword")[0]?.excerpt).toContain("secondword 0");
			appendTranscriptTurn(f.owner, scope, revision, { role: "user", content: "thirdword" }, now);
			expect(found(...words)).toEqual([0, 1, 1, 0]);
			drain(f.db);
			while (cleanTurnRows(f.owner, scope)) expect(found(...words)).toEqual([0, 1, 1, 0]);
			drain(f.db);
			expect(found(...words)).toEqual([0, 1, 1, 0]);

			const next = head(f.owner, scope).turn_revision;
			const abandoned = beginTurnStage(f.owner, scope, next);
			while (cleanTurnRows(f.owner, scope, abandoned)) {}
			const plan = planTurnSnapshot([], 0, "User: canceledword");
			if (plan === "read-text") throw new Error("A first snapshot reads no text");
			const insert = (plan.batches[0]?.insert ?? []).map((part) => ({ ...part, position: Buffer.from([0xff, 0x01]) }));
			stageTurnBatch(f.owner, scope, abandoned, { retire: [], insert }, 0, now);
			appendTranscriptTurn(f.owner, scope, next, { role: "assistant", content: "fourthword" }, now);
			expect(found(...words, "fourthword")).toEqual([0, 1, 1, 0, 1]);
			drain(f.db);
			expect(found(...words, "fourthword")).toEqual([0, 1, 1, 0, 1]);
			while (cleanTurnRows(f.owner, scope)) {}
			drain(f.db);

			const last = head(f.owner, scope).turn_revision;
			const replacing = beginTurnStage(f.owner, scope, last);
			while (cleanTurnRows(f.owner, scope, replacing)) {}
			const old = f.db
				.prepare<{ position: Uint8Array; part: number }, []>(
					"SELECT position,part FROM session_transcript_turns WHERE content LIKE '%secondword%' ORDER BY id",
				)
				.all();
			let batches = 0;
			for (; batches * 24 < old.length; batches++)
				stageTurnBatch(
					f.owner,
					scope,
					replacing,
					{ retire: old.slice(batches * 24, batches * 24 + 24), insert: [] },
					batches,
					now,
				);
			expect(found("secondword")).toEqual([1]);
			publishTurnStage(
				f.owner,
				scope,
				replacing,
				{ count: 2, bytes: 44, change: "replace", batches: Array(batches).fill({ retire: [], insert: [] }) },
				now,
			);
			expect(found(...words, "fourthword")).toEqual([0, 0, 1, 0, 1]);
			while (cleanTurnRows(f.owner, scope)) expect(found(...words)).toEqual([0, 0, 1, 0]);
			drain(f.db);
			expect(f.db.prepare(`SELECT count(*) n FROM fts_shard_members WHERE base='${BASE}'`).get()).toEqual({ n: 2 });
			expect(found(...words, "fourthword")).toEqual([0, 0, 1, 0, 1]);
			expectIndexEqualsRebuild(f);
			expect(found(...words, "fourthword")).toEqual([0, 0, 1, 0, 1]);

			while (deleteTurnRows(f.owner, scope, { ...turnDeleteBudget(), rows: 24 }))
				expect(found("thirdword", "fourthword")).toEqual([0, 0]);
			expect(readTurnHead(f.owner, scope)).toBeUndefined();
			drain(f.db);
			expect(indexContents(f.db)).toEqual([]);
			expect(f.db.prepare(`SELECT count(*) n FROM fts_shard_dirty`).get()).toEqual({ n: 0 });
			storeRows(f, scope, "User: reborn");
			expect(found("thirdword", "reborn")).toEqual([0, 1]);
		} finally {
			f.handle.close();
		}
	});

	test("a live turn is indexed with its write, a large publish afterwards", () => {
		const f = fixture();
		try {
			const db = withFtsAdmissionWrites(f.db);
			const owner: TurnDb = { prepare: (sql) => db.prepare(sql), transaction: (work) => db.transaction(work) };
			const pending = () => hasPendingFtsAdmissionRepair(f.db, BASE);
			insertHead(f.db, at("live"), null);
			insertHead(f.db, at("fresh"), null);
			drain(f.db);
			appendTranscriptTurn(owner, at("live"), 0, { role: "user", content: "liveword" }, now);
			expect(pending()).toBe(false);
			expect(keys(search(f.handle, "liveword"))).toEqual(["live"]);
			stageRows(owner, at("fresh"), Array.from({ length: 25 }, (_, i) => `User: many ${i}`).join("\n")).publish();
			expect(pending()).toBe(true);
			expect(f.db.prepare(`SELECT count(*) n FROM fts_shard_members WHERE base='${BASE}'`).get()).toEqual({ n: 1 });
		} finally {
			f.handle.close();
		}
	});

	test("a head with rows gives the index over whole texts no work", () => {
		const f = fixture();
		try {
			const text = () =>
				["fts_shard_dirty", "fts_shard_members"].map((table) =>
					f.db.prepare(`SELECT count(*) n FROM ${table} WHERE base='${TEXT_BASE}'`).get(),
				);
			storeRows(f, at("rows"), "User: one");
			appendTranscriptTurn(f.owner, at("rows"), 1, { role: "user", content: "two" }, now);
			f.db.exec("UPDATE session_transcripts SET project='/moved',source_id='source' WHERE session_key='rows'");
			while (deleteTurnRows(f.owner, at("rows"))) {}
			expect(text()).toEqual([{ n: 0 }, { n: 0 }]);
			expect(f.db.prepare(`SELECT count(*) n FROM ${TEXT_BASE}_docsize`).get()).toEqual({ n: 0 });
			insertHead(f.db, at("text"), "User: one");
			expect(text()).toEqual([{ n: 1 }, { n: 0 }]);
		} finally {
			f.handle.close();
		}
	});

	test("unindexed text above the scan limit is reported as pending, only to searches it belongs to", () => {
		const f = fixture();
		try {
			storeRows(f, at("small", "bob"), "User: zephyrine");
			storeRows(f, at("other"), "User: zephyrine");
			storeRows(f, at("huge"), `User: ${"lorem ipsum ".repeat(1_500_000)}zephyrine`);
			expect(() => search(f.handle, "zephyrine")).toThrow("fts_shard_repair_pending");
			expect(() => search(f.handle, "zephyrine", local(), 20, { only: "huge" })).toThrow("fts_shard_repair_pending");
			expect(keys(search(f.handle, "zephyrine", local(), 20, { only: "other" }))).toEqual(["other"]);
			expect(keys(search(f.handle, "zephyrine", local(), 20, { except: "huge" }))).toEqual(["other"]);
			expect(keys(search(f.handle, "zephyrine", local("bob")))).toEqual(["small"]);
			drain(f.db);
			expect(keys(search(f.handle, "zephyrine"))).toEqual(["huge", "other"]);
		} finally {
			f.handle.close();
		}
	});

	test("an agent purge drops its partitions and leaves the other agent's", () => {
		const f = fixture();
		try {
			storeRows(f, at("same"), "User: zephyrine");
			storeRows(f, at("same", "bob"), "User: zephyrine");
			drain(f.db);
			while (deleteTurnRows(f.owner, at("same"))) {}
			expect(purgeFtsAgentPartitionsInTx(f.db, "alice")).toBe(1);
			drain(f.db);
			expect(shards(f.db)).toHaveLength(1);
			expect(keys(search(f.handle, "zephyrine", local(null)))).toEqual(["same"]);
			expect(
				f.db
					.prepare("SELECT count(*) n FROM sqlite_schema WHERE name GLOB ? AND sql LIKE 'CREATE VIRTUAL%'")
					.get(`${BASE}__admission_*`),
			).toEqual({ n: 1 });
		} finally {
			f.handle.close();
		}
	});
});
