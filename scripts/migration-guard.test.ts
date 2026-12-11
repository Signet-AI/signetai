import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const workflow = readFileSync(resolve(import.meta.dir, "../.github/workflows/migration-guard.yml"), "utf8");
const script = workflow.split("          script: |\n")[1];
if (script === undefined) throw new Error("Migration guard script missing");
const run = new Function("context", "github", "core", `return (async () => {\n${script}\n})()`);

async function check(
	files: readonly { filename: string; previous_filename?: string }[],
	body = "",
	labels: string[] = [],
) {
	const failures: string[] = [];
	await run(
		{ payload: { pull_request: { number: 1, body, labels: labels.map((name) => ({ name })) } }, repo: {} },
		{ rest: { pulls: { listFiles: {} } }, paginate: async () => files },
		{ notice: () => {}, setFailed: (message: string) => failures.push(message) },
	);
	return failures;
}

const complete = "- [x] Migration is idempotent\n- [X] Rollback / compatibility note included in PR description";

test("migration checklist covers Rust files and renames as well as legacy migrations", async () => {
	for (const file of [
		{ filename: "platform/core/crates/signet-core/src/migrations/v198_new.rs" },
		{ filename: "platform/core/crates/signet-core/src/migrations/range_d.rs" },
		{ filename: "platform/core/src/migrations/old.ts" },
		{ filename: "retired.rs", previous_filename: "platform/core/crates/signet-core/src/migrations/v198_new.rs" },
	]) {
		expect(await check([file])).toHaveLength(1);
		expect(await check([file], complete)).toEqual([]);
		expect(await check([file], "", ["checklist-exception"])).toEqual([]);
	}
	expect(await check([{ filename: "platform/core/crates/signet-core/src/storage.rs" }])).toEqual([]);
});
