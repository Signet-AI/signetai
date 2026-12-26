import { describe, expect, it } from "bun:test";
import { DbWriteQueueFullError } from "../owner/accessor";
import {
	DbOwnerAdmissionError,
	DbOwnerDeadlineError,
	DbOwnerError,
	DbOwnerRetiredError,
	isDbOwnerUnavailable,
} from "../owner/client";
import { TranscriptCaptureBacklogFullError } from "../../transcripts/capture/worker";
import { WorkspaceMigrationRetryableError } from "./workspace-writer-barrier";
import { isRetryableWritePressure } from "./write-pressure";

describe("isDbOwnerUnavailable", () => {
	it("recognizes serialized retirement and transient transport codes but not permanent SQL or configuration errors", () => {
		for (const code of [
			"owner_retired",
			"DB_OWNER_DIED",
			"DB_OWNER_DEADLINE",
			"DB_OWNER_CANCELLED",
			"DB_OWNER_QUEUE_FULL",
			"DB_OWNER_WORK_BUDGET",
			"DB_OWNER_START_TIMEOUT",
			"DB_OWNER_CLOSED",
			"DB_OWNER_WRITES_BLOCKED",
			"DB_OWNER_MIGRATION_STALLED",
		])
			expect(isDbOwnerUnavailable(new DbOwnerError(code, "fixture")), code).toBe(true);
		for (const code of ["SQLITE_ERROR", "SQLITE_CORRUPT", "DB_OWNER_START_TIMEOUT_INVALID", "DB_OWNER_JOB_FAILED"])
			expect(isDbOwnerUnavailable(new DbOwnerError(code, "fixture")), code).toBe(false);
		expect(isDbOwnerUnavailable({ code: "owner_retired" })).toBe(false);
	});
});

describe("isRetryableWritePressure", () => {
	it("treats write-queue, owner-admission, and migration-drain errors as retryable", () => {
		expect(isRetryableWritePressure(new DbWriteQueueFullError())).toBe(true);
		expect(isRetryableWritePressure(new DbOwnerAdmissionError("DB_OWNER_QUEUE_FULL", "full"))).toBe(true);
		expect(isRetryableWritePressure(new WorkspaceMigrationRetryableError("db-owner", "g1"))).toBe(true);
		expect(isRetryableWritePressure(new TranscriptCaptureBacklogFullError(64))).toBe(true);
		expect(isRetryableWritePressure(new DbOwnerError("TRANSCRIPT_CAPTURE_BACKLOG_FULL", "capture backlog full"))).toBe(
			true,
		);
	});

	it("leaves other failures alone so they still surface as errors", () => {
		expect(isRetryableWritePressure(new DbOwnerDeadlineError("job-1"))).toBe(true);
		expect(
			isRetryableWritePressure(
				new DbOwnerRetiredError({ id: "job-1", operation: "test.job", lane: "write", enqueuedAt: 0 }, 0),
			),
		).toBe(true);
		expect(isRetryableWritePressure(new Error("UNIQUE constraint failed: agents.id"))).toBe(false);
		expect(isRetryableWritePressure("queue full")).toBe(false);
	});
});

describe("transcript lock timeout", () => {
	it("is retryable write pressure", async () => {
		const { TranscriptLockTimeoutError } = await import("../../transcripts/store/jsonl");
		expect(isRetryableWritePressure(new TranscriptLockTimeoutError())).toBe(true);
	});
});
