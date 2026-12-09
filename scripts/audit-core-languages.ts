import { checkLedger, command, finish, frozenFiles, readLedger, type Ledger } from "./core-guardrails.ts";

export function auditCoreLanguages(paths: readonly string[], ledger: Ledger): readonly string[] {
	return paths.filter((path) => path.startsWith("platform/core/") && !path.startsWith("platform/core/binding/") && /\.[cm]?[jt]sx?$/.test(path))
		.filter((path) => ledger[path] === undefined).map((path) => `Non-Rust core file: ${path}`);
}

if (import.meta.main) {
	const ledger = readLedger("core-typescript-ledger.json");
	const paths = command(["git", "ls-files", "--cached", "--others", "--exclude-standard", "platform/core"]).trim().split("\n");
	const frozen = new Set(frozenFiles("platform/core/src").filter((path) => /\.[cm]?[jt]sx?$/.test(path)));
	finish([...checkLedger(ledger, frozen), ...auditCoreLanguages(paths, ledger)]);
}
