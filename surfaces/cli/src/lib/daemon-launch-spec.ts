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

export { forwardedDaemonEnvironment } from "../../../../platform/daemon/src/runtime/service/systemd.js";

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
