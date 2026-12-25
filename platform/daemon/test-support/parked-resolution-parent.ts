import { join } from "node:path";
import { openConnection } from "@signet/core-binding";
import { createDbOwnerClient } from "../src/db/owner/client";
import { resolveParkedMigrationVerify } from "../src/db/integrity/incremental";

const [dbPath, directory, key] = process.argv.slice(2);
if (dbPath === undefined || directory === undefined || key === undefined)
	throw new Error("usage: parked-resolution-parent.ts <db> <workspace> <checkpoint key>");
const owner = createDbOwnerClient({ dbPath, workerPath: join(import.meta.dir, "delayed-resolution-worker.ts") });
try {
	await owner.initialize(directory);
	const probe = openConnection(dbPath, {
		joinEpoch: owner.health().coreEpoch,
		networkFilesystem: false,
		lock: "external",
		now: new Date().toISOString(),
	});
	probe.exec("PRAGMA busy_timeout=0");
	const resolutionHoldsWriteLock = (): boolean => {
		try {
			probe.exec("BEGIN IMMEDIATE");
		} catch (error) {
			if (typeof error === "object" && error !== null && "code" in error && error.code === "SQLITE_BUSY") return true;
			throw error;
		}
		probe.exec("ROLLBACK");
		return false;
	};
	const settled = resolveParkedMigrationVerify(owner, key, {
		requestId: "parent-exit",
		actor: "operator",
		reason: "parent exit probe",
		deadlineMs: 120_000,
	}).then(
		() => ({ error: new Error("Parked resolution finished before its parent exited") }),
		(error: unknown) => ({ error }),
	);
	const deadline = Date.now() + 15_000;
	let resolution: { error: unknown } | undefined;
	void settled.then((result) => {
		resolution = result;
	});
	while (resolution === undefined && Date.now() < deadline) {
		const { activeJobId, pid } = owner.health();
		if (activeJobId !== null && pid !== null && resolutionHoldsWriteLock()) {
			process.stdout.write(`${JSON.stringify({ ownerPid: pid })}\n`);
			throw (await settled).error;
		}
		await Bun.sleep(5);
	}
	if (resolution !== undefined) throw resolution.error;
	throw new Error("Parked resolution did not start");
} finally {
	await owner.close();
}
