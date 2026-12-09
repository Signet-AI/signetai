import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkLedger, command, finish, frozenCoreBase, readLedger, root } from "./core-guardrails.ts";

export function rustTestMarkers(source: string): number {
	return [...source.matchAll(/#\s*\[\s*(?:test\s*\]|cfg\s*\(\s*test\s*\)\s*\])|\bmod\s+tests\b/g)].length;
}

export function auditRustTests(path: string, source: string, budget = 0): readonly string[] {
	const count = rustTestMarkers(source);
	return count > budget ? [`${path}: ${count} Rust test markers exceed ${budget}`] : [];
}

if (import.meta.main) {
	const paths = command(["git", "ls-files", "--cached", "--others", "--exclude-standard", "platform/**/*.rs"]).trim().split("\n").filter(Boolean);
	const ledger = readLedger("rust-tests-ledger.json");
	const frozen = new Set(["platform/native/src/normalization.rs", "platform/native/src/tokenizer.rs"]);
	finish([...checkLedger(ledger, frozen), ...paths.flatMap((path) => {
		const budget = frozen.has(path) && ledger[path] !== undefined
			? rustTestMarkers(command(["git", "show", `${frozenCoreBase}:${path}`])) : 0;
		return auditRustTests(path, readFileSync(resolve(root, path), "utf8"), budget);
	})]);
}
