import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("native core owns statement and connection lifetimes", async () => {
	const { open } = await import("../platform/core/binding/index.ts");
	const directory = mkdtempSync(join(tmpdir(), "core-asan-"));
	try {
		for (let index = 0; index < 20; index++) {
			const owner = open(join(directory, "signet.db"), {
				networkFilesystem: false,
				repair: true,
				now: "2026-02-01T00:00:00Z",
			});
			const connection = owner.connection();
			const statement = connection.prepare<{ value: string }>("SELECT ? AS value");
			const row = statement.get(`iteration-${index}`);
			expect(row).toEqual({ value: `iteration-${index}` });
			statement.finalize();
			expect(() => statement.get("closed")).toThrow();
			owner.close();
			expect(() => connection.exec("SELECT 1")).toThrow();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
