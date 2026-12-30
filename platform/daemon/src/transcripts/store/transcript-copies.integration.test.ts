import { afterEach, beforeEach, expect, test } from "bun:test";
import { conversionWorkspace } from "./__tests__/conversion";
import { copyText } from "./transcript-copy";
import { readConversionStatus, startTranscriptConversion } from "./turn-conversion";

type Workspace = Awaited<ReturnType<typeof conversionWorkspace>>;
let w: Workspace;
beforeEach(async () => {
	w = await conversionWorkspace();
	await w.run("INSERT INTO classifications(id,name,created_at) VALUES('hidden','Hidden','now')");
	await w.run("INSERT INTO compartments(id,key) VALUES(41,'hidden')");
	await w.run("INSERT INTO compartment_members VALUES(41,'hidden')");
});
afterEach(() => w.close());

const text = `User: alpha question  \r\n${"filler words here\n".repeat(20)}Assistant: beta answer\nUser: gamma\n\n`;
const kinds = ["artifact", "summary"] as const;
const EVERYTHING_ELSE = [
	"SELECT rowid,agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,project,harness,captured_at,started_at,ended_at,manifest_path,source_node_id,memory_sentence,memory_sentence_quality,updated_at,source_mtime_ms,is_deleted,source_id,compartment_id FROM memory_artifacts ORDER BY rowid",
	"SELECT id,project,depth,kind,token_count,earliest_at,latest_at,session_key,harness,agent_id,created_at,source_type,source_ref,meta_json,author_user_id,compartment_id FROM session_summaries ORDER BY id",
	"SELECT agent_id,session_key,content_hash,updated_at,completed_at FROM session_transcripts ORDER BY agent_id,session_key",
];
const everythingElse = () => Promise.all(EVERYTHING_ELSE.map((sql) => w.all(sql)));

for (const kind of kinds) {
	const whole = copyText(kind, text);
	test.each([
		["equal", whole, "emptied"],
		["a prefix that ends with a line", whole.slice(0, whole.lastIndexOf("\nAssistant")), "emptied"],
		["a prefix that ends inside a line", whole.slice(0, -3), "kept"],
		["different", whole.replace("beta", "delta"), "kept"],
		["longer", `${whole}\nUser: only the copy has this`, "kept"],
	] as const)(`${kind}: a copy that is %s`, async (_name, copy, outcome) => {
		await w.seed("s", text);
		await w.seedCopy(kind, "s", copy);
		const before = await everythingElse();
		expect(await w.settle()).toBeUndefined();
		await w.convertAll();
		expect(await w.settle()).toBe(outcome);
		expect(await w.settle()).toBeUndefined();
		expect(await w.copies()).toEqual([
			{ kind, id: "alice-s", text: outcome === "emptied" ? "" : copy, kept: outcome === "kept" ? 1 : 0 },
		]);
		expect(await everythingElse()).toEqual(before);
		expect((await readConversionStatus(w.owner, "alice")).copies).toEqual({
			remaining: 0,
			kept: outcome === "kept" ? { "text differs from the session": 1 } : {},
		});
	});
}

test("copies without a stored session of the same scope are never touched", async () => {
	await w.seed("shared", text);
	await w.seed("hidden", text, "alice", 41);
	await w.seed("moved", text);
	await w.seedCopies("shared", text, { agentId: "bob" });
	await w.seedCopies("gone", text);
	await w.seedCopies("moved", text, { compartmentId: 41 });
	await w.seedCopies("hidden", text, { compartmentId: 41 });
	await w.seedCopies("shared", text, { project: "/other" });
	await w.seedCopy("artifact", "shared", copyText("artifact", text), { id: "imported", sourceId: "import" });
	await w.convertAll();
	await w.settleAll();
	const emptied = (await w.copies()).filter((copy) => copy.text === "");
	expect(emptied.map(({ kind, id }) => `${kind} ${id}`).sort()).toEqual([
		"artifact alice-hidden",
		"summary alice-hidden",
	]);
	expect((await readConversionStatus(w.owner, null)).copies).toEqual({
		remaining: 0,
		kept: { "no stored session": 4, "scope differs from the session": 4, "belongs to a source": 1 },
	});
	expect((await readConversionStatus(w.owner, "bob")).copies).toEqual({
		remaining: 0,
		kept: { "no stored session": 2 },
	});
});

test("rows of other kinds keep their text", async () => {
	await w.seed("s", text);
	await w.seedCopies("s", text);
	for (const kind of ["summary", "compaction", "manifest", "source_web_page"])
		await w.run(
			"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,project,captured_at,content,updated_at) SELECT agent_id,?,source_sha256,?,session_id,session_key,session_token,project,captured_at,content,updated_at FROM memory_artifacts WHERE source_kind='transcript'",
			kind,
			kind,
		);
	for (const kind of ["summary", "compaction", "checkpoint"])
		await w.run(
			"INSERT INTO session_summaries(id,project,depth,kind,content,earliest_at,latest_at,session_key,agent_id,source_type,created_at) SELECT ?,project,0,'session',content,earliest_at,latest_at,session_key,agent_id,?,created_at FROM session_summaries WHERE source_type='transcript'",
			kind,
			kind,
		);
	await w.convertAll();
	await w.settleAll();
	expect(await w.copies()).toMatchObject([{ text: "" }, { text: "" }]);
	expect(
		await w.all(
			"SELECT source_kind AS kind,length(content)>0 AS filled FROM memory_artifacts WHERE source_kind<>'transcript' UNION ALL SELECT source_type,length(content)>0 FROM session_summaries WHERE source_type<>'transcript' ORDER BY 1",
		),
	).toEqual(
		["checkpoint", "compaction", "compaction", "manifest", "source_web_page", "summary", "summary"].map((kind) => ({
			kind,
			filled: 1,
		})),
	);
});

test("a session that stays as text gives up its copies too", async () => {
	await w.seed("s", "x");
	const invalid = "CAST(x'557365723A20ff' AS TEXT)";
	await w.run(`UPDATE session_transcripts SET content=${invalid}`);
	await w.seedCopy("artifact", "s", "User: \uFFFD");
	expect(await w.convert()).toBe("refused");
	expect(await w.settle()).toBe("kept");
	await w.seed("large", text);
	await w.seedCopies("large", text);
	const candidate = await w.next();
	if (!candidate) throw new Error("Candidate missing");
	const { dbOwnerConvertTranscript } = await import("../../db/owner/runtime");
	await dbOwnerConvertTranscript(
		w.owner,
		{ op: "refuse", source: candidate.source, stage: null, reason: "text is over 256 MiB" },
		{},
	);
	await w.settleAll();
	expect((await w.copies()).filter(({ id }) => id === "alice-large")).toMatchObject([{ text: "" }, { text: "" }]);
	expect(await w.text("large")).toBe(text);
});

test.each([
	["a new turn", () => w.write({ sessionKey: "s", transcript: `${text}User: live turn` }), "changed"],
	["a purge", () => w.purge("s"), "changed"],
	["a relabel", () => w.run("UPDATE session_transcripts SET compartment_id=41"), "changed"],
	[
		"a rewritten copy",
		() => w.run("UPDATE memory_artifacts SET content='User: other',source_sha256='other'"),
		"changed",
	],
] as const)("%s between comparison and emptying discards the comparison", async (_name, change, outcome) => {
	await w.seed("s", text);
	await w.seedCopy("artifact", "s", copyText("artifact", text));
	await w.convertAll();
	const interrupted = w.interrupted((op) =>
		op === "empty-copy" ? Promise.resolve(change()).then(() => undefined) : undefined,
	);
	expect(await w.settle(interrupted)).toBe(outcome);
	for (const copy of await w.copies()) expect(copy.text).not.toBe("");
});

test.each([
	["next", 1],
	["read", 1],
	["empty-copy", 1],
	["empty-copy", 2],
] as const)("an owner killed at %s %i leaves the copy or an emptied row", async (operation, count) => {
	await w.seed("s", text);
	await w.seedCopies("s", text);
	await w.convertAll();
	const pid = w.owner.health().pid;
	if (!pid) throw new Error("Owner process id missing");
	const kill = () => process.kill(pid, "SIGKILL");
	const interrupted = w.interrupted((op) => {
		if (op !== operation) return undefined;
		if (count === 1) {
			kill();
			return Bun.sleep(50);
		}
		setTimeout(kill, 1);
		return undefined;
	});
	if (operation === "next") kill();
	await w.settle(interrupted).catch(() => undefined);
	for (let i = 0; w.owner.health().pid === pid && i < 200; i++) await Bun.sleep(10);
	for (const { kind, text: copied } of await w.copies())
		expect(["", copyText(kind === "artifact" ? "artifact" : "summary", text)]).toContain(copied);
	await w.settleAll();
	expect(await w.copies()).toMatchObject([{ text: "" }, { text: "" }]);
	expect(await w.text("s")).toBe(text);
});

test("emptied copies leave the search index, and a purge removes every row", async () => {
	await w.seed("s", text);
	await w.seedCopies("s", text);
	await w.seedCopy("artifact", "gone", "User: orphan alpha");
	await w.run(
		"INSERT INTO memories(id,content,agent_id,source_type,source_id,created_at,updated_at) VALUES('m','alpha','alice','transcript','s','now','now')",
	);
	await w.run(
		"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES('e','h',x'00000000',1,'memory','m','alpha','now','alice')",
	);
	const documents = () =>
		w.all(
			"SELECT a.session_key AS session FROM memory_artifacts_fts f JOIN memory_artifacts a ON a.rowid=f.rowid WHERE memory_artifacts_fts MATCH 'transcript OR alpha' ORDER BY 1",
		);
	expect(await documents()).toEqual([{ session: "gone" }, { session: "s" }]);
	await w.convertAll();
	await w.settleAll();
	expect(await documents()).toEqual([{ session: "gone" }]);
	expect(await w.all("SELECT source_id FROM embeddings")).toHaveLength(1);
	expect(await w.purge("s")).toBe("complete");
	expect(await w.copies()).toMatchObject([{ id: "alice-gone" }]);
	expect(
		await w.all(
			"SELECT (SELECT count(*) FROM session_transcripts) AS heads,(SELECT count(*) FROM session_transcript_turns) AS turns,(SELECT count(*) FROM embeddings) AS embeddings",
		),
	).toEqual([{ heads: 0, turns: 0, embeddings: 0 }]);
	await w.run("INSERT INTO memory_artifacts_fts(memory_artifacts_fts) VALUES('integrity-check')");
	expect(await documents()).toEqual([{ session: "gone" }]);
});

test("the job converts sessions and empties their copies without marking heads stale", async () => {
	for (let i = 0; i < 6; i++) {
		await w.seed(`s${i}`, text);
		await w.seedCopies(`s${i}`, text);
	}
	await w.run(
		"INSERT INTO memory_md_heads(agent_id,content,content_hash,revision,updated_at,is_current) VALUES('alice','head','h',3,'now',1)",
	);
	const job = startTranscriptConversion({ owner: w.owner, queueIsHealthy: async () => true }, { idleMs: 5 });
	try {
		for (let i = 0; i < 1000 && (await w.copies()).some((copy) => copy.text); i++) await Bun.sleep(20);
	} finally {
		await job.stop();
	}
	expect((await w.copies()).every((copy) => copy.text === "")).toBe(true);
	expect(await w.all("SELECT revision,is_current FROM memory_md_heads")).toEqual([{ revision: 3, is_current: 1 }]);
	await w.write({ sessionKey: "s0", transcript: `${text}User: something new` });
	expect(await w.all("SELECT is_current FROM memory_md_heads")).toEqual([{ is_current: 0 }]);
});

test("a Markdown transcript that is indexed again does not bring its text back", async () => {
	const { upsertMemoryArtifactInTx } = await import("../../sources/lifecycle/memory-lineage");
	await w.owner.close();
	const { fixture } = await import("./__tests__/turn-rows");
	const { handle, db } = fixture(w.path, false);
	const index = (content: string, sourceSha256: string, sourceKind = "transcript") =>
		upsertMemoryArtifactInTx(db as never, {
			agentId: "alice",
			sourcePath: `memory/one--${sourceKind}.md`,
			sourceSha256,
			sourceKind,
			sessionId: "s",
			sessionKey: "s",
			sessionToken: "t",
			project: null,
			harness: "codex",
			capturedAt: "2026-12-02T00:00:00.000Z",
			startedAt: null,
			endedAt: null,
			manifestPath: null,
			sourceNodeId: null,
			memorySentence: null,
			memorySentenceQuality: null,
			content,
			updatedAt: "2026-12-02T00:00:00.000Z",
			sourceMtimeMs: null,
			sourceId: null,
			sourceRoot: null,
			sourceExternalId: null,
			sourceParentPath: null,
			sourceMetaJson: null,
		});
	const rows = () =>
		db.prepare("SELECT source_kind,content,copy_kept FROM memory_artifacts ORDER BY source_kind").all();
	try {
		for (const kind of ["summary", "transcript"]) expect(index("User: one", "one", kind)).toBe(true);
		db.exec("UPDATE memory_artifacts SET content=''");
		for (const kind of ["summary", "transcript"]) index("User: one", "one", kind);
		expect(rows()).toMatchObject([{ content: "User: one" }, { content: "" }]);
		index("User: two", "two");
		db.exec("UPDATE memory_artifacts SET copy_kept=1");
		index("User: two", "two");
		expect(rows()).toMatchObject([{}, { content: "User: two", copy_kept: 1 }]);
		index("User: three", "three");
		expect(rows()).toMatchObject([{}, { content: "User: three", copy_kept: 0 }]);
	} finally {
		handle.close();
	}
});
