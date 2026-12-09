import { openConnection } from "@signet/core-binding";

type IntegrityCheckStatus = {
	readonly ok: boolean;
	readonly messages: readonly string[];
};

type WorkerMessage = {
	readonly type: "result";
	readonly result: { readonly quickCheck: IntegrityCheckStatus };
};

function quickCheck(dbPath: string): IntegrityCheckStatus {
	const db = openConnection(dbPath, { readonly: true, repair: true, lock: "external", networkFilesystem: false, now: new Date().toISOString() });
	try {
		const rows = db.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: unknown }>;
		const messages = rows.map((row) => String(row.quick_check ?? ""));
		return messages.length === 1 && messages[0] === "ok" ? { ok: true, messages: [] } : { ok: false, messages };
	} finally {
		db.close(true);
	}
}

export function runDatabaseIntegrityWorker(): void {
	const processDbPath = process.env.SIGNET_DATABASE_INTEGRITY_DB_PATH;
	if (processDbPath === undefined) throw new Error("database integrity worker requires a database path");
	process.stdout.write("started\n");
	const result: WorkerMessage = { type: "result", result: { quickCheck: quickCheck(processDbPath) } };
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
