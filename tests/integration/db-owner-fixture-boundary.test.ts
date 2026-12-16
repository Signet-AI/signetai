import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

test("owner accessor fixtures stay outside daemon production sources", () => {
	const daemon = resolve(import.meta.dir, "../../platform/daemon");
	expect(existsSync(resolve(daemon, "src/runtime/testing/db-owner-fixture.ts"))).toBe(false);
	expect(existsSync(resolve(daemon, "src/db/owner/test-support/joined-accessor.ts"))).toBe(false);
	expect(existsSync(resolve(daemon, "test-support/joined-accessor.ts"))).toBe(true);
});
