import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const RECORDED_FROM_SECONDS = 5;
const runId = process.argv[2];
if (runId === undefined) throw new Error("Usage: bun scripts/update-test-timings.ts <PR Baseline run id>");
const directory = mkdtempSync(join(tmpdir(), "signet-test-timings-"));
try {
	const download = spawnSync("gh", ["run", "download", runId, "--pattern", "test-timings-*", "--dir", directory], {
		stdio: "inherit",
	});
	if (download.status !== 0) throw new Error(`Could not download the timings of run ${runId}`);
	const measured = [...new Bun.Glob("**/*.json").scanSync({ cwd: directory, absolute: true })].flatMap((path) =>
		Object.entries(z.record(z.string(), z.number()).parse(JSON.parse(readFileSync(path, "utf8")))),
	);
	const slow = measured.filter(([, seconds]) => seconds >= RECORDED_FROM_SECONDS).sort(([a], [b]) => (a < b ? -1 : 1));
	writeFileSync(
		join(import.meta.dir, "test-timings.json"),
		`${JSON.stringify(Object.fromEntries(slow), null, "\t")}\n`,
	);
	console.log(`Recorded ${slow.length} of ${measured.length} test files`);
} finally {
	rmSync(directory, { recursive: true, force: true });
}
