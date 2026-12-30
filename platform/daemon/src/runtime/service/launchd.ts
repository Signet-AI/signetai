import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { normalize } from "node:path";
import {
	execFileHidden,
	LAUNCHD_DAEMON_LABEL,
	launchdDaemonLabel,
	launchdDaemonLegacyPlistPath,
	launchdDaemonPlistPath,
} from "@signet/core";

const BOOTOUT_ACCEPTED: ReadonlySet<number | null> = new Set([0, 36]);
const BOOTOUT_NOT_LOADED: ReadonlySet<number | null> = new Set([3, 113, 125]);
const BOOTOUT_TIMEOUT_MS = 30_000;

export interface LaunchdItem {
	readonly label: string;
	readonly plistPath: string;
}

export type LaunchdRemoval =
	| { readonly status: "removed" }
	| { readonly status: "absent" }
	| { readonly status: "refused"; readonly reason: string };

export interface LegacyLaunchdItem {
	readonly action: "none" | "migrate" | "preserve";
	readonly item: LaunchdItem;
	readonly workspace: string | null;
}

interface BootoutResult {
	readonly status: number | null;
	readonly detail: string;
}

export function launchdDomain(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	return uid === null ? "gui/user" : `gui/${uid}`;
}

export function launchdServiceTarget(label: string): string {
	return `${launchdDomain()}/${label}`;
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function decodePlistValue(value: string): string {
	return value
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&amp;", "&");
}

export async function resolveLegacyLaunchdItem(
	agentsDir: string,
	home: string = homedir(),
): Promise<LegacyLaunchdItem> {
	const item = { label: LAUNCHD_DAEMON_LABEL, plistPath: launchdDaemonLegacyPlistPath(home) };
	let plist: string;
	try {
		plist = await readFile(item.plistPath, "utf8");
	} catch (error) {
		return { action: isMissing(error) ? "none" : "preserve", item, workspace: null };
	}
	const match = plist.match(/<key>SIGNET_PATH<\/key>\s*<string>([\s\S]*?)<\/string>/);
	const workspace = match?.[1] ? decodePlistValue(match[1]) : null;
	const owned = workspace !== null && normalize(workspace) === normalize(agentsDir);
	return { action: owned ? "migrate" : "preserve", item, workspace };
}

function bootout(label: string, self: boolean): Promise<BootoutResult> {
	return new Promise((resolve) => {
		const onTerminated = (): void => resolve({ status: 0, detail: "" });
		if (self) process.once("SIGTERM", onTerminated);
		execFileHidden(
			"launchctl",
			["bootout", launchdServiceTarget(label)],
			{ encoding: "utf8", timeout: BOOTOUT_TIMEOUT_MS },
			(error, _stdout, stderr) => {
				process.removeListener("SIGTERM", onTerminated);
				if (error === null) return resolve({ status: 0, detail: "" });
				const status = typeof error.code === "number" ? error.code : null;
				resolve({ status, detail: stderr.trim() || error.message });
			},
		);
	});
}

async function removePlist(path: string): Promise<boolean> {
	try {
		await rm(path);
		return true;
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

export async function removeLaunchdItem({ label, plistPath }: LaunchdItem, self = false): Promise<LaunchdRemoval> {
	const result = await bootout(label, self);
	const accepted = BOOTOUT_ACCEPTED.has(result.status);
	if (!accepted && !BOOTOUT_NOT_LOADED.has(result.status))
		return { status: "refused", reason: `launchd did not unload ${label}: ${result.detail}` };
	try {
		const installed = await removePlist(plistPath);
		return { status: accepted || installed ? "removed" : "absent" };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return {
			status: "refused",
			reason: `${label} is unloaded, but its login item ${plistPath} could not be removed and starts it again at the next login: ${detail}`,
		};
	}
}

export async function removeLaunchdItems(
	agentsDir: string,
	options: { readonly home?: string; readonly self?: { readonly label?: string } } = {},
): Promise<LaunchdRemoval> {
	const legacy = await resolveLegacyLaunchdItem(agentsDir, options.home);
	const current = { label: launchdDaemonLabel(agentsDir), plistPath: launchdDaemonPlistPath(agentsDir, options.home) };
	const items = legacy.action === "migrate" ? [legacy.item, current] : [current];
	if (options.self?.label === legacy.item.label) items.reverse();
	let status: "removed" | "absent" = "absent";
	for (const item of items) {
		const removal = await removeLaunchdItem(item, options.self !== undefined && item === items.at(-1));
		if (removal.status === "refused") return removal;
		if (removal.status === "removed") status = "removed";
	}
	return { status };
}
