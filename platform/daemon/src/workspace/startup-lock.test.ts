import { afterEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistWorkspaceLayout, resolveWorkspaceLayout } from "@signet/core";
import { acquireWorkspaceStartupLock } from "./startup-lock";

const temporary = realpathSync.native(tmpdir());
const roots: string[] = [];
const children: { kill(signal: "SIGKILL"): void; readonly exited: Promise<number> }[] = [];

const source = (path: string): string => JSON.stringify(join(import.meta.dir, path));
const TAKER = `
import { join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { acquireSingleInstanceLock } from ${source("../../../../tests/support/legacy-startup-lock.ts")};
import { runWorkspaceLayoutStartup } from ${source("layout-startup.ts")};
import { acquireWorkspaceStartupLock } from ${source("startup-lock.ts")};
const [kind, root] = process.argv.slice(-2);
const takers = {
	current: () => acquireWorkspaceStartupLock(root),
	legacy: () => acquireSingleInstanceLock(join(resolveWorkspaceLayout(root).runtime, "daemon.lock")),
	upgrade: () => {
		const { layout, lock } = runWorkspaceLayoutStartup({ ...process.env, SIGNET_DAEMON_ENTRYPOINT: "1" }, [], 0);
		if (layout.status !== "upgraded") throw new Error(JSON.stringify(layout));
		return lock;
	},
};
const lock = takers[kind]();
console.log(lock === null ? "busy" : "held");
if (lock !== null) setInterval(() => lock, 1000);
`;

async function take(kind: "current" | "legacy" | "upgrade", root: string) {
	const child = Bun.spawn([process.execPath, "-e", TAKER, kind, root], {
		cwd: import.meta.dir,
		env: { ...process.env, SIGNET_PATH: root },
		stdout: "pipe",
		stderr: "pipe",
	});
	children.push(child);
	const { value } = await child.stdout.getReader().read();
	const answer = new TextDecoder().decode(value).trim();
	if (answer !== "held" && answer !== "busy") throw new Error(await new Response(child.stderr).text());
	return {
		answer,
		async crash() {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

function workspace(version: 1 | 2): string {
	const root = mkdtempSync(join(temporary, "signet-startup-lock-"));
	roots.push(root);
	if (version === 2) persistWorkspaceLayout(root, { version });
	const layout = resolveWorkspaceLayout(root);
	mkdirSync(join(layout.runtime, "logs"), { recursive: true });
	mkdirSync(layout.data, { recursive: true });
	writeFileSync(join(layout.runtime, "logs", "signet.log"), "kept");
	writeFileSync(join(layout.runtime, "daemon.lock"), "");
	writeFileSync(layout.database, "");
	writeFileSync(join(root, "agent.yaml"), "configVersion: 9\n");
	return root;
}

afterEach(async () => {
	for (const child of children.splice(0)) {
		child.kill("SIGKILL");
		await child.exited;
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("workspace startup lock", () => {
	for (const version of [1, 2] as const)
		for (const [holder, taker] of [
			["legacy", "current"],
			["current", "legacy"],
			["current", "current"],
		] as const)
			it(`${holder} keeps ${taker} out on layout v${version} until it crashes`, async () => {
				const root = workspace(version);
				const held = await take(holder, root);
				expect(held.answer).toBe("held");
				expect((await take(taker, root)).answer).toBe("busy");
				if (holder === "current") {
					const path = join(resolveWorkspaceLayout(root).runtime, "daemon.lock");
					renameSync(path, `${path}.moved`);
					writeFileSync(path, "replacement");
					expect((await take(taker, root)).answer).toBe("busy");
				}
				await held.crash();
				expect((await take(taker, root)).answer).toBe("held");
			}, 60_000);

	it("moves a populated v1 workspace while held, then keeps old and new daemons out until it crashes", async () => {
		const root = workspace(1);
		const held = await take("upgrade", root);
		expect(held.answer).toBe("held");
		expect(resolveWorkspaceLayout(root).version).toBe(2);
		expect(existsSync(join(root, ".daemon"))).toBe(false);
		expect(readFileSync(join(root, "runtime", "logs", "signet.log"), "utf8")).toBe("kept");
		expect((await take("legacy", root)).answer).toBe("busy");
		expect((await take("current", root)).answer).toBe("busy");
		await held.crash();
		expect((await take("legacy", root)).answer).toBe("held");
	}, 60_000);

	it("ignores what a leftover lock file says", () => {
		const root = workspace(2);
		const path = join(root, "runtime", "daemon.lock");
		for (const content of [`${process.ppid}\n0\n`, `${process.ppid}\n0\nsignet-kernel-lock-v1\n`, "garbage"]) {
			writeFileSync(path, content);
			const lock = acquireWorkspaceStartupLock(root);
			expect(lock).not.toBeNull();
			lock?.release();
			expect(readFileSync(path, "utf8")).toBe(content);
		}
	});

	it("looks for a holder without creating anything", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-startup-lock-"));
		roots.push(root);
		for (const path of [root, join(root, "missing")]) acquireWorkspaceStartupLock(path, false)?.release();
		expect(existsSync(join(root, ".daemon"))).toBe(false);
		expect(existsSync(join(root, "missing"))).toBe(false);
	});

	it("takes a runtime directory once when both layouts reach it", () => {
		const root = workspace(2);
		symlinkSync(join(root, "runtime"), join(root, ".daemon"), "junction");
		const lock = acquireWorkspaceStartupLock(root);
		expect(lock).not.toBeNull();
		lock?.release();
	});

	it("reports a path that cannot be locked as that, not as a holder", () => {
		const root = workspace(2);
		const runtime = join(root, "runtime");
		rmSync(runtime, { recursive: true });
		writeFileSync(runtime, "not a directory");
		expect(() => acquireWorkspaceStartupLock(root)).toThrow(
			expect.objectContaining({
				code: "WORKSPACE_LOCK_UNAVAILABLE",
				message: expect.stringContaining(`Signet cannot lock this workspace: ${runtime}`),
			}),
		);
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("locks through a read-only lock file", () => {
		const root = workspace(2);
		const path = join(root, "runtime", "daemon.lock");
		chmodSync(path, 0o400);
		const lock = acquireWorkspaceStartupLock(root);
		expect(lock).not.toBeNull();
		lock?.release();
		chmodSync(path, 0);
		expect(() => acquireWorkspaceStartupLock(root)).toThrow("Permission denied");
	});
});
