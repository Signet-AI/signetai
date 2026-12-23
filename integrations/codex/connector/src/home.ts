import { homedir } from "node:os";
import { join } from "node:path";
import { expandHome } from "@signet/core";

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.CODEX_HOME?.trim();
	return configured ? expandHome(configured) : join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".codex");
}
