import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FTS_BASES,
	hasPendingFtsAdmissionRepair,
	purgeFtsAgentPartitionsInTx,
	repairFtsAdmissionStepInTx,
	withFtsAdmissionWrites,
} from "@signet/core";
import { type CoreHandle, isolationCall, maintenanceCall, type ReaderInput } from "@signet/core-binding";
import { fixture as turnFixture, now } from "./fixtures/turn-rows";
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

function search(handle: CoreHandle, query: string, reader: ReaderInput = local(), limit = 20) {
	const answer = isolationCall(handle, "content.read", {
		reader,
		read: { op: "transcripts", mode: "search", sessionKey: null, query, excludeSessionKey: null, limit },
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

test("the FTS5 size records behind the term frequency keep their format", () => {
	const f = fixture();
	try {
		const words = [3, 300, 20_000];
		for (const [i, count] of words.entries())
			f.db.prepare(`INSERT INTO ${BASE}(rowid,content) VALUES(?,?)`).run(i + 1, "word ".repeat(count));
		const varint = (n: number): string =>
			(n > 127 ? [...Buffer.from(varint(Math.floor(n / 128)), "hex")].map((byte) => byte | 0x80) : [])
				.concat(n % 128)
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
		expect(f.db.prepare(`SELECT id,lower(hex(sz)) sz FROM ${BASE}_docsize ORDER BY id`).all()).toEqual(
			words.map((count, i) => ({ id: i + 1, sz: varint(count) })),
		);
		expect(f.db.prepare(`SELECT lower(hex(block)) block FROM ${BASE}_data WHERE id=1`).get()).toEqual({
			block: varint(words.length) + varint(words.reduce((sum, count) => sum + count, 0)),
		});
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

	test("unindexed text above the scan limit is reported as pending, only to readers of that scope", () => {
		const f = fixture();
		try {
			storeRows(f, at("small", "bob"), "User: zephyrine");
			storeRows(f, at("huge"), `User: ${"lorem ipsum ".repeat(1_500_000)}zephyrine`);
			expect(() => search(f.handle, "zephyrine")).toThrow("fts_shard_repair_pending");
			expect(keys(search(f.handle, "zephyrine", local("bob")))).toEqual(["small"]);
			drain(f.db);
			expect(keys(search(f.handle, "zephyrine"))).toEqual(["huge"]);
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
