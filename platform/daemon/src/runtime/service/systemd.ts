import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { attemptAsync, DAEMON_RUNTIME_ENV, execFileHidden } from "@signet/core";

const execute = promisify(execFileHidden);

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

export function forwardedDaemonEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
	const forwarded: Record<string, string> = {};
	for (const key of FORWARDED_DAEMON_SETTINGS) {
		const value = env[key]?.trim();
		if (value) forwarded[key] = value;
	}
	return forwarded;
}

export interface SystemdService {
	readonly name: string;
	readonly cgroup: string;
	readonly user: boolean;
}

export async function currentSystemdService(): Promise<SystemdService | null> {
	const text = await attemptAsync(() =>
		readFile("/proc/self/cgroup", { encoding: "utf8", signal: AbortSignal.timeout(2000) }),
	);
	const cgroup = text
		?.split("\n")
		.find((line) => line.startsWith("0::"))
		?.slice(3);
	const name = cgroup?.split("/").at(-1);
	if (!cgroup || !name || !/^[a-zA-Z0-9_.@\\-]{1,200}\.service$/.test(name) || name.startsWith("user@")) return null;
	return { name, cgroup, user: cgroup.startsWith("/user.slice/") };
}

export function isTransientDaemonUnit(service: SystemdService | null): boolean {
	return service !== null && service.user && /^signet-daemon-\d+\.service$/.test(service.name);
}

export interface DaemonUnit {
	readonly name: string;
	readonly logPath: string;
	readonly environment: Readonly<Record<string, string>>;
	readonly command: readonly string[];
}

export function daemonUnitArgs({ name, logPath, environment, command }: DaemonUnit): string[] {
	return [
		"--user",
		"--quiet",
		"--collect",
		`--unit=${name}`,
		"--property=Type=exec",
		`--property=WorkingDirectory=-${process.cwd()}`,
		"--property=StandardOutput=null",
		`--property=StandardError=append:${logPath}`,
		...Object.entries(environment).map(([key, value]) => `--setenv=${key}=${value}`),
		...command,
	];
}

export function carriedDaemonEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
	const carried = forwardedDaemonEnvironment(env);
	const settings = ["SIGNET_BIND", DAEMON_RUNTIME_ENV, "BUN_OPTIONS"];
	if (env[DAEMON_RUNTIME_ENV] === "bun-js") settings.push("NODE_PATH", "SIGNET_TIKTOKEN_WASM_PATH");
	for (const key of settings) {
		const value = env[key];
		if (value !== undefined) carried[key] = value;
	}
	return { ...carried, BUN_INSPECT: "" };
}

export async function startDaemonUnit(unit: DaemonUnit): Promise<void> {
	try {
		await execute("systemd-run", daemonUnitArgs(unit), { encoding: "utf8", timeout: 30_000 });
	} catch (error) {
		const detail = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
		throw new Error(`The running daemon was left alone, because systemd could not start a new one. ${detail}`.trim());
	}
}
