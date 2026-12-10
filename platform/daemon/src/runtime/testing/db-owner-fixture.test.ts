import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { getDbOwner, registerDbOwnerIsolatedTestAccessor } from "../../db/owner/runtime";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";

const directory = mkdtempSync(join(tmpdir(), "signet-owner-fixture-"));

afterEach(async () => {
	await closeDbAccessor();
	rmSync(directory, { recursive: true, force: true });
});

test("replaces stale inline and joined fixture owners with the requested workspace", async () => {
	await initTestDbAccessor(join(directory, "first.db"));
	const previous = await getDbOwner();
	const staleAccessor = getDbAccessor();
	await closeDbAccessor();
	registerDbOwnerIsolatedTestAccessor(staleAccessor);

	const epoch = await initTestDbAccessor(join(directory, "second.db"));
	expect(epoch).toBeGreaterThan(0);
	expect(previous.health().state).toBe("closed");
	const owner = await getDbOwner();
	getDbAccessor().withWriteTx((db) => {
		db.exec("CREATE TABLE fixture_evidence (value TEXT); INSERT INTO fixture_evidence VALUES ('second')");
	});
	const read = owner.submit(
		{ kind: "query", statement: { sql: "SELECT value FROM fixture_evidence", result: "get" } },
		{
			operation: "test.fixture-evidence",
			lane: "read",
			deadlineMs: 1000,
		},
	);
	expect(await read.result).toEqual({ value: "second" });

	await initTestDbAccessor(join(directory, "third.db"));
	expect(owner.health().state).toBe("closed");
	expect(
		getDbAccessor().withReadDb((db) =>
			db.prepare("SELECT name FROM sqlite_schema WHERE name = 'fixture_evidence'").get(),
		),
	).toBeNull();
});
