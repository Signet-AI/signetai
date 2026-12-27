import { readFileSync } from "node:fs";
import { resolveAgentConfigFile } from "./workspace";
import { parseSimpleYaml } from "./yaml";

export function loadConfiguredHarnesses(agentsDir: string): readonly string[] {
	const path = resolveAgentConfigFile(agentsDir);
	if (path === null) return [];
	try {
		const parsed = parseSimpleYaml(readFileSync(path, "utf-8"));
		return isRecord(parsed) ? parseHarnessList(parsed.harnesses) : [];
	} catch {
		return [];
	}
}

export function parseHarnessList(value: unknown): readonly string[] {
	if (Array.isArray(value)) {
		return value.flatMap((entry) => (typeof entry === "string" && entry.trim().length > 0 ? [entry.trim()] : []));
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
	}
	return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
