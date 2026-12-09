import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "@signet/core-binding";

const directories: string[] = [];
const handles: ReturnType<typeof open>[] = [];

function workspace(): string {
	const directory = mkdtempSync(join(tmpdir(), "core-ordering-"));
	directories.push(directory);
	return join(directory, "signet.db");
}

function owner(path: string): ReturnType<typeof open> {
	const handle = open(path, { networkFilesystem: false, now: "2026-12-09T00:00:00.000Z", lock: "external" });
	handles.push(handle);
	return handle;
}

function job(id: string, lane = "write", workloadClass = "foreground", deadlineAt = 60_000, metadataRead = false) {
	return { id, lane, workloadClass, enqueuedAt: 0, deadlineAt, estimatedWorkUnits: 1, metadataRead };
}

function mutate(
	handle: ReturnType<typeof open>,
	op: string,
	requestId: string,
	payload: Readonly<Record<string, unknown>>,
) {
	return handle.call<unknown>(op, { op, requestId, ...payload }, requestId);
}

function replay(
	handle: ReturnType<typeof open>,
	op: string,
	requestId: string,
	payload: Readonly<Record<string, unknown>>,
) {
	const first = mutate(handle, op, requestId, payload);
	assert.deepEqual(mutate(handle, op, requestId, payload), first);
	return first;
}

function next(handle: ReturnType<typeof open>, now: number) {
	return handle.call<unknown>("queue.next_runnable", { op: "queue.next_runnable", now });
}

afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("workspace ordering through the native binding", () => {
	test("handoff fences old writes and replay but preserves fresh reads", () => {
		const path = workspace();
		const first = owner(path);
		replay(first, "queue.admit", "before-handoff", { generation: String(first.epoch), now: 1000, job: job("before") });
		const second = owner(path);
		assert.ok((second.epoch) > (first.epoch));
		assert.throws(() =>
			mutate(first, "queue.admit", "old-write", { generation: String(first.epoch), now: 1000, job: job("old") }), /stale.*epoch/i);
		assert.throws(() =>
			mutate(first, "queue.admit", "before-handoff", {
				generation: String(first.epoch),
				now: 1000,
				job: job("before"),
			}), /stale.*epoch/i);
		assert.deepEqual(first.connection().prepare("SELECT epoch FROM core_owner WHERE id=1").get(), {
			epoch: second.epoch,
		});
	});

	test("every queue mutation replays its durable result once", () => {
		const handle = owner(workspace());
		assert.deepEqual(replay(handle, "queue.admit", "admit", { generation: String(handle.epoch), now: 1000, job: job("write") }), { type: "admission", value: { status: "admitted" } });
		assert.deepEqual(replay(handle, "queue.start", "start", { now: 1000, jobId: "write" }), {
			type: "effects",
			value: [{ type: "started", jobId: "write" }],
		});
		replay(handle, "queue.set_deadlines", "deadlines", {
			now: 1000,
			jobId: "write",
			deadlines: { softDeadlineAt: 61_000, hardDeadlineAt: 62_000 },
		});
		replay(handle, "queue.cancel", "cancel", { now: 1001, jobId: "write" });
		assert.deepEqual(replay(handle, "queue.complete", "complete", {
				now: 1002,
				jobId: "write",
				completion: { committed: true, failed: false, cancelled: false },
			}), {
			type: "effects",
			value: [{ type: "finished", jobId: "write", outcome: "completed", committed: true }],
		});
		replay(handle, "queue.expire", "expire", { now: 1003 });
		replay(handle, "queue.set_write_blocked", "block", { now: 1003, blocked: true });
		replay(handle, "queue.begin_drain", "drain", { now: 1003 });
		replay(handle, "queue.owner_died", "death", { now: 1003 });
		assert.deepEqual(handle.connection().prepare("SELECT count(*) AS n FROM core_request_results").get(), { n: 9 });
		assert.throws(() => mutate(handle, "queue.cancel", "admit", { now: 1003, jobId: "write" }), /request id.*operation/i);
		assert.deepEqual(handle.connection().prepare("SELECT count(*) AS n FROM core_request_results").get(), { n: 9 });
	});

	test("metadata priority is bounded and maintenance gets a turn", () => {
		const handle = owner(workspace());
		mutate(handle, "queue.admit", "corpus", {
			generation: String(handle.epoch),
			now: 1000,
			job: job("corpus", "read"),
		});
		mutate(handle, "queue.admit", "maintenance", {
			generation: String(handle.epoch),
			now: 1000,
			job: job("maintenance", "verify", "maintenance", 900_000),
		});
		for (let index = 0; index < 32; index++) {
			mutate(handle, "queue.admit", `metadata-${index}`, {
				generation: String(handle.epoch),
				now: 1000,
				job: job(`metadata-${index}`, "read", "foreground", 60_000, true),
			});
		}
		for (let index = 0; index < 32; index++) {
			const id = index === 8 ? "corpus" : `metadata-${index < 8 ? index : index - 1}`;
			assert.deepEqual(next(handle, 1000), {
				type: "runnable",
				value: job(id, "read", "foreground", 60_000, id !== "corpus"),
			});
			mutate(handle, "queue.start", `start-${id}`, { now: 1000, jobId: id });
			mutate(handle, "queue.complete", `complete-${id}`, {
				now: 1000,
				jobId: id,
				completion: { committed: false, failed: false, cancelled: false },
			});
		}
		assert.deepEqual(next(handle, 1000), {
			type: "runnable",
			value: job("maintenance", "verify", "maintenance", 900_000),
		});
	});

	test("deadline races preserve durable outcomes and reject late completions", () => {
		for (const scenario of [
			{ lane: "read", committed: false, outcome: "timed_out", callerTimeout: false },
			{ lane: "read", committed: true, outcome: "completed", callerTimeout: true },
			{ lane: "write", committed: false, outcome: "completed", callerTimeout: false },
		] as const) {
			const handle = owner(workspace());
			mutate(handle, "queue.admit", "admit", {
				generation: String(handle.epoch),
				now: 1000,
				job: job("late", scenario.lane, "foreground", 2000),
			});
			mutate(handle, "queue.start", "start", { now: 1000, jobId: "late" });
			assert.deepEqual(mutate(handle, "queue.complete", "complete", {
					now: 2000,
					jobId: "late",
					completion: { committed: scenario.committed, failed: false, cancelled: false },
				}), {
				type: "effects",
				value: [
					...(scenario.callerTimeout ? [{ type: "caller_timed_out", jobId: "late" }] : []),
					{ type: "finished", jobId: "late", outcome: scenario.outcome, committed: scenario.committed },
				],
			});
		}
		const handle = owner(workspace());
		mutate(handle, "queue.admit", "admit", {
			generation: String(handle.epoch),
			now: 1000,
			job: job("hard", "write", "foreground", 2000),
		});
		mutate(handle, "queue.start", "start", { now: 1000, jobId: "hard" });
		assert.deepEqual(mutate(handle, "queue.expire", "soft", { now: 2000 }), {
			type: "effects",
			value: [{ type: "caller_timed_out", jobId: "hard" }],
		});
		assert.deepEqual(mutate(handle, "queue.expire", "hard", { now: 3000 }), {
			type: "effects",
			value: [
				{ type: "retire_owner", jobId: "hard" },
				{ type: "finished", jobId: "hard", outcome: "owner_died", committed: null },
			],
		});
		assert.throws(() =>
			mutate(handle, "queue.complete", "late", {
				now: 3001,
				jobId: "hard",
				completion: { committed: false, failed: false, cancelled: false },
			}), /not active/);
	});

	test("queued cancellation retains admission until cleanup and ends once", () => {
		const handle = owner(workspace());
		for (let index = 0; index < 64; index++)
			mutate(handle, "queue.admit", `admit-${index}`, {
				generation: String(handle.epoch),
				now: 1000,
				job: job(`job-${index}`),
			});
		mutate(handle, "queue.cancel", "cancel", { now: 1001, jobId: "job-0" });
		assert.deepEqual(mutate(handle, "queue.admit", "full", { generation: String(handle.epoch), now: 1001, job: job("overflow") }), { type: "admission", value: { status: "rejected", reason: "queue_full" } });
		assert.deepEqual(mutate(handle, "queue.start", "cancelled-start", { now: 1002, jobId: "job-0" }), {
			type: "effects",
			value: [
				{ type: "started", jobId: "job-0" },
				{ type: "finished", jobId: "job-0", outcome: "cancelled", committed: false },
			],
		});
		assert.throws(() =>
			mutate(handle, "queue.complete", "late-complete", {
				now: 1003,
				jobId: "job-0",
				completion: { committed: false, failed: false, cancelled: false },
			}), /not active/);
	});
});