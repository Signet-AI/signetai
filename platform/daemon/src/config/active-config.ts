import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { AGENT_CONFIG_FILE, readPipelinePauseState } from "@signet/core";

export async function livePauseState(workspace: string, path: string): Promise<boolean | null> {
	const [target, active] = await Promise.all([
		stat(path).catch(() => null),
		stat(join(workspace, AGENT_CONFIG_FILE)).catch(() => null),
	]);
	if (active === null) return basename(path) === AGENT_CONFIG_FILE ? false : null;
	if (target === null || target.dev !== active.dev || target.ino !== active.ino) return null;
	return readPipelinePauseState(workspace).paused;
}
