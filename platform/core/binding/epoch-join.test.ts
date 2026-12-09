import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { open, migrate, type OpenOptions } from "./index.ts";

it("joins the owner's epoch without bumping it and fences both writers on takeover", () => {
	for (const networkFilesystem of [false, true]) {
		const dir = mkdtempSync(join(tmpdir(), "epoch-join-"));
		const path = join(dir, "signet.db");
		const options: OpenOptions = { networkFilesystem, now: "2026-12-09T00:00:00.000Z" };
		const owner = open(path, options);
		try {
			assert.throws(() => migrate(path, { ...options, lock: "external", joinEpoch: owner.epoch }), {
				code: "INVALID_REQUEST",
			});
			for (const invalid of [
				{},
				{ lock: "file" },
				{ lock: "external", repair: true },
				{ lock: "external", readonly: true },
				{ lock: "external", deferMigrations: true },
			] satisfies readonly Partial<OpenOptions>[]) {
				assert.throws(() => open(path, { ...options, ...invalid, joinEpoch: owner.epoch }), {
					code: "INVALID_REQUEST",
				});
			}
			assert.throws(() => open(path, { ...options, lock: "external", joinEpoch: owner.epoch + 1 }), {
				code: "STALE_EPOCH",
			});
			const joined = open(path, { ...options, lock: "external", joinEpoch: owner.epoch });
			try {
				assert.equal(joined.epoch, owner.epoch);
				assert.deepEqual(owner.connection().pragma("synchronous"), [{ synchronous: 2 }]);
				assert.deepEqual(joined.connection().pragma("synchronous"), [{ synchronous: networkFilesystem ? 2 : 1 }]);
				joined.connection().exec("CREATE TABLE join_proof(value TEXT); INSERT INTO join_proof VALUES('joined')");
				assert.deepEqual(owner.connection().query("SELECT value FROM join_proof").get(), { value: "joined" });
				const foreign = open(path, { ...options, lock: "external" });
				try {
					assert.ok(foreign.epoch > owner.epoch);
					for (const handle of [owner, joined]) {
						assert.throws(() => handle.connection().query("INSERT INTO join_proof VALUES('stale')").run(), {
							code: "STALE_EPOCH",
						});
						assert.deepEqual(handle.connection().query("SELECT value FROM join_proof").all(), [{ value: "joined" }]);
					}
				} finally {
					foreign.close();
				}
			} finally {
				joined.close();
			}
		} finally {
			owner.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});
