import { mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	IDENTITY_FILES,
	type IdentitySources,
	identityWritable,
	isSignetGeneratedFile,
	readConnectedHarnesses,
	renderIdentity,
} from "@signet/connector-base";
import { identityModeManagesFiles, loadIdentityMode, localAllReadScope } from "@signet/core";
import { requestMemoryHead } from "../../dreaming/head/head";
import { writeFileIfChangedAsync } from "../../sources/providers/filesystem/file-sync";
import { createHarnessConnector } from "../install/registry";

export interface IdentityProjectionReport {
	readonly written: readonly string[];
	readonly removed: readonly string[];
	readonly userOwned: readonly string[];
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
	generatedMemory: (content: string) => Promise<boolean>,
): Promise<IdentitySources | null> {
	const agents = await readText(join(workspace, "AGENTS.md"));
	if (agents === null) return null;
	const files = [];
	for (const name of IDENTITY_FILES) {
		const content = await readText(join(workspace, name));
		if (content === null) continue;
		if (name === "MEMORY.md" && (await generatedMemory(content.trim()))) continue;
		files.push({ name, content });
	}
	return { agents, files };
}

export async function projectHarnessIdentities(
	workspace: string,
	generatedMemory: (content: string) => Promise<boolean>,
): Promise<IdentityProjectionReport> {
	const managed = identityModeManagesFiles(loadIdentityMode(workspace));
	const sources = managed ? await readSources(workspace, generatedMemory) : null;
	const written: string[] = [];
	const removed: string[] = [];
	const userOwned: string[] = [];
	for (const harness of await readConnectedHarnesses()) {
		const connector = await createHarnessConnector(harness);
		const target = connector?.identityTarget();
		if (!connector || !target) continue;
		const existing = await readText(target);
		if (!managed) {
			if (existing !== null && isSignetGeneratedFile(existing)) {
				await unlink(target);
				removed.push(target);
			}
			continue;
		}
		if (sources === null) continue;
		if (!identityWritable(existing)) {
			userOwned.push(target);
			continue;
		}
		await mkdir(dirname(target), { recursive: true });
		if (await writeFileIfChangedAsync(target, renderIdentity(workspace, sources, connector.identityFooter())))
			written.push(target);
	}
	return { written, removed, userOwned };
}

export async function inspectGeneratedMemory(content: string): Promise<boolean> {
	return (
		await requestMemoryHead<{ generated: boolean }>({
			readScope: localAllReadScope({ kind: "own", agentId: "default" }),
			action: "inspect",
			agentId: "default",
			content,
		})
	).generated;
}
