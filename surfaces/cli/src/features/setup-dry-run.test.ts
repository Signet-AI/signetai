import "../../../../tests/support/connector-safety.js";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "../../../..");

test.each([
	["", {}],
	[" with a daemon URL configured", { SIGNET_DAEMON_URL: "http://127.0.0.1:1" }],
])(
	"flag-based setup --dry-run prints only the plan and writes nothing%s",
	async (_name, configured) => {
		const home = mkdtempSync(join(tmpdir(), "signet-setup-dry-home-"));
		const target = mkdtempSync(join(tmpdir(), "signet-setup-dry-target-"));
		try {
			const child = Bun.spawn(
				[
					process.execPath,
					join(repo, "surfaces/cli/src/cli.ts"),
					"setup",
					"--path",
					target,
					"--non-interactive",
					"--dry-run",
					"--embedding-provider",
					"none",
					"--extraction-provider",
					"none",
				],
				{
					cwd: repo,
					env: { PATH: process.env.PATH ?? "", HOME: home, SIGNET_TELEMETRY_OPTOUT: "1", NO_COLOR: "1", ...configured },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [out, err, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(code, err).toBe(0);
			expect(JSON.parse(out)).toMatchObject({ embeddingProvider: "none", extractionProvider: "none" });
			expect(existsSync(join(target, ".git"))).toBe(false);
			expect(readdirSync(target)).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
			rmSync(target, { recursive: true, force: true });
		}
	},
	120_000,
);
