import { homedir } from "node:os";
import { join } from "node:path";

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".claude");
}
