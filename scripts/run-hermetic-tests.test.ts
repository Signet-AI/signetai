import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import packageJson from "../package.json";
import { linuxKeyringAvailability } from "../platform/core/src/secrets-keyring-child";
import { buildHermeticEnvironment, discoverTests, shardTests, unsupportedBun } from "./run-hermetic-tests";

const RUNNER = join(import.meta.dir, "run-hermetic-tests.ts");

function withTests(files: Readonly<Record<string, string>>, run: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "signet-hermetic-files-"));
	try {
		for (const [name, source] of Object.entries(files)) writeFileSync(join(root, name), source);
		run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function runner(...args: readonly string[]) {
	return spawnSync(process.execPath, [RUNNER, ...args], { encoding: "utf8" });
}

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

test("the hermetic environment never downloads embedding or reranker models", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-hermetic-models-"));
	try {
		const env = buildHermeticEnvironment({ SIGNET_EMBEDDING_REMOTE_HOST: "https://huggingface.co" }, root);
		expect(env.SIGNET_EMBEDDING_REMOTE_HOST).toBe("http://127.0.0.1:1");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the hermetic environment cannot reach the desktop keyring", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-hermetic-keyring-"));
	try {
		const env = buildHermeticEnvironment({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, root);
		expect(linuxKeyringAvailability("linux", env, () => true)).toMatchObject({ backend: "absent" });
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

test("each test file gets fresh modules after another file mocks a dependency", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-hermetic-modules-"));
	try {
		writeFileSync(join(root, "registry.ts"), "export const names: string[] = [];\n");
		writeFileSync(join(root, "dep.ts"), 'export const value = (): string => "real";\n');
		writeFileSync(
			join(root, "side.ts"),
			[
				'import { names } from "./registry";',
				'import { value } from "./dep";',
				'if (names.includes("side")) throw new Error("side evaluated twice");',
				'names.push("side");',
				"export const read = (): string => value();",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(root, "a.test.ts"),
			[
				'import { expect, mock, test } from "bun:test";',
				'import * as real from "./dep";',
				'import { read } from "./side";',
				'test("mocks", () => {',
				"\tconst original = { ...real };",
				'\tmock.module("./dep", () => ({ value: () => "mock" }));',
				'\texpect(read()).toBe("mock");',
				'\tmock.module("./dep", () => original);',
				"});",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(root, "b.test.ts"),
			[
				'import { expect, test } from "bun:test";',
				'test("imports", async () => {',
				'\tconst { read } = await import("./side");',
				'\texpect(read()).toBe("real");',
				"});",
				"",
			].join("\n"),
		);
		const result = spawnSync(
			process.execPath,
			[join(import.meta.dir, "run-hermetic-tests.ts"), join(root, "a.test.ts"), join(root, "b.test.ts")],
			{ encoding: "utf8" },
		);
		expect(result.stderr).toContain(" 2 pass");
		expect(result.status).toBe(0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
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

test("the shards of the workspace suite run every test file exactly once", () => {
	const roots = packageJson.scripts["test:suite"].split(" ").filter((part) => part.startsWith("./"));
	const files = discoverTests(roots);
	expect(files.length).toBeGreaterThan(900);
	expect(files.some((file) => file.includes("node_modules"))).toBe(false);
	const shards = Array.from({ length: 10 }, (_, index) => shardTests(files, `${index + 1}/10`));
	expect(shards.flat().sort()).toEqual([...files]);
	for (const invalid of ["0/10", "11/10", "1", "a/b"])
		expect(() => shardTests(files, invalid)).toThrow("Invalid shard");
});

test("shards balance recorded time instead of file count", () => {
	const cost = new Map([
		["slow", 9],
		["b", 3],
		["c", 3],
		["d", 3],
	]);
	const of = (shard: string) => shardTests([...cost.keys()], shard, (file) => cost.get(file) ?? 0);
	expect(of("1/2")).toEqual(["slow"]);
	expect(of("2/2")).toEqual(["b", "c", "d"]);
});

test("a path that matches no test file fails instead of being skipped", () => {
	expect(() => discoverTests(["scripts/run-hermetic-tests.test.ts", "scripts/no-such-file.test.ts"])).toThrow(
		"No test files match scripts/no-such-file.test.ts",
	);
});

test("directories yield the files Bun would run", () => {
	const names = [
		"a.test.ts",
		"b_spec.js",
		"C.TEST.tsx",
		".d.test.mjs",
		"f.test.TS",
		"helper.ts",
		"test.ts",
		"g.test.d.ts",
		"h.test.snap",
	];
	withTests(Object.fromEntries(names.map((name) => [name, ""])), (root) => {
		for (const directory of ["node_modules", ".hidden", "nested"]) {
			mkdirSync(join(root, directory));
			writeFileSync(join(root, directory, "e.test.ts"), "");
		}
		expect(discoverTests(["."], root)).toEqual([
			".d.test.mjs",
			"C.TEST.tsx",
			"a.test.ts",
			"b_spec.js",
			"f.test.TS",
			"nested/e.test.ts",
		]);
	});
});

test("test files run in separate processes with separate homes", () => {
	const source = (name: string) => `import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
test("${name}", () => {
	expect(Reflect.get(globalThis, "leaked")).toBeUndefined();
	expect(process.env.LEAKED).toBeUndefined();
	expect(existsSync(join(homedir(), "leaked"))).toBe(false);
	Reflect.set(globalThis, "leaked", true);
	process.env.LEAKED = "1";
	writeFileSync(join(homedir(), "leaked"), "");
});
`;
	withTests({ "a.test.ts": source("a"), "b.test.ts": source("b") }, (root) => {
		const result = runner("--jobs=1", root);
		expect(result.stderr).toContain(" 2 pass");
		expect(result.status, result.stdout).toBe(0);
	});
});

test("one failing or crashing file fails the run and leaves the others running", () => {
	const pass = 'import { test } from "bun:test";\ntest("passes", () => {});\n';
	withTests(
		{
			"crash.test.ts": "process.kill(process.pid, 'SIGKILL');\n",
			"early-exit.test.ts": "console.log('Ran 1 test across 1 file. [1.00ms]');\nprocess.exit(0);\n",
			"fail.test.ts": 'import { test } from "bun:test";\ntest("fails", () => { throw new Error("broken"); });\n',
			"pass.test.ts": pass,
		},
		(root) => {
			const result = runner("--jobs=2", root);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Ran 4 of 4 test files, 3 failed");
			for (const file of ["crash", "early-exit", "fail"]) expect(result.stderr).toMatch(new RegExp(`FAILED .*${file}`));
			expect(result.stderr).not.toMatch(/FAILED .*pass\.test/);
			expect(result.stdout).toContain("broken");
			expect(runner(join(root, "early-exit.test.ts")).status).toBe(1);
		},
	);
});

test("a name pattern may match tests in only some files, but not in none", () => {
	const named = (name: string) => `import { test } from "bun:test";\ntest("${name}", () => {});\n`;
	withTests({ "a.test.ts": named("apples"), "b.test.ts": named("pears") }, (root) => {
		const some = runner("-t", "apples", root);
		expect(some.stderr).toContain(" 1 pass");
		expect(some.status, some.stdout).toBe(0);
		expect(runner("-t", "plums", root).status).toBe(1);
	});
});

test.skipIf(process.platform === "win32")(
	"an interrupted run stops its test and fails",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-hermetic-stop-"));
		try {
			const file = join(root, "a.test.ts");
			writeFileSync(
				file,
				`import { test } from "bun:test";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => process.exit(0));
test("waits", async () => {
	writeFileSync(${JSON.stringify(join(root, "started"))}, "");
	await Bun.sleep(60_000);
}, 70_000);
`,
			);
			const child = spawn(process.execPath, [RUNNER, file], { stdio: "ignore" });
			const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
			while (!existsSync(join(root, "started"))) await Bun.sleep(20);
			child.kill("SIGINT");
			expect(await exited).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	20_000,
);

test.skipIf(process.platform === "win32")("a child process that outlives its test file is killed", () => {
	const source = `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
test("leaves a child", () => {
	const child = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	writeFileSync(join(import.meta.dir, "child.pid"), String(child.pid));
	child.unref();
});
`;
	withTests({ "child.test.ts": source }, (root) => {
		expect(runner(join(root, "child.test.ts")).status).toBe(0);
		const pid = Number(readFileSync(join(root, "child.pid"), "utf8"));
		expect(pid).toBeGreaterThan(0);
		const running = () => {
			try {
				return process.kill(pid, 0);
			} catch {
				return false;
			}
		};
		for (let attempt = 0; attempt < 200 && running(); attempt++) Bun.sleepSync(10);
		expect(() => process.kill(pid, 0)).toThrow("ESRCH");
	});
});

test("measured seconds are written for every file", () => {
	const pass = 'import { test } from "bun:test";\ntest("passes", () => {});\n';
	withTests({ "a.test.ts": pass, "b.test.ts": pass }, (root) => {
		const out = join(root, "timings.json");
		expect(runner(`--timings-out=${out}`, root).status).toBe(0);
		expect(existsSync(out)).toBe(true);
		expect(Object.keys(JSON.parse(readFileSync(out, "utf8")))).toHaveLength(2);
	});
});
