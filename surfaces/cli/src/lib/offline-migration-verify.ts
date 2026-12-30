import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import type { OperationOutcome } from "@signet/core-binding";
import {
	INTEGRITY_PRINCIPAL,
	MIGRATION_VERIFY_FAILED_STATUS,
	MIGRATION_VERIFY_PARKED_STATUS,
	type MigrationVerifyCheckpoint,
	fullIntegrityBudget,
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
	isMigrationBackupUpgradeFinished,
	isTerminalMigrationBackupStatus,
	migrationBackupPaths,
	pendingMigrationBackupPath,
	readMigrationBackupVerdictStatus,
	releaseMigrationBackups,
} from "../../../../platform/daemon/src/db/owner/accessor";
import { offlineCoreOptions, openOfflineCoreHost } from "./offline-core.js";

type OfflineCoreHost = Awaited<ReturnType<typeof openOfflineCoreHost>>;

export type OfflineMigrationVerifyResponse = Partial<ParkedMigrationReverifyResult> & {
	readonly success: boolean;
	readonly keptBackups?: readonly string[];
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
	const { host, blocker } = await openRepairHost(workspace, database);
	try {
		const finished = await finishedUpgrades(host, database);
		const result = await verifyParkedMigration(
			{
				readCheckpoint: (key) => settledCheckpoint(host, key, blocker),
				resolveParked: (key, resolution) =>
					host.call("integrity.checkpointResolveParked", parkedResolutionPayload(key, resolution)),
				checkPending: (deadlineMs) =>
					host.call("integrity.check", {
						principal: INTEGRITY_PRINCIPAL,
						mode: "full",
						budget: fullIntegrityBudget(deadlineMs),
					}),
				pendingBackupPath: () =>
					blocker !== null && existsSync(blocker) ? blocker : pendingMigrationBackupPath(database),
				databaseSizeBytes: async () => statSync(database).size,
				pruneBackup: (backupPath) =>
					releaseMigrationBackups(database, backupPath, undefined, (path) => finished.has(path)),
			},
			request,
		);
		return {
			...result,
			keptBackups: migrationBackupPaths(database).map((path) => basename(path)),
			success: result.status === "pass",
			outcome: parkedReverifyOutcome(result),
		};
	} catch (error) {
		if (!(error instanceof ParkedMigrationReverifyRefused)) throw error;
		return { success: false, ...parkedReverifyRefusal(error) };
	} finally {
		await host.close();
	}
}

async function openRepairHost(
	workspace: string,
	database: string,
): Promise<{ readonly host: OfflineCoreHost; readonly blocker: string | null }> {
	const open = (access: "repairRead" | "repairWrite" | "write"): Promise<OfflineCoreHost> =>
		openOfflineCoreHost({ ...offlineCoreOptions(workspace, access, "refuse"), principal: INTEGRITY_PRINCIPAL });
	const reader = await open("repairRead");
	let blocker: string | null;
	try {
		blocker = await startupBlocker(reader, database);
	} finally {
		await reader.close();
	}
	if (blocker !== null)
		try {
			return { host: await open("repairWrite"), blocker };
		} catch (error) {
			const hasNoUsableOwnerRecord = error instanceof Error && "code" in error && error.code === "INVALID_REQUEST";
			if (!hasNoUsableOwnerRecord) throw error;
		}
	return { host: await open("write"), blocker };
}

async function startupBlocker(host: OfflineCoreHost, database: string): Promise<string | null> {
	for (const path of migrationBackupPaths(database)) {
		const status =
			readMigrationBackupVerdictStatus(path) ?? (await readCheckpoint(host, migrationVerifyCheckpointKey(path))).status;
		if (isTerminalMigrationBackupStatus(status)) return path;
	}
	return null;
}

async function finishedUpgrades(host: OfflineCoreHost, database: string): Promise<ReadonlySet<string>> {
	const finished = new Set<string>();
	for (const path of migrationBackupPaths(database)) {
		const { status, attemptCount } = await readCheckpoint(host, migrationVerifyCheckpointKey(path));
		const checked = readMigrationBackupVerdictStatus(path) !== undefined || status !== "running" || attemptCount > 0;
		if (checked || isMigrationBackupUpgradeFinished(path)) finished.add(path);
	}
	return finished;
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
	const parkedVerdict = isTerminalMigrationBackupStatus(verdict);
	if (host.epoch === 0 && (parkedVerdict || checkpoint.status === MIGRATION_VERIFY_PARKED_STATUS))
		return { ...checkpoint, status: "running" };
	if (checkpoint.status !== "running" || !parkedVerdict) return checkpoint;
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
