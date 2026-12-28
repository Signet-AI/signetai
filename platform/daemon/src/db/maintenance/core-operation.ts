import type { MaintenanceOperation, MaintenanceResponses, MaintenanceCommand } from "@signet/core-binding";
import type { DbOwnerClient } from "../owner/client";
import type { DbOwnerMaintenanceRequest } from "../owner/protocol";

export function maintenanceOwnerRequest(command: MaintenanceCommand): DbOwnerMaintenanceRequest {
	switch (command.op) {
		case "offline.inspect":
		case "offline.vectorInspect":
		case "offline.importOpen":
		case "offline.importChunk":
		case "offline.importCommit":
		case "offline.importAbort":
		case "offline.importLogChunk":
		case "offline.exportPage":
		case "offline.exportOpen":
		case "offline.exportClose":
		case "index.admissionRepairStep":
			return { kind: "offline", command };
		case "integrity.check":
		case "integrity.step":
		case "integrity.checkpointGet":
		case "integrity.checkpointAttempt":
		case "integrity.checkpointTerminal":
		case "integrity.checkpointResolveParked":
		case "integrity.fullCheck":
		case "integrity.telemetryRepair":
			return { kind: "integrity", command };
		case "recovery.startupStep":
		case "recovery.agentPurgeCheckpoints":
		case "recovery.agentPurgeRetryPlan":
			return { kind: "startup_recovery", command };
		case "telemetry.cliEnqueue":
		case "telemetry.cliClaim":
		case "telemetry.cliFinish":
			return { kind: "cli_telemetry", command };
		case "storage.snapshot":
			return { kind: "storage_snapshot", command };
	}
}

export async function coreOperation<K extends MaintenanceOperation>(
	owner: DbOwnerClient,
	command: MaintenanceCommand & { readonly op: K },
	options: {
		readonly deadlineMs: number;
		readonly signal?: AbortSignal;
		readonly lane?: "maintenance" | "read" | "verify";
	},
): Promise<MaintenanceResponses[K]> {
	if (options.signal?.aborted) throw new Error("Core operation cancelled before admission");
	const handle = owner.submit<MaintenanceResponses[K]>(maintenanceOwnerRequest(command), {
		operation: command.op,
		lane: options.lane ?? "maintenance",
		workloadClass: "maintenance",
		deadlineMs: options.deadlineMs,
	});
	const cancel = () => handle.cancel();
	options.signal?.addEventListener("abort", cancel, { once: true });
	try {
		return await handle.result;
	} finally {
		options.signal?.removeEventListener("abort", cancel);
	}
}
