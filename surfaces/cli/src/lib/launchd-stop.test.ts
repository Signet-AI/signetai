import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launchdDaemonLabel, launchdDaemonLegacyPlistPath, launchdDaemonPlistPath } from "@signet/core";
import { type FakeLaunchctl, installFakeLaunchctl } from "../../../../tests/support/fake-launchctl";
import { reserveClosedPort } from "../../../../tests/support/reserve-port";
import { type DaemonStopOutcome, stopDaemon } from "./runtime";

describe("macOS daemon stop", () => {
	let home: string;
	let workspace: string;
	let current: string;
	let legacy: string;
	let launchctl: FakeLaunchctl | undefined;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "signet-launchd-stop-"));
		workspace = join(home, "Work & Notes");
		current = launchdDaemonPlistPath(workspace, home);
		legacy = launchdDaemonLegacyPlistPath(home);
		mkdirSync(dirname(current), { recursive: true });
		mkdirSync(join(workspace, ".daemon"), { recursive: true });
	});

	afterEach(() => {
		launchctl?.restore();
		launchctl = undefined;
		rmSync(home, { recursive: true, force: true });
	});

	const plist = (path: string): string =>
		`<plist><dict><key>SIGNET_PATH</key>\n<string>${path.replaceAll("&", "&amp;")}</string></dict></plist>`;
	const stop = async (exits: { readonly current: number; readonly legacy?: number }): Promise<DaemonStopOutcome> => {
		launchctl = installFakeLaunchctl(home, exits);
		const url = `http://127.0.0.1:${await reserveClosedPort()}`;
		return stopDaemon(workspace, { url, named: false }, { platform: "darwin", home });
	};

	for (const status of [0, 36, 3, 113, 125]) {
		it(`removes this workspace's login item when bootout exits ${status} (#2382)`, async () => {
			writeFileSync(current, plist(workspace));
			expect(await stop({ current: status })).toEqual({ status: "stopped", loginItemRemoved: true });
			expect(existsSync(current)).toBe(false);
			expect(launchctl?.calls()).toEqual([expect.stringMatching(`^bootout gui/.*/${launchdDaemonLabel(workspace)}$`)]);
		});
	}

	for (const status of [0, 3, 113]) {
		it(`removes this workspace's old global login item when its bootout exits ${status} (#2637)`, async () => {
			writeFileSync(legacy, plist(workspace));
			const outcome = await stop({ current: 113, legacy: status });
			expect(existsSync(legacy)).toBe(false);
			expect(outcome).toEqual({ status: "stopped", loginItemRemoved: true });
		});
	}

	for (const [owner, content] of [
		["belongs to another workspace", plist("/Users/other/.agents")],
		["has no known owner", "<plist></plist>"],
	] as const) {
		it(`keeps an old global login item that ${owner} (#2637)`, async () => {
			writeFileSync(legacy, content);
			expect(await stop({ current: 113 })).toEqual({ status: "already-stopped" });
			expect(readFileSync(legacy, "utf8")).toBe(content);
			expect(launchctl?.calls().filter((call) => call.endsWith("/ai.signet.daemon"))).toEqual([]);
		});
	}

	it("never touches login items when no daemon answers at a named target", async () => {
		launchctl = installFakeLaunchctl(home, { current: 0, legacy: 0 });
		const target = { url: `http://127.0.0.1:${await reserveClosedPort()}`, named: true };
		const mac = { platform: "darwin", home } as const;
		for (const item of [legacy, current]) writeFileSync(item, plist(workspace));
		expect(await stopDaemon(workspace, target, mac)).toEqual({
			status: "already-stopped",
			unansweredUrl: target.url,
		});
		expect([legacy, current].filter(existsSync)).toEqual([legacy, current]);
		expect(launchctl.calls()).toEqual([]);
	});

	it("says that the job is unloaded when only its login item cannot be removed", async () => {
		mkdirSync(current);
		expect(await stop({ current: 0 })).toMatchObject({
			status: "failed",
			reason: expect.stringMatching(/is unloaded, but its login item .* starts it again at the next login/),
		});
	});

	it("fails and keeps the login item and PID file when launchd refuses to unload the job", async () => {
		const pidFile = join(workspace, ".daemon", "pid");
		writeFileSync(current, plist(workspace));
		writeFileSync(pidFile, "1");
		expect(await stop({ current: 5 })).toMatchObject({
			status: "failed",
			reason: expect.stringContaining("Boot-out failed: 5"),
		});
		expect(existsSync(current)).toBe(true);
		expect(existsSync(pidFile)).toBe(true);
	});
});
