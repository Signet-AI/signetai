import { expect, test } from "bun:test";
import { migrate, openConnection } from "@signet/core-binding";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient } from "./client";

test("uninitialized owner rejects reads without migrating evidence", async () => {
	const directory = mkdtempSync(join(tmpdir(), "owner-preinit-"));
	const path = join(directory, "signet.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString(), targetVersion: 60 });
	const owner = createDbOwnerClient({ dbPath: path });
	try {
		await owner.start();
		await expect(owner.submit({ kind: "query", statement: { sql: "SELECT MAX(version) v FROM schema_migrations", result: "get", readonly: true } }, { lane: "read", operation: "preinit.read", deadlineMs: 5000 }).result).rejects.toMatchObject({ code: "DB_OWNER_NOT_INITIALIZED" });
		expect(owner.health().initialization).toBe("not_started");
		expect(readdirSync(directory).some((name) => name.includes(".bak"))).toBe(false);
	} finally {
		await owner.close();
	}
	const db = openConnection(path, { networkFilesystem: false, now: new Date().toISOString(), readonly: true });
	try {
		expect(db.prepare("SELECT MAX(version) v FROM schema_migrations").get()).toEqual({ v: 60 });
	} finally {
		db.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
