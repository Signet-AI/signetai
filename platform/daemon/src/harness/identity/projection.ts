import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { IdentityName, IdentitySources } from "@signet/connector-base";
import { identityModeManagesFiles } from "@signet/core";
import { configuredHarnesses, configuredIdentityMode } from "../../config/workspace-settings";
import { logger } from "../../runtime/logging/logger";
import { createHarnessConnector } from "../install/registry";

export interface IdentityProjectionReport {
	readonly source: "read" | "missing" | "unmanaged";
	readonly written: readonly string[];
	readonly removed: readonly string[];
	readonly userOwned: readonly string[];
	readonly failed: readonly string[];
	readonly otherWorkspace: readonly { readonly harness: string; readonly path: string }[];
	readonly omitted: readonly IdentityName[];
}

async function readText(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

async function readSources(
	workspace: string,
	names: readonly IdentityName[],
	generatedMemory: (content: string) => Promise<boolean>,
	omitted: IdentityName[],
): Promise<IdentitySources | null> {
	const agents = await readText(join(workspace, "AGENTS.md"));
	if (agents === null) return null;
	const files = [];
	for (const name of names) {
		try {
			const content = await readText(join(workspace, name));
			if (content === null) continue;
			if (name === "MEMORY.md" && (await generatedMemory(content.trim()))) continue;
			files.push({ name, content });
		} catch (error) {
			logger.warn("harness", `Left ${name} out of harness identity files`, { error: String(error) });
			omitted.push(name);
		}
	}
	return { agents, files };
}

export async function projectHarnessIdentities(
	workspace: string,
	generatedMemory: (content: string) => Promise<boolean>,
): Promise<IdentityProjectionReport> {
	const { IDENTITY_FILES, readConnectedHarnesses, refreshIdentity } = await import("@signet/connector-base");
	const managed = identityModeManagesFiles(configuredIdentityMode(workspace));
	const omitted: IdentityName[] = [];
	const sources = managed ? await readSources(workspace, IDENTITY_FILES, generatedMemory, omitted) : null;
	const written: string[] = [];
	const removed: string[] = [];
	const userOwned: string[] = [];
	const failed: string[] = [];
	const otherWorkspace: { harness: string; path: string }[] = [];
	const report = {
		source: managed ? "read" : "unmanaged",
		written,
		removed,
		userOwned,
		failed,
		otherWorkspace,
		omitted,
	} as const;
	if (managed && sources === null) return { ...report, source: "missing" };
	const harnesses = new Set([...(await readConnectedHarnesses()), ...configuredHarnesses(workspace)]);
	for (const harness of harnesses) {
		let target: string | null = null;
		try {
			const connector = await createHarnessConnector(harness);
			target = connector?.identityTarget() ?? null;
			if (!connector || !target) continue;
			const outcome = await refreshIdentity(connector, workspace, sources);
			if (outcome === "written") written.push(target);
			if (outcome === "removed") removed.push(target);
			if (outcome === "user-owned") userOwned.push(target);
			if (outcome === "other-workspace") otherWorkspace.push({ harness, path: target });
		} catch (error) {
			logger.error(
				"harness",
				`Failed to refresh ${target ?? harness}`,
				error instanceof Error ? error : new Error(String(error)),
			);
			failed.push(target ?? harness);
		}
	}
	return report;
}
