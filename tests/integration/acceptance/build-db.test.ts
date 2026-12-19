import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTestDbAccessor } from "../../../platform/daemon/test-support/joined-accessor";
import { closeDbAccessor, getDbAccessor } from "../../../platform/daemon/src/db/owner/accessor";
import { runTranscriptCaptureOnce } from "../../../platform/daemon/src/transcripts/capture/worker";
import { buildProductionDb } from "./build-db";

let root = "";
afterEach(async () => {
	await closeDbAccessor();
	if (root) rmSync(root, { recursive: true, force: true });
});

test("seeded capture jobs have distinct lifecycle tokens and can complete", async () => {
	root = mkdtempSync(join(tmpdir(), "capture-fixture-"));
	const path = join(root, "memory/memories.db");
	buildProductionDb(path, { memoryCount: 0, transcriptJobs: 6, telemetryEvents: 0, sourceFiles: 0 });
	await initTestDbAccessor(path);
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT lifecycle_token FROM transcript_capture_jobs").all(),
	);
	expect(rows).toHaveLength(6);
	for (const row of rows) expect(row.lifecycle_token).toMatch(/^[a-f0-9-]{36}$/);
	expect(new Set(rows.map((row) => row.lifecycle_token)).size).toBe(6);
	expect(await runTranscriptCaptureOnce(getDbAccessor(), root)).toBe(true);
	expect(
		await getDbAccessor().withReadDbAsync((db) =>
			db.prepare("SELECT status FROM transcript_capture_jobs WHERE id = 'tcj-000003'").get(),
		),
	).toEqual({ status: "completed" });
});
