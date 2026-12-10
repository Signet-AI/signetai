import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { migrate } from "@signet/core-binding";
import { dirname } from "node:path";
import { closeDbAccessor, getDbAccessorPath, initDbAccessorLite } from "../src/db/owner/accessor";
import { closeDbOwner, startDbOwner } from "../src/db/owner/runtime";

let migratedSchema: Buffer | undefined;

export async function restartTestDbAccessor(agentsDir: string): Promise<number> {
	return await initTestDbAccessor(getDbAccessorPath(), { agentsDir });
}

export async function initTestDbAccessor(path: string, opts?: { readonly agentsDir?: string }): Promise<number> {
	await closeDbAccessor();
	await closeDbOwner();
	mkdirSync(dirname(path), { recursive: true });
	if (!existsSync(path)) {
		if (migratedSchema === undefined) {
			migrate(path, { networkFilesystem: false, now: new Date().toISOString() });
			migratedSchema = readFileSync(path);
		} else {
			writeFileSync(path, migratedSchema, { flag: "wx" });
		}
	}
	const owner = await startDbOwner(path);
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
