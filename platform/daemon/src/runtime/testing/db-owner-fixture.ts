import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { migrate } from "@signet/core-binding";
import { dirname } from "node:path";
import { initDbAccessorLite } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";

let migratedSchema: Buffer | undefined;

export async function initTestDbAccessor(path: string, opts?: { readonly agentsDir?: string }): Promise<number> {
	mkdirSync(dirname(path), { recursive: true });
	if (!existsSync(path)) {
		if (migratedSchema === undefined) {
			migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
			migratedSchema = readFileSync(path);
		} else {
			writeFileSync(path, migratedSchema, { flag: "wx" });
		}
	}
	const owner = await getDbOwner(path);
	const initialized = await owner.initialize(opts?.agentsDir);
	initDbAccessorLite(
		path,
		initialized.extensionPath ?? "",
		() => owner.health(),
		() => owner.retireWrites(),
	);
	const epoch = owner.health().coreEpoch;
	if (epoch === undefined) throw new Error("Initialized fixture owner epoch required");
	return epoch;
}
