import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, open } from "@signet/core-binding";
import { DbOwnerEpochRetiredError } from "./errors";
import { createDbOwnerClient } from "./client";
import { closeDbAccessor, getDbAccessor, initDbAccessorLite, runWriteTxAsync } from "./accessor";

test("joined HTTP writer fails during owner loss and rejoins the replacement before writes resume", async () => {
	const directory = mkdtempSync(join(tmpdir(), "joined-owner-"));
	const path = join(directory, "signet.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
	const owner = createDbOwnerClient({ dbPath: path });
	try {
		await owner.initialize(directory);
		initDbAccessorLite(
			path,
			"builtin:sqlite-vec",
			() => owner.health(),
			() => owner.retireWrites(),
		);
		const accessor = getDbAccessor();
		let cleanupAfterClose = 0;
		await runWriteTxAsync(accessor, (db) => {
			let closed = false;
			const close = Reflect.get(db, "close");
			const clear = Reflect.get(db, "clearQueryCache");
			Reflect.set(db, "close", (...args: unknown[]) => {
				Reflect.apply(close, db, args);
				closed = true;
			});
			Reflect.set(db, "clearQueryCache", () => {
				if (closed) cleanupAfterClose++;
				if (typeof clear === "function") Reflect.apply(clear, db, []);
			});
		});
		await runWriteTxAsync(accessor, (db) =>
			db.exec("CREATE TABLE joined_restart(value TEXT); INSERT INTO joined_restart VALUES('before')"),
		);
		const first = owner.health();
		if (first.pid === null) throw new Error("Owner did not start");
		process.kill(first.pid, "SIGKILL");
		const deadline = Date.now() + 5000;
		while (owner.health().state === "ready" && Date.now() < deadline) await Bun.sleep(10);
		expect(owner.health().state).not.toBe("ready");
		expect(() =>
			Reflect.apply(Reflect.get(accessor, "withWriteTx"), accessor, [
				() => {
					throw new Error("Unavailable writer ran a job");
				},
			]),
		).toThrow("DB owner is unavailable");
		expect(cleanupAfterClose).toBe(0);
		await expect(
			runWriteTxAsync(accessor, (db) => db.exec("INSERT INTO joined_restart VALUES('gap')")),
		).rejects.toThrow("DB owner is unavailable");
		expect(cleanupAfterClose).toBe(0);
		await owner.initialize(directory);
		expect(owner.health().coreEpoch).toBeGreaterThan(first.coreEpoch ?? 0);
		await Promise.race([
			runWriteTxAsync(accessor, (db) => db.exec("INSERT INTO joined_restart VALUES('after')"), { deadlineMs: 1000 }),
			Bun.sleep(1500).then(() => {
				throw new Error("Rejoined deadline write did not settle");
			}),
		]);
		expect(
			await accessor.withReadDbAsync((db) => db.prepare("SELECT value FROM joined_restart ORDER BY rowid").all()),
		).toEqual([{ value: "before" }, { value: "after" }]);
	} finally {
		await closeDbAccessor();
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 20000);
test("joined writer exposes takeover as a typed retirement on its first failed write", async () => {
	const directory = mkdtempSync(join(tmpdir(), "joined-retired-"));
	const path = join(directory, "signet.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
	const owner = createDbOwnerClient({ dbPath: path });
	let next: ReturnType<typeof open> | undefined;
	try {
		await owner.initialize(directory);
		initDbAccessorLite(
			path,
			"builtin:sqlite-vec",
			() => owner.health(),
			() => owner.retireWrites(),
		);
		next = open(path, { lock: "external", networkFilesystem: false, now: new Date().toISOString() });
		await expect(
			runWriteTxAsync(getDbAccessor(), (db) => db.exec("CREATE TABLE must_not_commit(value TEXT)")),
		).rejects.toBeInstanceOf(DbOwnerEpochRetiredError);
		expect(owner.health().state).toBe("retired");
		expect(next.connection().prepare("SELECT name FROM sqlite_schema WHERE name='must_not_commit'").all()).toEqual([]);
	} finally {
		next?.close();
		await closeDbAccessor();
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
