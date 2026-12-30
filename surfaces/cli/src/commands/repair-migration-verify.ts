import chalk from "chalk";
import type { Command } from "commander";
import { SignetApiError, SignetError, SignetNetworkError, apiError } from "../../../../libs/sdk/src/errors.js";
import type { DaemonFetchResult } from "../lib/daemon.js";

export const MIGRATION_VERIFY_REQUEST_TIMEOUT_MS = 16 * 60_000;

interface MigrationVerifyResponse {
	readonly status?: unknown;
	readonly backup?: unknown;
	readonly releasedBackups?: unknown;
	readonly keptBackups?: unknown;
	readonly resultStored?: unknown;
	readonly migrationBackupPending?: unknown;
	readonly ftsStartupRecovery?: unknown;
	readonly outcome?: unknown;
	readonly error?: unknown;
}

function summarize(
	data: MigrationVerifyResponse,
	completed: boolean,
	nextStep: "Restart" | "Start" = "Restart",
): string {
	const backup = typeof data.backup === "string" ? data.backup : "the rollback backup";
	const names = (value: unknown): string => (Array.isArray(value) ? value.join(", ") : "");
	if (completed) {
		const released = names(data.releasedBackups);
		const kept = names(data.keptBackups);
		if (kept !== "")
			return chalk.yellow(
				`The database passed the check. ${released === "" ? "No rollback backup was deleted." : `Deleted: ${released}.`} Kept: ${kept}. Signet has no record that the upgrade they were made for has finished, so they may be the only way back to the earlier release. ${nextStep} the daemon. If it reports too little disk space, free other space or move the kept backups, with the .json files next to them, to another disk.`,
			);
		const passed = released.includes(", ")
			? `Migration verification passed; these rollback backups were deleted: ${released}.`
			: `Migration verification passed; ${backup} was pruned.`;
		if (data.migrationBackupPending === true)
			return chalk.yellow(`${passed} Another migration backup is pending; FTS startup recovery remains blocked.`);
		if (data.ftsStartupRecovery === "next_start")
			return chalk.green(`${passed} ${nextStep} the daemon to run FTS startup recovery.`);
		return chalk.green(passed);
	}
	if (data.status === "failed" && data.resultStored === false)
		return chalk.red(
			`Migration verification found integrity problems, but the result could not be saved. Do not start the daemon: it would not know about the damage and could migrate the database. ${backup} is retained. Free disk space, run this command again, and restore the database from a verified backup.`,
		);
	if (data.status === "failed")
		return chalk.red(
			`Migration verification found integrity problems; ${backup} is retained. Restore it from a verified backup.`,
		);
	if (data.status === "incomplete")
		return chalk.yellow(
			"Migration verification did not finish; the rollback backups are kept and nothing else changed. Run the command again later.",
		);
	return chalk.red(typeof data.error === "string" ? data.error : "Migration verification request failed");
}

export function registerRepairMigrationVerifyCommand(
	repair: Command,
	fetchResult: (path: string, opts: RequestInit & { timeout: number }) => Promise<DaemonFetchResult<unknown>>,
	verifyOffline?: (request: { readonly actor: string; readonly reason: string }) => Promise<MigrationVerifyResponse>,
): void {
	repair
		.command("migration-verify")
		.description("Re-verify a parked migration rollback backup and release it when the database passes")
		.option("--reason <text>", "reason recorded in the audit log", "manual migration verification")
		.option("--json", "print the daemon response as JSON")
		.action(async (opts: { readonly reason?: string; readonly json?: boolean }) => {
			const response = await fetchResult("/api/repair/migration-verify", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ reason: opts.reason }),
				timeout: MIGRATION_VERIFY_REQUEST_TIMEOUT_MS,
			}).catch((error: unknown): DaemonFetchResult<unknown> => {
				if (error instanceof SignetApiError)
					return { ok: false, reason: "http", status: error.status, body: error.body };
				if (error instanceof SignetNetworkError && error.constructor === SignetNetworkError)
					return { ok: false, reason: "offline" };
				throw error;
			});
			const offline = !response.ok && response.reason === "offline";
			if (!response.ok && !offline) {
				if (response.status === 401 || response.status === 403) throw apiError(response.status, response.body);
				if (response.reason === "timeout") throw new Error("Migration verification request timed out");
			}
			if (offline && verifyOffline === undefined)
				throw new SignetError("Could not reach Signet daemon", "daemon_unavailable");
			if (offline)
				console.error("The daemon is not running. Checking the database directly; this can take up to 15 minutes.");
			const raw =
				offline && verifyOffline !== undefined
					? await verifyOffline({ actor: "operator", reason: opts.reason ?? "" })
					: response.ok
						? response.data
						: response.body;
			const data: MigrationVerifyResponse = raw !== null && typeof raw === "object" ? raw : {};
			const outcome = data.outcome;
			const completed =
				(response.ok || offline) &&
				outcome !== null &&
				typeof outcome === "object" &&
				"status" in outcome &&
				outcome.status === "completed";
			console.log(
				opts.json === true
					? JSON.stringify(raw ?? { error: "Migration verification returned no result" }, null, 2)
					: summarize(data, completed, offline ? "Start" : "Restart"),
			);
			if (!completed) process.exitCode = 1;
		});
}
