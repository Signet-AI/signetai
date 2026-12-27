import type { Command } from "commander";
import type { DaemonApiCall } from "../lib/daemon.js";

const PURGE_REQUEST_TIMEOUT_MS = 90_000;

export function registerRepairBackgroundSessionsCommand(repair: Command, apiCall: DaemonApiCall): void {
	repair
		.command("background-sessions")
		.description("Remove Signet's own background agent sessions that were captured as user sessions (default: preview)")
		.option("--agent <id>", "agent whose evidence to repair (default: the daemon's agent)")
		.option("--apply", "purge; without this the command only previews")
		.option("--json", "print the daemon response as JSON")
		.action(async (opts: { readonly agent?: string; readonly apply?: boolean; readonly json?: boolean }) => {
			const { ok, data } = await apiCall(
				"POST",
				"/api/repair/background-sessions",
				{ dryRun: opts.apply !== true, ...(opts.agent ? { agentId: opts.agent } : {}) },
				PURGE_REQUEST_TIMEOUT_MS,
			);
			const result = typeof data === "object" && data !== null ? data : {};
			const text = "message" in result ? result.message : "error" in result ? result.error : undefined;
			console.log(opts.json === true ? JSON.stringify(data, null, 2) : String(text ?? "Repair request failed"));
			if (!ok || !("success" in result) || result.success !== true) process.exitCode = 1;
		});
}
