import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
