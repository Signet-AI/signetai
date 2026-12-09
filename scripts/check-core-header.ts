import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "signet-core-header-"));
try {
	const generated = join(scratch, "signet_core.h");
	const target = join(root, "platform/core/include/signet_core.h");
	const result = spawnSync(
		"cargo",
		[
			"run",
			"-p",
			"signet-core-ffi",
			"--example",
			"header",
			"--",
			process.argv.includes("--write") ? target : generated,
		],
		{ cwd: join(root, "platform/core"), stdio: "inherit" },
	);
	if (result.status !== 0) process.exit(result.status ?? 1);
	if (!process.argv.includes("--write") && !readFileSync(generated).equals(readFileSync(target))) {
		throw new Error("Core C header differs; run bun scripts/check-core-header.ts --write");
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
