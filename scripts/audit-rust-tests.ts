import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkLedger, command, finish, historicalContent, readLedger, root } from "./core-guardrails.ts";

export function rustTestMarkers(source: string): number {
	return [...source.matchAll(/#\s*\[\s*(?:test\s*\]|cfg\s*\(\s*test\s*\)\s*\])|\bmod\s+tests\b/g)].length;
}

export function auditRustTests(path: string, source: string, budget = 0): readonly string[] {
	const count = rustTestMarkers(source);
	return count > budget ? [`${path}: ${count} Rust test markers exceed ${budget}`] : [];
}

export const rustTestExceptions: ReadonlyMap<string, { readonly markers: number; readonly reason: string }> = new Map([
	[
		"platform/core/crates/signet-core-sqlite/tests/vector_shard_plan.rs",
		{
			markers: 3,
			reason:
				"Asserts that admitted vector partition selection plans through the covering idx_vector_shard_keys_admission index. The SQL runs inside the native connection, the bundled SQLite has no statement table and dropping the index changes no result, so no TypeScript test can observe the plan. The second guard holds the plans that keep transcript recall fast, for the same reason: sessions in scope are matched through the covering idx_session_transcript_turns_revision index and candidates through idx_memory_artifacts_transcript_session. The third holds the knowledge tree plan: attributes are searched by aspect and no scalar subquery runs per row.",
		},
	],
]);

if (import.meta.main) {
	const paths = command(["git", "ls-files", "--cached", "--others", "--exclude-standard", "platform/**/*.rs"])
		.trim()
		.split("\n")
		.filter(Boolean);
	const ledger = readLedger("rust-tests-ledger.json");
	const budgets = new Map([
		["platform/native/src/normalization.rs", 5],
		["platform/native/src/tokenizer.rs", 8],
	]);
	const frozen = new Set(budgets.keys());
	finish([
		...checkLedger(ledger, frozen),
		...paths.flatMap((path) => {
			const exception = rustTestExceptions.get(path);
			if (exception !== undefined)
				return auditRustTests(path, readFileSync(resolve(root, path), "utf8"), exception.markers);
			const original = ledger[path] === undefined ? 0 : (budgets.get(path) ?? 0);
			const historical = original === 0 ? undefined : historicalContent(path);
			const budget = historical === undefined ? original : Math.min(original, rustTestMarkers(historical));
			return auditRustTests(path, readFileSync(resolve(root, path), "utf8"), budget);
		}),
	]);
}
