import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.env.SIGNET_CORE_ASAN === "1")(
	"offline accessor init and close releases the process",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "accessor-exit-"));
		const script = `import { initDbAccessor, closeDbAccessor } from ${JSON.stringify(join(import.meta.dir, "accessor.ts"))}; initDbAccessor(${JSON.stringify(join(directory, "signet.db"))}, { agentsDir: ${JSON.stringify(directory)} }); await closeDbAccessor(); console.log("closed");`;
		const child = Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe", stderr: "pipe" });
		const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
		try {
			const [code, output, error] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(output, error).toContain("closed");
			expect(code, error).toBe(0);
		} finally {
			clearTimeout(timer);
			child.kill();
			rmSync(directory, { recursive: true, force: true });
		}
	},
	10000,
);
