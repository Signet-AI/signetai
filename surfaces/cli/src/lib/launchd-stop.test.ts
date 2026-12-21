import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launchdDaemonLabel, launchdDaemonPlistPath } from "@signet/core";
import { stopLaunchdDaemon } from "./runtime";

describe("macOS daemon stop (#2382)", () => {
	it("boots the job out and removes its login item so it stays stopped across login", () => {
		const home = mkdtempSync(join(tmpdir(), "signet-launchd-stop-"));
		const workspace = join(home, ".agents");
		const plist = launchdDaemonPlistPath(workspace, home);
		mkdirSync(dirname(plist), { recursive: true });
		writeFileSync(plist, "<plist><dict><key>RunAtLoad</key><true/></dict></plist>");
		const calls: (readonly string[])[] = [];
		try {
			stopLaunchdDaemon(
				workspace,
				(args) => {
					calls.push(args);
					return { status: 0, signal: null };
				},
				home,
			);
			expect(calls.some((args) => args.join(" ").includes(launchdDaemonLabel(workspace)))).toBe(true);
			expect(existsSync(plist)).toBe(false);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
