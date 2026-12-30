import { dirname } from "node:path";
import { confirm, input, select } from "../lib/prompts.js";
import chalk from "chalk";
import {
	createWorkspaceSnapshot,
	getGitRemoteState,
	getSnapshotProtection,
	hasOpenClawWorkspaceLink,
	saveSnapshotProtection,
	setOriginRemote,
} from "../lib/workspace-protection.js";

export type ProtectionChoice =
	| { readonly action: "remote"; readonly url: string }
	| { readonly action: "snapshot" }
	| { readonly action: "bypass" };

export interface SetupProtectionOptions {
	readonly basePath: string;
	readonly nonInteractive: boolean;
	readonly allowUnprotectedWorkspace: boolean;
	readonly createLocalBackup: boolean;
	readonly assumeOpenClawLinked?: boolean;
	readonly choice?: ProtectionChoice;
}

export interface SetupProtectionResult {
	readonly state: "not-applicable" | "remote" | "snapshot" | "bypass";
	readonly openclawLinked: boolean;
	readonly origin: string | null;
	readonly snapshotPath: string | null;
}

export function printSetupProtectionSummary(result: SetupProtectionResult): void {
	if (result.state === "not-applicable") {
		return;
	}
	if (result.state === "remote") {
		console.log(chalk.green("  ✓ Workspace protection: origin remote configured"));
		console.log(chalk.dim(`    origin: ${result.origin}`));
		return;
	}
	if (result.state === "snapshot") {
		console.log(chalk.yellow("  ⚠ Workspace protection: local snapshot created"));
		console.log(chalk.dim(`    snapshot: ${result.snapshotPath}`));
		return;
	}
	console.log(chalk.red("  ⚠ Workspace protection bypassed"));
	console.log(chalk.dim("    Configure a git origin or create an out-of-workspace backup immediately."));
}

export async function refreshSnapshotProtection(
	basePath: string,
	result: SetupProtectionResult,
): Promise<SetupProtectionResult> {
	if (result.state !== "snapshot") {
		return result;
	}
	const root = result.snapshotPath ? dirname(result.snapshotPath) : undefined;
	const snap = await createWorkspaceSnapshot(basePath, root);
	saveSnapshotProtection(basePath, snap.path);
	return {
		...result,
		snapshotPath: snap.path,
	};
}

function printRisk(path: string): void {
	console.log();
	console.log(chalk.red.bold("  CRITICAL: OpenClaw uninstall can delete this workspace."));
	console.log(chalk.red(`  Workspace: ${path}`));
	console.log(chalk.dim("  If no remote backup exists, your Signet identity and memory history may be unrecoverable."));
}

function currentProtection(basePath: string, assumeOpenClawLinked = false): SetupProtectionResult | null {
	const openclawLinked = assumeOpenClawLinked || hasOpenClawWorkspaceLink(basePath);
	const { origin } = getGitRemoteState(basePath);
	const snapshotPath = getSnapshotProtection(basePath);
	if (!openclawLinked) return { state: "not-applicable", openclawLinked, origin, snapshotPath };
	if (origin) return { state: "remote", openclawLinked, origin, snapshotPath: null };
	if (snapshotPath) return { state: "snapshot", openclawLinked, origin: null, snapshotPath };
	return null;
}

const UNPROTECTED =
	"OpenClaw workspace is linked to this Signet path without an origin remote. Re-run setup with --create-local-backup or --allow-unprotected-workspace.";

export function assertSetupProtection(
	basePath: string,
	flags: { readonly allowUnprotectedWorkspace?: boolean; readonly createLocalBackup?: boolean },
	assumeOpenClawLinked?: boolean,
): void {
	if (flags.allowUnprotectedWorkspace || flags.createLocalBackup) return;
	if (!currentProtection(basePath, assumeOpenClawLinked)) throw new Error(UNPROTECTED);
}

async function chooseProtection(): Promise<ProtectionChoice> {
	while (true) {
		const action = await select({
			message: "Protect this workspace before setup completes:",
			choices: [
				{ value: "remote", name: "Set git origin now (recommended)" },
				{ value: "snapshot", name: "Create local snapshot backup now" },
				{ value: "bypass", name: "Continue anyway (I understand the risk)" },
			],
		});

		if (action === "remote") {
			const url = await input({
				message: "Origin URL (ssh or https):",
				validate: (value) => (value.trim().length > 0 ? true : "Origin URL is required"),
			});
			return { action, url: url.trim() };
		}

		if (action === "snapshot") return { action };

		const proceed = await confirm({
			message: "Continue without remote or snapshot backup?",
			default: false,
		});
		if (proceed) return { action: "bypass" };
	}
}

export async function askSetupProtection(
	basePath: string,
	interactive: boolean,
): Promise<ProtectionChoice | undefined> {
	if (!interactive || currentProtection(basePath)) return undefined;
	printRisk(basePath);
	return chooseProtection();
}

export async function enforceSetupProtection(opts: SetupProtectionOptions): Promise<SetupProtectionResult> {
	const current = currentProtection(opts.basePath, opts.assumeOpenClawLinked);
	if (current) return current;

	if (opts.nonInteractive) {
		if (opts.createLocalBackup) {
			const snap = await createWorkspaceSnapshot(opts.basePath);
			saveSnapshotProtection(opts.basePath, snap.path);
			return {
				state: "snapshot",
				openclawLinked: true,
				origin: null,
				snapshotPath: snap.path,
			};
		}
		if (opts.allowUnprotectedWorkspace) {
			return {
				state: "bypass",
				openclawLinked: true,
				origin: null,
				snapshotPath: null,
			};
		}
		throw new Error(UNPROTECTED);
	}

	if (!opts.choice) printRisk(opts.basePath);
	let choice = opts.choice;

	while (true) {
		choice ??= await chooseProtection();

		if (choice.action === "remote") {
			try {
				setOriginRemote(opts.basePath, choice.url);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				console.log(chalk.red(`  Could not set origin: ${message}`));
				choice = undefined;
				continue;
			}
			const updated = getGitRemoteState(opts.basePath);
			if (updated.origin) {
				return {
					state: "remote",
					openclawLinked: true,
					origin: updated.origin,
					snapshotPath: null,
				};
			}
			console.log(chalk.yellow("  Could not verify origin. Please try again."));
			choice = undefined;
			continue;
		}

		if (choice.action === "snapshot") {
			const snap = await createWorkspaceSnapshot(opts.basePath);
			saveSnapshotProtection(opts.basePath, snap.path);
			console.log(chalk.green(`  ✓ Snapshot created at ${snap.path}`));
			return {
				state: "snapshot",
				openclawLinked: true,
				origin: null,
				snapshotPath: snap.path,
			};
		}

		return {
			state: "bypass",
			openclawLinked: true,
			origin: null,
			snapshotPath: null,
		};
	}
}
