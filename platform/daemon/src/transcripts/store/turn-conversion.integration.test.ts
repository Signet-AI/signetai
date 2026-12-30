import { afterEach, beforeEach, expect, test } from "bun:test";
import { dbOwnerCleanTurnRows } from "../../db/owner/runtime";
import { at, conversionWorkspace } from "./__tests__/conversion";
import { fixture } from "./__tests__/turn-rows";
import { readConversionStatus, startTranscriptConversion } from "./turn-conversion";
import { mergeTranscriptContent } from "./turn-merge";

type Workspace = Awaited<ReturnType<typeof conversionWorkspace>>;
let w: Workspace;
beforeEach(async () => {
	w = await conversionWorkspace();
});
afterEach(() => w.close());

const METADATA =
	"SELECT rowid,agent_id,session_key,harness,project,created_at,updated_at,completed_at,content_hash,speaker_user_id,source_id,compartment_id FROM session_transcripts";
const line = "word alpha beta gamma delta";
const conversation = (bytes: number) => {
	const turn = `User: ${line}\r\n\n${"filler é🙂 ".repeat(40)}\nHuman: raw\nAssistant: ${"answer ".repeat(60)}\n`;
	return `leading notes\n${turn.repeat(Math.ceil(bytes / Buffer.byteLength(turn)))}Assistant: quokkaend\n\n`;
};
const same = (actual: string | undefined, expected: string) => {
	if (actual === expected) return;
	expect(actual?.length).toBe(expected.length);
	throw new Error("Texts differ");
};

const sizes = (process.env.SIGNET_CONVERSION_TEST_MB ?? "3").split(",").map((mb) => conversation(Number(mb) << 20));
for (const [name, text] of Object.entries({
	"no text": "",
	"one byte": "x",
	"one line break": "\n",
	"NUL characters": "User: a\u0000b\nAssistant: \u0000\n\u0000",
	"a byte order mark": "\uFEFFUser: a\nAssistant: b",
	...Object.fromEntries(sizes.map((text) => [`${Math.round(Buffer.byteLength(text) / 1048576)} MiB`, text])),
}))
	test(`${name}: the rows are byte-equal and the metadata stays`, async () => {
		await w.seed("s", text);
		const before = await w.all(METADATA);
		await w.indexed();
		const found = await w.search("quokkaend");
		expect(await w.convert()).toBe("converted");
		expect(await w.all(METADATA)).toEqual(before);
		const [head] = await w.all<{ content: string; bytes: number }>(
			"SELECT content,content_bytes AS bytes,turn_storage,turn_staging FROM session_transcripts",
		);
		expect(head).toEqual({ content: "", bytes: Buffer.byteLength(text), turn_storage: 1, turn_staging: null });
		if (text.length < 1 << 20) same(await w.text("s"), text);
		expect(await w.next()).toBeUndefined();
		await w.indexed();
		expect(await w.search("quokkaend")).toEqual(found);
		await w.owner.close();
		const f = fixture(w.path, false, { agentId: "alice", sessionKey: "s", compartmentId: null });
		same(f.render(), text);
		f.handle.close();
	}, 1_800_000);

const text = `${"User: q\nAssistant: a\n".repeat(1_100)}${conversation(200_000)}`;
const steps = [
	["clear", 1],
	["read", 1],
	["stage", 1],
	["stage", 3],
	["page", 1],
	["page", 3],
	["publish", 1],
] as const;

test.each([...steps, ["publish", 2] as const])(
	"a killed owner at %s %i leaves the old text or the finished rows",
	async (operation, count) => {
		await w.seed("s", text);
		await w.next();
		const pid = w.owner.health().pid;
		if (!pid) throw new Error("Owner process id missing");
		const during = operation === "publish" && count === 2;
		const interrupted = w.interrupted((op, n) => {
			if (during && op === "publish") {
				setTimeout(() => process.kill(pid, "SIGKILL"), 3);
				return undefined;
			}
			if (op !== operation || n !== count) return undefined;
			process.kill(pid, "SIGKILL");
			return Bun.sleep(50);
		});
		const outcome = await w.convert(interrupted).catch(() => "failed");
		for (let i = 0; w.owner.health().pid === pid && i < 200; i++) await Bun.sleep(10);
		const [head] = await w.heads();
		expect(head?.turn_storage === 0 || head?.turn_storage === 1).toBe(true);
		if (outcome === "converted") expect(head?.turn_storage).toBe(1);
		same(await w.text("s"), text);
		expect(await w.search("quokkaend")).toEqual(["s"]);
		if (head?.turn_storage === 0) {
			while (!(await dbOwnerCleanTurnRows(w.owner, null)).done) {}
			expect(await w.heads()).toEqual([{ ...head, parts: 0 }]);
			expect(await w.convert()).toBe("converted");
		}
		same(await w.text("s"), text);
	},
	60_000,
);

test.each(steps)(
	"a live turn before %s %i is kept",
	async (operation, count) => {
		await w.seed("s", text);
		const before = (op: string, n: number) =>
			op === operation && n === count
				? w.write({ sessionKey: "s", transcript: "User: live turn", append: true }).then(() => undefined)
				: undefined;
		expect(await w.convert(w.interrupted(before))).toBe("changed");
		const expected = `${text.trimEnd()}\nUser: live turn`;
		same(await w.text("s"), expected);
		expect(await w.convert()).toBe("converted");
		same(await w.text("s"), expected);
	},
	60_000,
);

test.each(steps)(
	"a snapshot before %s %i is merged like before",
	async (operation, count) => {
		await w.seed("s", text);
		const incoming = `${text}User: snapshot turn`;
		const before = (op: string, n: number) =>
			op === operation && n === count
				? w.write({ sessionKey: "s", transcript: incoming, preserveExistingContent: true }).then(() => undefined)
				: undefined;
		expect(await w.convert(w.interrupted(before))).toBe("changed");
		expect(await w.convert()).toBe("converted");
		same(await w.text("s"), mergeTranscriptContent(text, incoming));
	},
	60_000,
);

test.each(steps)(
	"a purge before %s %i leaves nothing of the session",
	async (operation, count) => {
		await w.seed("s", text);
		await w.seed("s", "User: quokkaend of bob", "bob");
		await w.run("UPDATE session_transcripts SET updated_at='2020-01-01' WHERE agent_id='bob'");
		const before = (op: string, n: number) =>
			op === operation && n === count ? w.purge("s").then((status) => expect(status).toBe("complete")) : undefined;
		expect(await w.convert(w.interrupted(before))).toBe("changed");
		expect(await w.heads()).toEqual([{ agent_id: "bob", session_key: "s", turn_storage: 0, parts: 0 }]);
		expect(await w.search("quokkaend")).toEqual([]);
		expect(await w.convert()).toBe("converted");
		expect(await w.text("s", "bob")).toBe("User: quokkaend of bob");
	},
	60_000,
);

test("an admitted deletion stops the switch although text and rows are unchanged", async () => {
	await w.seed("s", text);
	const deletion =
		"INSERT INTO session_transcript_deletions(agent_id,session_key,generation,receipt_generation,watermark,harness,project,hard,counts,ended,phase,blocked) VALUES('alice','s',2,2,'2020','codex','/repo',0,'{}',1,'complete',0)";
	const hook = (op: string) => (op === "publish" ? w.run(deletion).then(() => undefined) : undefined);
	expect(await w.convert(w.interrupted(hook))).toBe("changed");
	expect((await w.heads())[0]?.turn_storage).toBe(0);
});

const declareUpload = (state: string, key = "s", agent = "alice") =>
	w.run(
		"INSERT INTO hook_transcript_uploads(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,storage_state) VALUES('upload',?,'p','local','c','codex',?,?,?)",
		agent,
		key,
		"a".repeat(64),
		state,
	);
const endUpload = () => w.run("DELETE FROM hook_transcript_uploads WHERE id='upload'");
const addUploadJob = (status: string) =>
	w.run(
		"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_key,session_id,transcript,transcript_path,captured_at,created_at,updated_at,status) VALUES('job','alice','codex','s','s','','signet-upload:upload',?1,?1,?1,?2)",
		at,
		status,
	);
const remaining = async () => (await readConversionStatus(w.owner, null)).remaining;

test.each(["uploading", "sealed", "pending", "processing", "failed", "deferred"])(
	"a session with an upload that is %s stays text and is counted as remaining",
	async (state) => {
		await w.seed("s", "User: before");
		if (state === "uploading" || state === "sealed") await declareUpload(state, "session:s");
		else await addUploadJob(state);
		expect(await w.next()).toBeUndefined();
		expect(await readConversionStatus(w.owner, null)).toEqual({
			remaining: 1,
			refused: {},
			copies: { remaining: 0, kept: {} },
			waitingForDisk: null,
		});
		await endUpload();
		await w.run("UPDATE transcript_capture_jobs SET status='completed' WHERE id='job'");
		expect(await w.convert()).toBe("converted");
		expect(await remaining()).toBe(0);
	},
);

test("an upload declared during a conversion stops the switch, another agent's does not", async () => {
	await w.seed("s", "User: before");
	const declare = (agent: string) =>
		w.interrupted((op) =>
			op === "publish" ? declareUpload("uploading", "s", agent).then(() => undefined) : undefined,
		);
	expect(await w.convert(declare("alice"))).toBe("changed");
	expect(await w.text("s")).toBe("User: before");
	expect(await remaining()).toBe(1);
	await endUpload();
	expect(await w.convert(declare("bob"))).toBe("converted");
});

test("a changed text of the same length stops the switch, also without a content hash", async () => {
	await w.seed("s", "User: before");
	await w.run("UPDATE session_transcripts SET content_hash=NULL");
	const hook = (op: string) =>
		op === "publish"
			? w.write({ sessionKey: "s", transcript: "User: afterr", capturedAt: "2026-12-02" }).then(() => undefined)
			: undefined;
	expect(await w.convert(w.interrupted(hook))).toBe("changed");
	expect(await w.text("s")).toBe("User: afterr");
	expect(await w.convert()).toBe("converted");
	expect(await w.text("s")).toBe("User: afterr");
});

test("a stage that lost rows is discarded, and rows that differ are refused until the text changes", async () => {
	await w.seed("s", "User: a\nAssistant: b");
	const lose = "DELETE FROM session_transcript_turns WHERE role='assistant'";
	const change = "UPDATE session_transcript_turns SET content=replace(content,'b','c')";
	const hook = (sql: string, at: string) =>
		w.interrupted((op) => (op === at ? w.run(sql).then(() => undefined) : undefined));
	expect(await w.convert(hook(lose, "page"))).toBe("changed");
	expect(await w.convert(hook(lose, "publish"))).toBe("changed");
	expect(await w.convert(hook(change, "page"))).toBe("refused");
	while (!(await dbOwnerCleanTurnRows(w.owner, null)).done) {}
	expect(await w.heads()).toEqual([{ agent_id: "alice", session_key: "s", turn_storage: 0, parts: 0 }]);
	expect(await w.text("s")).toBe("User: a\nAssistant: b");
	expect(await w.next()).toBeUndefined();
	await w.write({ sessionKey: "s", transcript: "User: d", append: true });
	expect(await w.convert()).toBe("converted");
	expect(await w.text("s")).toBe("User: a\nAssistant: b\nUser: d");
});

test("text that is not UTF-8 stays as it is and is counted", async () => {
	await w.seed("s", "x");
	await w.seed("open", "User: open", "bob");
	await w.run("UPDATE session_transcripts SET content=CAST(x'557365723A20ff' AS TEXT) WHERE session_key='s'");
	while (await w.next()) await w.convert(w.interrupted((op) => (op === "publish" ? Bun.sleep(1) : undefined)));
	expect(await w.all("SELECT hex(content) AS hex,turn_storage FROM session_transcripts WHERE session_key='s'")).toEqual(
		[{ hex: "557365723A20FF", turn_storage: 0 }],
	);
	await w.seed("rest", "User: rest");
	expect(await readConversionStatus(w.owner, null)).toEqual({
		remaining: 1,
		refused: { "text is not valid UTF-8": 1 },
		copies: { remaining: 0, kept: {} },
		waitingForDisk: null,
	});
	expect(await readConversionStatus(w.owner, "bob")).toEqual({
		remaining: 0,
		refused: {},
		copies: { remaining: 0, kept: {} },
		waitingForDisk: null,
	});
});

test("two agents, a classified session and a relabel during staging keep their scopes", async () => {
	await w.run("INSERT INTO classifications(id,name,created_at) VALUES('hidden','Hidden','now')");
	await w.run("INSERT INTO compartments(id,key) VALUES(41,'hidden')");
	await w.run("INSERT INTO compartment_members VALUES(41,'hidden')");
	await w.seed("s", `${text}\nUser: alicesecret`);
	await w.seed("s", `${text}\nUser: bobsecret`, "bob");
	await w.seed("hidden", "User: classifiedsecret", "alice", 41);
	await w.seed("moving", `${text}\nUser: movingsecret`);
	const relabel = (op: string, n: number) =>
		op === "stage" && n === 2
			? w.run("UPDATE session_transcripts SET compartment_id=41 WHERE session_key='moving'").then(() => undefined)
			: undefined;
	while (await w.next()) await w.convert(w.interrupted(relabel));
	expect((await w.heads()).map(({ turn_storage }) => turn_storage)).toEqual([1, 1, 1, 1]);
	expect(await w.search("alicesecret")).toEqual(["s"]);
	expect(await w.search("bobsecret")).toEqual([]);
	expect(await w.search("bobsecret", "bob")).toEqual(["s"]);
	expect(await w.search("alicesecret", "bob")).toEqual([]);
	expect(await w.search("classifiedsecret")).toEqual([]);
	expect(await w.search("movingsecret")).toEqual([]);
	same(await w.text("moving"), `${text}\nUser: movingsecret`);
}, 60_000);

test("500 random sessions take their next snapshot like the string merge", async () => {
	let seed = Number(process.env.SIGNET_TURN_TEST_SEED) || 0x2f6e2b1;
	const rand = (n: number) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % n;
	};
	const pick = (values: readonly string[]) => values[rand(values.length)] ?? "";
	const labels = ["User: ", "Assistant: ", "Human: ", "user:", "Assistant :", ""];
	const bodies = ["a", "a b", "a\nb", "a\r\nb", "\n", "é 😀", "User: in text", "same", "same"];
	const turns = () =>
		Array.from({ length: 1 + rand(5) }, () => `${pick(labels)}${pick(bodies)}`).join(
			pick(["\n", "\n", "\r\n", "\n\n"]),
		);
	const sessions = Array.from({ length: 500 }, (_, i) => ({
		key: `s${i}`,
		text: `${turns()}${pick(["", "\n", "\r\n", "\n\n"])}`,
	}));
	for (const { key, text } of sessions) await w.seed(key, text);
	await w.convertAll();
	await w.owner.close();
	for (const [i, { key, text }] of sessions.entries()) {
		const f = fixture(w.path, false, { agentId: "alice", sessionKey: key, compartmentId: null });
		try {
			same(f.render(), text);
			const snapshot = i % 3 ? `${text}${pick(["", "\n"])}${turns()}` : turns();
			const merged = mergeTranscriptContent(text, snapshot);
			f.merge(snapshot);
			expect(f.render()).toBe(merged);
			const again = `${merged}\n${turns()}`;
			f.merge(again);
			expect(f.render()).toBe(mergeTranscriptContent(merged, again));
		} finally {
			f.handle.close();
		}
	}
}, 600_000);

test("the background job converts newest first, waits for disk space, and takes a session with capture jobs last", async () => {
	for (const [key, updated] of [
		["old", "2020-01-01"],
		["new", "2026-12-02"],
		["busy", "2026-12-28"],
	] as const) {
		await w.seed(key, `User: ${key}`);
		await w.run("UPDATE session_transcripts SET updated_at=? WHERE session_key=?", updated, key);
	}
	await w.run(
		"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_key,session_id,transcript,captured_at,created_at,updated_at) VALUES('job','alice','codex','busy','busy','x',?1,?1,?1)",
		at,
	);
	const order: string[] = [];
	let free = 1024 ** 3 + 4;
	const owner = {
		...w.owner,
		submit: ((request, options) => {
			if (request.kind === "transcript_conversion" && request.input.op === "publish")
				order.push(request.input.source.pin.scope.sessionKey);
			return w.owner.submit(request, options);
		}) satisfies typeof w.owner.submit,
	};
	const job = startTranscriptConversion(
		{ owner, queueIsHealthy: () => Promise.resolve(true) },
		{ idleMs: 20, freeBytes: () => Promise.resolve(free) },
	);
	try {
		await Bun.sleep(1500);
		expect(order).toEqual([]);
		free = 2 * 1024 ** 3;
		const converted = async () => (await w.heads()).every(({ turn_storage }) => turn_storage === 1);
		for (let i = 0; !(await converted()) && i < 500; i++) await Bun.sleep(20);
		expect(order).toEqual(["new", "old", "busy"]);
	} finally {
		await job.stop();
	}
}, 60_000);
