import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMigrationDb } from "../../core/binding/test/migrations/fixture.ts";
import { createDbOwnerClient } from "./db/owner/client";
import { readRetainedMigrationVerifyStatus } from "./db/integrity/migration-startup";

function ownerThatFails(error: Error): Parameters<typeof readRetainedMigrationVerifyStatus>[0] {
	return {
		setWriteBlocked: () => {},
		submit: () => ({
			job: {} as never,
			result: Promise.reject(error),
			cancel: () => {},
		}),
		awaitResult: (handle: { readonly result: Promise<unknown> }) => handle.result,
	} as never;
}

describe("daemon production migration wiring", () => {
	it("treats only the named missing checkpoint table as absent", async () => {
		const directory = mkdtempSync(join(tmpdir(), "signet-migration-wiring-"));
		const dbPath = join(directory, "memory.db");
		createMigrationDb(dbPath).close();
		const owner = createDbOwnerClient({ dbPath });
		try {
			await owner.initialize(directory);
			await owner.submit(
				{
					kind: "transaction",
					transaction: { statements: [{ sql: "DROP TABLE db_integrity_checkpoints", result: "run" }] },
				},
				{ operation: "test.migration.remove-checkpoint-table", lane: "write", deadlineMs: 5_000 },
			).result;
			const missingTable = await readRetainedMigrationVerifyStatus(
				owner,
				"database.migration-verify:backup",
				join(directory, "missing-backup"),
			);
			expect(missingTable).toBeNull();
		} finally {
			await owner.close();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("fails closed when checkpoint reads hit I/O or owner timeout errors", async () => {
		await expect(
			readRetainedMigrationVerifyStatus(
				ownerThatFails(new Error("SQLiteError: disk I/O error")),
				"database.migration-verify:backup",
				"/tmp/daemon-production-wiring-io-backup",
			),
		).rejects.toThrow("disk I/O error");
		await expect(
			readRetainedMigrationVerifyStatus(
				ownerThatFails(new Error("DB_OWNER_DEADLINE: owner job timed out")),
				"database.migration-verify:backup",
				"/tmp/daemon-production-wiring-timeout-backup",
			),
		).rejects.toThrow("owner job timed out");
	});
});
