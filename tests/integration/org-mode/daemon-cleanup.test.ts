import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { buildHermeticEnvironment } from "../../../scripts/run-hermetic-tests";
import { repo, terminateOwnedGroup } from "./daemon";
import { record, until } from "./http";

async function groupExists(pid: number): Promise<boolean> {
	const proc = Bun.spawn(["ps", "-eo", "pgid="], { stdout: "pipe" });
	const output = await new Response(proc.stdout).text();
	assert.equal(await proc.exited, 0);
	return output.split("\n").some((line) => Number(line.trim()) === pid);
}

test("runner exit reaps its detached fixture daemon and DB owner", async () => {
	const root = await mkdtemp(join(tmpdir(), "signet-daemon-exit-"));
	let pid: number | undefined;
	let fixtureRoot: string | undefined;
	try {
		const source = `const {OrgDaemon}=await import(${JSON.stringify(join(repo, "tests/integration/org-mode/daemon.ts"))}); const daemon=await OrgDaemon.create(); console.log(JSON.stringify({pid:daemon.child.pid,root:daemon.root})); process.exit(0);`;
		const child = Bun.spawn([process.execPath, "-e", source], {
			cwd: repo,
			env: buildHermeticEnvironment({ PATH: process.env.PATH, LANG: "C.UTF-8" }, root),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [output, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
		assert.equal(await child.exited, 0, error);
		const value = record(JSON.parse(output.trim()));
		assert(typeof value.pid === "number" && value.pid > 0);
		assert(typeof value.root === "string");
		const childPid = value.pid;
		pid = childPid;
		fixtureRoot = value.root;
		await until(async () => !(await groupExists(childPid)), "runner-exit process group cleanup", 5_000);
	} finally {
		try {
			if (pid !== undefined && (await groupExists(pid))) await terminateOwnedGroup(pid);
		} finally {
			if (fixtureRoot !== undefined) await rm(fixtureRoot, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		}
	}
}, 120_000);
