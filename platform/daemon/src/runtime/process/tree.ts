import { readdir, readFile } from "node:fs/promises";
import { attempt, attemptAsync, spawnHidden } from "@signet/core";
import type { ChildProcess } from "@signet/core/child-process";

export const OWN_PROCESS_GROUP = { detached: process.platform !== "win32" } as const;
export const PROCESS_TERM_GRACE_MS = 5_000;

const REAP_MS = 5_000;
const PIPE_DRAIN_MS = 1_000;
const POLL_MS = 50;

export interface ProcessTree {
	end(graceMs: number): Promise<boolean>;
}

const owned = new Map<ChildProcess, ProcessTree>();

process.on("exit", () => {
	for (const child of owned.keys()) signalTree(child, "SIGKILL");
});

export async function processGroupAlive(groupId: number): Promise<boolean> {
	try {
		process.kill(-groupId, 0);
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "ESRCH");
	}
	if (process.platform !== "linux") return true;
	for (const entry of await readdir("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const stat = (await attemptAsync(() => readFile(`/proc/${entry}/stat`, "utf8"))) ?? "";
		const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		if (Number(group) === groupId && state !== "Z" && state !== "X") return true;
	}
	return false;
}

async function until(done: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (!(await done())) {
		if (performance.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
	return true;
}

export function waitForProcessGroupExit(groupId: number, timeoutMs: number): Promise<boolean> {
	return until(async () => !(await processGroupAlive(groupId)), timeoutMs);
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (process.platform !== "win32" && attempt(() => process.kill(-pid, signal))) return;
	child.kill(signal);
}

function killWindowsTree(pid: number): Promise<void> {
	return new Promise((resolve) => {
		const killer = spawnHidden("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
			stdio: "ignore",
			timeout: REAP_MS,
		});
		killer.once("error", () => resolve());
		killer.once("close", () => resolve());
	});
}

async function stopTree(child: ChildProcess, graceMs: number): Promise<boolean> {
	const pid = child.pid;
	if (pid === undefined) return true;
	const exited = (): boolean => child.exitCode !== null || child.signalCode !== null;
	if (process.platform === "win32") {
		if (!exited()) await killWindowsTree(pid);
		if (!exited()) child.kill("SIGKILL");
		return until(exited, REAP_MS);
	}
	const gone = async (): Promise<boolean> => exited() && !(await processGroupAlive(pid));
	if (await gone()) return true;
	if (graceMs > 0) {
		signalTree(child, "SIGTERM");
		if (await until(gone, graceMs)) return true;
	}
	signalTree(child, "SIGKILL");
	return until(gone, REAP_MS);
}

export function ownProcessTree(child: ChildProcess): ProcessTree {
	let closed = false;
	let ending: Promise<boolean> | null = null;
	const endGroup = (graceMs: number): Promise<boolean> => {
		ending ??= stopTree(child, graceMs).then((gone) => {
			if (gone) owned.delete(child);
			else ending = null;
			return gone;
		});
		return ending;
	};
	const tree: ProcessTree = {
		async end(graceMs) {
			if (!(await endGroup(graceMs))) return false;
			if (!(await until(() => closed, PIPE_DRAIN_MS))) {
				child.stdout?.destroy();
				child.stderr?.destroy();
			}
			return true;
		},
	};
	child.once("exit", () => void endGroup(PROCESS_TERM_GRACE_MS));
	child.once("error", () => {
		if (child.pid !== undefined) return;
		closed = true;
		owned.delete(child);
	});
	child.once("close", () => {
		closed = true;
	});
	owned.set(child, tree);
	return tree;
}

export async function endProcessTrees(graceMs = PROCESS_TERM_GRACE_MS): Promise<void> {
	await Promise.all([...owned.values()].map((tree) => tree.end(graceMs)));
}
