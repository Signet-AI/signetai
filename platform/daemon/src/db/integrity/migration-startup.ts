import type { DbOwnerClient } from "../owner/client";

import { readMigrationVerifyCheckpoint } from "./incremental";
import {
	MIGRATION_VERIFY_PARKED_STATUS,
	migrationVerifyCheckpointKey,
	readMigrationVerifySidecarStatus,
} from "./migration-verify";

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

export async function retainedMigrationNeedsOperator(
	owner: DbOwnerClient,
	backupPath: string,
	onUnreadable: (error: unknown) => void,
): Promise<boolean> {
	try {
		const status = await readRetainedMigrationVerifyStatus(owner, migrationVerifyCheckpointKey(backupPath), backupPath);
		return status === MIGRATION_VERIFY_PARKED_STATUS;
	} catch (error) {
		onUnreadable(error);
		return true;
	}
}
