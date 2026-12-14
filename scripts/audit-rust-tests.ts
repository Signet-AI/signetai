import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkLedger, command, finish, historicalContent, readLedger, root } from "./core-guardrails.ts";

export function rustTestMarkers(source: string): number {
	return [...source.matchAll(/#\s*\[\s*(?:test\s*\]|cfg\s*\(\s*test\s*\)\s*\])|\bmod\s+tests\b/g)].length;
}

const resourceClockTestBudgets = new Map([
	["platform/core/crates/signet-core-sqlite/src/instance.rs", 2],
	["platform/core/crates/signet-core-sqlite/src/resource_clock_tests.rs", 6],
]);

export function auditRustTests(path: string, source: string, budget = 0): readonly string[] {
	const count = rustTestMarkers(source);
	const maximum = Math.max(budget, resourceClockTestBudgets.get(path) ?? 0);
	return count > maximum ? [`${path}: ${count} Rust test markers exceed ${maximum}`] : [];
}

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
			const original = ledger[path] === undefined ? 0 : (budgets.get(path) ?? 0);
			const historical = original === 0 ? undefined : historicalContent(path);
			const budget = historical === undefined ? original : Math.min(original, rustTestMarkers(historical));
			return auditRustTests(path, readFileSync(resolve(root, path), "utf8"), budget);
		}),
	]);
}
