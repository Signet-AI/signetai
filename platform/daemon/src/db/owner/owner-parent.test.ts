import { migrate } from "@signet/core-binding";
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("DB owner parent binding", () => {
	test("an owner whose expected parent is not its parent refuses to open the database", async () => {
		const directory = mkdtempSync(join(tmpdir(), "owner-parent-"));
		const dbPath = join(directory, "memory.db");
		migrate(dbPath, { networkFilesystem: false, now: new Date().toISOString() });
		const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
		const expectedParent = exited.pid;
		expect(expectedParent).toBeGreaterThan(0);
		expect(expectedParent).not.toBe(process.pid);
		const worker = spawn(process.execPath, [join(import.meta.dir, "db-owner-worker.ts")], {
			env: {
				...process.env,
				SIGNET_DB_OWNER_DB_PATH: dbPath,
				SIGNET_DB_OWNER_WORKER: "1",
				SIGNET_DB_OWNER_PARENT_PID: String(expectedParent),
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		worker.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		const exit = new Promise<number | null>((resolve) => worker.once("exit", (code) => resolve(code)));
		try {
			const code = await Promise.race([exit, Bun.sleep(30_000).then(() => "running" as const)]);
			expect(code).toBe(1);
			expect(stdout).not.toContain('"type":"ready"');
		} finally {
			if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
			await Promise.race([exit, Bun.sleep(10_000)]);
			rmSync(directory, { recursive: true, force: true });
		}
	}, 60_000);
});
