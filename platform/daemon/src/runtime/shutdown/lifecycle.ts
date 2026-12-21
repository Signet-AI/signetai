import { type DaemonRestartMode, resolveDaemonRestartMode } from "./restart";

export type DaemonLifecycleAction = "stop" | "restart";

export type DaemonLifecyclePlan =
	| { readonly mode: "stop" }
	| { readonly mode: "service-manager" }
	| {
			readonly mode: "replacement";
			readonly command: string;
			readonly args: readonly string[];
			readonly env: Readonly<Record<string, string>>;
	  };

export interface DaemonLifecycleAccepted {
	readonly accepted: true;
	readonly action: DaemonLifecycleAction;
	readonly mode: DaemonLifecyclePlan["mode"];
}

export const REPLACED_DAEMON_PID_ENV = "SIGNET_DAEMON_REPLACES_PID";

export function planDaemonLifecycle(
	action: DaemonLifecycleAction,
	input: {
		readonly env: NodeJS.ProcessEnv;
		readonly execPath: string;
		readonly script: string | undefined;
		readonly pid: number;
		readonly overrides: Readonly<Record<string, string>>;
	},
): DaemonLifecyclePlan {
	if (action === "stop") return { mode: "stop" };
	const mode: DaemonRestartMode = resolveDaemonRestartMode(input.env);
	if (mode === "service-manager" || !input.script) return { mode: "service-manager" };
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(input.env)) if (value !== undefined) env[key] = value;
	return {
		mode: "replacement",
		command: input.execPath,
		args: [input.script],
		env: { ...env, ...input.overrides, SIGNET_DAEMON_ENTRYPOINT: "1", [REPLACED_DAEMON_PID_ENV]: String(input.pid) },
	};
}

let handler: ((action: DaemonLifecycleAction, reason: string) => DaemonLifecycleAccepted) | null = null;

export function registerDaemonLifecycle(
	next: (action: DaemonLifecycleAction, reason: string) => DaemonLifecycleAccepted,
): void {
	handler = next;
}

export function requestDaemonLifecycle(action: DaemonLifecycleAction, reason: string): DaemonLifecycleAccepted {
	if (!handler) throw new Error("Daemon lifecycle is not ready");
	return handler(action, reason);
}

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

export async function awaitReplacedDaemon(
	env: NodeJS.ProcessEnv,
	alive: (pid: number) => boolean,
	sleep: (ms: number) => Promise<void>,
	deadlineMs = 30_000,
): Promise<boolean> {
	const pid = Number(env[REPLACED_DAEMON_PID_ENV]);
	if (!Number.isInteger(pid) || pid <= 0) return true;
	for (let waited = 0; waited < deadlineMs; waited += 100) {
		if (!alive(pid)) return true;
		await sleep(100);
	}
	return !alive(pid);
}
