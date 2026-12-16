import { readdirSync } from "node:fs";
import { finish } from "./core-guardrails.ts";

export function auditAsanReports(paths: readonly string[]): readonly string[] {
	return paths.filter((path) => path.startsWith("signet-core-asan.")).map((path) => `AddressSanitizer report: ${path}`);
}

if (import.meta.main) {
	const directory = process.argv[2];
	if (directory === undefined) throw new Error("ASan report directory required");
	finish(auditAsanReports(readdirSync(directory)));
}
