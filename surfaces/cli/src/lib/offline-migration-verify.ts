import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolveWorkspaceLayout } from "@signet/core";
import type { OperationOutcome } from "@signet/core-binding";
import {
	INTEGRITY_PRINCIPAL,
	MIGRATION_VERIFY_FAILED_STATUS,
	MIGRATION_VERIFY_PARKED_STATUS,
	type MigrationVerifyCheckpoint,
	parkedResolutionPayload,
} from "../../../../platform/daemon/src/db/integrity/incremental";
import {
	MAX_REVERIFY_REASON_BYTES,
	type ParkedMigrationReverifyRequest,
	ParkedMigrationReverifyRefused,
	type ParkedMigrationReverifyResult,
	migrationVerifyCheckpointKey,
	parkedReverifyOutcome,
	parkedReverifyRefusal,
	verifyParkedMigration,
} from "../../../../platform/daemon/src/db/integrity/migration-verify";
import {
	isTerminalMigrationBackupStatus,
	migrationBackupsAwaitingVerdict,
	pendingMigrationBackupPath,
	pruneMigrationBackupsAfterIntegrity,
	readMigrationBackupVerdictStatus,
} from "../../../../platform/daemon/src/db/owner/accessor";
import { offlineCoreOptions, openOfflineCoreHost } from "./offline-core.js";

type OfflineCoreHost = Awaited<ReturnType<typeof openOfflineCoreHost>>;

export type OfflineMigrationVerifyResponse = Partial<ParkedMigrationReverifyResult> & {
	readonly success: boolean;
	readonly outcome: OperationOutcome;
	readonly error?: string;
	readonly reason?: string;
};

export async function verifyParkedMigrationOffline(
	workspace: string,
	request: ParkedMigrationReverifyRequest,
): Promise<OfflineMigrationVerifyResponse> {
	if (Buffer.byteLength(request.reason) > MAX_REVERIFY_REASON_BYTES) {
		const reason = `Must be at most ${MAX_REVERIFY_REASON_BYTES} UTF-8 bytes`;
		return { success: false, error: `reason: ${reason}`, outcome: { status: "invalid", field: "reason", reason } };
	}
	const { database } = resolveWorkspaceLayout(workspace);
	const host = await openOfflineCoreHost({
		...offlineCoreOptions(workspace, "repairWrite", "refuse"),
		principal: INTEGRITY_PRINCIPAL,
	});
	try {
		const blocker = await startupBlocker(host, database);
		const result = await verifyParkedMigration(
			{
				readCheckpoint: (key) => settledCheckpoint(host, key, blocker),
				resolveParked: (key, resolution) =>
					host.call("integrity.checkpointResolveParked", parkedResolutionPayload(key, resolution)),
				pendingBackupPath: () =>
					blocker !== null && existsSync(blocker) ? blocker : pendingMigrationBackupPath(database),
				databaseSizeBytes: async () => statSync(database).size,
				pruneBackup: (backupPath) => pruneMigrationBackupsAfterIntegrity(database, undefined, backupPath),
			},
			request,
		);
		return { ...result, success: result.status === "pass", outcome: parkedReverifyOutcome(result) };
	} catch (error) {
		if (!(error instanceof ParkedMigrationReverifyRefused)) throw error;
		return { success: false, ...parkedReverifyRefusal(error) };
	} finally {
		await host.close();
	}
}

async function startupBlocker(host: OfflineCoreHost, database: string): Promise<string | null> {
	for (const { path } of migrationBackupsAwaitingVerdict(database)) {
		const status =
			readMigrationBackupVerdictStatus(path) ?? (await readCheckpoint(host, migrationVerifyCheckpointKey(path))).status;
		if (isTerminalMigrationBackupStatus(status)) return path;
	}
	return null;
}

async function readCheckpoint(host: OfflineCoreHost, checkpointKey: string): Promise<MigrationVerifyCheckpoint> {
	const { checkpoint } = await host.call("integrity.checkpointGet", { principal: INTEGRITY_PRINCIPAL, checkpointKey });
	return checkpoint ?? { attemptCount: 0, status: "running" };
}

async function settledCheckpoint(
	host: OfflineCoreHost,
	checkpointKey: string,
	blocker: string | null,
): Promise<MigrationVerifyCheckpoint> {
	const checkpoint = await readCheckpoint(host, checkpointKey);
	const verdict = blocker === null ? undefined : readMigrationBackupVerdictStatus(blocker);
	if (verdict === MIGRATION_VERIFY_FAILED_STATUS || verdict === "failed")
		return { ...checkpoint, status: MIGRATION_VERIFY_FAILED_STATUS };
	if (checkpoint.status !== "running" || !isTerminalMigrationBackupStatus(verdict)) return checkpoint;
	const parked = await host.call("integrity.checkpointTerminal", {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		principal: INTEGRITY_PRINCIPAL,
		checkpointKey,
		expectedStatus: "running",
		status: MIGRATION_VERIFY_PARKED_STATUS,
	});
	return parked.checkpoint;
}
