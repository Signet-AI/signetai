import { expect, spyOn, test } from "bun:test";
import { spawnHidden } from "@signet/core";
import { OWN_PROCESS_GROUP, endProcessTrees, ownProcessTree, processGroupAlive, waitForProcessGroupExit } from "./tree";

const stubborn = 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000);';

async function until(done: () => Promise<boolean>): Promise<void> {
	while (!(await done())) await Bun.sleep(10);
}

function firstLine(stream: NodeJS.ReadableStream | null): Promise<string> {
	return new Promise((resolve) => stream?.once("data", (chunk) => resolve(String(chunk).trim())));
}

test.skipIf(process.platform === "win32")(
	"ending every owned tree at shutdown leaves no process behind",
	async () => {
		const child = spawnHidden(
			process.execPath,
			[
				"-e",
				`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(stubborn)}], { stdio: "inherit" });
process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
			],
			{ ...OWN_PROCESS_GROUP, stdio: "pipe" },
		);
		ownProcessTree(child);
		const grandchild = Number(await firstLine(child.stdout));
		await endProcessTrees(200);
		expect(child.signalCode).toBe("SIGKILL");
		expect(await waitForProcessGroupExit(child.pid ?? 0, 0)).toBe(true);
		expect(grandchild).toBeGreaterThan(0);
	},
	20_000,
);

test.skipIf(process.platform === "win32")(
	"a tree whose leader has exited is not signalled again, even while an escaped process holds its pipe",
	async () => {
		const child = spawnHidden("bash", ["-c", "set -m; sleep 30 & echo $!; exit 0"], {
			...OWN_PROCESS_GROUP,
			stdio: "pipe",
		});
		const tree = ownProcessTree(child);
		const escaped = Number(await firstLine(child.stdout));
		const signals = spyOn(process, "kill");
		try {
			await until(async () => child.exitCode !== null && !(await processGroupAlive(child.pid ?? 0)));
			await Bun.sleep(200);
			signals.mockClear();
			await endProcessTrees(200);
			expect(await tree.end(200)).toBe(true);
			expect(signals.mock.calls.filter(([pid]) => pid === -(child.pid ?? 0))).toEqual([]);
		} finally {
			signals.mockRestore();
			process.kill(escaped, "SIGKILL");
		}
	},
	20_000,
);

test.skipIf(process.platform !== "linux")(
	"a group that holds only an unreaped process is gone",
	async () => {
		const parent = spawnHidden("sh", ["-c", "setsid sh -c 'echo $$' & exec sleep 30"], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		try {
			const group = Number(await firstLine(parent.stdout));
			expect(await waitForProcessGroupExit(group, 5_000)).toBe(true);
			expect(() => process.kill(-group, 0)).not.toThrow();
		} finally {
			parent.kill("SIGKILL");
		}
	},
	20_000,
);
