import { removeLaunchdItems } from "../service/launchd";
import { type DaemonRestartMode, resolveDaemonRestartMode } from "./restart";

export type DaemonLifecycleAction = "stop" | "restart";

export type DaemonLifecyclePlan =
	| { readonly mode: "stop" }
	| { readonly mode: "service-manager" }
	| {
			readonly mode: "replacement";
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
		args: [input.script],
		env: { ...env, ...input.overrides, SIGNET_DAEMON_ENTRYPOINT: "1", [REPLACED_DAEMON_PID_ENV]: String(input.pid) },
	};
}

interface DaemonSupervision {
	readonly agentsDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly home?: string;
}

async function releaseLaunchdJob({ agentsDir, env = process.env, home }: DaemonSupervision): Promise<void> {
	if (env.SIGNET_DAEMON_SERVICE !== "launchd") return;
	const removal = await removeLaunchdItems(agentsDir, { home, self: { label: env.XPC_SERVICE_NAME } });
	if (removal.status === "refused") throw new Error(removal.reason);
}

type DaemonLifecycleRunner = (action: DaemonLifecycleAction, reason: string) => DaemonLifecycleAccepted;

let handler: { readonly run: DaemonLifecycleRunner; readonly supervision: DaemonSupervision } | null = null;
let stopping: Promise<DaemonLifecycleAccepted> | null = null;

export function registerDaemonLifecycle(run: DaemonLifecycleRunner, supervision: DaemonSupervision): void {
	handler = { run, supervision };
	stopping = null;
}

export async function requestDaemonLifecycle(
	action: DaemonLifecycleAction,
	reason: string,
): Promise<DaemonLifecycleAccepted> {
	if (!handler) throw new Error("Daemon lifecycle is not ready");
	const { run, supervision } = handler;
	if (action === "restart") {
		if (stopping) throw new Error("The daemon is stopping and cannot restart");
		return run(action, reason);
	}
	stopping ??= releaseLaunchdJob(supervision)
		.then(() => run(action, reason))
		.catch((error: unknown) => {
			stopping = null;
			throw error;
		});
	return stopping;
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
	delete env[REPLACED_DAEMON_PID_ENV];
	if (!Number.isInteger(pid) || pid <= 0) return true;
	for (let waited = 0; waited < deadlineMs; waited += 100) {
		if (!alive(pid)) return true;
		await sleep(100);
	}
	return !alive(pid);
}
