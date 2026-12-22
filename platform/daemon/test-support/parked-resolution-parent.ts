import { createDbOwnerClient } from "../src/db/owner/client";
import { resolveParkedMigrationVerify } from "../src/db/integrity/incremental";

const [dbPath, directory, key] = process.argv.slice(2);
if (dbPath === undefined || directory === undefined || key === undefined)
	throw new Error("usage: parked-resolution-parent.ts <db> <workspace> <checkpoint key>");
const owner = createDbOwnerClient({ dbPath });
try {
	await owner.initialize(directory);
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
		if (activeJobId !== null && pid !== null) {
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
