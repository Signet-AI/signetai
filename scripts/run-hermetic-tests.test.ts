import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHermeticEnvironment, unsupportedBun } from "./run-hermetic-tests";

test("the hermetic environment moves home but keeps the Rust toolchain installation", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-hermetic-env-"));
	try {
		const env = buildHermeticEnvironment({ HOME: "/users/someone", PATH: "/bin" }, root);
		expect(env.HOME).toBe(join(root, "home"));
		expect(env.RUSTUP_HOME).toBe(join("/users/someone", ".rustup"));
		expect(env.CARGO_HOME).toBe(join("/users/someone", ".cargo"));
		const pinned = buildHermeticEnvironment(
			{ HOME: "/users/someone", RUSTUP_HOME: "/opt/rustup", CARGO_HOME: "/opt/cargo" },
			root,
		);
		expect(pinned.RUSTUP_HOME).toBe("/opt/rustup");
		expect(pinned.CARGO_HOME).toBe("/opt/cargo");
		const rustc = spawnSync("rustc", ["--print", "sysroot"], {
			env: buildHermeticEnvironment(process.env, root),
			encoding: "utf8",
		});
		expect(rustc.error).toBeUndefined();
		expect(rustc.stderr).toBe("");
		expect(rustc.status).toBe(0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the hermetic runner refuses a Bun older than the packageManager pin", () => {
	const older = unsupportedBun("1.3.8", "/home/someone/node_modules/.bin/bun", "bun@1.4.2");
	expect(older).toContain("Bun 1.4.2");
	expect(older).toContain("/home/someone/node_modules/.bin/bun is Bun 1.3.8");
	expect(unsupportedBun("1.4.2", "/usr/bin/bun", "bun@1.4.2")).toBeNull();
	expect(unsupportedBun("1.5.0", "/usr/bin/bun", "bun@1.4.2")).toBeNull();
	expect(unsupportedBun("1.4.2", "/usr/bin/bun", "npm@10.0.0")).toContain("packageManager");
});

test("the hermetic runner reaps a test's child that outlives it and ignores SIGTERM", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-hermetic-reap-"));
	const probe = join(root, "leaves-a-child.test.ts");
	const pidFile = join(root, "child.pid");
	writeFileSync(
		probe,
		`import { test } from "bun:test";
import { writeFileSync } from "node:fs";
test("leaves a child behind", () => {
	const child = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: ["ignore", "ignore", "ignore"] });
	writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
	child.unref();
});
`,
	);
	let pid = 0;
	try {
		const result = spawnSync(process.execPath, ["scripts/run-hermetic-tests.ts", probe], {
			cwd: join(import.meta.dir, ".."),
			encoding: "utf8",
		});
		expect(result.status).toBe(0);
		pid = Number(readFileSync(pidFile, "utf8"));
		expect(pid).toBeGreaterThan(0);
		for (let wait = 0; wait < 40 && alive(pid); wait++) await Bun.sleep(50);
		expect(alive(pid)).toBe(false);
	} finally {
		if (pid > 0 && alive(pid)) process.kill(pid, "SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && Reflect.get(error, "code") === "ESRCH") return false;
		throw error;
	}
}
