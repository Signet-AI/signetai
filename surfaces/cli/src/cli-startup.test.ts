import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("offline export does not load an interactive prompt runtime", async () => {
	const home = await mkdtemp(join(tmpdir(), "cli-startup-"));
	const script = `
		Bun.plugin({name: "unavailable-prompt-runtime", setup(builder) {
			builder.onLoad({filter: /@inquirer\\/prompts\\/dist\\/(?:esm|commonjs)\\/index\\.js$/}, () => {
				throw new Error("interactive-prompt-runtime-loaded");
			});
		}});
		process.execArgv.length = 0;
		process.argv = [process.execPath, "signet", "export", "bundle", "--local", "--json"];
		await import(${JSON.stringify(new URL("./cli.ts", import.meta.url).pathname)});
	`;
	try {
		const child = Bun.spawn([process.execPath, "-e", script], {
			cwd: new URL("../", import.meta.url).pathname,
			env: {
				...process.env,
				HOME: home,
				SIGNET_PATH: join(home, "workspace"),
				SIGNET_DAEMON_URL: "http://127.0.0.1:9",
				SIGNET_TELEMETRY_OPTOUT: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(stdout + stderr).not.toContain("interactive-prompt-runtime-loaded");
		expect(code).toBe(1);
		expect(stderr).toContain("No memory database found");
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
