import { type SignetInstallationReport, detectSignetInstallations } from "@signet/core";
import chalk from "chalk";
import type { Command } from "commander";
import ora from "ora";
import { promptTelemetryConsent } from "../features/telemetry-consent.js";
import { printConcurrentInstallationWarning } from "../features/installation-warning.js";
import type { DaemonFetchResult } from "../lib/daemon.js";

interface UpdateDeps {
	readonly AGENTS_DIR: string;
	readonly MAX_AUTO_UPDATE_INTERVAL: number;
	readonly MIN_AUTO_UPDATE_INTERVAL: number;
	readonly configureHarnessHooks: (harness: string, basePath: string) => Promise<void>;
	readonly fetchFromDaemon: <T>(path: string, opts?: RequestInit & { timeout?: number }) => Promise<T | null>;
	readonly fetchDaemonResult: <T>(
		path: string,
		opts?: RequestInit & { timeout?: number },
	) => Promise<DaemonFetchResult<T>>;
	readonly getTemplatesDir: () => string;
	readonly connectedHarnesses: () => Promise<readonly string[]>;
	readonly reconcileDaemon?: () => Promise<boolean>;
	readonly getSkillsSourceDir: () => string;
	readonly syncBuiltinSkills: (
		skillsSourceDir: string,
		basePath: string,
	) => { installed: string[]; updated: string[]; skipped: string[] };
	readonly detectInstallations?: () => SignetInstallationReport;
	readonly offline?: {
		readonly request: <T>(path: string, opts?: RequestInit & { timeout?: number }) => Promise<T | null>;
	};
}

const UPDATE_INSTALL_TIMEOUT_MS = 15 * 60_000;
const SAVE_SETTINGS_TIMEOUT_MS = 20_000;

const NO_ANSWER = "the daemon did not answer; run `signet update status` to see the current settings";

type UpdateChannel = "stable" | "nightly";

function parseUpdateChannel(value: unknown): UpdateChannel | null {
	if (typeof value !== "string") return null;
	const normalized = value.trim().toLowerCase();
	if (normalized === "stable" || normalized === "latest") return "stable";
	if (normalized === "nightly" || normalized === "next") return "nightly";
	return null;
}

function formatUpdateChannel(channel: string | undefined): string {
	if (channel === "nightly") return chalk.yellow("nightly");
	return chalk.green("stable");
}

export function registerUpdateCommands(program: Command, deps: UpdateDeps): void {
	const updateCmd = program.command("update").description("Check, install, and manage auto-updates");
	const fetchUpdate = async <T>(path: string, opts?: RequestInit & { timeout?: number }): Promise<T | null> => {
		const daemonResult = await deps.fetchFromDaemon<T>(path, opts);
		return daemonResult ?? (deps.offline ? await deps.offline.request<T>(path, opts) : null);
	};
	const saveUpdateSettings = async (
		action: string,
		settings: Record<string, unknown>,
	): Promise<{ readonly config?: { readonly channel?: string } }> => {
		const path = "/api/update/config";
		const opts = {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(settings),
			timeout: SAVE_SETTINGS_TIMEOUT_MS,
		};
		interface Saved {
			readonly success?: boolean;
			readonly config?: { readonly channel?: string };
		}
		const result = await deps.fetchDaemonResult<Saved>(path, opts);
		if (result.ok && result.data.success) return result.data;
		if (!result.ok && result.refused && deps.offline) {
			const saved = await deps.offline.request<Saved>(path, opts);
			if (saved?.success) return saved;
		}
		const unanswered = !result.ok && !result.refused && (result.reason === "timeout" || result.reason === "offline");
		const reason = result.ok ? undefined : (result.error ?? (unanswered ? NO_ANSWER : undefined));
		throw new Error(`Failed to ${action}${reason ? `: ${reason}` : ""}`);
	};

	updateCmd
		.command("check")
		.description("Check for available updates")
		.option("-f, --force", "Force check (ignore cache)")
		.action(async (options) => {
			const spinner = ora("Checking for updates...").start();
			const data = await fetchUpdate<{
				currentVersion?: string;
				latestVersion?: string;
				updateAvailable?: boolean;
				releaseUrl?: string;
				publishedAt?: string;
				checkError?: string;
				restartRequired?: boolean;
				pendingVersion?: string;
			}>(`/api/update/check${options.force ? "?force=true" : ""}`);

			if (!data) {
				spinner.fail("Could not connect to daemon");
				return;
			}

			if (data.checkError) {
				spinner.warn("Could not fully check for updates");
				console.log(chalk.dim(`  Error: ${data.checkError}`));
				if (!data.restartRequired) return;
			}

			if (data.updateAvailable) {
				spinner.succeed(chalk.green(`Update available: v${data.latestVersion}`));
				console.log(chalk.dim(`  Current: v${data.currentVersion}`));
				if (data.restartRequired && data.pendingVersion) {
					console.log(chalk.dim(`  Pending restart: v${data.pendingVersion} already installed`));
				}
				if (data.publishedAt) {
					console.log(chalk.dim(`  Released: ${new Date(data.publishedAt).toLocaleDateString()}`));
				}
				if (data.releaseUrl) {
					console.log(chalk.dim(`  ${data.releaseUrl}`));
				}
				console.log(chalk.cyan("\n  Run: signet update install"));
				return;
			}

			if (data.restartRequired) {
				spinner.succeed(
					chalk.yellow(`Update installed: v${data.pendingVersion || data.latestVersion}. Restart required.`),
				);
				console.log(chalk.cyan("\n  Restart daemon to apply: signet daemon restart"));
				return;
			}

			spinner.succeed("Already up to date");
			console.log(chalk.dim(`  Version: v${data.currentVersion}`));
		});

	updateCmd
		.command("install")
		.description("Install the latest update")
		.action(async () => {
			if (deps.reconcileDaemon && !(await deps.reconcileDaemon())) {
				console.error(chalk.red("Could not switch the daemon to the current Signet installation"));
				process.exit(1);
			}
			const printInstallationWarning = (): void => {
				printConcurrentInstallationWarning((deps.detectInstallations ?? detectSignetInstallations)());
			};
			const check = await fetchUpdate<{
				updateAvailable?: boolean;
				latestVersion?: string;
				restartRequired?: boolean;
				pendingVersion?: string;
				checkError?: string;
			}>("/api/update/check?force=true");

			if (!check) {
				console.error(chalk.red("Could not connect to daemon"));
				printInstallationWarning();
				process.exit(1);
			}

			if (check.restartRequired && !check.updateAvailable) {
				console.log(chalk.yellow(`✓ Update already installed (v${check.pendingVersion || check.latestVersion})`));
				console.log(chalk.cyan("  Restart daemon to apply: signet daemon restart"));
				if (check.checkError) console.log(chalk.dim(`  Could not check for a newer version: ${check.checkError}`));
				printInstallationWarning();
				return;
			}

			if (check.checkError) {
				console.error(chalk.red(`Could not check for updates: ${check.checkError}`));
				printInstallationWarning();
				process.exit(1);
			}

			if (!check.updateAvailable) {
				console.log(chalk.green("✓ Already running the latest version"));
				printInstallationWarning();
				return;
			}

			console.log(chalk.cyan(`Installing v${check.latestVersion}...`));
			const spinner = ora("Downloading and installing...").start();
			const path = "/api/update/run";
			const opts = {
				method: "POST",
				timeout: UPDATE_INSTALL_TIMEOUT_MS,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ targetVersion: check.latestVersion }),
			};
			interface Installed {
				success?: boolean;
				message?: string;
				output?: string;
				restartRequired?: boolean;
				errorCode?: string;
				installMethod?: string;
				activeExecutablePath?: string;
				activeExecutableVerified?: boolean;
				observedVersion?: string;
				desktopUpdate?: { status?: string; message?: string; output?: string };
			}
			const answer = await deps.fetchDaemonResult<Installed>(path, opts);
			const stopped = !answer.ok && answer.reason === "offline" && answer.refused === true;
			const data = answer.ok ? answer.data : stopped ? await deps.offline?.request<Installed>(path, opts) : null;

			if (!data?.success) {
				if (answer.ok || stopped) spinner.fail(data?.message || "Update failed");
				else
					spinner.fail(
						`The daemon returned no update result (${answer.error ?? answer.reason}). Run \`signet update status\` to see whether the update was installed.`,
					);
				if (data?.output) {
					console.log(chalk.dim(data.output));
				}
				printInstallationWarning();
				process.exit(1);
			}

			spinner.succeed(data.message || "Update installed");
			await promptTelemetryConsent(deps.AGENTS_DIR);
			if (data.desktopUpdate?.status === "updated") {
				console.log(chalk.green(`  ✓ ${data.desktopUpdate.message}`));
			} else if (data.desktopUpdate?.status === "error") {
				console.log(chalk.yellow(`  ⚠ ${data.desktopUpdate.message}`));
				if (data.desktopUpdate.output) console.log(chalk.dim(data.desktopUpdate.output));
			} else if (data.desktopUpdate?.status === "skipped") {
				console.log(chalk.dim(`  Desktop: ${data.desktopUpdate.message}`));
			}
			try {
				const skillResult = deps.syncBuiltinSkills(deps.getSkillsSourceDir(), deps.AGENTS_DIR);
				const totalSynced = skillResult.installed.length + skillResult.updated.length;
				if (totalSynced > 0) {
					console.log(chalk.green(`  ✓ ${totalSynced} skills synced`));
				}

				for (const harness of await deps.connectedHarnesses()) {
					try {
						await deps.configureHarnessHooks(harness, deps.AGENTS_DIR);
						console.log(chalk.green(`  ✓ hooks re-registered for ${harness}`));
					} catch (error) {
						console.log(
							chalk.yellow(
								`  ⚠ hooks re-registration failed for ${harness}: ${error instanceof Error ? error.message : String(error)}`,
							),
						);
					}
				}
			} catch (error) {
				console.log(chalk.yellow(`  ⚠ ${error instanceof Error ? error.message : String(error)}`));
			}

			if (data.restartRequired) {
				console.log(chalk.cyan("\n  Restart daemon to apply: signet daemon restart"));
			}
			printInstallationWarning();
		});

	updateCmd
		.command("status")
		.description("Show auto-update settings and status")
		.action(async () => {
			const data = await fetchUpdate<{
				autoInstall?: boolean;
				checkInterval?: number;
				channel?: string;
				pendingRestartVersion?: string;
				lastAutoUpdateAt?: string;
				lastAutoUpdateError?: string;
				updateInProgress?: boolean;
			}>("/api/update/config");

			if (!data) {
				console.error(chalk.red("Failed to get update status"));
				process.exit(1);
			}

			console.log(chalk.bold("Update Status\n"));
			console.log(
				`  ${chalk.dim("Auto-install:")} ${data.autoInstall ? chalk.green("enabled") : chalk.dim("disabled")}`,
			);
			console.log(`  ${chalk.dim("Interval:")}     every ${data.checkInterval || "?"}s`);
			console.log(`  ${chalk.dim("Channel:")}      ${formatUpdateChannel(data.channel)}`);
			console.log(`  ${chalk.dim("In progress:")}  ${data.updateInProgress ? chalk.yellow("yes") : chalk.dim("no")}`);
			if (data.pendingRestartVersion) {
				console.log(`  ${chalk.dim("Pending:")}      v${data.pendingRestartVersion} (restart required)`);
			}
			if (data.lastAutoUpdateAt) {
				console.log(`  ${chalk.dim("Last success:")} ${new Date(data.lastAutoUpdateAt).toLocaleString()}`);
			}
			if (data.lastAutoUpdateError) {
				console.log(`  ${chalk.dim("Last error:")}   ${chalk.yellow(data.lastAutoUpdateError)}`);
			}
		});

	updateCmd
		.command("channel [channel]")
		.description("Show or set the update channel (stable or nightly)")
		.action(async (rawChannel?: string) => {
			if (!rawChannel) {
				const data = await fetchUpdate<{ channel?: string }>("/api/update/config");
				if (!data) {
					console.error(chalk.red("Failed to get update channel"));
					process.exit(1);
				}
				console.log(`Update channel: ${formatUpdateChannel(data.channel)}`);
				console.log(chalk.dim("  stable = default tested releases; nightly = opt-in next builds"));
				return;
			}

			const channel = parseUpdateChannel(rawChannel);
			if (!channel) {
				console.error(chalk.red("Channel must be stable or nightly"));
				process.exit(1);
			}

			const data = await saveUpdateSettings("set update channel", { channel });
			console.log(chalk.green(`✓ Update channel set to ${data.config?.channel ?? channel}`));
			if (channel === "nightly") {
				console.log(chalk.yellow("  Nightly tracks @next builds and may be unstable."));
			}
		});

	updateCmd
		.command("enable")
		.description("Enable unattended auto-update installs")
		.option(
			"-i, --interval <seconds>",
			`Check interval in seconds (${deps.MIN_AUTO_UPDATE_INTERVAL}-${deps.MAX_AUTO_UPDATE_INTERVAL})`,
			"21600",
		)
		.action(async (options) => {
			if (deps.reconcileDaemon && !(await deps.reconcileDaemon())) {
				console.error(chalk.red("Could not switch the daemon to the current Signet installation"));
				process.exit(1);
			}
			const interval = Number.parseInt(options.interval, 10);
			if (
				!Number.isFinite(interval) ||
				interval < deps.MIN_AUTO_UPDATE_INTERVAL ||
				interval > deps.MAX_AUTO_UPDATE_INTERVAL
			) {
				console.error(
					chalk.red(
						`Interval must be between ${deps.MIN_AUTO_UPDATE_INTERVAL} and ${deps.MAX_AUTO_UPDATE_INTERVAL} seconds`,
					),
				);
				process.exit(1);
			}

			await saveUpdateSettings("enable auto-update", { autoInstall: true, checkInterval: interval });
			console.log(chalk.green("✓ Auto-update enabled"));
			console.log(chalk.dim(`  Interval: every ${interval}s`));
			console.log(chalk.dim("  Updates install in the background"));
		});

	updateCmd
		.command("disable")
		.description("Disable unattended auto-update installs")
		.action(async () => {
			await saveUpdateSettings("disable auto-update", { autoInstall: false });
			console.log(chalk.green("✓ Auto-update disabled"));
		});

	updateCmd.action(async () => {
		const spinner = ora("Checking for updates...").start();
		const data = await fetchUpdate<{
			currentVersion?: string;
			latestVersion?: string;
			updateAvailable?: boolean;
			checkError?: string;
			restartRequired?: boolean;
			pendingVersion?: string;
		}>("/api/update/check?force=true");

		if (!data) {
			spinner.fail("Could not connect to daemon");
			return;
		}

		if (data.checkError) {
			spinner.warn("Could not fully check for updates");
			console.log(chalk.dim(`  Error: ${data.checkError}`));
			if (!data.restartRequired) return;
		}

		if (data.updateAvailable) {
			spinner.succeed(chalk.green(`Update available: v${data.latestVersion}`));
			console.log(chalk.dim(`  Current: v${data.currentVersion}`));
			console.log(chalk.cyan("\n  Run: signet update install"));
			return;
		}

		if (data.restartRequired) {
			spinner.succeed(
				chalk.yellow(`Update installed: v${data.pendingVersion || data.latestVersion}. Restart required.`),
			);
			console.log(chalk.cyan("\n  Run: signet daemon restart"));
			return;
		}

		spinner.succeed("Already up to date");
		console.log(chalk.dim(`  Version: v${data.currentVersion}`));
	});
}
