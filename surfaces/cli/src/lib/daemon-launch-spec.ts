import { type DaemonRuntime, resolveDaemonRuntime } from "@signet/core";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import { DEFAULT_PORT, describeBunJsDaemonUnavailable, resolveDaemonPathForRuntime } from "./runtime.js";

const LOCATION_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
	"HOME",
	"XDG_CONFIG_HOME",
	"CODEX_HOME",
	"HERMES_HOME",
	"KIMI_SHARE_DIR",
	"KIMI_CODE_HOME",
]);

export interface DaemonLaunchSpec {
	readonly runtime: DaemonRuntime;
	readonly daemonPath: string;
	readonly port: number;
}

export interface DaemonLaunchRequest {
	readonly runtime?: DaemonRuntime;
	readonly daemonPath?: string;
	readonly origin?: string;
}

export function resolveDaemonLaunchSpec(env: NodeJS.ProcessEnv, request: DaemonLaunchRequest = {}): DaemonLaunchSpec {
	const runtime = resolveDaemonRuntime(request.runtime, env);
	const daemonPath = resolveDaemonPathForRuntime(runtime, env, request.daemonPath);
	if (!daemonPath) {
		throw new Error(
			runtime === "bun-js" ? describeBunJsDaemonUnavailable(env) : "Daemon not found. Try reinstalling signet.",
		);
	}
	const origin =
		request.origin ?? resolveSignetDaemonUrl({ env: { SIGNET_PORT: env.SIGNET_PORT }, defaultPort: DEFAULT_PORT });
	return { runtime, daemonPath, port: Number(new URL(origin).port || "80") };
}

export function forwardedDaemonEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
	const forwarded: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		const trimmed = value?.trim();
		if (trimmed && (key.startsWith("SIGNET_") || LOCATION_ENVIRONMENT_KEYS.has(key))) forwarded[key] = trimmed;
	}
	return forwarded;
}
