import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkLedger, command, finish, frozenCoreBase, frozenFiles, readLedger, root, type Ledger } from "./core-guardrails.ts";

export function connectionSignatures(path: string, source: string): readonly string[] {
	if (path.includes("/migrations/") || /\/(?:storage|compartment_cache|ordering)\.rs$/.test(path)) return [];
	return [...source.matchAll(/\bfn\s+([a-zA-Z_][a-zA-Z_0-9]*)\b([^{};]*)[\{;]/g)]
		.filter((match) => /\bConnection\b/.test(match[2] ?? ""))
		.map((match) => `${path}::${match[1]}`);
}

export function auditCoreTransactions(path: string, source: string, ledger: Ledger): readonly string[] {
	if (path.includes("/migrations/") || /\/(?:storage|compartment_cache|ordering)\.rs$/.test(path)) return [];
	const violations = connectionSignatures(path, source)
		.filter((name) => ledger[name] === undefined && !path.endsWith("/executor.rs"))
		.map((name) => `${name} exposes Connection instead of the executor Tx`);
	if (/\bConnection\s+as\s+\w+|\btype\s+\w+[^;]*\bConnection\b/.test(source)) violations.push(`${path}: Connection aliases bypass the Tx boundary`);
	return violations;
}

if (import.meta.main) {
	const prefix = "platform/core/crates/signet-core/src";
	const ledger = readLedger("core-connection-ledger.json");
	const frozen = new Set(frozenFiles(prefix).filter((path) => path.endsWith(".rs")).flatMap((path) =>
		connectionSignatures(path, command(["git", "show", `${frozenCoreBase}:${path}`]))));
	const paths = command(["git", "ls-files", "--cached", "--others", "--exclude-standard", `${prefix}/**/*.rs`, `${prefix}/*.rs`]).trim().split("\n").filter(Boolean);
	finish([...checkLedger(ledger, frozen), ...paths.flatMap((path) => auditCoreTransactions(path, readFileSync(resolve(root, path), "utf8"), ledger))]);
}