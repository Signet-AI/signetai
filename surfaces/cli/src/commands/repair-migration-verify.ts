import chalk from "chalk";
import type { Command } from "commander";
import { SignetApiError, SignetError, SignetNetworkError, apiError } from "../../../../libs/sdk/src/errors.js";
import type { DaemonFetchResult } from "../lib/daemon.js";

export const MIGRATION_VERIFY_REQUEST_TIMEOUT_MS = 16 * 60_000;

interface MigrationVerifyResponse {
	readonly status?: unknown;
	readonly backup?: unknown;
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
	if (completed) {
		const passed = `Migration verification passed; ${backup} was pruned.`;
		if (data.migrationBackupPending === true)
			return chalk.yellow(`${passed} Another migration backup is pending; FTS startup recovery remains blocked.`);
		if (data.ftsStartupRecovery === "next_start")
			return chalk.green(`${passed} ${nextStep} the daemon to run FTS startup recovery.`);
		return chalk.green(passed);
	}
	if (data.status === "failed")
		return chalk.red(
			`Migration verification found integrity problems; ${backup} is retained. Restore it from a verified backup.`,
		);
	if (data.status === "incomplete")
		return chalk.yellow(
			"Migration verification did not finish; the checkpoint stays parked. Run the command again later.",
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
			if (!response.ok) {
				if (response.reason === "offline") {
					if (verifyOffline === undefined) throw new SignetError("Could not reach Signet daemon", "daemon_unavailable");
					console.error("The daemon is not running. Checking the database directly; this can take up to 15 minutes.");
					const result = await verifyOffline({ actor: "operator", reason: opts.reason ?? "" });
					const passed = result.status === "pass";
					console.log(
						opts.json === true
							? JSON.stringify({ ...result, outcome: { status: passed ? "completed" : result.status } }, null, 2)
							: summarize(result, passed, "Start"),
					);
					if (!passed) process.exitCode = 1;
					return;
				}
				if (response.status === 401 || response.status === 403) throw apiError(response.status, response.body);
				if (response.reason === "timeout") throw new Error("Migration verification request timed out");
			}
			const raw = response.ok ? response.data : response.body;
			const data: MigrationVerifyResponse = raw !== null && typeof raw === "object" ? raw : {};
			const outcome = data.outcome;
			const completed =
				response.ok &&
				outcome !== null &&
				typeof outcome === "object" &&
				"status" in outcome &&
				outcome.status === "completed";
			console.log(
				opts.json === true
					? JSON.stringify(raw ?? { error: "Migration verification returned no result" }, null, 2)
					: summarize(data, completed),
			);
			if (!completed) process.exitCode = 1;
		});
}
