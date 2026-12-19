import type { DbOwnerClient } from "../owner/client";

import { readMigrationVerifyCheckpoint } from "./incremental";
import { readMigrationVerifySidecarStatus } from "./migration-verify";

export async function readRetainedMigrationVerifyStatus(
	owner: DbOwnerClient,
	checkpointKey: string,
	backupPath: string,
): Promise<string | null> {
	const retained = readMigrationVerifySidecarStatus(backupPath);
	if (retained !== undefined) return retained;
	const checkpoint = await readMigrationVerifyCheckpoint(owner, checkpointKey);
	return checkpoint.status === "running" ? null : checkpoint.status;
}

export interface ProductionMigrationVerificationWiring {
	readonly owner: Pick<DbOwnerClient, "setWriteBlocked">;
	readonly backupPath: string;
	readonly verify: () => Promise<{ readonly phase: "pass" | "parked" | "failed" | "terminal" }>;
	readonly pruneBackup: (backupPath: string) => void | Promise<void>;
	readonly schedule: (callback: () => void, delayMs: number) => void;
	readonly requestShutdown: (reason: string) => void;
}
export async function runProductionMigrationVerificationWiring(
	wiring: ProductionMigrationVerificationWiring,
): Promise<{ readonly phase: "pass" | "parked" | "failed" | "terminal" }> {
	wiring.owner.setWriteBlocked(true);
	const result = await wiring.verify();
	if (result.phase === "pass") {
		await wiring.pruneBackup(wiring.backupPath);
		wiring.schedule(() => wiring.requestShutdown("migration-verify-complete-restart"), 0);
	}
	return result;
}
