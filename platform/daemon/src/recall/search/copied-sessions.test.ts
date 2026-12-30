import { afterAll, beforeAll, expect, test } from "bun:test";
import { conversionWorkspace } from "../../transcripts/store/__tests__/conversion";

type Workspace = Awaited<ReturnType<typeof conversionWorkspace>>;
type Candidate = { readonly sessionId: string; readonly transcriptKey: string | null; readonly rank: number };
const SESSIONS = 240;
const LABEL = 41;
let w: Workspace;
let seed = 4711;
const random = (limit: number) => {
	seed = (seed * 48271) % 2147483647;
	return seed % limit;
};
const common = Array.from({ length: 400 }, (_, i) => `common${i}`);
const topic = (i: number) => [`topic${i}`, `area${i % 40}`, `kind${i % 12}`, `place${i % 60}`, `tool${i % 25}`];
const session = (i: number) => {
	const words = topic(i);
	const turns = Array.from({ length: 4 + random(30) }, (_, turn) => {
		const text = Array.from({ length: 10 + random(60) }, () => common[Math.min(random(400), random(400))] ?? "");
		if (turn < 3) text.splice(random(text.length), 0, ...words);
		return `${turn % 2 ? "Assistant" : "User"}: ${text.join(" ")}`;
	});
	return turns.join("\n");
};
const queries = [
	{ name: "one word", words: (i: number) => [`topic${i}`] },
	{ name: "three words, all needed", words: (i: number) => [`area${i % 40}`, `place${i % 60}`, "codex"] },
	{ name: "five words, any", words: (i: number) => topic(i) },
] as const;

beforeAll(async () => {
	w = await conversionWorkspace();
	await w.run("INSERT INTO classifications(id,name,created_at) VALUES('cls_hidden','Hidden','now')");
	await w.run(`INSERT INTO compartments(id,key) VALUES(${LABEL},'cls_hidden')`);
	await w.run(`INSERT INTO compartment_members VALUES(${LABEL},'cls_hidden')`);
	for (let i = 0; i < SESSIONS; i++) {
		const text = session(i);
		await w.seed(`s${i}`, text);
		await w.seedCopies(`s${i}`, text);
	}
	const secret = "User: topic7 bobsecret area7";
	await w.seed("s7", secret, "bob");
	await w.seedCopies("s7", secret, { agentId: "bob" });
	await w.seed("hidden", "User: topic8 hiddensecret", "alice", LABEL);
	await w.seedCopies("hidden", "User: topic8 hiddensecret", { compartmentId: LABEL });
	await w.seed("labeled", "User: labeledsecret", "alice", LABEL);
	await w.seedCopy("artifact", "labeled", "");
	await w.seed("unlabeled", "User: unlabeledsecret");
	await w.seedCopy("artifact", "unlabeled", "", { compartmentId: LABEL });
	await w.seedCopy("artifact", "orphan", "User: orphanword topic9");
	await w.seed("edited", "User: storedword");
	await w.seedCopy("artifact", "edited", "User: storedword\nUser: onlycopyword");
}, 300_000);
afterAll(() => w.close());

async function find(words: readonly string[], limit = 4096, agentId = "alice", { owner } = w): Promise<Candidate[]> {
	const compartments: number[] = [];
	const reader = {
		principal: { kind: "local" },
		requestedReach: { kind: "own", agentId },
		projects: null,
		now: "2026-12-28T00:00:00.000Z",
		restrictions: { compartments },
	} as const;
	const read = {
		op: "transcript_fts_candidates",
		words: [...words],
		everyWord: words.length <= 3,
		limit,
		project: null,
		since: null,
		until: null,
	} as const;
	const answer = await owner.submit<{ result: Candidate[] }>(
		{ kind: "content_read", command: { op: "content.read", payload: { reader, read } } },
		{ operation: "test.recall", lane: "read", deadlineMs: 60_000 },
	).result;
	return answer.result;
}

const throughCopies = (words: readonly string[]) =>
	w.all<{ id: string }>(
		"SELECT ma.session_id AS id FROM memory_artifacts_fts JOIN memory_artifacts ma ON ma.rowid=memory_artifacts_fts.rowid WHERE memory_artifacts_fts MATCH ? AND ma.agent_id='alice' AND ma.compartment_id IS NULL AND ma.source_kind='transcript' ORDER BY bm25(memory_artifacts_fts) LIMIT 4096",
		words.map((word) => `"${word}"`).join(words.length <= 3 ? " " : " OR "),
	);

function place(ids: readonly string[], i: number): number {
	const at = ids.indexOf(`s${i}`);
	return at < 0 ? SESSIONS : at + 1;
}

test("recall finds the sessions their copies were found by, as high as before", async () => {
	const oracle = new Map<string, readonly string[]>();
	for (const { name, words } of queries)
		for (let i = 0; i < SESSIONS; i += 3)
			oracle.set(
				`${name} ${i}`,
				(await throughCopies(words(i))).map(({ id }) => id),
			);
	const compare = async (state: string) => {
		for (const { name, words } of queries) {
			let old = 0;
			let current = 0;
			let first = 0;
			let checked = 0;
			for (let i = 0; i < SESSIONS; i += 3) {
				const before = oracle.get(`${name} ${i}`) ?? [];
				const found = (await find(words(i))).map(({ sessionId }) => sessionId);
				expect(new Set(found).size).toBe(found.length);
				expect([name, i, [...found].sort()]).toEqual([name, i, [...before].sort()]);
				expect(before).toContain(`s${i}`);
				old += place(before, i);
				current += place(found, i);
				first += Number(place(found, i) === 1);
				checked++;
			}
			console.log(
				`${state}: ${name}: mean place ${(old / checked).toFixed(2)} before, ${(current / checked).toFixed(2)} now, first in ${first} of ${checked}`,
			);
			expect(current / old).toBeLessThan(1.02);
		}
	};
	const isolated = async () => {
		expect((await find(["topic7"], 50, "bob")).map(({ sessionId }) => sessionId)).toEqual(["s7"]);
		for (const word of ["bobsecret", "hiddensecret", "labeledsecret", "unlabeledsecret"])
			expect(await find([word])).toEqual([]);
		expect(await find(["orphanword"])).toMatchObject([{ sessionId: "orphan", transcriptKey: null }]);
		expect(await find(["onlycopyword"])).toMatchObject([{ sessionId: "edited", transcriptKey: null }]);
		expect(await find(["storedword"])).toMatchObject([{ sessionId: "edited", transcriptKey: "edited" }]);
	};
	await w.indexed();
	await compare("copies and text");
	await isolated();
	await w.convertAll();
	await w.settleAll();
	await w.indexed();
	expect((await w.copies()).filter(({ text }) => text).map(({ id }) => id)).toEqual(["alice-edited", "alice-orphan"]);
	await compare("rows, copies emptied");
	await isolated();
}, 600_000);

test("a classified session stays hidden while its turns wait for the index", async () => {
	for (const [key, label] of [
		["late", null],
		["latelabeled", LABEL],
	] as const) {
		await w.seedCopy("artifact", key, "");
		await w.seed(key, `User: ${"filler words\n".repeat(1_100_000)}\nAssistant: ${key}secret`);
		expect(await w.convert()).toBe("converted");
		await w.run("UPDATE session_transcripts SET compartment_id=? WHERE session_key=?", label, key);
		const found = await find([`${key}secret`]);
		const [{ waiting } = { waiting: 0 }] = await w.all<{ waiting: number }>(
			"SELECT count(*) AS waiting FROM fts_shard_dirty d JOIN session_transcripts t ON t.rowid=-d.rowid WHERE d.base='session_transcript_turns_fts' AND t.session_key=?",
			key,
		);
		expect(waiting).toBe(1);
		expect(found.map(({ sessionId }) => sessionId)).toEqual(label === null ? [key] : []);
		await w.indexed();
	}
}, 120_000);

test("a kept copy and its session count as one session and rank like one", async () => {
	const own = await conversionWorkspace();
	try {
		const filler = Array.from({ length: 80 }, (_, i) => `filler${i}`).join(" ");
		const text = (words: string) => `User: ${filler}\nAssistant: ${words} ${filler}`;
		const look = (...words: string[]) => find(words, 50, "alice", own);
		for (let i = 0; i < 8; i++) await own.seed(`rest${i}`, text("nothing"));
		await own.seed("one", text("heliotrope splitone"));
		await own.seed("two", text("heliotrope"));
		await own.convertAll();
		await own.indexed();
		for (const key of ["one", "two"]) await own.seedCopy("artifact", key, "", { id: `empty-${key}` });
		const before = await look("heliotrope");
		for (const key of ["one", "two"]) await own.seedCopy("artifact", key, text("heliotrope splittwo"));
		const found = await look("heliotrope");
		const ranks = (hits: typeof found) => Object.fromEntries(hits.map(({ sessionId, rank }) => [sessionId, rank]));
		expect(Object.keys(ranks(before)).sort()).toEqual(["one", "two"]);
		expect(ranks(found)).toEqual(ranks(before));
		expect(found).toHaveLength(2);

		expect(await look("splitone", "splittwo")).toMatchObject([{ sessionId: "one", transcriptKey: "one" }]);
		expect(await look("heliotrope", "splittwo", "filler3")).toMatchObject([
			{ transcriptKey: null },
			{ transcriptKey: null },
		]);

		await own.seed("stored", text("indigo"));
		await own.convertAll();
		await own.indexed();
		await own.seedCopy("artifact", "stored", "");
		await own.seedCopy("artifact", "short", text("indigo"));
		await own.seedCopy("artifact", "long", `${text("indigo")}\nUser: ${`${filler}\n`.repeat(20)}`);
		await own.seedCopy("artifact", "long", `${text("indigo")}\nUser: ${filler}`, { id: "second" });
		const ranked = await look("indigo");
		const rank = (id: string) => ranked.find(({ sessionId }) => sessionId === id)?.rank ?? 0;
		expect(ranked.map(({ sessionId }) => sessionId).sort()).toEqual(["long", "short", "stored"]);
		expect(rank("short")).toBeCloseTo(rank("stored"), 6);
		expect(rank("long")).toBeGreaterThan(rank("short") * 0.95);
	} finally {
		await own.close();
	}
}, 120_000);
