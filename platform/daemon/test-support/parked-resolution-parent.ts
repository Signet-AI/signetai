import { createDbOwnerClient } from "../src/db/owner/client";
import { resolveParkedMigrationVerify } from "../src/db/integrity/incremental";

const [dbPath, directory, key] = process.argv.slice(2);
if (dbPath === undefined || directory === undefined || key === undefined)
	throw new Error("usage: parked-resolution-parent.ts <db> <workspace> <checkpoint key>");
const owner = createDbOwnerClient({ dbPath });
await owner.initialize(directory);
const pending = resolveParkedMigrationVerify(owner, key, {
	requestId: "parent-exit",
	actor: "operator",
	reason: "parent exit probe",
	deadlineMs: 120_000,
});
pending.catch(() => {});
process.stdout.write(`${JSON.stringify({ ownerPid: owner.health().pid })}\n`);
await new Promise(() => {});
