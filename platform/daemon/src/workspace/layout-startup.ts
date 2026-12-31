import { existsSync, realpathSync, renameSync } from "node:fs";
import { basename, resolve } from "node:path";
import { WORKSPACE_LAYOUT_V2, preflightWorkspace, resolveWorkspacePath, resolveWorkspaceLayout } from "@signet/core";
import type { StartupLock } from "@signet/core-binding";
import { isDaemonStartCheck } from "../runtime/shutdown/start-check";
import {
	type WorkspaceLayoutUpgradeResult,
	readWorkspaceLayoutUpgradeRecord,
	upgradeWorkspaceLayout,
} from "./layout-upgrade";
import { acquireWorkspaceStartupLock } from "./startup-lock";

export type WorkspaceLayoutStartup =
	| WorkspaceLayoutUpgradeResult
	| { readonly status: "failed"; readonly reason: string }
	| { readonly status: "not-daemon" };

function isDaemonProcess(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
	if (isDaemonStartCheck(env)) return false;
	if (env.SIGNET_DAEMON_ENTRYPOINT === "1") return true;
	const script = argv[1];
	if (!script) return false;
	try {
		return /^daemon\.[cm]?[jt]s$/.test(basename(realpathSync(script)));
	} catch {
		return false;
	}
}

const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 100;

export function waitUntilClosed(
	path: string,
	deadline: number,
	rename = (from: string, to: string): void => renameSync(from, to),
): void {
	for (;;) {
		try {
			rename(path, path);
			return;
		} catch (error) {
			const open = error instanceof Error && "code" in error && error.code === "EBUSY";
			if (!open || Date.now() >= deadline) return;
			Bun.sleepSync(LOCK_RETRY_MS);
		}
	}
}

export function runWorkspaceLayoutStartup(
	env: NodeJS.ProcessEnv = process.env,
	argv: readonly string[] = process.argv,
	lockWaitMs = LOCK_WAIT_MS,
): { readonly layout: WorkspaceLayoutStartup; readonly lock: StartupLock | null } {
	const unlocked = (layout: WorkspaceLayoutStartup) => ({ layout, lock: null });
	if (!isDaemonProcess(env, argv)) return unlocked({ status: "not-daemon" });
	let lock: StartupLock | null = null;
	try {
		const workspace = preflightWorkspace({ env });
		const root = resolve(resolveWorkspacePath().path);
		if (resolve(workspace.path) !== root)
			return unlocked({ status: "skipped", reason: "workspace selection is ambiguous at startup" });
		const upgradeRecord = existsSync(root) ? readWorkspaceLayoutUpgradeRecord(root) : null;
		const interrupted = upgradeRecord?.state === "in-progress";
		if (!interrupted && (workspace.status === "missing" || workspace.status === "incomplete"))
			return unlocked({ status: "skipped", reason: `workspace is ${workspace.status}` });
		if (
			!interrupted &&
			upgradeRecord === null &&
			existsSync(root) &&
			resolveWorkspaceLayout(root).version === WORKSPACE_LAYOUT_V2
		)
			return unlocked({ status: "current" });
		const deadline = Date.now() + lockWaitMs;
		for (;;) {
			lock = acquireWorkspaceStartupLock(root);
			if (lock !== null) {
				if (process.platform === "win32")
					waitUntilClosed(resolveWorkspaceLayout(root).database, Date.now() + lockWaitMs);
				return { layout: upgradeWorkspaceLayout(root), lock };
			}
			if (Date.now() >= deadline)
				return unlocked({ status: "skipped", reason: "another daemon holds the workspace lock" });
			Bun.sleepSync(LOCK_RETRY_MS);
		}
	} catch (error) {
		lock?.release();
		return unlocked({ status: "failed", reason: error instanceof Error ? error.message : String(error) });
	}
}
export const { layout: workspaceLayoutStartup, lock: workspaceStartupLock } = runWorkspaceLayoutStartup();
