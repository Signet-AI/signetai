import { homedir } from "node:os";
import { join } from "node:path";

export function hermesUserHome(env: NodeJS.ProcessEnv): string {
	return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.HERMES_HOME?.trim() || join(hermesUserHome(env), ".hermes");
}
