import { statSync } from "node:fs";
import { resolveWorkspaceLayout } from "@signet/core";
import { INTEGRITY_PRINCIPAL, parkedResolutionPayload } from "../../../../platform/daemon/src/db/integrity/incremental";
import {
	type ParkedMigrationReverifyRequest,
	type ParkedMigrationReverifyResult,
	verifyParkedMigration,
} from "../../../../platform/daemon/src/db/integrity/migration-verify";
import {
	pendingMigrationBackupPath,
	pruneMigrationBackupsAfterIntegrity,
} from "../../../../platform/daemon/src/db/owner/accessor";
import { offlineCoreOptions, openOfflineCoreHost } from "./offline-core.js";

export async function verifyParkedMigrationOffline(
	workspace: string,
	request: ParkedMigrationReverifyRequest,
): Promise<ParkedMigrationReverifyResult> {
	const { database } = resolveWorkspaceLayout(workspace);
	const host = await openOfflineCoreHost({
		...offlineCoreOptions(workspace, "repairWrite", "refuse"),
		principal: INTEGRITY_PRINCIPAL,
	});
	try {
		return await verifyParkedMigration(
			{
				readCheckpoint: async (checkpointKey) => {
					const { checkpoint } = await host.call("integrity.checkpointGet", {
						principal: INTEGRITY_PRINCIPAL,
						checkpointKey,
					});
					return checkpoint ?? { attemptCount: 0, status: "running" };
				},
				resolveParked: (key, resolution) =>
					host.call("integrity.checkpointResolveParked", parkedResolutionPayload(key, resolution)),
				pendingBackupPath: () => pendingMigrationBackupPath(database),
				databaseSizeBytes: async () => statSync(database).size,
				pruneBackup: (backupPath) => pruneMigrationBackupsAfterIntegrity(database, undefined, backupPath),
			},
			request,
		);
	} finally {
		await host.close();
	}
}
