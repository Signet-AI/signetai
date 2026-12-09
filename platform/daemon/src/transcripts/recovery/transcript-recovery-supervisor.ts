import { spawnHidden as spawn } from "@signet/core";

const TRANSCRIPT_RECOVERY_CHILD_GRACE_MS = 4_000;

function childLaunch(): { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv } {
	if (process.env.SIGNET_TRANSCRIPT_RECOVERY_PROCESS === "supervisor") {
		return { args: [], env: { ...process.env, SIGNET_TRANSCRIPT_RECOVERY_PROCESS: "child" } };
	}
	const childPath = process.env.SIGNET_TRANSCRIPT_RECOVERY_CHILD_PATH;
	if (childPath === undefined) throw new Error("Transcript recovery supervisor child path is missing");
	return { args: [childPath], env: process.env };
}

async function main(): Promise<void> {
	const launch = childLaunch();
	const parentPid = process.ppid;

	const child = spawn(process.execPath, launch.args, {
		env: launch.env,
		stdio: ["pipe", "pipe", "pipe"],
		detached: process.platform !== "win32",
	});
	if (child.stdin !== null) {
		child.stdin.on("error", () => child.kill("SIGTERM"));
		process.stdin.pipe(child.stdin);
	}
	child.stdout?.pipe(process.stdout);
	child.stderr?.pipe(process.stderr);
	if (child.pid !== undefined) process.stdout.write(`${JSON.stringify({ type: "started", pid: child.pid })}\n`);

	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let parentWatch: ReturnType<typeof setInterval> | undefined;
	const killTarget = (): void => {
		if (child.pid === undefined) return;
		try {
			if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
			else child.kill("SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
	};
	const forward = (signal: NodeJS.Signals): void => {
		if (process.platform !== "win32" && child.pid !== undefined) {
			try {
				process.kill(-child.pid, signal);
			} catch {}
		}
		try {
			child.kill(signal);
		} catch {}
		if (killTimer === undefined && (signal === "SIGTERM" || signal === "SIGINT")) {
			killTimer = setTimeout(killTarget, TRANSCRIPT_RECOVERY_CHILD_GRACE_MS);
		}
	};
	const closeAndExit = (): never => {
		if (parentWatch !== undefined) clearInterval(parentWatch);
		killTarget();
		process.exit(0);
	};
	parentWatch = setInterval(() => {
		if (process.ppid !== parentPid) closeAndExit();
	}, 50);
	parentWatch.unref();
	process.stdin.once("end", closeAndExit);
	process.stdin.once("close", closeAndExit);
	process.once("SIGTERM", () => forward("SIGTERM"));
	process.once("SIGINT", () => forward("SIGINT"));

	const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
	});
	if (killTimer !== undefined) clearTimeout(killTimer);
	if (signal !== null || code !== 0) process.exitCode = code ?? 1;
}

void main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	process.exitCode = 1;
});
