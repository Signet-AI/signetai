import { open, MAINTENANCE_CAPS, type IntegrityCheckResponse } from "@signet/core-binding";

type IntegrityCheckStatus = {
	readonly ok: boolean;
	readonly messages: readonly string[];
};

type WorkerMessage = {
	readonly type: "result";
	readonly result: { readonly quickCheck: IntegrityCheckStatus; readonly telemetryCheck: IntegrityCheckStatus };
};

function checks(dbPath: string): WorkerMessage["result"] {
	const handle = open(dbPath, {
		readonly: true,
		repair: true,
		requireWorkspaceLock: true,
		networkFilesystem: false,
		now: new Date().toISOString(),
	});
	const principal = { kind: "workspaceMaintenance", operatorId: "integrity.worker", local: true } as const;
	const budget = {
		maxRows: MAINTENANCE_CAPS.maxBudgetRows,
		maxBytes: MAINTENANCE_CAPS.maxBudgetBytes,
		maxWorkUnits: MAINTENANCE_CAPS.maxWorkUnits,
		deadlineMs: MAINTENANCE_CAPS.maxDeadlineMs,
	};
	const check = (mode: "quick" | "table"): IntegrityCheckStatus => {
		const result = handle.call<IntegrityCheckResponse>("integrity.check", {
			principal,
			mode,
			budget,
			...(mode === "table" ? { table: "telemetry_events" } : {}),
		});
		return { ok: result.ok && result.phase === "complete", messages: result.ok ? [] : result.messages };
	};
	try {
		return { quickCheck: check("quick"), telemetryCheck: check("table") };
	} finally {
		handle.close();
	}
}

export function runDatabaseIntegrityWorker(): void {
	const processDbPath = process.env.SIGNET_DATABASE_INTEGRITY_DB_PATH;
	if (processDbPath === undefined) throw new Error("database integrity worker requires a database path");
	process.stdout.write("started\n");
	const result: WorkerMessage = { type: "result", result: checks(processDbPath) };
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

const entrypoint = process.argv[1] ?? "";
if (
	process.env.SIGNET_DATABASE_INTEGRITY_DB_PATH !== undefined &&
	(entrypoint.endsWith("database-integrity-worker.ts") ||
		entrypoint.endsWith("database-integrity-worker.js") ||
		entrypoint.endsWith("database-integrity-worker.mjs"))
) {
	runDatabaseIntegrityWorker();
}
