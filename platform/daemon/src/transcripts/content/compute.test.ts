import { afterAll, expect, spyOn, test } from "bun:test";
import { type FileHandle, open } from "node:fs/promises";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTENT_COMPUTE_INLINE_CHARS, runContentCompute, type ContentComputeRequest } from "./compute";
import { computeContent, stopContentCompute } from "./client";
import { canonicalTranscriptPath, inferTranscriptSourceFormat, transcriptTextToTurns } from "../store/jsonl";
import { createHash } from "node:crypto";
import { attempt, parseTranscriptSkills, stripInternalMemoryContext } from "@signet/core";
import { normalizeSessionTranscript } from "../store/normalization";
import { readTranscriptSource } from "./source";
import { ClientTranscriptRefusedError } from "../capture/client-file";

const dir = mkdtempSync(join(tmpdir(), "signet-content-compute-"));
const agentsDir = mkdtempSync(join(tmpdir(), "signet-content-compute-workspace-"));
afterAll(async () => {
	await stopContentCompute();
	rmSync(dir, { recursive: true, force: true });
	rmSync(agentsDir, { recursive: true, force: true });
});

test("file capture does not request a whole-file buffer or return raw source text", async () => {
	const path = join(dir, "bounded-source.jsonl");
	const record = `${JSON.stringify({ type: "progress", output: "x".repeat(1024 * 1024) })}\n`;
	const file = await open(path, "w");
	try {
		await file.write('{"role":"user","content":"keep me"}\n');
		for (let index = 0; index < 80; index++) await file.write(record);
	} finally {
		await file.close();
	}
	const handle = await open(path);
	const prototype: {
		readFile(this: FileHandle): Promise<Buffer>;
		read(
			this: FileHandle,
			buffer: Uint8Array,
			offset: number,
			length: number,
			position: number,
		): Promise<{ bytesRead: number }>;
	} = Object.getPrototypeOf(handle);
	await handle.close();
	const wholeRead = spyOn(prototype, "readFile").mockImplementation(async () => {
		throw new Error("whole-file read");
	});
	const originalRead = prototype.read;
	const read = spyOn(prototype, "read").mockImplementation(function (
		this: FileHandle,
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	) {
		expect(buffer.byteLength).toBeLessThanOrEqual(256 * 1024);
		return originalRead.call(this, buffer, offset, length, position);
	});
	try {
		const result = await runContentCompute({
			op: "source",
			path,
			agentsDir: [agentsDir],
			harness: "claude-code",
		});
		expect(result.snapshot).toBe("User: keep me");
		expect(result).not.toHaveProperty("raw");
		expect(read).toHaveBeenCalled();
	} finally {
		read.mockRestore();
		wholeRead.mockRestore();
	}
}, 60_000);

function random(seed: number): (limit: number) => number {
	let state = seed;
	return (limit) => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state % limit;
	};
}

function transcript(seed: number, chars: number): string {
	const next = random(seed);
	const lines = [
		() => JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `ask ${next(1000)}\\nmore` } }),
		() => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `reply ${next(1000)}` } }),
		() =>
			JSON.stringify({ message: { role: next(2) ? "user" : "assistant", content: [{ text: `part ${next(99)}` }] } }),
		() => JSON.stringify({ role: "tool", content: `out ${next(50)}` }),
		() => `User: hello ${next(1000)}`,
		() => `Assistant: answer Σ€😀 ${next(1000)}`,
		() => "<p>hello world</p>",
		() => "<",
		() => "{",
		() => "{x}",
		() => "1",
		() => '"quoted"',
		() => "[1,2]",
		() => "true",
		() => "",
		() => "  padded  \\r",
		() => "<signet-memory-context>hidden recall</signet-memory-context>",
		() => "see platform/daemon/src/transcripts/content/compute.ts for PR #42",
	];
	const out: string[] = [];
	let size = 0;
	while (size < chars) {
		const line = lines[next(lines.length)]?.() ?? "";
		out.push(line);
		size += line.length + 1;
	}
	return out.join(next(2) ? "\\n" : "\\r\\n");
}

function legacyFileResult(path: string, harness: string): unknown {
	const bytes = readFileSync(path);
	const raw = bytes.toString("utf8");
	const base = normalizeSessionTranscript(harness, raw);
	const stamp = statSync(path);
	const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
	const evidence: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const value = attempt((): unknown => JSON.parse(line));
		const list: readonly unknown[] = Array.isArray(value) ? value : [value];
		for (const record of list) {
			if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
			const stamp = "timestamp" in record ? record.timestamp : "captured_at" in record ? record.captured_at : undefined;
			const timestamp = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : NaN;
			for (const turn of transcriptTextToTurns(normalizeSessionTranscript(harness, JSON.stringify(record)))) {
				evidence.push(`${JSON.stringify([turn.role, timestamp, turn.content])}\n`);
			}
		}
	}
	return {
		snapshot: stripInternalMemoryContext(base),
		empty: base.trim().length === 0,
		sha256: digest(base || raw),
		sourceFormat: inferTranscriptSourceFormat(raw),
		links: stamp.nlink,
		fingerprint: { path, sha256: digest(bytes), sizeBytes: stamp.size, mtimeMs: stamp.mtimeMs },
		evidence: evidence.join(""),
		skills: { status: "parsed", ...parseTranscriptSkills(raw) },
	};
}

test("streamed files match whole-string capture across formats and chunk boundaries", async () => {
	const file = join(dir, "differential.jsonl");
	const user = (content: string) => JSON.stringify({ role: "user", content, timestamp: "2026-01-01T00:00:00Z" });
	const agent = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
	const use = JSON.stringify({
		sessionId: "s",
		timestamp: "2026-01-02T00:00:00Z",
		message: { content: [{ type: "tool_use", name: "Skill", id: "s1", input: { skill: "test" } }] },
	});
	const result = JSON.stringify({
		timestamp: "2026-01-02T00:00:02Z",
		message: { content: [{ type: "tool_result", tool_use_id: "s1", is_error: true }] },
	});
	const pool = [
		user("ask 🌒<memory-context quotes='>'>internal"),
		user("discard this"),
		agent("</memory-context>done é"),
		user("a<signet-memory>drop</signet-memory>z"),
		"<signet-memory",
		"secret",
		"</signet-memory>",
		"User: plain answer 雪",
		"{broken}",
		"[false]",
		"null",
		"",
		"   ",
		"1",
		use,
		result,
		`[${user("array turn")}]`,
		`\ufeff${user("BOM")}`,
		`\u00a0${use}`,
		`\t${user("tabs")}  `,
		"Assistant: < ",
		"/ memory-context >",
		"\u2028",
		user("first \r\n next"),
		user("<signet-mem<signet-memory>hidden</signet-memory>ory>newly formed"),
	];
	const next = random(739);
	for (const harness of ["claude-code", "codex", "pi", "plain", " CoDeX "]) {
		const inputs = [
			[],
			[" \r\n\t"],
			["{}"],
			["  ", "{}", ""],
			["{}", ...pool],
			["{}", "User: keep", '<memory-context arg="', 'a>b">', "hide 🌒", "</memory-context>", "Assistant: done"],
			["{}", use, result],
			["{}", user("one"), user("two"), "true", "123"],
			...Array.from({ length: 50 }, () => [
				"{}",
				...Array.from({ length: next(24) }, () => pool[next(pool.length)] ?? ""),
			]),
		];
		for (const [index, rows] of inputs.entries()) {
			const lf = index % 3 === 0 ? "\r\n" : "\n";
			const raw = rows.join(lf) + (index % 2 === 0 ? lf : "");
			writeFileSync(file, raw);
			expect(
				await readTranscriptSource(file, [agentsDir], harness, { chunkBytes: [1, 2, 3, 7, 19][index % 5] }),
			).toEqual(legacyFileResult(file, harness));
		}
	}
	writeFileSync(
		file,
		Buffer.concat([Buffer.from("{}\r\nUser: "), Buffer.from([0xf0, 0x80, 0xff]), Buffer.from("\r\nnext")]),
	);
	expect(await readTranscriptSource(file, [agentsDir], "pi", { chunkBytes: 1 })).toEqual(legacyFileResult(file, "pi"));
	writeFileSync(file, Buffer.concat([Buffer.from('{"tool":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
	expect(await readTranscriptSource(file, [agentsDir], "pi", { chunkBytes: 2 })).toEqual(legacyFileResult(file, "pi"));
}, 60_000);

function comparable(value: unknown): unknown {
	if (value instanceof Uint8Array) return Buffer.from(value).toString("base64");
	if (Array.isArray(value)) return value.map(comparable);
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, comparable(field)]));
	return value;
}

test("content compute returns the inline result from the worker for every capture operation", async () => {
	for (const [seed, harness] of [
		[1, "codex"],
		[2, "claude-code"],
		[3, "codex"],
	] as const) {
		const raw = `${JSON.stringify({ role: "user", content: `start ${seed}` })}\n${transcript(seed, CONTENT_COMPUTE_INLINE_CHARS + 50_000 * seed)}`;
		const path = join(dir, `source-${seed}.jsonl`);
		writeFileSync(path, raw);
		const normalized = await runContentCompute({ op: "normalize", harness, raw });
		const snapshotInput = (basePath: string) => ({
			basePath,
			agentId: "agent-a",
			harness,
			sessionKey: `session-${seed}`,
			sessionId: `session-${seed}`,
			project: null,
			capturedAt: "2026-01-01T00:00:00.000Z",
			sourceFormat: normalized.sourceFormat,
			sourcePath: path,
			transcript: normalized.snapshot,
		});
		const inlineWrite = await runContentCompute({
			op: "write-snapshot",
			input: snapshotInput(join(dir, `inline-${seed}`)),
		});
		const workerWrite = await computeContent({
			op: "write-snapshot",
			input: snapshotInput(join(dir, `worker-${seed}`)),
		});
		expect(workerWrite).toEqual(inlineWrite);
		expect(inlineWrite.text?.length ?? 0).toBeGreaterThan(CONTENT_COMPUTE_INLINE_CHARS / 2);
		expect(readFileSync(canonicalTranscriptPath(join(dir, `worker-${seed}`), harness), "utf8")).toBe(
			readFileSync(canonicalTranscriptPath(join(dir, `inline-${seed}`), harness), "utf8"),
		);
		const text = inlineWrite.text ?? "";
		const requests: ContentComputeRequest[] = [
			{ op: "normalize", harness, raw },
			{ op: "normalize", harness, raw, transcript: raw.slice(0, raw.length / 2) },
			{ op: "snapshot", raw, transcript: normalized.snapshot },
			{ op: "source", path, agentsDir: [agentsDir], harness },
			{ op: "artifact", transcript: text, project: null, harness, storedSession: false },
			{ op: "artifact", transcript: text, project: null, harness, storedSession: true },
			{ op: "skills", path, agentsDir: [agentsDir], maxBytes: 64 * 1024 * 1024, expectedBytes: null },
			{ op: "json", value: { type: "submit", job: { request: { transcript: text, list: [raw, { raw }], n: seed } } } },
		];
		for (const request of requests) {
			const inline = await runContentCompute(request);
			const offloaded = await computeContent(request);
			expect(comparable(offloaded)).toEqual(comparable(inline));
		}
	}
});

test("content compute refuses source and skill reads inside the workspace", async () => {
	const path = join(agentsDir, "inside.jsonl");
	writeFileSync(path, `${JSON.stringify({ role: "user", content: "inside" })}\n`);
	const requests: ContentComputeRequest[] = [
		{ op: "source", path, agentsDir: [agentsDir], harness: "codex" },
		{ op: "skills", path, agentsDir: [agentsDir], maxBytes: 1024, expectedBytes: null },
	];
	for (const request of requests) {
		for (const run of [runContentCompute, computeContent]) {
			const error = await run(request).then(
				() => null,
				(reason: unknown) => reason,
			);
			expect(error).toBeInstanceOf(ClientTranscriptRefusedError);
			expect(error).toMatchObject({ code: "workspace_path" });
		}
	}
	const outside = join(dir, "outside.jsonl");
	writeFileSync(outside, `${JSON.stringify({ role: "user", content: "outside" })}\n`);
	expect(
		await computeContent({
			op: "source",
			path: outside,
			agentsDir: [agentsDir],
			harness: "codex",
		}),
	).toMatchObject({ snapshot: "User: outside" });
});

test("content compute keeps the caller's event loop free and cancels a running operation", async () => {
	const raw = "{x}\\n".repeat(8 * 1024 * 1024);
	let ticks = 0;
	let worst = 0;
	let last = performance.now();
	const timer = setInterval(() => {
		const now = performance.now();
		worst = Math.max(worst, now - last);
		last = now;
		ticks++;
	}, 5);
	try {
		const result = await computeContent({ op: "normalize", harness: "codex", raw });
		expect(result.sourceFormat).toBe("markdown");
		expect(ticks).toBeGreaterThan(10);
		expect(worst).toBeLessThan(200);
		const controller = new AbortController();
		const running = computeContent({ op: "normalize", harness: "codex", raw: `${raw}x` }, controller.signal);
		await Bun.sleep(20);
		const aborted = performance.now();
		controller.abort(new Error("stop requested"));
		await expect(running).rejects.toThrow("stop requested");
		expect(performance.now() - aborted).toBeLessThan(100);
		const again = await computeContent({ op: "normalize", harness: "claude-code", raw });
		expect(again.snapshot).toBe(result.snapshot);
	} finally {
		clearInterval(timer);
	}
});

test("a conversation of exactly the largest size keeps its deletion evidence", async () => {
	const path = join(dir, "largest.jsonl");
	const conversationBytes = 1024;
	const half = conversationBytes / 2;
	const write = (last: number): void =>
		writeFileSync(
			path,
			[
				{ role: "user", content: "a".repeat(half - "User: ".length) },
				{ role: "assistant", content: "b".repeat(last - "\nAssistant: ".length) },
			]
				.map((record) => JSON.stringify(record))
				.join("\n"),
		);
	write(half);
	const largest = await readTranscriptSource(path, [agentsDir], "pi", { conversationBytes });
	expect(largest.snapshot.length).toBe(conversationBytes);
	expect(largest.evidence).not.toBeNull();
	write(half + 1);
	await expect(readTranscriptSource(path, [agentsDir], "pi", { conversationBytes })).rejects.toMatchObject({
		code: "too_large",
	});
});

test("deletion evidence is limited by the size it is kept in", async () => {
	const path = join(dir, "quotes.jsonl");
	const conversationBytes = 1024;
	const write = (content: string): void => writeFileSync(path, JSON.stringify({ role: "user", content }));
	write('"'.repeat(900));
	expect((await readTranscriptSource(path, [agentsDir], "pi", { conversationBytes })).evidence).not.toBeNull();
	write("\u0001".repeat(900));
	expect(await readTranscriptSource(path, [agentsDir], "pi", { conversationBytes })).toMatchObject({
		snapshot: `User: ${"\u0001".repeat(900)}`,
		evidence: null,
	});
});

test.skipIf(process.platform !== "linux")("a cancelled file read closes its transcript file", async () => {
	const path = join(dir, "cancelled.jsonl");
	const line = `${JSON.stringify({ type: "user", message: { role: "user", content: "word ".repeat(2_000) } })}\n`;
	writeFileSync(path, line.repeat(20_000));
	const held = (): number =>
		readdirSync("/proc/self/fd").filter((fd) => attempt(() => readlinkSync(`/proc/self/fd/${fd}`)) === path).length;
	const until = async (count: number): Promise<void> => {
		const deadline = performance.now() + 5_000;
		let seen = held();
		while (seen !== count && performance.now() < deadline) {
			await Bun.sleep(2);
			seen = held();
		}
		expect(seen).toBe(count);
	};
	for (let round = 0; round < 3; round++) {
		const controller = new AbortController();
		const running = computeContent(
			{ op: "source", path, agentsDir: [agentsDir], harness: "claude-code" },
			controller.signal,
		);
		await until(1);
		controller.abort(new Error("stop requested"));
		await expect(running).rejects.toThrow("stop requested");
		await until(0);
	}
});

test("cancelling one content compute request leaves unrelated requests to complete", async () => {
	const slow = "{x}\n".repeat(8 * 1024 * 1024);
	const value = { type: "submit", job: { payload: "y".repeat(4 * 1024 * 1024) } };
	const expected = Buffer.from(await runContentCompute({ op: "json", value })).toString("base64");
	const running = new AbortController();
	const queued = new AbortController();
	const aborted = computeContent({ op: "normalize", harness: "codex", raw: slow }, running.signal);
	await Bun.sleep(50);
	const unrelated = computeContent({ op: "json", value });
	const cancelledWhileQueued = computeContent({ op: "normalize", harness: "codex", raw: `${slow}y` }, queued.signal);
	const later = computeContent({ op: "normalize", harness: "claude-code", raw: `${slow}z` });
	queued.abort(new Error("queued request cancelled"));
	running.abort(new Error("running request cancelled"));
	await expect(aborted).rejects.toThrow("running request cancelled");
	await expect(cancelledWhileQueued).rejects.toThrow("queued request cancelled");
	expect(Buffer.from(await unrelated).toString("base64")).toBe(expected);
	expect((await later).sourceFormat).toBe("markdown");
}, 120_000);

test("a content compute worker that exceeds its memory limit fails only its request and is replaced", async () => {
	const { ContentComputeMemoryError, createContentComputeClient } = await import("./client");
	const client = createContentComputeClient({ memoryLimitBytes: 256 * 1024 * 1024 });
	try {
		const raw = "{x}\n".repeat(32 * 1024 * 1024);
		const runaway = client.compute({ op: "normalize", harness: "codex", raw });
		const queued = client.compute({ op: "normalize", harness: "codex", raw: "{x}\n".repeat(400_000) });
		await expect(runaway).rejects.toBeInstanceOf(ContentComputeMemoryError);
		expect((await queued).sourceFormat).toBe("markdown");
		const after = await client.compute({ op: "normalize", harness: "claude-code", raw: "{x}\n".repeat(400_000) });
		expect(after.sourceFormat).toBe("markdown");
	} finally {
		await client.stop();
	}
}, 120_000);
