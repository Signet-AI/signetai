import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("the hermetic environment never downloads embedding or reranker models", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-hermetic-models-"));
	try {
		const env = buildHermeticEnvironment({ SIGNET_EMBEDDING_REMOTE_HOST: "https://huggingface.co" }, root);
		expect(env.SIGNET_EMBEDDING_REMOTE_HOST).toBe("http://127.0.0.1:1");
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
