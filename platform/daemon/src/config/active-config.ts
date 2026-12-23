import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { AGENT_CONFIG_FILE } from "@signet/core";
import { loadMemoryConfig } from "./memory-config";
import { ownedRuntimeConfig } from "./runtime-config-store";

async function fileIdentity(path: string): Promise<{ readonly dev: number; readonly ino: number } | null> {
	try {
		const info = await stat(path);
		return { dev: info.dev, ino: info.ino };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

export async function livePauseState(workspace: string, path: string): Promise<boolean | null> {
	const [target, active] = await Promise.all([fileIdentity(path), fileIdentity(join(workspace, AGENT_CONFIG_FILE))]);
	if (active === null) {
		if (basename(path) !== AGENT_CONFIG_FILE) return null;
		return ownedRuntimeConfig(workspace)?.memory.pipelineV2.paused ?? false;
	}
	if (target === null || target.dev !== active.dev || target.ino !== active.ino) return null;
	return loadMemoryConfig(workspace).pipelineV2.paused;
}
