import "../../../../tests/support/connector-safety.js";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "../../../..");

test("daemon-backed commands exit 5 when the daemon is unavailable", async () => {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 404 }) });
	const origin = server.url.origin;
	server.stop(true);
	const home = mkdtempSync(join(tmpdir(), "signet-daemon-unavailable-"));
	try {
		for (const args of [
			["remember", "a memory that must not be lost"],
			["remember", "a memory that must not be lost", "--json"],
			["knowledge", "entities"],
			["ontology", "proposals"],
			["api-key", "list"],
			["sources", "list", "--json"],
			["sources", "imports", "list", "--agent", "default"],
			["sources", "imports", "status", "abc", "--agent", "default"],
			["sources", "imports", "status", "abc", "--agent", "default", "--watch"],
			["sources", "imports", "upload", "job", "file", "package.json", "--agent", "default"],
			["sources", "import", "package.json", "--kind", "transcripts", "--schema", "signet", "--agent", "default"],
			["sources", "snapshot", "export", "abc"],
			["sources", "snapshot", "import", "abc", "package.json"],
		]) {
			const child = Bun.spawn([process.execPath, join(repo, "surfaces/cli/src/cli.ts"), ...args], {
				cwd: repo,
				env: { ...process.env, HOME: home, SIGNET_DAEMON_URL: origin, SIGNET_TELEMETRY_OPTOUT: "1", NO_COLOR: "1" },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
			expect(code, `${args.join(" ")}: ${err}`).toBe(5);
			expect(err).toContain("Daemon is not running");
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}, 120_000);
