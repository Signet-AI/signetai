import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("bundled connector utilities import without a workspace storage addon", async () => {
	const directory = await mkdtemp(join(tmpdir(), "connector-package-"));
	try {
		const build = await Bun.build({
			entrypoints: [resolve(import.meta.dir, "./src/index.ts")],
			outdir: directory,
			naming: "index.mjs",
			target: "node",
			external: ["better-sqlite3", "@napi-rs/keyring"],
		});
		expect(build.success).toBe(true);
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const {isJsonObject, BaseConnector} = await import(${JSON.stringify(join(directory, "index.mjs"))}); if (!isJsonObject({}) || typeof BaseConnector !== "function") process.exit(1);`,
			],
			{
				cwd: directory,
				env: { ...process.env, SIGNET_CORE_NATIVE_MODULE_PATH: join(directory, "missing.node") },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const error = await new Response(child.stderr).text();
		expect(error).toBe("");
		expect(await child.exited).toBe(0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
