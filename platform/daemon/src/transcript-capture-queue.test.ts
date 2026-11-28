import { describe, expect, test } from "bun:test";
import { TranscriptCaptureQueue, TRANSCRIPT_CAPTURE_SESSION_LIMIT } from "./transcript-capture-queue";

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

describe("transcript owner admission queue", () => {
	test("serializes a session, coalesces covered ranges, and returns the committed result", async () => {
		const blocked = deferred<number>();
		const started: number[] = [];
		const queue = new TranscriptCaptureQueue<number, number>(
			async (range) => {
				started.push(range);
				return range === 10 ? blocked.promise : range;
			},
			(active, incoming) => active >= incoming,
		);
		const first = queue.run("agent/session", 10);
		const covered = queue.run("agent/session", 5);
		const next = queue.run("agent/session", 20);
		const other = queue.run("other/session", 30);
		expect(await other).toBe(30);
		expect(started).toEqual([10, 30]);
		blocked.resolve(10);
		expect(await Promise.all([first, covered, next])).toEqual([10, 10, 20]);
		expect(started).toEqual([10, 30, 20]);
	});

	test("rejects genuine per-session saturation with typed retryable pressure", async () => {
		const blocked = deferred<number>();
		const queue = new TranscriptCaptureQueue<number, number>(
			() => blocked.promise,
			() => false,
		);
		const admitted = Array.from({ length: TRANSCRIPT_CAPTURE_SESSION_LIMIT }, (_, index) =>
			queue.run("agent/session", index),
		);
		await expect(queue.run("agent/session", 9)).rejects.toMatchObject({
			code: "transcript_capture_queue_full",
			retryable: true,
		});
		blocked.resolve(1);
		expect(await Promise.all(admitted)).toEqual(Array(TRANSCRIPT_CAPTURE_SESSION_LIMIT).fill(1));
	});

	test("expires queued work without executing it, then releases admission", async () => {
		const blocked = deferred<number>();
		const started: number[] = [];
		const queue = new TranscriptCaptureQueue<number, number>(
			async (range) => {
				started.push(range);
				return range === 1 ? blocked.promise : range;
			},
			() => false,
		);
		const first = queue.run("agent/session", 1);
		await expect(queue.run("agent/session", 2)).rejects.toMatchObject({
			code: "transcript_capture_queue_deadline",
			retryable: true,
		});
		expect(started).toEqual([1]);
		blocked.resolve(1);
		expect(await first).toBe(1);
		expect(await queue.run("agent/session", 3)).toBe(3);
		expect(started).toEqual([1, 3]);
	}, 5_000);
});
