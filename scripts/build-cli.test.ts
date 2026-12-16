import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("the complete CLI JavaScript starts in Node without loading Bun-only services", () => {
	const build = spawnSync(process.execPath, [join(import.meta.dir, "build-cli.ts")], {
		cwd: root,
		encoding: "utf8",
	});
	expect(build.status, build.stderr).toBe(0);
	const result = spawnSync("node", [join(root, "surfaces/cli/dist/cli.js"), "--help"], {
		cwd: root,
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain("Usage: signet");
});
