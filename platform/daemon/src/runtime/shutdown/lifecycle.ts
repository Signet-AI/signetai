import { once } from "node:events";
import { spawnHidden } from "@signet/core";
import { logger } from "../logging/logger";
import { removeLaunchdItems } from "../service/launchd";
import { carriedDaemonEnvironment, startDaemonUnit } from "../service/systemd";
import { cliSubprocessEnvironment } from "../update/install";
import { type DaemonRestartMode, resolveDaemonRestartMode } from "./restart";
import { checkDaemonStart, type DaemonCommand } from "./start-check";

export type DaemonLifecycleAction = "stop" | "restart";

export interface DaemonRestartPlan {
	readonly mode: DaemonRestartMode;
	readonly command: DaemonCommand;
	readonly env: Readonly<NodeJS.ProcessEnv>;
	readonly unit?: { readonly name: string; readonly environment: Readonly<Record<string, string>> };
}

export type DaemonLifecyclePlan = { readonly mode: "stop" } | DaemonRestartPlan;

export interface DaemonLifecycleAccepted {
	readonly accepted: true;
	readonly action: DaemonLifecycleAction;
	readonly mode: DaemonLifecyclePlan["mode"];
}

export const REPLACED_DAEMON_PID_ENV = "SIGNET_DAEMON_REPLACES_PID";

export function planDaemonRestart(input: {
	readonly env: NodeJS.ProcessEnv;
	readonly execPath: string;
	readonly installedExecutable: string | null;
	readonly script: string | undefined;
	readonly pid: number;
	readonly overrides: Readonly<Record<string, string>>;
	readonly supervised: boolean;
	readonly transientUnit: boolean;
}): DaemonRestartPlan {
	const mode = input.supervised ? "service-manager" : resolveDaemonRestartMode(input.env);
	const usesInstalled = mode === "replacement" && input.env.SIGNET_DAEMON_RUNTIME !== "bun-js";
	const executable = (usesInstalled ? input.installedExecutable : null) ?? input.execPath;
	const command: DaemonCommand = input.script ? [executable, input.script] : [executable];
	const settings = {
		...input.overrides,
		SIGNET_DAEMON_ENTRYPOINT: "1",
		[REPLACED_DAEMON_PID_ENV]: String(input.pid),
	};
	const plan = { mode, command, env: { ...cliSubprocessEnvironment(input.env), ...settings } };
	if (mode !== "replacement" || !input.transientUnit) return plan;
	const name = `signet-daemon-${input.pid}`;
	return {
		...plan,
		unit: { name, environment: { ...carriedDaemonEnvironment(input.env), ...settings, SIGNET_DAEMON_UNIT: name } },
	};
}

export async function launchReplacementDaemon(
	{ command, env, unit }: DaemonRestartPlan,
	logPath: string,
): Promise<void> {
	if (unit) return startDaemonUnit({ ...unit, logPath, command });
	const [file, ...args] = command;
	const child = spawnHidden(file, args, { detached: true, stdio: "ignore", env });
	await once(child, "spawn");
	child.unref();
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

export interface DaemonLifecycleHost extends DaemonSupervision {
	readonly planRestart: (supervised: boolean) => DaemonRestartPlan | Promise<DaemonRestartPlan>;
	readonly run: (plan: DaemonLifecyclePlan, reason: string) => void | Promise<void>;
}

export class DaemonRestartRefusedError extends Error {}

let host: DaemonLifecycleHost | null = null;
let stopping: Promise<DaemonLifecycleAccepted> | null = null;
let restarting: Promise<DaemonLifecycleAccepted> | null = null;
let restartAccepted = false;

export function registerDaemonLifecycle(next: DaemonLifecycleHost): void {
	host = next;
	stopping = null;
	releaseDaemonRestart();
}

export function releaseDaemonRestart(): void {
	restarting = null;
	restartAccepted = false;
}

function refuseRestartWhileStopping(): void {
	if (stopping) throw new DaemonRestartRefusedError("The daemon is stopping and cannot restart");
}

async function restart(
	{ planRestart, run }: DaemonLifecycleHost,
	reason: string,
	handOver?: () => Promise<void>,
): Promise<DaemonLifecycleAccepted> {
	const plan = await planRestart(handOver !== undefined);
	const refusal = await checkDaemonStart(plan.command, plan.env);
	if (typeof refusal === "string") throw new DaemonRestartRefusedError(refusal);
	refuseRestartWhileStopping();
	if (refusal === undefined)
		logger.warn("daemon", "The next daemon did not answer the start check; restarting without it", { reason });
	restartAccepted = true;
	await (handOver ? handOver() : run(plan, reason));
	return { accepted: true, action: "restart", mode: plan.mode };
}

async function stop(current: DaemonLifecycleHost, reason: string): Promise<DaemonLifecycleAccepted> {
	await releaseLaunchdJob(current);
	await current.run({ mode: "stop" }, reason);
	return { accepted: true, action: "stop", mode: "stop" };
}

export async function requestDaemonLifecycle(
	action: DaemonLifecycleAction,
	reason: string,
	handOver?: () => Promise<void>,
): Promise<DaemonLifecycleAccepted> {
	if (!host) throw new Error("Daemon lifecycle is not ready");
	if (action === "restart") {
		refuseRestartWhileStopping();
		restarting ??= restart(host, reason, handOver).catch((error: unknown) => {
			releaseDaemonRestart();
			throw error;
		});
		return restarting;
	}
	if (restartAccepted) throw new Error("The daemon is restarting. Stop it when the new one runs.");
	stopping ??= stop(host, reason).catch((error: unknown) => {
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
): Promise<void> {
	const pid = Number(env[REPLACED_DAEMON_PID_ENV]);
	delete env[REPLACED_DAEMON_PID_ENV];
	if (!Number.isInteger(pid) || pid <= 0) return;
	for (let waited = 0; waited < deadlineMs && alive(pid); waited += 100) await sleep(100);
}
