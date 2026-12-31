import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { purgeAndRemoveAgent } from "../../agents/identity/purge";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { localPrincipal } from "../../auth/principal";
import { DEFAULT_PIPELINE_V2 } from "../../config/memory-config";
import {
	closeRegisteredDbOwnerMaintenance,
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";
import { closeDbAccessor, getDbAccessor, initDbAccessorLite } from "../../db/owner/accessor";
import type { DbOwnerRequest } from "../../db/owner/protocol";
import { dbOwnerCleanTurnRows, dbOwnerConvertTranscript, dbOwnerForgetDeletedWords } from "../../db/owner/runtime";
import { logger } from "../../runtime/logging/logger";
import { createProviderTracker } from "../../telemetry/diagnostics/diagnostics";
import { startMaintenanceWorker } from "../../workers/maintenance";
import { stopContentCompute } from "../content/client";
import { isPublish, rowOwner } from "../capture/__tests__/row-owner";
import { buildCompletedTranscriptCommit } from "../import/commit";
import { TURN_INDEX_TABLES, variedTurns, wordInTable } from "./__tests__/varied-text";
import { getTranscriptHealthReport } from "./health";
import { canonicalSessionText, type TranscriptTurn } from "./jsonl";
import { reportDeletionFailures } from "./deletion-failures";
import { deleteSessionTranscript } from "./lifecycle";
import { purgeSessionTranscript } from "./purge";
import { resumeSessionTranscriptDeletions } from "./session-transcripts";
import { convertTranscript } from "./turn-conversion";
import { mergeTranscriptContent } from "./turn-merge";

let rows: Awaited<ReturnType<typeof rowOwner>>;
const workspace = process.env.SIGNET_PATH;
beforeEach(async () => {
	rows = await rowOwner();
	process.env.SIGNET_PATH = rows.root;
});
afterEach(async () => {
	if (workspace === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = workspace;
	await closeRegisteredDbOwnerMaintenance();
	await closeDbAccessor();
	await rows.close();
});

const session = (sessionKey: string, agentId = "agent-a") => ({ agentId, sessionKey });
type Session = ReturnType<typeof session>;
const filler = "word alpha beta gamma ".repeat(40);
const long = `notes\n${`User: ${filler}\r\n\nHuman: raw\nAssistant: ${filler}\n`.repeat(1000)}Assistant: end\n\n`;

const seed = (target: Session, text: string, updatedAt = "2020-01-02") =>
	rows.run(
		"INSERT INTO session_transcripts(agent_id,session_key,harness,created_at,updated_at,content_hash,content) VALUES(?,?,'test','2020-01-01',?,?,?)",
		target.agentId,
		target.sessionKey,
		updatedAt,
		new Bun.CryptoHasher("sha256").update(text).digest("hex"),
		text,
	);

async function next() {
	for (;;) {
		const reply = await dbOwnerConvertTranscript(rows.owner, { op: "next", later: [] }, {});
		if (reply.kind === "candidate") return reply.candidate.source;
		if (reply.kind !== "indexing") return undefined;
		await Bun.sleep(20);
	}
}

async function convert() {
	const source = await next();
	return source && (await convertTranscript(rows.owner, source, new AbortController().signal));
}

const isConversion = (request: DbOwnerRequest, op: string) =>
	request.kind === "transcript_conversion" && request.input.op === op;

function admit(target: Session, transcript: string) {
	const capturedAt = new Date(Date.now() + 1000).toISOString();
	const input = {
		basePath: rows.root,
		...target,
		harness: "test",
		sourceFormat: "normalized",
		transcript,
		capturedAt,
	} as const;
	return rows.owner.submit<{ capture?: { input: { transcript: string } } } | null>(
		{ kind: "session_transcript_capture", input: { kind: "snapshot", input } },
		{ operation: "test.admit", lane: "write", deadlineMs: 10_000 },
	).result;
}

test("converted sessions take live turns and snapshots from the capture writer like the string merge", async () => {
	let state = Number(process.env.SIGNET_TURN_TEST_SEED) || 0x1b873593;
	const rand = (n: number) => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) % n;
	};
	const pick = (values: readonly string[]) => values[rand(values.length)] ?? "";
	const lines = () =>
		Array.from(
			{ length: 1 + rand(5) },
			() =>
				pick(["User: ", "Assistant: ", "Human: ", "user:", ""]) + pick(["a", "a b", "a\nb", "a\r\nb", "é 😀", "same"]),
		).join(pick(["\n", "\r\n", "\n\n"]));
	const bodies = ["a", "same", "x\n\ny", "é 😀"];
	for (let sequence = 0; sequence < 40; sequence++) {
		const target = session(`s${sequence}`);
		let text = lines() + pick(["", "\n", "\r\n", "\n\n"]);
		const history = [text];
		await seed(target, text);
		expect(await convert()).toBe("converted");
		for (let step = 0; step < 4; step++) {
			if (step % 2 === 0) {
				const turns: TranscriptTurn[] = [
					{ role: "assistant", content: pick(bodies) },
					{ role: "user", content: pick(bodies) },
				];
				expect(await rows.live(await rows.addJob(target, "live"), turns)).toBe("stored");
				text = `${text}\n${canonicalSessionText(turns)}`;
			} else {
				const incoming = rand(2) ? `${text}\n${lines()}` : lines();
				expect(await rows.snapshot(await rows.addJob(target, "snapshot"), incoming)).toBe("stored");
				text = mergeTranscriptContent(text, incoming);
			}
			history.push(text);
			if ((await rows.text(target)) !== text) expect({ history, stored: await rows.text(target) }).toBe(history);
		}
	}
}, 300_000);

test("a large converted session takes a staged snapshot and ignores a replayed answer", async () => {
	const target = session("large");
	await seed(target, long);
	expect(await convert()).toBe("converted");
	const replay: TranscriptTurn[] = [{ role: "assistant", content: "end" }];
	expect(await rows.live(await rows.addJob(target, "live"), replay, { exact: false })).toBe("stored");
	expect(await rows.text(target)).toBe(long);
	const incoming = `${long}User: ${filler.repeat(3000)}`;
	expect(await rows.snapshot(await rows.addJob(target, "snapshot"), incoming)).toBe("stored");
	expect((await rows.text(target)) === mergeTranscriptContent(long, incoming)).toBe(true);
}, 60_000);

test.each(["clear", "stage", "page", "publish"])(
	"a purge that starts before %s and ends after the conversion gave up fences the old text",
	async (op) => {
		const target = session("s");
		await seed(target, long);
		const input = {
			basePath: rows.root,
			...target,
			hard: false,
			changedBy: "test",
			principal: { kind: "local" } as const,
		};
		let started = false;
		rows.intercept(async (request) => {
			if (started || !isConversion(request, op)) return;
			started = true;
			rows.intercept(undefined);
			await rows.owner.submit(
				{ kind: "session_transcript_delete", input },
				{ operation: "test.purge", lane: "write", deadlineMs: 20_000 },
			).result;
		});
		expect(await convert()).toBe("changed");
		expect(started).toBe(true);
		expect(await next()).toBeUndefined();
		await rows.purge(target);
		expect(
			await rows.all("SELECT 1 FROM session_transcripts UNION ALL SELECT 1 FROM session_transcript_turns"),
		).toEqual([]);
		await rows.lifecycle(target, "end");
		await rows.lifecycle(target, "start");
		expect(await admit(target, `${long}User: new`)).toMatchObject({ capture: { input: { transcript: "User: new" } } });
	},
	60_000,
);

test("the replay fence of a converted session equals the fence of the same session kept as text", async () => {
	const texts = {
		plain: "User: a\nAssistant: b",
		labels: "notes\nHuman: a\nuser: b\nUser:c\nAssistant : d",
		endings: "User: a\r\n\r\nb\r\nAssistant: c\r\n\r\n",
		blank: "\nUser: \nAssistant: \n\nUser: a\u0000b\n\n",
		many: Array.from({ length: 1200 }, (_, i) => `User: q${i}\nAssistant: r${i}`).join("\n"),
		large: long,
	};
	for (const [key, text] of Object.entries(texts)) await seed(session(key), text);
	while (await next()) expect(await convert()).toBe("converted");
	for (const [key, text] of Object.entries(texts)) await seed(session(key, "agent-b"), text);
	const receipts = (agentId: string) =>
		rows.all(
			"SELECT session_key,generation,origin,position,record_hash FROM session_transcript_deleted_positions WHERE agent_id=? ORDER BY 1,2,3,4",
			agentId,
		);
	for (const [key, text] of Object.entries(texts))
		for (const agentId of ["agent-a", "agent-b"]) {
			const target = session(key, agentId);
			await rows.purge(target);
			await rows.lifecycle(target, "end");
			await rows.lifecycle(target, "start");
			const replayed = await admit(target, text);
			expect(replayed?.capture?.input.transcript ?? "").toBe("");
			expect(await admit(target, `${text}${text.endsWith("\n") ? "" : "\n"}User: new`)).toMatchObject({
				capture: { input: { transcript: "User: new" } },
			});
		}
	const fence = await receipts("agent-a");
	expect(fence.length).toBeGreaterThan(4000);
	expect(await receipts("agent-b")).toEqual(fence);
}, 120_000);

const receipts = (target: Session) =>
	rows.all(
		"SELECT origin,position,record_hash FROM session_transcript_deleted_positions WHERE agent_id=? AND session_key=? ORDER BY 1,2",
		target.agentId,
		target.sessionKey,
	);

async function purgeAsText(sessionKey: string, text: string) {
	const target = session(sessionKey, "agent-b");
	await seed(target, text);
	await rows.purge(target);
	return receipts(target);
}

test.each(["owner", "worker", "revision"])(
	"a fence interrupted by its %s ends with the hashes of the session kept as text",
	async (cause) => {
		const target = session("s");
		await seed(target, long);
		expect(await convert()).toBe("converted");
		let writes = 0;
		rows.intercept(async (request) => {
			const step = request.kind === "session_transcript_delete" ? request.prefixStep : undefined;
			if (!step || (cause === "revision" ? !("cursor" in step && step.cursor) : !("hashes" in step))) return;
			if (++writes !== 2) return;
			rows.intercept(undefined);
			if (cause === "owner") rows.killOwner();
			else if (cause === "worker") await stopContentCompute();
			else {
				await rows.run("UPDATE session_transcripts SET turn_revision=turn_revision+1");
				await rows.run("UPDATE session_transcript_turns SET content=replace(content,'alpha','omega')");
			}
		});
		const pid = rows.owner.health().pid;
		const failed = await rows.purge(target).then(
			() => false,
			() => true,
		);
		expect(writes).toBe(2);
		if (cause === "owner") expect(rows.owner.health().pid).not.toBe(pid);
		else expect(failed).toBe(true);
		if (cause === "worker") {
			const kept = (await receipts(target)).length;
			expect(kept).toBeGreaterThan(0);
			expect(kept).toBeLessThan(3000);
		}
		await rows.purge(target);
		const text = cause === "revision" ? long.replaceAll("alpha", "omega") : long;
		const whole = await receipts(target);
		expect(whole.length).toBeGreaterThan(2000);
		expect(whole).toEqual(await purgeAsText("s", text));
		expect(await rows.text(target)).toBeUndefined();
	},
	60_000,
);

const TURNS_FTS = "session_transcript_turns_fts";

async function indexOf(target: Session) {
	const [ids] = await rows.all<{ parts: string }>(
		"SELECT json_group_array(id) AS parts FROM session_transcript_turns WHERE agent_id=? AND session_key=?",
		target.agentId,
		target.sessionKey,
	);
	const [head] = await rows.all<{ id: number }>(
		"SELECT rowid AS id FROM session_transcripts WHERE agent_id=? AND session_key=?",
		target.agentId,
		target.sessionKey,
	);
	if (!ids || !head) throw new Error("Missing transcript rows");
	return async () => {
		const tables = await rows.all<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'session_transcript_turns_fts*_docsize'",
		);
		const count = async (table: string, id: string, where = "") =>
			(
				await rows.all<{ n: number }>(
					`SELECT count(*) AS n FROM ${table} WHERE ${where}${id} IN (SELECT value FROM json_each(?) UNION ALL SELECT ?)`,
					ids.parts,
					-head.id,
				)
			)[0]?.n;
		const indexed = await Promise.all(tables.map(({ name }) => count(name, "id")));
		return {
			index: indexed.reduce<number>((sum, n) => sum + (n ?? 0), 0),
			members: await count("fts_shard_members", "rowid", `base='${TURNS_FTS}' AND `),
			journal: await count("fts_shard_dirty", "rowid", `base='${TURNS_FTS}' AND `),
			pending: await count("fts_shard_pending_rows", "rowid", `base='${TURNS_FTS}' AND `),
		};
	};
}

async function indexed(): Promise<void> {
	await until(async () => (await rows.all("SELECT 1 FROM fts_shard_dirty LIMIT 1")).length === 0);
}

const NOTHING = { index: 0, members: 0, journal: 0, pending: 0 };
const purgeSizes = ["0.0001", ...(process.env.SIGNET_PURGE_TEST_MB ?? "3").split(",")].map(Number);

for (const [size, killed] of [...purgeSizes.map((size) => [size, false] as const), [8, true] as const])
	test(`a complete purge of ${size} MB leaves nothing in the search index${killed ? " after an owner kill" : ""}`, async () => {
		const target = session("s");
		const peer = session("s", "agent-b");
		await seed(peer, variedTurns(100, 800, 9).join("\n"));
		expect(await convert()).toBe("converted");
		await seed(target, variedTurns(Math.ceil((size * 1048576) / 810), 800).join("\n"));
		expect(await convert()).toBe("converted");
		await indexed();
		const [left, kept] = [await indexOf(target), await indexOf(peer)];
		const [before, peerBefore] = [await left(), await kept()];
		expect(before.index).toBeGreaterThan(0);
		expect(before.members).toBe(before.index);
		expect(peerBefore).toMatchObject({ index: 100, members: 100 });
		if (killed) {
			let jobs = 0;
			let killing: Promise<void> | undefined;
			rows.intercept(async (request) => {
				if (request.kind !== "session_transcript_delete" || request.prefixStep || ++jobs !== 3) return;
				rows.intercept(undefined);
				const owner = await rows.restart("during");
				killing = owner.kill();
			});
			await expect(rows.purge(target)).rejects.toThrow("killed by SIGKILL");
			await killing;
			const cut = await left();
			expect(cut.index).toBeGreaterThan(0);
			expect(cut.index).toBeLessThan(before.index);
		}
		await rows.purge(target);
		expect(await left()).toEqual(NOTHING);
		expect(await kept()).toEqual(peerBefore);
		expect(await rows.all("SELECT 1 FROM session_transcripts WHERE agent_id='agent-a'")).toEqual([]);
	}, 300_000);

const holding = async (word: string) => {
	const tables = await rows.all<{ name: string }>(TURN_INDEX_TABLES);
	return (await Promise.all(tables.map(({ name }) => rows.all(wordInTable(name), word)))).flat().length;
};

test.each(["finishes", "resumes after an owner kill"])(
	"maintenance %s when words of a purged session leave the index",
	async (how) => {
		const [live, target] = [session("live"), session("gone")];
		const text = variedTurns(6000, 600, 9).join("\n");
		await seed(live, text);
		expect(await convert()).toBe("converted");
		await seed(target, [...variedTurns(1500, 600), "User: zephyrine"].join("\n"));
		expect(await convert()).toBe("converted");
		await indexed();
		await rows.purge(target);
		expect(await holding("phyrine")).toBeGreaterThan(0);
		const [key] = await rows.all<{ id: number }>(`SELECT id FROM fts_shard_keys WHERE base='${TURNS_FTS}'`);
		const table = `${TURNS_FTS}__admission_${key?.id}`;
		const segments = () => rows.all(`SELECT hex(block) AS block FROM ${table}_data WHERE id=10`);
		if (how !== "finishes") {
			const from = await dbOwnerForgetDeletedWords(rows.owner, 0);
			expect(from).toBe(key?.id);
			const before = await segments();
			const paused = await rows.restart("during");
			const cut = dbOwnerForgetDeletedWords(rows.owner, from ?? 0).catch((error) => error);
			await paused.kill();
			expect(await cut).toBeInstanceOf(Error);
			await rows.restart();
			expect(await segments()).toEqual(before);
			expect(await holding("phyrine")).toBeGreaterThan(0);
		}
		const worker = startMaintenance();
		await worker.tick();
		worker.stop();
		expect(await holding("phyrine")).toBe(0);
		const done = await segments();
		expect(await dbOwnerForgetDeletedWords(rows.owner, 0)).toBeNull();
		expect(await segments()).toEqual(done);
		expect(await rows.text(live)).toBe(text);
		await rows.run(`INSERT INTO ${table}(${table}) VALUES('integrity-check')`);
	},
	60_000,
);

test("a stopped worker leaves the rest of the merge to the next one", async () => {
	await seed(session("gone"), "User: zephyrine");
	expect(await convert()).toBe("converted");
	await indexed();
	await seed(session("live"), variedTurns(6000, 600, 9).join("\n"));
	expect(await convert()).toBe("converted");
	await indexed();
	await rows.purge(session("gone"));
	const stopped = startMaintenance();
	let steps = 0;
	rows.intercept(async ({ kind }) => {
		if (kind === "transcript_index_merge" && ++steps === 2) stopped.stop();
	});
	await stopped.tick();
	rows.intercept(undefined);
	expect(steps).toBe(2);
	expect(await holding("phyrine")).toBeGreaterThan(0);
	for (let from: number | null = 0; from !== null; ) from = await dbOwnerForgetDeletedWords(rows.owner, from);
	expect(await holding("phyrine")).toBe(0);
}, 60_000);

test("a purge right after a cleanup of many replaced turns leaves nothing in the search index", async () => {
	const target = session("s");
	await seed(target, variedTurns(800, 400).join("\n"));
	expect(await convert()).toBe("converted");
	await indexed();
	const left = await indexOf(target);
	expect((await left()).index).toBe(800);
	await rows.run(
		"UPDATE session_transcript_turns SET retired=2 WHERE id>(SELECT min(id)+1 FROM session_transcript_turns)",
	);
	await rows.run("UPDATE session_transcripts SET turn_revision=2,turn_count=2");
	await rows.clean();
	expect(await rows.all("SELECT count(*) AS n FROM session_transcript_turns")).toEqual([{ n: 2 }]);
	await rows.purge(target);
	expect(await left()).toEqual(NOTHING);
}, 60_000);

test("an agent purge removes its index entries and keeps those of another agent with the same key", async () => {
	const target = session("s");
	const peer = session("s", "agent-b");
	for (const agentId of ["agent-a", "agent-b"]) {
		await rows.run("INSERT INTO agents(id,name,created_at,updated_at) VALUES(?1,?1,'2020','2020')", agentId);
		await seed(session("s", agentId), variedTurns(600, 400).join("\n"));
		expect(await convert()).toBe("converted");
	}
	await indexed();
	const [left, kept] = [await indexOf(target), await indexOf(peer)];
	const before = await kept();
	expect(before.index).toBe(600);
	expect((await left()).index).toBe(600);
	openAccessor();
	expect(await purgeAndRemoveAgent(localPrincipal(), "agent-a")).toMatchObject({ status: "removed" });
	expect(await left()).toEqual(NOTHING);
	expect(await kept()).toEqual(before);
}, 60_000);

test("an index that cannot be cleaned keeps the purge pending with its reason until it works again", async () => {
	const target = session("s");
	await seed(target, "User: one\nAssistant: two");
	expect(await convert()).toBe("converted");
	await indexed();
	const left = await indexOf(target);
	await rows.run(
		"CREATE TRIGGER broken_index BEFORE DELETE ON fts_shard_members BEGIN SELECT RAISE(ABORT,'index is broken'); END",
	);
	openAccessor();
	const input = { ...target, hard: false, changedBy: "test", principal: { kind: "local" } as const };
	expect(await deleteSessionTranscript(input)).toMatchObject({
		status: "pending",
		pendingReason: expect.stringContaining("index is broken"),
	});
	expect((await left()).members).toBe(2);
	expect(await rows.text(target)).toBeUndefined();
	expect(
		await purgeSessionTranscript(
			{ ...target, changedBy: "test", principal: { kind: "local" } as const },
			Date.now() + 60_000,
		),
	).toBe(false);
	await resumeSessionTranscriptDeletions(getDbAccessor(), ["", ""]);
	expect(reportDeletionFailures("agent-a").cannotResume).toBe(1);
	await rows.run("DROP TRIGGER broken_index");
	await resumeSessionTranscriptDeletions(getDbAccessor(), ["", ""]);
	expect(reportDeletionFailures("agent-a").cannotResume).toBe(0);
	expect(await deleteSessionTranscript(input)).toMatchObject({ status: "complete" });
	expect(await left()).toEqual(NOTHING);
}, 90_000);

test("a scoped deletion started without a recorded requester resumes on its stored authority", async () => {
	const target = session("s");
	const peer = session("s", "agent-b");
	const read = "$.request.readScope";
	for (const one of [target, peer]) {
		await seed(one, "User: one\nAssistant: two");
		expect(await convert()).toBe("converted");
	}
	await rows.run("UPDATE session_transcripts SET project='alpha' WHERE agent_id='agent-a' AND session_key='s'");
	await rows.run(`INSERT INTO memories(id,agent_id,content,type,project,source_type,source_id,created_at,updated_at) VALUES
		('included','agent-a','in scope','fact','alpha','transcript','s','2020','2020'),
		('excluded','agent-a','out of scope','fact','beta','transcript','s','2020','2020')`);
	const input = {
		...target,
		project: "alpha",
		hard: true,
		changedBy: "user:audra",
		principal: { kind: "local" } as const,
	};
	expect(
		await rows.owner.submit(
			{ kind: "session_transcript_delete", input: { ...input, basePath: rows.root } },
			{ operation: "test.delete", lane: "write", deadlineMs: 10_000 },
		).result,
	).toMatchObject({ status: "pending" });
	await rows.run(
		"UPDATE session_transcript_deletions SET counts=json_set(json_remove(counts,'$.request.principal'),?,json(?))",
		read,
		JSON.stringify({ reach: { kind: "own", agentId: "agent-a" }, projects: ["alpha"], compartments: [] }),
	);
	openAccessor();
	const pending = () =>
		rows.all(
			"SELECT phase,json_extract(counts,'$.request.principal.kind') AS requester FROM session_transcript_deletions",
		);
	const before = await pending();
	expect(before).toEqual([{ phase: expect.not.stringMatching("complete"), requester: null }]);
	const deletionHealth = async (agentId: string) =>
		(await getTranscriptHealthReport(getDbAccessor(), rows.root, agentId)).deletions;
	expect(await deletionHealth("agent-a")).toEqual({ pending: true, cannotResume: 0, failures: [] });
	expect(await deletionHealth("agent-b")).toEqual({ pending: false, cannotResume: 0, failures: [] });

	const refused = {
		kind: "legacy",
		credential: { kind: "token", id: "reader" },
		role: "readonly",
		permissions: ["recall"],
		boundAgentId: "agent-a",
		allowedProjects: null,
	} as const;
	await expect(deleteSessionTranscript({ ...input, principal: refused })).rejects.toThrow("permission");
	expect(await pending()).toEqual(before);

	for (let pass = 0; pass < 2; pass++) await resumeSessionTranscriptDeletions(getDbAccessor(), ["", ""]);
	expect(await pending()).toEqual([{ phase: "complete", requester: null }]);
	expect(await deletionHealth("agent-a")).toEqual({ pending: false, cannotResume: 0, failures: [] });
	expect(await rows.text(target)).toBeUndefined();
	expect(await rows.all("SELECT id FROM memories ORDER BY id")).toEqual([{ id: "excluded" }]);
	expect(await rows.all("SELECT agent_id FROM session_transcripts")).toEqual([{ agent_id: "agent-b" }]);
	expect(await rows.text(peer)).toBe("User: one\nAssistant: two");
}, 90_000);

const lease = { jobId: "import", generation: 0, leaseToken: "lease", sourceId: "source", agentId: "agent-a" };

async function importJob(records: number) {
	await rows.run(
		"INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state,generation,lease_token,author_credential) VALUES('import','import','agent-a','signet-export-v1','1','running',0,'lease','local')",
	);
	await rows.run(
		"INSERT INTO source_import_files(id,job_id,agent_id,source_id,ordinal,name,managed_path,state,storage_state) VALUES('file','import','agent-a','source',0,'x','x','completed','sealed')",
	);
	for (let i = 0; i < records; i++)
		await rows.run(
			"INSERT INTO source_import_records(id,job_id,file_id,source_id,agent_id,ordinal,line_number,byte_offset,byte_length,raw_hash,status) VALUES(?,'import','file','source','agent-a',?,?,?,1,'hash','pending')",
			`r${i}`,
			i + 1,
			i + 1,
			i,
		);
}

function commitOf(record: number, contents: readonly string[], id = "one") {
	return buildCompletedTranscriptCommit(
		{
			source: "signet",
			id,
			harness: "test",
			agent_id: "agent-a",
			session_key: id,
			project: null,
			timestamp: "2024-01-01T00:00:00Z",
			message_count: contents.length,
			messages: contents.map((content, i) => ({ role: i % 2 ? "assistant" : "user", content })),
		},
		{ author: LOCAL_AUTHOR, agentId: "agent-a", sourceId: "source", sourceRecordId: `r${record}` },
	);
}

const importText = (commit: ReturnType<typeof commitOf>) =>
	rows.owner.submit<{ outcome: string }[]>(
		{ kind: "transcript_bulk_commit", input: { ...lease, author: LOCAL_AUTHOR, harness: "test", commits: [commit] } },
		{ operation: "test.import", lane: "write", deadlineMs: 30_000 },
	).result;

test("an import leaves a converted session as it is, and the source purge removes it", async () => {
	await importJob(4);
	const said = Array.from({ length: 40 }, (_, i) => `${i} ${filler.repeat(100)}`.trimEnd());
	const first = commitOf(0, said);
	const target = session(first.canonicalKey);
	expect(await importText(first)).toMatchObject([{ outcome: "imported" }]);
	await rows.run("UPDATE session_transcripts SET turn_storage=2");
	await rows.run("DELETE FROM session_transcript_turns WHERE agent_id='agent-a'");
	await rows.run("DELETE FROM session_transcripts WHERE agent_id='agent-a'");
	const stored = JSON.stringify(first.messages);
	await seed(target, stored);
	await rows.run("UPDATE session_transcripts SET source_id='source'");
	expect(await convert()).toBe("converted");
	expect(await importText(commitOf(1, said))).toMatchObject([{ outcome: "duplicate" }]);
	const changed = [["other", "answer"], said.map((text) => `${text} changed`)];
	for (const [at, texts] of changed.entries())
		expect(await importText(commitOf(at + 2, texts))).toMatchObject([{ outcome: "conversation_identity_conflict" }]);
	await rows.clean();
	expect((await rows.text(target)) === stored).toBe(true);
	expect(
		await rows.all(
			"SELECT turn_storage,(SELECT count(DISTINCT revision) FROM session_transcript_turns) AS n FROM session_transcripts",
		),
	).toEqual([{ turn_storage: 1, n: 1 }]);
	await rows.run("UPDATE source_import_jobs SET state='completed'");
	await indexed();
	const left = await indexOf(target);
	expect((await left()).index).toBeGreaterThan(40);
	for (let pending = true; pending; )
		({ pending } = await rows.owner.submit<{ pending: boolean }>(
			{ kind: "source_purge", input: { agentId: "agent-a", sourceId: "source" } },
			{ operation: "test.source-purge", lane: "write", deadlineMs: 10_000 },
		).result);
	expect(await left()).toEqual(NOTHING);
	expect(await rows.all("SELECT 1 FROM session_transcripts UNION ALL SELECT 1 FROM session_transcript_turns")).toEqual(
		[],
	);
}, 60_000);

function openAccessor() {
	initDbAccessorLite(
		rows.dbPath,
		"builtin:sqlite-vec",
		() => rows.owner.health(),
		() => rows.owner.retireWrites(),
	);
	const maintenance = createDbOwnerMaintenance({ dbPath: rows.dbPath, owner: rows.owner });
	registerDbOwnerMaintenance(maintenance);
	return maintenance;
}

function startMaintenance() {
	const maintenance = openAccessor();
	const config = { ...DEFAULT_PIPELINE_V2, enabled: false };
	return startMaintenanceWorker(getDbAccessor(), config, createProviderTracker(), null, undefined, maintenance);
}

async function until(done: () => Promise<boolean>) {
	const limit = Date.now() + 60_000;
	while (!(await done())) {
		if (Date.now() > limit) throw new Error("Maintenance did not finish");
		await Bun.sleep(50);
	}
}

test("a purge finishes a converted session that needs more steps than it may be blocked", async () => {
	const target = session("many");
	await seed(target, Array.from({ length: 2400 }, (_, i) => `User: q${i}`).join("\n"));
	await rows.run(
		"WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO session_summaries(id,depth,kind,content,earliest_at,latest_at,created_at,agent_id,session_key) SELECT 'summary-'||i,i,'session','x','2020','2020','2020','agent-a','many' FROM n",
	);
	expect(await convert()).toBe("converted");
	openAccessor();
	expect(
		await purgeSessionTranscript(
			{ ...target, changedBy: "test", principal: { kind: "local" } as const },
			Date.now() + 30_000,
		),
	).toBe(true);
	expect(await rows.all("SELECT 1 FROM session_transcripts UNION ALL SELECT 1 FROM session_transcript_turns")).toEqual(
		[],
	);
}, 60_000);

test("cleanup leaves the stage of the running conversion alone and discards any other", async () => {
	const text = `${"User: q\nAssistant: a\n".repeat(5_000)}${long}`;
	await seed(session("s"), text);
	const source = await next();
	if (!source) throw new Error("Missing conversion candidate");
	let steps = 0;
	const attempt = (converting: Session | null) => {
		rows.intercept(async (request) => {
			if (!isConversion(request, "stage") && !isConversion(request, "page") && !isConversion(request, "publish"))
				return;
			steps++;
			await dbOwnerCleanTurnRows(rows.owner, null, converting);
		});
		return convertTranscript(rows.owner, source, new AbortController().signal);
	};
	expect(await attempt(session("other"))).toBe("changed");
	expect(await attempt(session("s", "agent-b"))).toBe("changed");
	expect(await attempt(source.pin.scope)).toBe("converted");
	expect(steps).toBeGreaterThan(20);
	expect((await rows.text(session("s"))) === text).toBe(true);
}, 60_000);

test("maintenance cycles do not restart the conversion they run beside", async () => {
	const text = long.repeat(4);
	await seed(session("s"), text);
	const worker = startMaintenance();
	try {
		await until(async () => {
			await worker.tick();
			return (await rows.all("SELECT 1 FROM session_transcripts WHERE turn_storage=1")).length === 1;
		});
	} finally {
		worker.stop();
	}
	expect((await rows.text(session("s"))) === text).toBe(true);
	expect(
		await rows.all(
			"SELECT (SELECT count(*) FROM session_transcript_turns)=(SELECT seq FROM sqlite_sequence WHERE name='session_transcript_turns') AS once",
		),
	).toEqual([{ once: 1 }]);
}, 90_000);

test("after a restart with an open conversion, import stage, first capture stage and deletion each one settles", async () => {
	await importJob(1);
	const deleting = session("deleting");
	const converted = session("converting");
	const capturing = session("capturing");
	await seed(deleting, long, "2021-01-01");
	expect(await convert()).toBe("converted");
	const job = await rows.addJob(capturing, "live");
	const turns: TranscriptTurn[] = [{ role: "user", content: filler.repeat(3000).trimEnd() }];
	rows.intercept(async (request) => {
		if (isPublish(request) || isConversion(request, "publish")) throw new Error("stopped before publishing");
	});
	await expect(rows.live(job, turns)).rejects.toThrow("stopped before publishing");
	await seed(converted, long);
	const source = await next();
	if (!source) throw new Error("Missing conversion candidate");
	await expect(convertTranscript(rows.owner, source, new AbortController().signal)).rejects.toThrow(
		"stopped before publishing",
	);
	rows.intercept(undefined);
	const input = {
		basePath: rows.root,
		...deleting,
		hard: false,
		changedBy: "test",
		principal: { kind: "local" } as const,
	};
	const admitted = await rows.owner.submit(
		{ kind: "session_transcript_delete", input },
		{ operation: "test.delete", lane: "write", deadlineMs: 10_000 },
	).result;
	expect(admitted).toMatchObject({ status: "pending" });
	await rows.run(
		"INSERT INTO session_transcript_deletions(agent_id,session_key,generation,watermark,phase,blocked,ended,counts) VALUES('agent-a','broken',1,'2020','prefix',1,1,'{\"request\":{}}')",
	);
	const commit = commitOf(
		0,
		Array.from({ length: 40 }, (_, i) => `${i} ${filler.repeat(100)}`.trimEnd()),
	);
	const paused = await rows.restart("after");
	const interrupted = importText(commit).catch((error: unknown) => error);
	await paused.kill();
	expect(await interrupted).toBeInstanceOf(Error);
	await rows.restart();
	const imported = session(commit.canonicalKey);
	const storage = () =>
		rows.all<{ session_key: string; turn_storage: number }>(
			"SELECT session_key,turn_storage FROM session_transcripts ORDER BY session_key",
		);
	expect(await storage()).toEqual(
		[
			{ session_key: "capturing", turn_storage: 2 },
			{ session_key: "converting", turn_storage: 0 },
			{ session_key: "deleting", turn_storage: 2 },
			{ session_key: commit.canonicalKey, turn_storage: 2 },
		].sort((a, b) => (a.session_key < b.session_key ? -1 : 1)),
	);
	expect((await rows.text(converted)) === long).toBe(true);
	for (const hidden of [deleting, imported, capturing]) expect(await rows.text(hidden)).toBeUndefined();
	await rows.recover();
	const warned = spyOn(logger, "warn");
	const worker = startMaintenance();
	try {
		await until(async () => JSON.stringify(await storage()) === '[{"session_key":"converting","turn_storage":1}]');
		const failures = async (agentId: string | null) =>
			(await getTranscriptHealthReport(getDbAccessor(), rows.root, agentId)).deletions.cannotResume;
		expect(await Promise.all(["agent-a", "agent-b", null].map(failures))).toEqual([1, 0, 1]);
		await Bun.sleep(2500);
		expect(warned.mock.calls.filter(([, message]) => message === "Transcript deletion could not resume")).toHaveLength(
			1,
		);
		await rows.run("DELETE FROM session_transcript_deletions WHERE session_key='broken'");
		await until(async () => (await failures(null)) === 0);
	} finally {
		worker.stop();
		warned.mockRestore();
	}
	expect((await rows.text(converted)) === long).toBe(true);
	expect(await rows.all("SELECT phase,blocked FROM session_transcript_deletions WHERE session_key='deleting'")).toEqual(
		[{ phase: "complete", blocked: 1 }],
	);
	expect(await rows.all("SELECT DISTINCT session_key AS k FROM session_transcript_turns")).toEqual([
		{ k: "converting" },
	]);
	expect(await importText(commit)).toMatchObject([{ outcome: "imported" }]);
	expect((await rows.head(imported))?.turnCount).toBe(40);
	await rows.reclaim(job);
	expect(await rows.live(job, turns)).toBe("stored");
	expect(await rows.text(capturing)).toBe(canonicalSessionText(turns));
}, 120_000);
