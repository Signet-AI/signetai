import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSyncHidden } from "@signet/core";

function userHome(env: NodeJS.ProcessEnv): string {
	return env.HOME?.trim() || homedir();
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
	return env.HERMES_HOME?.trim() || join(userHome(env), ".hermes");
}

export function resolveRepo(env: NodeJS.ProcessEnv = process.env): string | null {
	const configured = env.HERMES_REPO?.trim();
	if (configured && existsSync(join(configured, "plugins", "memory"))) return configured;
	const home = userHome(env);
	const hermesHome = resolveHome(env);
	const candidates = [
		hermesHome,
		join(hermesHome, "hermes-agent"),
		join(home, "hermes-agent"),
		join(home, ".local", "share", "hermes-agent"),
		join(home, "src", "hermes-agent"),
		"/opt/hermes-agent",
	];
	const found = candidates.find((base) => existsSync(join(base, "plugins", "memory")));
	if (found) return found;
	try {
		const binary = execFileSyncHidden("which", ["hermes"], {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 3000,
		}).trim();
		const repo = binary ? dirname(realpathSync(binary)) : "";
		return repo && existsSync(join(repo, "plugins", "memory")) ? repo : null;
	} catch {
		return null;
	}
}
