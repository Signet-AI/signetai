import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTENT_COMPUTE_INLINE_CHARS, runContentCompute, type ContentComputeRequest } from "./compute";
import { computeContent, stopContentCompute } from "./client";
import { canonicalTranscriptPath } from "../store/jsonl";
import { ClientTranscriptRefusedError } from "../capture/client-file";

const dir = mkdtempSync(join(tmpdir(), "signet-content-compute-"));
const agentsDir = mkdtempSync(join(tmpdir(), "signet-content-compute-workspace-"));
afterAll(async () => {
	await stopContentCompute();
	rmSync(dir, { recursive: true, force: true });
	rmSync(agentsDir, { recursive: true, force: true });
});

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
			{ op: "source", path, agentsDir: [agentsDir], harness, expectedBytes: null },
			{ op: "artifact", transcript: text, project: null, harness },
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
		{ op: "source", path, agentsDir: [agentsDir], harness: "codex", expectedBytes: null },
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
			expectedBytes: null,
		}),
	).toMatchObject({ raw: expect.stringContaining("outside") });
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
