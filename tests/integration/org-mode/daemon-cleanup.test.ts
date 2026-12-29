import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { buildHermeticEnvironment } from "../../../scripts/run-hermetic-tests";
import { leaderStart, repo, terminateOwnedGroup, watchGroup } from "./daemon";
import { record, until } from "./http";
import { reservePort } from "../../support/reserve-port";

test("a reserved port is outside the range the system gives to other processes", async () => {
	for (let attempt = 0; attempt < 20; attempt++) assert((await reservePort()) < 32_768);
});

async function groupExists(pid: number): Promise<boolean> {
	const proc = Bun.spawn(["ps", "-eo", "pgid="], { stdout: "pipe" });
	const output = await new Response(proc.stdout).text();
	assert.equal(await proc.exited, 0);
	return output.split("\n").some((line) => Number(line.trim()) === pid);
}

async function reported(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	for (let line = /\{"pid".*\n/.exec(text); line === null; line = /\{"pid".*\n/.exec(text)) {
		const { value, done } = await reader.read();
		if (done) throw new Error(`fixture did not report its daemon: ${text}`);
		text += decoder.decode(value, { stream: true });
	}
	reader.releaseLock();
	return /\{"pid".*/.exec(text)?.[0] ?? "";
}

const fixture = `const {OrgDaemon}=await import(${JSON.stringify(join(repo, "tests/integration/org-mode/daemon.ts"))});`;
const created =
	"const daemon=await OrgDaemon.create(); console.log(JSON.stringify({pid:daemon.child.pid,root:daemon.root}));";

for (const [ending, args] of [
	["exits through process.exit", ["-e", `${fixture} ${created} process.exit(0);`]],
	["is killed with SIGKILL", ["-e", `${fixture} ${created} await new Promise(() => {});`]],
	["is a bun test run that ends without disposing", ["test", "./undisposed.test.ts"]],
] as const)
	test(`a runner that ${ending} reaps its detached fixture daemon and DB owner`, async () => {
		const root = await mkdtemp(join(tmpdir(), "signet-daemon-exit-"));
		let pid: number | undefined;
		let fixtureRoot: string | undefined;
		try {
			await writeFile(
				join(root, "undisposed.test.ts"),
				`import { test } from "bun:test";\n${fixture}\ntest("leaves its daemon", async () => { ${created} }, 120_000);\n`,
			);
			const child = Bun.spawn([process.execPath, ...args], {
				cwd: root,
				env: buildHermeticEnvironment({ PATH: process.env.PATH, LANG: "C.UTF-8" }, root),
				stdout: "pipe",
				stderr: "pipe",
			});
			const value = record(JSON.parse(await reported(child.stdout)));
			assert(typeof value.pid === "number" && value.pid > 0);
			assert(typeof value.root === "string");
			const childPid = value.pid;
			pid = childPid;
			fixtureRoot = value.root;
			if (ending === "is killed with SIGKILL") child.kill("SIGKILL");
			await child.exited;
			await until(async () => !(await groupExists(childPid)), "runner-exit process group cleanup", 15_000);
		} finally {
			try {
				if (pid !== undefined && (await groupExists(pid))) await terminateOwnedGroup(pid);
			} finally {
				if (fixtureRoot !== undefined) await rm(fixtureRoot, { recursive: true, force: true });
				await rm(root, { recursive: true, force: true });
			}
		}
	}, 120_000);

async function watched(target: number, started: string, runnerAlive: boolean): Promise<void> {
	const runner = Bun.spawn(["sleep", "60"]);
	try {
		const watchdog = watchGroup(target, runner.pid, started);
		const exited = new Promise<void>((done) => watchdog.once("exit", () => done()));
		if (!runnerAlive) runner.kill();
		await Promise.race([
			exited,
			Bun.sleep(15_000).then(() => {
				watchdog.kill("SIGKILL");
				throw new Error("watchdog did not exit");
			}),
		]);
	} finally {
		runner.kill();
	}
}

test("the watchdog never signals a process group whose leader is not the one it watched", async () => {
	const target = Bun.spawn(["setsid", "sleep", "60"]);
	try {
		await until(async () => await groupExists(target.pid), "target process group", 5_000);
		await watched(target.pid, "Thu Jan  1 00:00:00 1970", false);
		assert.equal(await groupExists(target.pid), true);
	} finally {
		if (await groupExists(target.pid)) await terminateOwnedGroup(target.pid);
	}
}, 30_000);

test("the watchdog exits once its process group is gone", async () => {
	const target = Bun.spawn(["setsid", "sleep", "60"]);
	await until(async () => await groupExists(target.pid), "target process group", 5_000);
	const started = leaderStart(target.pid);
	assert.notEqual(started, "");
	const gone = (async () => {
		await Bun.sleep(500);
		await terminateOwnedGroup(target.pid);
	})();
	await watched(target.pid, started, true);
	await gone;
}, 30_000);
