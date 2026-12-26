import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import {
	type Dirent,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
	appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { redactTranscriptFileBatch, type TranscriptFileBatch, type TranscriptFileCheckpoint } from "./files";
import { canonicalRecordId, contentSha256, readCanonicalUnits } from "./canonical-reader";
import { logger } from "../../runtime/logging/logger";

const AGENT = "agent-a";
const KEY = "target-session";
const BATCH = 4 * 1024 * 1024;
const REL = "transcripts/session.jsonl";

let root = "";
let path = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "transcript-files-"));
	mkdirSync(join(root, "transcripts"));
	path = join(root, REL);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function record(agent: string, key: string, filler: number, index: number): string {
	return `${JSON.stringify({ agent_id: agent, session_key: key, session_id: key, index, content: "x".repeat(filler) })}\n`;
}

function step(checkpoint: TranscriptFileCheckpoint | null): Promise<TranscriptFileBatch> {
	return redactTranscriptFileBatch({
		basePath: root,
		path: REL,
		agentId: AGENT,
		sessionKey: KEY,
		generation: 1,
		checkpoint,
	});
}

async function drain(
	start: TranscriptFileCheckpoint | null = null,
	limit = 40,
): Promise<TranscriptFileCheckpoint | null> {
	let checkpoint = start;
	for (let i = 0; i < limit; i++) {
		const before = checkpoint?.offset ?? 0;
		const result = await step(checkpoint);
		if (result.checkpoint && result.checkpoint.inode === checkpoint?.inode)
			expect(result.checkpoint.offset - before).toBeLessThanOrEqual(BATCH);
		checkpoint = result.checkpoint;
		if (result.done) return checkpoint;
	}
	throw new Error("cleanup did not finish");
}

function tmpFiles(): string[] {
	return readdirSync(join(root, "transcripts")).filter((name) => name.includes(".delete-"));
}

function mixed(): { readonly content: string; readonly expected: string } {
	let content = "";
	let expected = "";
	for (let i = 0; i < 6000; i++) {
		const target = i % 3 === 0;
		const line = record(AGENT, target ? KEY : "other-session", 900, i);
		content += line;
		if (!target) expected += line;
	}
	return { content, expected };
}

async function firstBatch(): Promise<{ readonly checkpoint: TranscriptFileCheckpoint; readonly expected: string }> {
	const data = mixed();
	writeFileSync(path, data.content);
	const result = await step(null);
	expect(result.done).toBe(false);
	if (!result.checkpoint) throw new Error("missing checkpoint");
	expect(result.checkpoint.ready).toBe(false);
	return { checkpoint: result.checkpoint, expected: data.expected };
}

test("unrelated directory entries cannot exhaust the replacement budget", async () => {
	writeFileSync(path, record(AGENT, KEY, 20, 1) + record(AGENT, "keep", 20, 2));
	for (let i = 0; i < 2048; i++) writeFileSync(join(root, "transcripts", `unrelated-${i}`), "keep");
	const ready = await step(null);
	expect(ready.checkpoint?.ready).toBe(true);
	const opendir = fs.opendir;
	const scan = spyOn(fs, "opendir").mockImplementation(
		async (...args: Parameters<typeof fs.opendir>): ReturnType<typeof fs.opendir> => {
			const directory = await opendir(...args);
			const entries = directory[Symbol.asyncIterator].bind(directory);
			directory[Symbol.asyncIterator] = async function* (): AsyncGenerator<Dirent, undefined> {
				for await (const entry of entries()) {
					await Bun.sleep(300);
					yield entry;
				}
				return undefined;
			};
			return directory;
		},
	);
	try {
		expect((await step(ready.checkpoint)).done).toBe(true);
	} finally {
		scan.mockRestore();
	}
	expect(readFileSync(path, "utf8")).toBe(record(AGENT, "keep", 20, 2));
	expect(readdirSync(join(root, "transcripts")).filter((name) => name.startsWith("unrelated-"))).toHaveLength(2048);
});

test("a removed output temp restarts the file instead of padding it with zeros", async () => {
	const { checkpoint, expected } = await firstBatch();
	for (const name of tmpFiles()) rmSync(join(root, "transcripts", name));
	await drain(checkpoint);
	expect(readFileSync(path, "utf8")).toBe(expected);
	expect(tmpFiles()).toEqual([]);
});

test("a replaced output temp restarts the file instead of resuming into foreign bytes", async () => {
	const { checkpoint, expected } = await firstBatch();
	const [name] = tmpFiles();
	if (!name) throw new Error("missing temp");
	const foreign = join(root, "foreign-output");
	writeFileSync(foreign, "F".repeat(checkpoint.bytes + 4096));
	renameSync(foreign, join(root, "transcripts", name));
	await drain(checkpoint);
	expect(readFileSync(path, "utf8")).toBe(expected);
});

test("a shortened output temp restarts the file instead of extending it", async () => {
	const { checkpoint, expected } = await firstBatch();
	const [name] = tmpFiles();
	if (!name) throw new Error("missing temp");
	truncateSync(join(root, "transcripts", name), Math.floor(checkpoint.bytes / 2));
	await drain(checkpoint);
	expect(readFileSync(path, "utf8")).toBe(expected);
});

test("a ready checkpoint never renames a shortened or missing output temp", async () => {
	for (const damage of ["shorten", "remove"]) {
		rmSync(path, { force: true });
		const data = mixed();
		writeFileSync(path, data.content);
		let checkpoint: TranscriptFileCheckpoint | null = null;
		for (let i = 0; i < 10; i++) {
			const result = await step(checkpoint);
			checkpoint = result.checkpoint;
			if (checkpoint?.ready) break;
		}
		if (!checkpoint?.ready) throw new Error("never became ready");
		const [name] = tmpFiles();
		if (!name) throw new Error("missing temp");
		if (damage === "shorten") truncateSync(join(root, "transcripts", name), checkpoint.bytes - 10);
		if (damage === "remove") rmSync(join(root, "transcripts", name));
		await drain(checkpoint);
		expect(readFileSync(path, "utf8")).toBe(data.expected);
		expect(tmpFiles()).toEqual([]);
	}
});

test("a ready checkpoint ignores a temp of the right size but wrong identity", async () => {
	const data = mixed();
	writeFileSync(path, data.content);
	let checkpoint: TranscriptFileCheckpoint | null = null;
	for (let i = 0; i < 10; i++) {
		checkpoint = (await step(checkpoint)).checkpoint;
		if (checkpoint?.ready) break;
	}
	if (!checkpoint?.ready) throw new Error("never became ready");
	const [name] = tmpFiles();
	if (!name) throw new Error("missing temp");
	const foreign = join(root, "foreign-output");
	writeFileSync(foreign, "F".repeat(checkpoint.bytes));
	renameSync(foreign, join(root, "transcripts", name));
	await drain(checkpoint);
	expect(readFileSync(path, "utf8")).toBe(data.expected);
});

function giant(agent: string, key: string, size: number, metadata: "first" | "last"): string {
	const head = `"agent_id":${JSON.stringify(agent)},"session_key":${JSON.stringify(key)},"session_id":${JSON.stringify(key)}`;
	const body = `"content":"${"g".repeat(size)}"`;
	return metadata === "first" ? `{${head},${body}}\n` : `{${body},${head}}\n`;
}

test("a giant record from another session is preserved byte for byte", async () => {
	for (const metadata of ["first", "last"] as const) {
		const before = record(AGENT, KEY, 50, 1) + record(AGENT, "other", 50, 2);
		const after = record(AGENT, KEY, 50, 3) + record(AGENT, "other", 50, 4);
		const big = giant(AGENT, "other", 6 * 1024 * 1024, metadata);
		const foreign = giant("agent-b", KEY, 5 * 1024 * 1024, metadata);
		writeFileSync(path, before + big + foreign + after);
		const checkpoint = await drain();
		expect(readFileSync(path, "utf8")).toBe(
			record(AGENT, "other", 50, 2) + big + foreign + record(AGENT, "other", 50, 4),
		);
		expect(checkpoint?.records).toBe(2);
	}
});

test("a giant owned record is dropped even when its metadata follows the content", async () => {
	for (const metadata of ["first", "last"] as const) {
		const keep = record(AGENT, "other", 50, 2);
		writeFileSync(
			path,
			record(AGENT, KEY, 50, 1) +
				giant(AGENT, `session:${KEY}`, 9 * 1024 * 1024, metadata) +
				keep +
				giant(AGENT, KEY, 4 * 1024 * 1024, metadata),
		);
		const checkpoint = await drain();
		expect(readFileSync(path, "utf8")).toBe(keep);
		expect(checkpoint?.records).toBe(3);
		expect(tmpFiles()).toEqual([]);
	}
});

test("a giant record spanning many batches survives a checkpoint round trip", async () => {
	const keep = record(AGENT, "other", 50, 2);
	const big = giant(AGENT, KEY, 10 * 1024 * 1024, "last");
	writeFileSync(path, keep + big + keep);
	let checkpoint: TranscriptFileCheckpoint | null = null;
	for (let i = 0; i < 20; i++) {
		const result: TranscriptFileBatch = await step(checkpoint);
		checkpoint = result.checkpoint === null ? null : JSON.parse(JSON.stringify(result.checkpoint));
		if (result.done) break;
	}
	expect(readFileSync(path, "utf8")).toBe(keep + keep);
});

test("nested or escaped lookalike metadata does not claim a record and unattributable lines are kept", async () => {
	const decoys = [
		`${JSON.stringify({ meta: { agent_id: AGENT, session_key: KEY }, agent_id: "agent-b", session_key: KEY })}\n`,
		`${JSON.stringify({ content: `"agent_id":"${AGENT}","session_key":"${KEY}"`, agent_id: AGENT, session_key: "other" })}\n`,
		`${JSON.stringify({ list: [{ agent_id: AGENT }], agent_id: AGENT, session_key: 7, session_id: KEY })}\n`,
		"\n",
	];
	const owned = `{"agent_id":"agent\\u002da","session\\u005fkey":null,"session_id":"session:${KEY}"}\n`;
	writeFileSync(
		path,
		`${decoys.slice(0, 3).join("")}not json at all\n${JSON.stringify({ content: "no owner" })}\n${decoys[3]}${owned}`,
	);
	const checkpoint = await drain();
	expect(readFileSync(path, "utf8")).toBe(
		`${decoys.slice(0, 3).join("")}not json at all\n${JSON.stringify({ content: "no owner" })}\n${decoys[3]}`,
	);
	expect(checkpoint?.records).toBe(1);
	expect(checkpoint?.retained).toBe(3);
});

test.each([KEY, `session:${KEY}`])("a legacy markdown artifact with session_id %s is removed", async (key: string) => {
	const artifact = join(root, "transcripts", "legacy.md");
	writeFileSync(artifact, `---\nagent_id: ${AGENT}\nsession_id: ${key}\n---\nbody\n`);
	const result = await redactTranscriptFileBatch({
		basePath: root,
		path: "transcripts/legacy.md",
		agentId: AGENT,
		sessionKey: KEY,
		generation: 1,
		checkpoint: null,
	});
	expect(result.done).toBe(true);
	expect(existsSync(artifact)).toBe(false);
});

test("a legacy markdown artifact owned by another agent or key is left alone", async () => {
	const artifact = join(root, "transcripts", "legacy.md");
	for (const front of [
		`agent_id: agent-b\nsession_id: ${KEY}`,
		`agent_id: ${AGENT}\nsession_id: other`,
		`session_id: ${KEY}`,
	]) {
		writeFileSync(artifact, `---\n${front}\n---\nbody\n`);
		await expect(
			redactTranscriptFileBatch({
				basePath: root,
				path: "transcripts/legacy.md",
				agentId: AGENT,
				sessionKey: KEY,
				generation: 1,
				checkpoint: null,
			}),
		).rejects.toThrow("ownership");
		expect(existsSync(artifact)).toBe(true);
	}
});

function sha(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

async function collect(): Promise<TranscriptFileCheckpoint | null> {
	let checkpoint: TranscriptFileCheckpoint | null = null;
	for (let i = 0; i < 60; i++) {
		const result: TranscriptFileBatch = await step(checkpoint);
		checkpoint = result.checkpoint === null ? null : JSON.parse(JSON.stringify(result.checkpoint));
		if (result.done) return checkpoint;
	}
	throw new Error("cleanup did not finish");
}

test("a giant canonical record contributes once to the positional prefix", async () => {
	const content = "g".repeat(9 * 1024 * 1024);
	const known = sha(content);
	const owned = `{"agent_id":"${AGENT}","session_key":"${KEY}","content":"${content}","source_sha256":"${known}","role":"user"}\n`;
	const decoys =
		`${JSON.stringify({ agent_id: AGENT, session_key: "other", source_sha256: sha("foreign") })}\n` +
		`${JSON.stringify({ agent_id: "agent-b", session_key: KEY, source_sha256: sha("agent-b") })}\n`;
	const nested =
		`${JSON.stringify({ agent_id: AGENT, session_key: KEY, meta: { source_sha256: sha("nested") }, content: `"source_sha256":"${sha("quoted")}"`, source_sha256: { value: sha("object") } })}\n` +
		`${JSON.stringify({ agent_id: AGENT, session_key: KEY, content: "no hash here" })}\n` +
		`${JSON.stringify({ agent_id: AGENT, session_key: KEY, source_sha256: "not-a-hash" })}\n`;
	writeFileSync(path, decoys + owned + nested);
	const checkpoint = await collect();
	const leaf = createHash("sha256")
		.update(JSON.stringify(["user", known]))
		.digest();
	expect(checkpoint?.prefixCount).toBe(1);
	expect(checkpoint?.prefixHash).toBe(createHash("sha256").update(Buffer.alloc(32)).update(leaf).digest("hex"));
	expect(readFileSync(path, "utf8")).toBe(decoys);
});

test("a positional prefix preserves record order and multiplicity across cleanup", async () => {
	const total = 700;
	let expected = Buffer.alloc(32);
	let content = "";
	let kept = "";
	for (let i = 0; i < total; i++) {
		const hash = sha(`record-${i}`);
		const leaf = createHash("sha256")
			.update(JSON.stringify(["user", hash]))
			.digest();
		expected = createHash("sha256").update(expected).update(leaf).digest();
		content += `${JSON.stringify({ agent_id: AGENT, session_key: KEY, index: i, role: "user", source_sha256: hash })}\n`;
		if (i % 50 === 0) {
			const other = record(AGENT, "other", 20, i);
			content += other;
			kept += other;
		}
	}
	writeFileSync(path, content);
	const checkpoint = await collect();
	expect(checkpoint?.prefixCount).toBe(total);
	expect(checkpoint?.prefixHash).toBe(expected.toString("hex"));
	expect(readFileSync(path, "utf8")).toBe(kept);
});

function canonical(agent: string, key: string, seq: number, content: string): string {
	const base = {
		schema: "signet.transcript.v1" as const,
		captured_at: "2020-01-01T00:00:00.000Z",
		agent_id: agent,
		harness: "codex",
		session_key: key,
		session_id: key,
		project: null,
		seq,
		role: "user" as const,
		content,
		source_format: "markdown" as const,
		source_sha256: contentSha256(content),
	};
	return JSON.stringify({ ...base, id: canonicalRecordId(base) });
}

function unescapedSplit(line: string): string {
	return line.replace(/[\u2028\u2029]/g, "\n");
}

test("a split record with a record glued to its last piece is recovered and purged by its own session", async () => {
	const split = unescapedSplit(canonical(AGENT, "other", 1, "kept before\u2028kept after"));
	const glued = canonical(AGENT, KEY, 1, "purged private quokka");
	const after = canonical(AGENT, "other", 2, "kept tail");
	writeFileSync(path, `${split}${glued}\n${after}\n`);
	const units: string[] = [];
	for await (const unit of readCanonicalUnits(path)) if (unit.record) units.push(unit.record.content);
	expect(units).toEqual(["kept before\u2028kept after", "purged private quokka", "kept tail"]);
	await drain();
	expect(readFileSync(path, "utf8")).toBe(`${split}\n${after}\n`);
});

test("record-start text quoted inside content does not cut a split record", async () => {
	const quoted = 'say {"schema":"signet.transcript.v1","agent_id":"x"} please';
	const split = unescapedSplit(canonical(AGENT, "other", 1, `before\u2028${quoted}\u2029after`));
	writeFileSync(path, `${split}\n`);
	const units: string[] = [];
	for await (const unit of readCanonicalUnits(path)) if (unit.record) units.push(unit.record.content);
	expect(units).toEqual([`before\u2028${quoted}\u2029after`]);
	await drain();
	expect(readFileSync(path, "utf8")).toBe(`${split}\n`);
});

test("purging an unrelated session keeps garbage and the verified record glued after it", async () => {
	const verified = canonical(AGENT, "other", 1, "verified sibling");
	writeFileSync(path, `garbage${verified}\n`);
	const checkpoint = await drain();
	expect(readFileSync(path, "utf8")).toBe(`garbage${verified}\n`);
	expect(checkpoint?.retained).toBe(1);
	expect(checkpoint?.retainedBytes).toBe(7);
});

test("records base purge preserved stay byte-identical", async () => {
	const lines = [
		`${canonical(AGENT, "other", 1, "intact other")}\n`,
		`${canonical("agent-b", KEY, 1, "other agent same key")}\n`,
		record(AGENT, "other", 50, 3),
		`${JSON.stringify({ meta: { agent_id: AGENT, session_key: KEY }, agent_id: "agent-b", session_key: KEY })}\n`,
		`${canonical(AGENT, "other", 2, "crlf other")}\r\n`,
		"\n",
	];
	writeFileSync(path, lines.join("") + `${canonical(AGENT, KEY, 1, "purged")}\n`);
	await drain();
	expect(readFileSync(path, "utf8")).toBe(lines.join(""));
});

test("a BOM-prefixed record is purged by its session and kept otherwise", async () => {
	const kept = `\ufeff${canonical(AGENT, "other", 1, "bom kept")}\n`;
	const purged = `\ufeff${canonical(AGENT, KEY, 1, "bom private quokka")}\n`;
	const large = `\ufeff${canonical(AGENT, KEY, 2, "q".repeat(5 * 1024 * 1024))}\n`;
	writeFileSync(path, kept + purged + large);
	await drain();
	expect(readFileSync(path, "utf8")).toBe(kept);
});

const LARGE = 5 * 1024 * 1024;

test("a small owned record glued before a large record of another session is removed alone", async () => {
	const other = canonical(AGENT, "other", 1, "o".repeat(LARGE));
	writeFileSync(path, `${canonical(AGENT, KEY, 1, "target private quokka")}${other}\n`);
	await drain();
	expect(readFileSync(path, "utf8")).toBe(`${other}\n`);
});

test("a large record of another session glued before an owned record is kept", async () => {
	const other = canonical(AGENT, "other", 1, "o".repeat(LARGE));
	writeFileSync(path, `${other}${canonical(AGENT, KEY, 1, "target private quokka")}\n`);
	await drain();
	expect(readFileSync(path, "utf8")).toBe(`${other}\n`);
});

test("large unverifiable segments are attributed by their own top-level owner", async () => {
	const torn = `{"schema":"signet.transcript.v1","agent_id":"${AGENT}","session_key":"other","content":"${"t".repeat(LARGE)}`;
	const kept = JSON.stringify({ agent_id: AGENT, session_key: "other", content: "s".repeat(LARGE) });
	const owned = JSON.stringify({ agent_id: AGENT, session_key: KEY, content: "private quokka" });
	writeFileSync(path, `${torn}${canonical(AGENT, KEY, 1, "target private")}\n${kept}${owned}\n`);
	await drain();
	expect(readFileSync(path, "utf8")).toBe(`${torn}\n${kept}\n`);
});

test("large bytes no record owns are kept and reported when the purge completes", async () => {
	const torn = `{"schema":"signet.transcript.v1","content":"${"z".repeat(12 * 1024 * 1024)}`;
	const kept = `${canonical(AGENT, "other", 1, "neighbour")}\n`;
	writeFileSync(path, `${torn}\n${kept}${canonical(AGENT, KEY, 1, "target")}\n`);
	const done = await drain();
	expect(done?.ready).toBe(true);
	expect(done?.retained).toBe(1);
	expect(done?.retainedBytes).toBe(torn.length + 1);
	expect(readFileSync(path, "utf8")).toBe(`${torn}\n${kept}`);
});

test("a large split record of another session survives an unrelated purge", async () => {
	const split = unescapedSplit(canonical(AGENT, "other", 1, `${"a".repeat(LARGE)}\u2028${"b".repeat(LARGE)}`));
	const target = canonical(AGENT, KEY, 1, "target private quokka");
	writeFileSync(path, `${split}\n${target}\n${split}${target}\n`);
	const done = await drain();
	expect(readFileSync(path, "utf8")).toBe(`${split}\n${split}\n`);
	expect(done?.retained).toBe(0);
	const purged = await redactTranscriptFileBatch({
		basePath: root,
		path: REL,
		agentId: AGENT,
		sessionKey: "other",
		generation: 2,
		checkpoint: null,
	});
	let checkpoint = purged.checkpoint;
	for (let i = 0; i < 40 && !purged.done; i++) {
		const next = await redactTranscriptFileBatch({
			basePath: root,
			path: REL,
			agentId: AGENT,
			sessionKey: "other",
			generation: 2,
			checkpoint,
		});
		checkpoint = next.checkpoint;
		if (next.done) break;
	}
	expect(readFileSync(path, "utf8")).toBe("");
});

test("ownerless valid JSON is kept and reported", async () => {
	const nested = `${JSON.stringify({ meta: { agent_id: AGENT, session_key: KEY }, note: "nested owner" })}\n`;
	const wrapped = `${JSON.stringify([{ agent_id: AGENT, session_key: KEY, content: "wrapped" }])}\n`;
	writeFileSync(path, `${nested}${canonical(AGENT, KEY, 1, "target")}\n${wrapped}`);
	const done = await drain();
	expect(readFileSync(path, "utf8")).toBe(nested + wrapped);
	expect(done?.retained).toBe(2);
	expect(done?.retainedBytes).toBe(nested.length + wrapped.length);
});

test("a line of many glued tiny records is purged in bounded time without long stalls", async () => {
	const other = canonical(AGENT, "other", 1, "o".repeat(200));
	const target = canonical(AGENT, KEY, 1, "t".repeat(200));
	const count = Math.ceil((24 * 1024 * 1024) / (other.length + target.length));
	writeFileSync(path, `${(other + target).repeat(count)}\n`);
	let last = performance.now();
	let gap = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		gap = Math.max(gap, now - last);
		last = now;
	}, 2);
	const started = performance.now();
	try {
		await drain();
	} finally {
		clearInterval(timer);
	}
	expect(performance.now() - started).toBeLessThan(10_000);
	expect(gap).toBeLessThan(100);
	expect(readFileSync(path, "utf8")).toBe(`${other.repeat(count)}\n`);
}, 60_000);

test("unreadable lines are reported once per file with a count", async () => {
	const lines = Array.from({ length: 5000 }, (_, index) => `not a record ${index}\n`).join("");
	writeFileSync(path, lines);
	const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
	try {
		for (let pass = 0; pass < 2; pass++)
			for await (const unit of readCanonicalUnits(path)) expect(unit.record).toBeNull();
		const reports = warn.mock.calls.filter(([, message]) => String(message).startsWith("Canonical transcript"));
		expect(reports).toHaveLength(1);
		expect(reports[0]?.[2]).toMatchObject({ path, lines: 5000, firstLine: 1 });
	} finally {
		warn.mockRestore();
	}
});

async function resumeAfter(change: () => void): Promise<{
	readonly resets: readonly boolean[];
	readonly checkpoint: TranscriptFileCheckpoint | null;
}> {
	const resets: boolean[] = [];
	const run = (checkpoint: TranscriptFileCheckpoint | null): Promise<TranscriptFileBatch> =>
		redactTranscriptFileBatch({
			basePath: root,
			path: REL,
			agentId: AGENT,
			sessionKey: KEY,
			generation: 1,
			checkpoint,
			onPrefix: async (_positions, reset) => {
				if (reset) resets.push(true);
			},
		});
	const first = await run(null);
	expect(first.done).toBe(false);
	const staged = first.checkpoint;
	if (!staged) throw new Error("no checkpoint");
	resets.length = 0;
	change();
	let checkpoint: TranscriptFileCheckpoint | null = staged;
	for (let i = 0; i < 20; i++) {
		const result = await run(checkpoint);
		checkpoint = result.checkpoint;
		if (result.done) break;
	}
	return { resets, checkpoint };
}

const TORN = `{"schema":"signet.transcript.v1","agent_id":"${AGENT}","session_key":"${KEY}","content":"torn private tail`;

test("a resumed purge restarts when the processed tail was truncated and the file grew", async () => {
	const first = `${canonical(AGENT, "other", 1, "first sibling")}\n`;
	writeFileSync(path, `garbage\n${first}${TORN}`);
	const sibling = `${canonical(AGENT, "other", 2, "a longer sibling record appended after the torn tail was cut")}\n`;
	const { resets, checkpoint } = await resumeAfter(() => {
		truncateSync(path, 8 + first.length);
		appendFileSync(path, sibling);
	});
	expect(readFileSync(path, "utf8")).toBe(`garbage\n${first}${sibling}`);
	expect(resets).toEqual([true]);
	expect(checkpoint?.retained).toBe(1);
});

test("a resumed purge restarts when the processed tail was rewritten to the same size", async () => {
	const first = `${canonical(AGENT, "other", 1, "first sibling")}\n`;
	writeFileSync(path, `${first}${TORN}`);
	const body = JSON.stringify({ agent_id: AGENT, session_key: "other", content: "" });
	const sibling = `${body.slice(0, -2)}${"y".repeat(TORN.length - body.length - 1)}${body.slice(-2)}\n`;
	expect(sibling.length).toBe(TORN.length);
	const { resets } = await resumeAfter(() => {
		truncateSync(path, first.length);
		appendFileSync(path, sibling);
	});
	expect(readFileSync(path, "utf8")).toBe(`${first}${sibling}`);
	expect(resets).toEqual([true]);
});

test("a resumed purge continues after a plain append", async () => {
	const first = `${canonical(AGENT, "other", 1, "first sibling")}\n`;
	writeFileSync(path, `${first}${canonical(AGENT, KEY, 1, "target")}\n`);
	const appended = `${canonical(AGENT, "other", 2, "appended later")}\n`;
	const { resets } = await resumeAfter(() => appendFileSync(path, appended));
	expect(readFileSync(path, "utf8")).toBe(first + appended);
	expect(resets).toEqual([]);
});

test("retained bytes count only units naming no agent, or the purging agent without a usable session", async () => {
	const kept = [
		`${JSON.stringify({ agent_id: "agent-b", content: "other agent fragment" })}\n`,
		`${JSON.stringify({ agent_id: "agent-b", session_key: 7, content: "other agent unusable session" })}\n`,
		`${JSON.stringify({ agent_id: "agent-b", session_key: KEY, content: "other agent same key" })}\n`,
	];
	const reported = [
		`${JSON.stringify({ agent_id: AGENT, content: "own agent no session" })}\n`,
		`${JSON.stringify({ agent_id: AGENT, session_key: 7, session_id: KEY, content: "numeric session key" })}\n`,
		`${JSON.stringify({ agent_id: AGENT, session_key: "", content: "empty session key" })}\n`,
		`${JSON.stringify({ agent_id: "", session_key: KEY, content: "empty agent" })}\n`,
		`${JSON.stringify({ agent_id: 7, session_key: KEY, content: "numeric agent" })}\n`,
	];
	writeFileSync(path, [...kept, ...reported, `${canonical(AGENT, KEY, 1, "target")}\n`].join(""));
	const checkpoint = await drain();
	expect(readFileSync(path, "utf8")).toBe([...kept, ...reported].join(""));
	expect(checkpoint?.retained).toBe(reported.length);
	expect(checkpoint?.retainedBytes).toBe(reported.join("").length);
});

test("purge trims owner values the way the reader does", async () => {
	const padded = `${JSON.stringify({ agent_id: ` ${AGENT} `, session_key: ` ${KEY} `, content: "padded owner" })}\n`;
	const blankKey = `${JSON.stringify({ agent_id: AGENT, session_key: "  ", session_id: KEY, content: "blank key" })}\n`;
	const kept = `${JSON.stringify({ agent_id: ` ${AGENT} `, session_key: " other ", content: "padded other" })}\n`;
	writeFileSync(path, padded + blankKey + kept);
	const checkpoint = await drain();
	expect(readFileSync(path, "utf8")).toBe(kept);
	expect(checkpoint?.records).toBe(2);
	expect(checkpoint?.retained).toBe(0);
});
