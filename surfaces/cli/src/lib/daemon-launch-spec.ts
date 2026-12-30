import { DAEMON_RUNTIME_ENV, type DaemonRuntime, resolveDaemonRuntime } from "@signet/core";
import { resolveSignetDaemonUrl } from "@signet/core/daemon-url";
import {
	appendNodePath,
	DEFAULT_PORT,
	describeBunJsDaemonUnavailable,
	resolveDaemonJsNodePath,
	resolveDaemonJsWasmPath,
	resolveDaemonLaunchCommand,
	resolveDaemonPathForRuntime,
} from "./runtime.js";
import { checkDaemonStart } from "../../../../platform/daemon/src/runtime/shutdown/start-check.js";

const FORWARDED_DAEMON_SETTINGS = [
	"HOME",
	"XDG_CONFIG_HOME",
	"CODEX_HOME",
	"HERMES_HOME",
	"KIMI_SHARE_DIR",
	"KIMI_CODE_HOME",
	"SIGNET_ACP_ALLOWED_ORIGINS",
	"SIGNET_ADMIN_USERNAME",
	"SIGNET_AGENT_ID",
	"SIGNET_DASHBOARD_DIR",
	"SIGNET_DB_OWNER_START_TIMEOUT_MS",
	"SIGNET_DB_PROFILE",
	"SIGNET_DIRECTORY_PICKER",
	"SIGNET_DOWNLOAD_BASE",
	"SIGNET_EMBEDDING_REMOTE_HOST",
	"SIGNET_EMBEDDING_WARM_NATIVE",
	"SIGNET_FILE_PICKER",
	"SIGNET_HOOK_HEAD_IDLE_TTL_MS",
	"SIGNET_INFERENCE_MAX_CONCURRENT_EXECUTE",
	"SIGNET_INFERENCE_MAX_CONCURRENT_GATEWAY_STREAMS",
	"SIGNET_INFERENCE_MAX_CONCURRENT_NATIVE_STREAMS",
	"SIGNET_INFERENCE_MAX_CONCURRENT_TOTAL",
	"SIGNET_LOG_DIR",
	"SIGNET_LOG_FILE",
	"SIGNET_MAX_LLM_CONCURRENCY",
	"SIGNET_SECRETS_LINUX_KEYRING",
	"SIGNET_TELEMETRY_DEPLOYMENT_ROLE",
	"SIGNET_TELEMETRY_ENV",
	"SIGNET_TELEMETRY_INSTALL_CHANNEL",
	"SIGNET_TELEMETRY_OPTOUT",
] as const;

export interface DaemonLaunchSpec {
	readonly runtime: DaemonRuntime;
	readonly runtimeRequested: boolean;
	readonly daemonPath: string;
	readonly command: readonly [string, ...string[]];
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
	return {
		runtime,
		runtimeRequested: request.runtime !== undefined || Boolean(env[DAEMON_RUNTIME_ENV]?.trim()),
		daemonPath,
		command: resolveDaemonLaunchCommand(daemonPath, env, runtime),
		port: Number(new URL(origin).port || "80"),
	};
}

export async function checkDaemonLaunch(
	agentsDir: string,
	{ runtime, daemonPath, command }: DaemonLaunchSpec,
): Promise<string | null> {
	const nodePath = runtime === "bun-js" ? resolveDaemonJsNodePath(daemonPath) : null;
	const wasmPath = runtime === "bun-js" ? resolveDaemonJsWasmPath(daemonPath) : null;
	const refusal = await checkDaemonStart(command, {
		...process.env,
		SIGNET_PATH: agentsDir,
		...(nodePath ? { NODE_PATH: appendNodePath(nodePath, process.env.NODE_PATH) } : {}),
		...(wasmPath ? { SIGNET_TIKTOKEN_WASM_PATH: wasmPath } : {}),
	});
	return refusal ?? null;
}

export function forwardedDaemonEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
	const forwarded: Record<string, string> = {};
	for (const key of FORWARDED_DAEMON_SETTINGS) {
		const value = env[key]?.trim();
		if (value) forwarded[key] = value;
	}
	return forwarded;
}
